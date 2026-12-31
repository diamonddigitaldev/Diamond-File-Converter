"use strict";

// What was submitted together: one press of Convert in the bar is a batch of
// every card it ran, one press of a card's own Convert is a batch of one, and
// so is a join. Several can be under way at once.
//
// Two answers to "File Already Exists" belong to a batch rather than to one
// file: a choice applied to the rest of it, and the Cancel All that ends it.
// They were kept once for the whole app, which was right while only one batch
// could run. With a Convert on every card, "Overwrite, for all" would have
// overwritten files of a card started later, and Escape on one card's prompt
// would have stopped every other conversion.
//
// This also knows a job from the moment it's submitted, which the runner
// doesn't: main reads the file's details first, and a cancel that arrived
// meanwhile found nothing to stop, so the file converted anyway.

const { CONFLICT } = require("./job");

/** Turn a chosen action into the result the runner expects. */
function applyConflictChoice(choice) {
    if (choice === "cancel") return { action: "cancel" };
    // The runner has always known how to settle a job as Skipped — it is what
    // the per-card "Skip the file" policy resolves to — but nothing ever
    // answered the prompt with it, so choosing not to convert one file left the
    // card reading Cancelled instead. Same status vocabulary, now reachable
    // from the dialog too.
    if (choice === "skip") return { action: "skip" };
    if (choice === "overwrite") return { action: "write" };
    // The runner picks the name: it knows the ones other jobs are about to write.
    return { action: "unique" };
}

class Batches {
    /**
     * @param {object} options
     * @param {(jobId: string) => void} options.cancelInRunner Stops a job the runner has, running or queued.
     * @param {(candidatePath: string, job: object) => Promise<{choice: string, all: boolean}>} options.ask
     *        Asks the person about an output that already exists, and the job that would write it.
     */
    constructor({ cancelInRunner, ask }) {
        this.cancelInRunner = cancelInRunner;
        this.ask = ask;
        this.byId = new Map();     // batchId -> batch
        this.byJob = new Map();    // jobId -> the batch it's in, until it settles
        // Serialises the prompts, across batches too, so only one is ever open.
        this.promptChain = Promise.resolve();
    }

    /**
     * Run one submitted job as part of its batch. A batch lasts while any job
     * of it does. The runner can't be asked where one ends: it goes idle
     * between two files of the same batch whenever the later one is still
     * being probed. The file being prompted about is itself one of the jobs,
     * so a batch can't end while its prompt is open.
     * @param {"conversion" | "join"} [kind] Which view's Cancel stops it.
     */
    async run(batchId, jobId, work, kind = "conversion") {
        let batch = this.byId.get(batchId);
        if (!batch) {
            batch = { id: batchId, jobs: new Set(), cancelled: new Set(), choices: { file: null, result: null }, kind, startedAt: performance.now(),
                turns: new Map(), lastTurn: Promise.resolve() };
            this.byId.set(batchId, batch);
        }
        batch.jobs.add(jobId);
        this.byJob.set(jobId, batch);
        const before = batch.lastTurn;
        let take;
        const taken = new Promise((resolve) => { take = resolve; });
        batch.turns.set(jobId, { before, taken, take });
        batch.lastTurn = before.then(() => taken);
        try {
            return await work();
        } finally {
            take();
            batch.turns.delete(jobId);
            batch.jobs.delete(jobId);
            batch.cancelled.delete(jobId);
            this.byJob.delete(jobId);
            if (batch.jobs.size === 0) this.byId.delete(batch.id);
        }
    }

    /** Resolves once every earlier job of the batch is with the runner, or never will be. */
    turn(jobId) {
        const { before, taken } = this.byJob.get(jobId).turns.get(jobId);
        // Cancelling a job takes its turn, so it needn't wait to be told.
        return Promise.race([before, taken]);
    }

    /**
     * Hand a job to the runner once every earlier one of its batch has been, or
     * won't be. Their details are read at once and arrive in any order, and of
     * two files with one output name, the later card is the one that's asked about.
     * @param {() => Promise<object>} queue Puts it in the runner's queue, and resolves once it has settled.
     * @returns {Promise<object | null>} What it settled as, or null when it was cancelled first.
     */
    async queueInTurn(jobId, queue) {
        await this.turn(jobId);
        if (this.isCancelled(jobId)) return null;
        const settled = queue();
        this.byJob.get(jobId).turns.get(jobId).take();
        return settled;
    }

    /**
     * When the job's batch was submitted, which the runner compares with when a
     * file was finished. Not when the job reached the runner: its details are
     * read first, and an earlier file of the same batch can finish meanwhile.
     */
    startedAt(jobId) {
        return this.byJob.get(jobId)?.startedAt;
    }

    /** Has this job been cancelled since it was submitted? */
    isCancelled(jobId) {
        return this.byJob.get(jobId)?.cancelled.has(jobId) === true;
    }

    /** Cancel one job, wherever it has got to. False when it isn't under way. */
    cancelJob(jobId) {
        const batch = this.byJob.get(jobId);
        if (!batch) return false;
        batch.cancelled.add(jobId);
        // The cards after it needn't wait for its details.
        batch.turns.get(jobId).take();
        this.cancelInRunner(jobId);
        return true;
    }

    /** Cancel every conversion, whichever batch it's in. A join has its own Cancel. */
    cancelConversions() {
        for (const [jobId, batch] of [...this.byJob]) {
            if (batch.kind === "conversion") this.cancelJob(jobId);
        }
    }

    /**
     * The runner's conflict resolver. Prompts are one at a time. The
     * concurrency pool brings several jobs here at once, and each used to read
     * the batch's choice (still null) and open its own prompt *before* the
     * first answer came back — so ticking "apply to all remaining" had no
     * effect on the prompts already queued behind it. Chaining means each
     * re-reads the choice after the previous one has settled.
     * @param {() => null | "file" | "result"} [look] What is there now: nothing,
     *        a file that was there before, or another job's result.
     */
    resolveConflict(job, candidatePath, look = () => "file") {
        const mine = this.promptChain.then(() => this._prompt(job, candidatePath, look));
        this.promptChain = mine.then(() => {}, () => {});
        return mine;
    }

    async _prompt(job, candidatePath, look) {
        // Cancel All marks every job of the batch, so a prompt chained behind
        // the one it was answered on is never shown. Six colliding files once
        // meant six presses of a button labelled All.
        if (this.isCancelled(job.id)) return { action: "cancel" };

        const batch = this.byJob.get(job.id);
        const there = look();
        // The job writing it failed while this waited its turn: nothing to ask.
        if (there === null) return { action: "write" };

        // A card set to Overwrite or Skip only comes here over a result. If that
        // job failed while this waited, what's left is the file that was there
        // before, which the card's own setting answers, not the run's answer.
        if (there === "file") {
            if (job.output.onConflict === CONFLICT.OVERWRITE) return applyConflictChoice("overwrite");
            if (job.output.onConflict === CONFLICT.SKIP) return applyConflictChoice("skip");
        }

        const askedOverResult = there === "result";
        const forAll = batch?.choices[there];
        if (forAll) return applyConflictChoice(forAll);

        const { choice, all } = await this.ask(candidatePath, job);

        // Escape and dismissing the prompt arrive as Cancel All too.
        if (choice === "cancelAll") {
            for (const jobId of [...(batch?.jobs ?? [])]) this.cancelJob(jobId);
            return { action: "cancel" };
        }
        if (all && batch) {
            // Files that were there before and this run's own results are answered
            // for apart. The latest answer covers the files left, except that
            // Overwrite never undoes a safer one. It never covers results: two
            // files of one run with the same output name would lose the first
            // one's result to it. Skip covers them only if it was said of one.
            if (choice !== "overwrite") batch.choices.file = choice;
            else batch.choices.file ??= choice;
            if (choice === "unique" || (choice === "skip" && askedOverResult)) batch.choices.result = choice;
        }
        // Cancelled while the prompt was open: the answer comes too late.
        if (this.isCancelled(job.id)) return { action: "cancel" };
        return { ...applyConflictChoice(choice), askedOverResult };
    }
}

module.exports = { Batches, applyConflictChoice };
