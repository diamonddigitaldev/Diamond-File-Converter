"use strict";

// The job runner.
//
// v1 ran a strictly sequential `for await` loop in the renderer against a
// single `activeConversion` global in main, so there was exactly one ffmpeg
// process, no per-job identity, and cancel was all-or-nothing. This runner
// owns a concurrency pool, gives every job an id, and can cancel one job
// without touching the others.

const { EventEmitter } = require("events");
const { spawn } = require("child_process");
const fs = require("fs");
const os = require("os");
const path = require("path");

const { STATUS } = require("./job");
const { buildArgs, buildJoinArgs, buildConcatList } = require("./ffmpeg-args");
const paths = require("./paths");
const { CLIP_UNREADABLE, clipProblem } = require("./clips");

// How long a finished file is retried for while something else has it, or the
// file it replaces, open: a virus scanner often looks at a new file at once.
const SAVE_FOR_MS = 2000;
const SAVE_AGAIN_MS = 100;
const IN_USE = new Set(["EPERM", "EACCES", "EBUSY", "ENOTEMPTY"]);

const SHUT_DOWN_MS = 3000;

function defaultConcurrency() {
    const cpus = os.cpus()?.length ?? 2;
    return Math.max(1, Math.min(4, Math.floor(cpus / 2)));
}

class JobRunner extends EventEmitter {
    /**
     * @param {object} options
     * @param {string} options.ffmpegPath
     * @param {number} [options.concurrency]
     * @param {(job, candidatePath, look: () => null | "file" | "result") => Promise<{action: string, askedOverResult?: boolean}>} [options.conflictResolver]
     *        Called when a job's output already exists and its policy is "ask",
     *        or when it's another job's result (_isResult). look() says what is
     *        there now, or null once the name is free. Must resolve to
     *        { action }: "write" (over it), "unique", "skip" or "cancel".
     *        askedOverResult: the person was asked while it was a result.
     *        Without that, "write" over a result is asked again.
     * @param {typeof spawn} [options.spawn] Seam for tests, so the pool can be
     *        driven without starting ffmpeg. Injected the same way ffmpegPath
     *        and conflictResolver are.
     */
    constructor(options = {}) {
        super();
        this.ffmpegPath = options.ffmpegPath ?? "ffmpeg";
        this.concurrency = options.concurrency ?? defaultConcurrency();
        this.conflictResolver = options.conflictResolver ?? null;
        this.spawn = options.spawn ?? spawn;

        this.queue = [];              // jobs waiting to start
        this.active = new Map();      // jobId -> { job, child, outputPath, isDirectory }
        this.reserved = new Set();    // jobIds waiting on a conflict answer
        this.results = new Map();     // jobId -> result
        // The paths jobs are writing or will put their output at, by pathKey:
        // the job ids, in the order they'll be written. ffmpeg creates its
        // output a moment after it starts, so the disk alone can't say that a
        // name is taken: two files both bound for clip.mp4 wrote over each other.
        this.claims = new Map();
        this.finished = new Map();    // pathKey of an output -> when it was finished
        this.running = false;
        this.paused = false;
        this._cancelledAll = false;
        this.closing = false;         // shutDown() was called, and nothing starts again
    }

    setConcurrency(n) {
        this.concurrency = Math.max(1, Number(n) || 1);
        if (this.running && !this.paused) this._pump();
    }

    enqueue(job) {
        job.submittedAt ??= performance.now();
        this.queue.push(job);
        if (this.running && !this.paused) this._pump();
        return job.id;
    }

    enqueueAll(jobs) {
        for (const job of jobs) {
            job.submittedAt ??= performance.now();
            this.queue.push(job);
        }
        if (this.running && !this.paused) this._pump();
        return jobs.map(j => j.id);
    }

    start() {
        if (this.running) return;
        this.running = true;
        this.paused = false;
        this._cancelledAll = this.closing;
        this._pump();
    }

    /** Stop starting new jobs. Jobs already running are left to finish. */
    pause() {
        this.paused = true;
        this.emit("paused");
    }

    resume() {
        if (!this.paused) return;
        this.paused = false;
        this.emit("resumed");
        this._pump();
    }

    /**
     * Cancel one job, whether it is running or still queued.
     *
     * A job parked on a conflict prompt is in neither map, so this returns
     * false and does nothing for it. Its resolver answers for it: main's
     * (core/batches.js) says "cancel" for a job cancelled meanwhile.
     */
    cancel(jobId) {
        const entry = this.active.get(jobId);
        if (entry) {
            entry.cancelled = true;
            // Its ffmpeg has already ended, so no "close" is coming to settle it.
            if (entry.complete) {
                entry.complete();
                return true;
            }
            // Outright: asked politely on Linux, ffmpeg finishes encoding what it
            // holds first, for a file that's then deleted. Windows always kills.
            try { entry.child.kill("SIGKILL"); } catch (_) { /* already gone */ }
            return true;
        }

        const index = this.queue.findIndex(j => j.id === jobId);
        if (index !== -1) {
            const [job] = this.queue.splice(index, 1);
            this._finish(job, { status: STATUS.CANCELLED });
            return true;
        }
        return false;
    }

    cancelAll() {
        this._cancelledAll = true;

        const queued = this.queue.splice(0, this.queue.length);
        for (const job of queued) this._finish(job, { status: STATUS.CANCELLED });

        for (const jobId of [...this.active.keys()]) this.cancel(jobId);

        // A reserved job is sitting on a modal dialog and cannot be killed from
        // here. _run re-checks _cancelledAll once the user answers and settles
        // it as cancelled without spawning, so the batch still ends — just not
        // until the dialog is dealt with.
        if (this.active.size === 0 && this.reserved.size === 0) this._checkIdle();
    }

    /**
     * Stop everything for good, as the app is quitting. Resolves once each
     * ffmpeg has gone and what it was writing with it, or after `timeout` ms
     * whether they have or not: quitting must never hang.
     */
    shutDown(timeout = SHUT_DOWN_MS) {
        this.closing = true;
        return new Promise((resolve) => {
            const settled = () => {
                if (this.active.size > 0) return;
                clearTimeout(timer);
                this.off("status", settled);
                resolve();
            };
            const timer = setTimeout(() => {
                for (const entry of this.active.values()) {
                    putBack(entry);
                    this._cleanupTemp(entry.tempDir);
                    this._cleanupPartial(entry.writePath);
                }
                this.active.clear();
                settled();
            }, timeout);
            this.on("status", settled);
            this.cancelAll();
            settled();
        });
    }

    get pending() { return this.queue.length; }
    get activeCount() { return this.active.size; }

    _pump() {
        if (!this.running || this.paused) return;
        while (this.active.size + this.reserved.size < this.concurrency && this.queue.length > 0) {
            const job = this.queue.shift();
            this._run(job).catch((err) => {
                this._finish(job, { status: STATUS.ERROR, error: err.message });
            });
        }
        this._checkIdle();
    }

    async _run(job) {
        if (this._cancelledAll) {
            this._finish(job, { status: STATUS.CANCELLED });
            return;
        }

        // -- Decide where this is going ---------------------------------------
        let resolved;
        try {
            resolved = paths.resolveOutputPath(job, { isTaken: (p) => this._isTaken(p) });
        } catch (err) {
            this._finish(job, { status: STATUS.ERROR, error: err.message });
            return;
        }

        // The Overwrite and Skip settings are about files that were there before.
        // Another job's result is never replaced without asking, and nor is a
        // file passed over for one, which may yet fail and leave neither.
        if (resolved.action !== "ask" && this._isResult(resolved.outputPath, job)) {
            resolved = { ...resolved, action: "ask" };
        }

        if (resolved.action === "skip") {
            this._finish(job, { status: STATUS.SKIPPED, outputPath: resolved.outputPath });
            return;
        }

        if (resolved.action === "ask") {
            if (!this.conflictResolver) {
                // Without a resolver, falling back to a unique name is safer
                // than overwriting something the user did not agree to lose.
                resolved = this._withFreeName(resolved);
            } else {
                // The job holds a pool slot for as long as the prompt is open.
                // Without this it is in neither `active` nor `queue`, so the
                // pool reads as empty: _pump starts every remaining job at once
                // and _checkIdle calls the whole run finished while the user is
                // still looking at the first dialog — which is what discarded
                // "apply to all remaining files" half way through a batch.
                this.reserved.add(job.id);
                const { outputPath: candidate } = resolved;
                const look = () => (this._isResult(candidate, job) ? "result" : fs.existsSync(candidate) ? "file" : null);
                const ask = () => this.conflictResolver(job, candidate, look);
                const isStale = (answer) => answer?.action === "write" && !answer.askedOverResult && look() === "result";
                let answer;
                try {
                    // "Overwrite" may have been said of the file that was there
                    // before, and another job have taken its place since: then
                    // it's asked again, once, and after that takes a free name.
                    // Nothing awaits between the last check and the claim below,
                    // so no other job can come in between.
                    answer = await ask();
                    if (isStale(answer) && !this._cancelledAll) answer = await ask();
                    if (isStale(answer)) answer = { action: "unique" };
                } finally {
                    this.reserved.delete(job.id);
                }

                // A prompt can stay open for minutes. Everything below re-reads
                // the world rather than trusting what was true before the await.
                // Each exit has to pump, because the slot this job was holding
                // is now free and nothing else will notice.
                if (this._cancelledAll) {
                    this._finish(job, { status: STATUS.CANCELLED });
                    this._pump();
                    return;
                }
                if (!answer || answer.action === "cancel") {
                    this._finish(job, { status: STATUS.CANCELLED });
                    this._pump();
                    return;
                }
                if (answer.action === "skip") {
                    this._finish(job, { status: STATUS.SKIPPED, outputPath: resolved.outputPath });
                    this._pump();
                    return;
                }
                if (answer.action === "unique") resolved = this._withFreeName(resolved);
            }
        }

        const { isDirectory } = resolved;
        let { outputPath } = resolved;

        // Everything is written to a staging path beside where it belongs, and
        // put there only once ffmpeg succeeds. So a file that was cut short, by
        // a crash or a power cut too, never has a finished one's name, and one
        // being replaced stays until its replacement is whole. That can be the
        // input itself, which ffmpeg can't write onto.
        const replaces = this._isTaken(outputPath);
        const writePath = paths.getStagingPath(outputPath, isDirectory, (p) => this._isTaken(p));
        this._claim(job.id, outputPath);
        this._claim(job.id, writePath);

        try {
            paths.ensureParentDir(writePath, isDirectory);
        } catch (err) {
            this._finish(job, { status: STATUS.ERROR, error: `Couldn't create the output folder: ${err.message}` });
            this._pump();
            return;
        }

        // -- Spawn -------------------------------------------------------------
        //
        // A demuxer join needs its playlist on disk before ffmpeg starts.
        // Writing it here rather than in the argument builder is what keeps that
        // module a pure function of the job, which is what makes it testable —
        // it is handed the path and never touches the filesystem itself.
        let args;
        let tempDir = null;
        try {
            if (job.join) {
                let listPath = null;
                if (job.join.strategy === "demuxer") {
                    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "dfc-join-"));
                    listPath = path.join(tempDir, "list.txt");
                    fs.writeFileSync(listPath, buildConcatList(job.join.clips), "utf8");
                }
                args = buildJoinArgs(job.join, { outputPath: writePath, listPath });
            } else {
                args = buildArgs(job, { outputPath: writePath });
            }
        } catch (err) {
            this._cleanupTemp(tempDir);
            this._finish(job, { status: STATUS.ERROR, error: err.message });
            this._pump();
            return;
        }

        const child = this.spawn(this.ffmpegPath, args, { windowsHide: true });
        const entry = { job, child, outputPath, writePath, isDirectory, cancelled: false, stderr: "", tempDir, aside: null, leftOut: false, clipsWrong: null };
        this.active.set(job.id, entry);

        job.status = STATUS.RUNNING;
        this.emit("status", { jobId: job.id, status: STATUS.RUNNING });
        // This encoder writes the whole animation at the end, so ffmpeg can't say
        // how far along it is. Not known, rather than 0% until it's done.
        const untimed = args.includes("libwebp_anim");
        if (untimed) this.emit("progress", { jobId: job.id, percent: null });

        const duration = durationOf(job);
        let carry = "";

        child.stdout.setEncoding("utf8");
        child.stdout.on("data", (chunk) => {
            carry += chunk;
            const lines = carry.split("\n");
            carry = lines.pop() ?? "";
            const update = parseProgressLines(lines, duration);
            if (update && untimed && update.percent !== 100) update.percent = null;
            if (update) this.emit("progress", { jobId: job.id, ...update });
        });

        // ffmpeg writes all diagnostics to stderr; keep only the tail so a
        // failure has a usable message without buffering an entire log.
        child.stderr.setEncoding("utf8");
        child.stderr.on("data", (chunk) => {
            // Looked for as it comes: the tail loses it once later clips have more to say.
            if (job.join?.strategy === "demuxer" && LEFT_OUT.test(entry.stderr.slice(-200) + chunk)) entry.leftOut = true;
            entry.stderr = (entry.stderr + chunk).slice(-4000);
        });

        child.on("error", (err) => {
            if (this.active.get(job.id) !== entry) return;
            this.active.delete(job.id);
            this._cleanupTemp(entry.tempDir);
            this._cleanupPartial(writePath);
            this._finish(job, { status: STATUS.ERROR, error: `Couldn't start ffmpeg: ${err.message}` });
            this._pump();
        });

        let giveUpAt = null, putBackBy = null, again = null;
        const complete = (code) => {
            clearTimeout(again);
            this.active.delete(job.id);

            if (entry.cancelled || this._cancelledAll) {
                // Not on every try: it blocks while something has the file open.
                const first = putBackBy === null;
                if (first) this._cleanupPartial(writePath);
                const back = putBack(entry);
                putBackBy ??= performance.now() + SAVE_FOR_MS;
                if (!back && performance.now() < putBackBy) {
                    entry.complete = () => complete(code);
                    this.active.set(job.id, entry);
                    again = setTimeout(entry.complete, SAVE_AGAIN_MS);
                    return;
                }
                if (!first) this._cleanupPartial(writePath);
                this._finish(job, back ? { status: STATUS.CANCELLED }
                    : { status: STATUS.ERROR, error: `Cancelled, but the old folder is now ${path.basename(entry.aside)}.` });
            } else if (entry.clipsWrong) {
                this._cleanupPartial(writePath);
                this._finish(job, { status: STATUS.ERROR, error: entry.clipsWrong });
            } else if (code === 0 && /Output file is empty, nothing was encoded/.test(entry.stderr)) {
                // ffmpeg calls this a success, and can leave a file nothing opens.
                this._cleanupPartial(writePath);
                this._finish(job, { status: STATUS.ERROR, error: "Nothing was converted. Try a longer trim." });
            } else if (code === 0) {
                try {
                    // Something else took the name while this was converting.
                    if (!replaces && fs.existsSync(outputPath)) {
                        ({ outputPath } = this._withFreeName({ outputPath, isDirectory }));
                        entry.outputPath = outputPath;
                        this._claim(job.id, outputPath);
                    }
                    swapIn(entry);
                } catch (err) {
                    giveUpAt ??= performance.now() + SAVE_FOR_MS;
                    if (IN_USE.has(err.code) && performance.now() < giveUpAt) {
                        // Still this job's, and still cancellable, until it's saved.
                        entry.complete = () => complete(code);
                        this.active.set(job.id, entry);
                        again = setTimeout(entry.complete, SAVE_AGAIN_MS);
                        return;
                    }
                    // It's whole, and can have taken hours: it stays where it is.
                    const kept = fs.existsSync(writePath);
                    const back = putBack(entry);
                    this._finish(job, {
                        status: STATUS.ERROR,
                        error: (!kept ? "Couldn't save the file: ffmpeg finished without writing anything."
                            : `${replaces ? "Couldn't replace the existing file. The new one is" : "Couldn't rename the finished file. It's"} saved as ${path.basename(writePath)}.`)
                            + (back ? "" : ` The old one is ${path.basename(entry.aside)}.`),
                    });
                    this._pump();
                    return;
                }
                this.emit("progress", { jobId: job.id, percent: 100 });
                this._finish(job, {
                    status: STATUS.DONE,
                    outputPath,
                    isDirectory,
                    fileCount: isDirectory ? countFiles(outputPath) : 1,
                });
            } else {
                this._cleanupPartial(writePath);
                this._finish(job, {
                    status: STATUS.ERROR,
                    error: lastMeaningfulLine(entry.stderr, Boolean(job.join)) || `ffmpeg exited with code ${code}.`,
                });
            }

            this._pump();
        };

        child.on("close", (code) => {
            // A "close" can follow an "error", which has settled the job. Its
            // paths may be another job's by now, so it must not clean them up.
            if (this.active.get(job.id) !== entry) return;
            this._cleanupTemp(entry.tempDir);

            // ffmpeg can call it a success with a clip, or the rest of one, left
            // out. Looked at now, as what happens to a clip later is no matter.
            if (job.join && !entry.cancelled && !this._cancelledAll) {
                entry.clipsWrong = clipProblem(job.join.clips) ?? (entry.leftOut ? CLIP_UNREADABLE : null);
            }

            // Told to replace a file another job is still writing: this one's
            // goes in once that one is finished with, and keeps its slot until
            // then. It can't wait forever, as a job only waits for earlier ones.
            if (code === 0 && !entry.clipsWrong && !entry.cancelled && !this._cancelledAll && !this._isNext(job.id, outputPath)) {
                entry.complete = () => complete(code);
                return;
            }
            complete(code);
        });
    }

    /** Is there a file here, or a job that's going to write one? */
    _isTaken(outputPath) {
        return this.claims.has(paths.pathKey(outputPath)) || fs.existsSync(outputPath);
    }

    /**
     * Is this path another job's result: being written now, or finished since
     * this job was submitted? Whoever submitted it can't have known of that
     * file, so neither the Overwrite setting nor an answer given for the rest
     * of a run covers it. A result that was there already is any other file.
     */
    _isResult(outputPath, job) {
        const key = paths.pathKey(outputPath);
        if (this.claims.has(key)) return true;
        return this.finished.get(key) >= job.submittedAt && fs.existsSync(outputPath);
    }

    _withFreeName(resolved) {
        const next = resolved.isDirectory ? paths.getUniqueDirPath : paths.getUniquePath;
        return { ...resolved, outputPath: next(resolved.outputPath, (p) => this._isTaken(p)) };
    }

    _claim(jobId, outputPath) {
        const key = paths.pathKey(outputPath);
        this.claims.set(key, [...(this.claims.get(key) ?? []), jobId]);
    }

    /** Has every job that claimed this path before this one finished with it? */
    _isNext(jobId, outputPath) {
        return this.claims.get(paths.pathKey(outputPath))?.[0] === jobId;
    }

    /** Give up a settled job's paths, and let a job waiting for one of them go on. */
    _release(jobId) {
        for (const [key, jobIds] of [...this.claims]) {
            const left = jobIds.filter((id) => id !== jobId);
            if (left.length === jobIds.length) continue;
            if (left.length === 0) this.claims.delete(key);
            else this.claims.set(key, left);
        }
        for (const entry of [...this.active.values()]) {
            if (entry.complete && this._isNext(entry.job.id, entry.outputPath)) entry.complete();
        }
    }

    _finish(job, result) {
        job.status = result.status;
        if (result.outputPath) job.outputPath = result.outputPath;
        if (result.error) job.error = result.error;

        const payload = { jobId: job.id, ...result };
        this.results.set(job.id, payload);
        if (result.status === STATUS.DONE) this.finished.set(paths.pathKey(result.outputPath), performance.now());
        this.emit("status", payload);
        this._release(job.id);
    }

    /**
     * The scratch directory holding a demuxer join's playlist. Nothing else
     * knows this exists, so every path out of _run has to call it or it leaks —
     * one directory per cancelled join, sitting in the temp folder forever.
     */
    _cleanupTemp(tempDir) {
        if (!tempDir) return;
        try {
            fs.rmSync(tempDir, { recursive: true, force: true });
        } catch (_) {
            // Named dfc-join-* so it is at least identifiable if it survives.
        }
    }

    /** Remove what a job was writing: always its staging path, never the name it was for. */
    _cleanupPartial(writePath) {
        try {
            fs.rmSync(writePath, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
        } catch (_) {
            // A partial file we cannot remove is not worth failing the job over.
        }
    }

    _checkIdle() {
        if (this.running && this.active.size === 0 && this.reserved.size === 0 && this.queue.length === 0) {
            this.running = false;
            this.emit("idle", { results: [...this.results.values()] });
        }
    }
}

/**
 * Parse a block of `-progress pipe:1` key=value lines.
 * Returns null when the block carried nothing worth emitting.
 */
function parseProgressLines(lines, durationSeconds) {
    let outTimeUs = null;
    let speed = null;
    let fps = null;
    let ended = false;

    for (const line of lines) {
        const eq = line.indexOf("=");
        if (eq === -1) continue;
        const key = line.slice(0, eq).trim();
        const value = line.slice(eq + 1).trim();

        switch (key) {
            case "out_time_us":
            case "out_time_ms": {
                // Despite the name, ffmpeg reports out_time_ms in microseconds.
                const n = Number(value);
                if (Number.isFinite(n) && n >= 0) outTimeUs = n;
                break;
            }
            case "speed": {
                const n = parseFloat(value);
                if (Number.isFinite(n)) speed = n;
                break;
            }
            case "fps": {
                const n = parseFloat(value);
                if (Number.isFinite(n)) fps = n;
                break;
            }
            case "progress":
                if (value === "end") ended = true;
                break;
        }
    }

    if (outTimeUs === null && !ended) return null;

    const outSeconds = outTimeUs != null ? outTimeUs / 1e6 : null;

    // Without a known duration (still images, some streams) there is nothing
    // to divide by, so percent stays null and the UI shows indeterminate
    // rather than the frozen 0% v1 displayed.
    let percent = null;
    if (ended) {
        percent = 100;
    } else if (durationSeconds && durationSeconds > 0 && outSeconds != null) {
        percent = Math.min(99.9, (outSeconds / durationSeconds) * 100);
    }

    let eta = null;
    if (percent != null && percent < 100 && durationSeconds && speed && speed > 0 && outSeconds != null) {
        eta = Math.max(0, (durationSeconds - outSeconds) / speed);
    }

    return {
        percent: percent != null ? Math.round(percent * 10) / 10 : null,
        outSeconds,
        speed,
        fps,
        eta,
    };
}

function durationOf(job) {
    // A join's progress runs across everything it is stitching together, so the
    // denominator is the sum of what each clip contributes. Using one clip's
    // duration would send the bar to 100% at the end of the first one and leave
    // it there for the rest of the run.
    if (job.join) {
        let total = 0;
        for (const clip of job.join.clips ?? []) {
            const { start, end } = clip.trim ?? {};
            const span = (end ?? clip.duration) - (start ?? 0);
            if (!Number.isFinite(span) || span <= 0) return null;
            total += span;
        }
        return total > 0 ? total : null;
    }

    const meta = job.inputMeta;
    const { start, end } = job.trim ?? {};

    if (start != null && end != null && end > start) return end - start;

    const full = meta?.duration ?? null;
    if (!full) return end ?? null;
    if (start != null) return Math.max(0, full - start);
    if (end != null) return Math.min(full, end);
    return full;
}

/**
 * Put a finished staged output where it belongs. A file renames over the old
 * one in a single step; a frame folder can't, so the old folder is moved aside,
 * and back again if the new one can't take its place. entry.aside is where it
 * is meanwhile, which can last until the next try. A staged output that never
 * appeared is an error, not a quiet success: the file it was meant to replace
 * is still there, and the card must not say Done.
 */
function swapIn(entry) {
    const { writePath, outputPath, isDirectory } = entry;
    if (!fs.existsSync(writePath)) throw new Error("ffmpeg finished without writing anything.");
    if (isDirectory && !entry.aside && fs.existsSync(outputPath)) {
        const aside = paths.getUniqueDirPath(`${outputPath}.dfc-old`);
        fs.renameSync(outputPath, aside);
        entry.aside = aside;
    }
    try {
        fs.renameSync(writePath, outputPath);
    } catch (err) {
        putBack(entry);
        throw err;
    }
    if (!entry.aside) return;
    try {
        fs.rmSync(entry.aside, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
    } catch (_) {
        // The new folder is in place, which is what was asked for.
    }
}

/** Give an old folder that was moved aside its name back. False if it can't have it yet. */
function putBack(entry) {
    if (!entry.aside) return true;
    try {
        fs.renameSync(entry.aside, entry.outputPath);
        entry.aside = null;
        return true;
    } catch (_) {
        return false;
    }
}

function countFiles(dirPath) {
    try {
        return fs.readdirSync(dirPath).length;
    } catch (_) {
        return 0;
    }
}

// ffmpeg's closing verdict, its progress counters, and the line reporting the
// *consequence* of a failure rather than its cause. "Conversion failed!" is
// always last, which is why taking the final line reported nothing useful.
const STDERR_NOISE = [
    /^conversion failed!?$/i,
    /^frame=/i,
    /muxing overhead/i,
    /nothing was written into output file/i,
    /last message repeated/i,
];

// Lines that name a cause. ffmpeg emits these before the cascade of failures
// they set off, so the first match is the root rather than a symptom.
const STDERR_CAUSE = /(invalid data|no such file|permission denied|not found|unsupported|cannot |could not |unable to|does not (support|contain)|decode error|error while|error opening|error initializing|too large|out of memory)/i;

// A join that copies stops at a clip it can't open or go on reading, and so
// leaves out that one, or all of those after it.
const LEFT_OUT = /Impossible to open|Error during demuxing|Error retrieving a packet from demuxer/;

// ffmpeg couldn't open the input at all: cut short, or not what its name says.
const STDERR_UNREADABLE = /moov atom not found|error opening input: (invalid data found|end of file)/i;

/** Strip ffmpeg's "[component @ 0x7f...]" prefix, which means nothing to a user. */
function withoutComponent(line) {
    return line.replace(/^\[[^\]]*\]\s*/, "").trim();
}

/**
 * Why a run failed, in ffmpeg's own words, except for a file it couldn't open.
 *
 * This used to take the last non-empty stderr line, which is reliably
 * "Conversion failed!" — ffmpeg's verdict, never its reason. A file the decoder
 * could not read reported nothing at all about why.
 * @param {string} stderr
 * @param {boolean} [joining] A join has several files, and no card to say which.
 */
function lastMeaningfulLine(stderr, joining = false) {
    if (!stderr) return null;
    if (STDERR_UNREADABLE.test(stderr)) return joining ? CLIP_UNREADABLE : "This file can't be read.";

    const lines = stderr.split(/\r?\n/)
        .map(l => l.trim())
        .filter(Boolean)
        .filter(l => !STDERR_NOISE.some(pattern => pattern.test(withoutComponent(l))));
    if (lines.length === 0) return null;

    const cause = lines.find(l => STDERR_CAUSE.test(l));
    return withoutComponent(cause ?? lines[lines.length - 1]);
}

module.exports = {
    JobRunner,
    parseProgressLines,
    lastMeaningfulLine,
    defaultConcurrency,
};
