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

const paths = require("./paths");

/** Turn a chosen action into the result the runner expects. */
function applyConflictChoice(choice, candidatePath, isDirectory) {
    if (choice === "cancel") return { action: "cancel" };
    // The runner has always known how to settle a job as Skipped — it is what
    // the per-card "Skip the file" policy resolves to — but nothing ever
    // answered the prompt with it, so choosing not to convert one file left the
    // card reading Cancelled instead. Same status vocabulary, now reachable
    // from the dialog too.
    if (choice === "skip") return { action: "skip" };
    if (choice === "overwrite") return { action: "write", outputPath: candidatePath };
    return {
        action: "write",
        outputPath: isDirectory ? paths.getUniqueDirPath(candidatePath) : paths.getUniquePath(candidatePath),
    };
}

class Batches {
    /**
     * @param {object} options
     * @param {(jobId: string) => void} options.cancelInRunner Stops a job the runner has, running or queued.
     * @param {(candidatePath: string, isDirectory: boolean) => Promise<{choice: string, all: boolean}>} options.ask
     *        Asks the person about an output that already exists.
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
     */
    async run(batchId, jobId, work) {
        let batch = this.byId.get(batchId);
        if (!batch) {
            batch = { id: batchId, jobs: new Set(), cancelled: new Set(), choice: null };
            this.byId.set(batchId, batch);
        }
        batch.jobs.add(jobId);
        this.byJob.set(jobId, batch);
        try {
            return await work();
        } finally {
            batch.jobs.delete(jobId);
            batch.cancelled.delete(jobId);
            this.byJob.delete(jobId);
            if (batch.jobs.size === 0) this.byId.delete(batch.id);
        }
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
        this.cancelInRunner(jobId);
        return true;
    }

    /** Cancel every job of every batch. */
    cancelAll() {
        for (const jobId of [...this.byJob.keys()]) this.cancelJob(jobId);
    }

    /**
     * The runner's conflict resolver. Prompts are one at a time. The
     * concurrency pool brings several jobs here at once, and each used to read
     * the batch's choice (still null) and open its own prompt *before* the
     * first answer came back — so ticking "apply to all remaining" had no
     * effect on the prompts already queued behind it. Chaining means each
     * re-reads the choice after the previous one has settled.
     */
    resolveConflict(job, candidatePath, isDirectory) {
        const mine = this.promptChain.then(() => this._prompt(job, candidatePath, isDirectory));
        this.promptChain = mine.then(() => {}, () => {});
        return mine;
    }

    async _prompt(job, candidatePath, isDirectory) {
        // Cancel All marks every job of the batch, so a prompt chained behind
        // the one it was answered on is never shown. Six colliding files once
        // meant six presses of a button labelled All.
        if (this.isCancelled(job.id)) return { action: "cancel" };

        const batch = this.byJob.get(job.id);
        if (batch?.choice) return applyConflictChoice(batch.choice, candidatePath, isDirectory);

        const { choice, all } = await this.ask(candidatePath, isDirectory);

        // Escape and dismissing the prompt arrive as Cancel All too.
        if (choice === "cancelAll") {
            for (const jobId of [...(batch?.jobs ?? [])]) this.cancelJob(jobId);
            return { action: "cancel" };
        }
        if (all && batch) batch.choice = choice;
        // Cancelled while the prompt was open: the answer comes too late.
        if (this.isCancelled(job.id)) return { action: "cancel" };
        return applyConflictChoice(choice, candidatePath, isDirectory);
    }
}

module.exports = { Batches, applyConflictChoice };
