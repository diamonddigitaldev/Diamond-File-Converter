"use strict";

// The job runner's conflict path, driven for real.
//
// These replace four tests that were assert.match regexes over main.js read as
// a string. Those could not fail for any of the defects below — one of them
// matched the very line that caused the first one, and read it as proof the
// behaviour was right. A pool is a thing you have to run to know about.

const test = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("events");
const os = require("os");
const fs = require("fs");
const path = require("path");

const { JobRunner } = require("../src/core/runner");
const { createJob, CONFLICT, STATUS } = require("../src/core/job");

/**
 * An ffmpeg that never was. Enough surface for _run to attach its handlers;
 * the test closes it by hand when it wants the job to finish.
 */
function fakeChild() {
    const child = new EventEmitter();
    const silentStream = { setEncoding() {}, on() {} };
    child.stdout = silentStream;
    child.stderr = silentStream;
    child.killed = false;
    child.kill = () => { child.killed = true; child.emit("close", 0); };
    return child;
}

/** A promise the test resolves when it chooses, so a prompt can be held open. */
function heldPromise() {
    let release;
    const promise = new Promise((resolve) => { release = resolve; });
    return { promise, release };
}

/**
 * A temp dir with `count` inputs and a colliding output for each, so
 * resolveOutputPath genuinely returns action "ask" against the real
 * filesystem rather than being stubbed into it.
 */
function collidingJobs(count) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dfc-runner-"));
    const jobs = [];
    for (let i = 0; i < count; i++) {
        const stem = `clip${i}`;
        fs.writeFileSync(path.join(dir, `${stem}.mov`), "");
        fs.writeFileSync(path.join(dir, `${stem}.mp4`), ""); // the collision
        jobs.push(createJob({
            inputPath: path.join(dir, `${stem}.mov`),
            targetExt: "mp4",
            output: { onConflict: CONFLICT.ASK },
        }));
    }
    return { dir, jobs, cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

/** Let queued microtasks settle — _run is async, so nothing is synchronous. */
const settle = () => new Promise(resolve => setImmediate(resolve));

// ---------------------------------------------------------------------------
// The pool has to know about a job that is waiting on an answer
// ---------------------------------------------------------------------------

test("runner: is not idle while a job is parked at a conflict prompt", async () => {
    const { jobs, cleanup } = collidingJobs(2);
    try {
        const held = heldPromise();
        let idleCount = 0;

        const runner = new JobRunner({
            ffmpegPath: "ffmpeg",
            concurrency: 1,
            spawn: () => {
                const child = fakeChild();
                setImmediate(() => child.emit("close", 0));
                return child;
            },
            conflictResolver: () => held.promise,
        });
        runner.on("idle", () => { idleCount++; });

        runner.enqueueAll(jobs);
        runner.start();
        await settle();

        // The prompt is open. Main clears the batch-wide "apply to all
        // remaining" choice on idle, so an idle here throws away an answer the
        // user has already given.
        assert.equal(idleCount, 0, "idle must not fire while a prompt is open");
        assert.equal(runner.running, true);

        held.release({ action: "write" });
        for (let i = 0; i < 20; i++) await settle();

        assert.equal(idleCount, 1, "idle fires exactly once, after everything settles");
    } finally {
        cleanup();
    }
});

test("runner: the concurrency limit applies to jobs that took the ask path", async () => {
    const { jobs, cleanup } = collidingJobs(8);
    try {
        const held = heldPromise();
        let openPrompts = 0;
        let peakPrompts = 0;
        let spawned = 0;
        let closed = 0;
        let peakChildren = 0;

        const runner = new JobRunner({
            ffmpegPath: "ffmpeg",
            concurrency: 2,
            spawn: () => {
                spawned++;
                peakChildren = Math.max(peakChildren, spawned - closed);
                const child = fakeChild();
                setImmediate(() => { closed++; child.emit("close", 0); });
                return child;
            },
            conflictResolver: async () => {
                openPrompts++;
                peakPrompts = Math.max(peakPrompts, openPrompts);
                try { return await held.promise; } finally { openPrompts--; }
            },
        });

        runner.enqueueAll(jobs);
        runner.start();
        await settle();

        // Before the fix every one of the eight reached the resolver at once,
        // because a parked job was in neither `active` nor `queue` and so the
        // pool read as completely empty.
        assert.equal(peakPrompts, 2, "at most `concurrency` prompts may be open at once");

        held.release({ action: "write" });
        for (let i = 0; i < 40; i++) await settle();

        assert.equal(spawned, 8, "every job still runs");
        assert.ok(peakChildren <= 2, `at most 2 ffmpeg processes at once, saw ${peakChildren}`);
    } finally {
        cleanup();
    }
});

test("runner: Cancel All while a prompt is open does not spawn ffmpeg", async () => {
    const { jobs, cleanup } = collidingJobs(1);
    try {
        const held = heldPromise();
        let spawned = 0;
        const statuses = [];

        const runner = new JobRunner({
            ffmpegPath: "ffmpeg",
            concurrency: 2,
            spawn: () => { spawned++; return fakeChild(); },
            conflictResolver: () => held.promise,
        });
        runner.on("status", ({ status }) => statuses.push(status));

        runner.enqueueAll(jobs);
        runner.start();
        await settle();

        runner.cancelAll();
        // The user was looking at the dialog when Cancel All was pressed, and
        // still answers it. The answer must not resurrect the job: _run used to
        // read _cancelledAll only on entry, so it spawned anyway and only
        // noticed it had been cancelled once ffmpeg had finished.
        held.release({ action: "write" });
        for (let i = 0; i < 10; i++) await settle();

        assert.equal(spawned, 0, "nothing may start after Cancel All");
        assert.ok(statuses.includes(STATUS.CANCELLED));
        assert.ok(!statuses.includes(STATUS.RUNNING));
    } finally {
        cleanup();
    }
});

test("runner: a job skipped at the prompt frees its slot", async () => {
    // Holding a pool slot across the prompt means every exit after the await
    // has to release it. Miss one and the queue stalls forever with jobs still
    // in it — the regression the reservation introduces if it is done by half.
    const { jobs, cleanup } = collidingJobs(3);
    try {
        let answered = 0;
        let idleCount = 0;
        const statuses = [];

        const runner = new JobRunner({
            ffmpegPath: "ffmpeg",
            concurrency: 1,
            // "write" replaces the colliding file, so this ffmpeg has to write
            // one, or the runner rightly reports a replace that produced nothing.
            spawn: (_cmd, args) => {
                const child = fakeChild();
                fs.writeFileSync(args[args.length - 1], "");
                setImmediate(() => child.emit("close", 0));
                return child;
            },
            conflictResolver: async () => (++answered <= 2 ? { action: "skip" } : { action: "write" }),
        });
        runner.on("idle", () => { idleCount++; });
        runner.on("status", ({ status }) => statuses.push(status));

        runner.enqueueAll(jobs);
        runner.start();
        for (let i = 0; i < 40; i++) await settle();

        assert.equal(runner.pending, 0, "the queue must drain");
        assert.equal(statuses.filter(s => s === STATUS.SKIPPED).length, 2);
        assert.ok(statuses.includes(STATUS.DONE), "the third job still runs");
        assert.equal(idleCount, 1);
    } finally {
        cleanup();
    }
});

test("runner: answering cancel settles the job without spawning", async () => {
    const { jobs, cleanup } = collidingJobs(1);
    try {
        let spawned = 0;
        const statuses = [];

        const runner = new JobRunner({
            ffmpegPath: "ffmpeg",
            concurrency: 1,
            spawn: () => { spawned++; return fakeChild(); },
            conflictResolver: async () => ({ action: "cancel" }),
        });
        runner.on("status", ({ status }) => statuses.push(status));

        runner.enqueueAll(jobs);
        runner.start();
        for (let i = 0; i < 10; i++) await settle();

        assert.equal(spawned, 0);
        assert.deepEqual(statuses, [STATUS.CANCELLED]);
        assert.equal(runner.activeCount, 0);
        assert.equal(runner.reserved.size, 0, "the reservation must be released");
    } finally {
        cleanup();
    }
});

// ---------------------------------------------------------------------------
// Aborting the whole run from inside the prompt
// ---------------------------------------------------------------------------

// QA on alpha.5 pressed the footer's "Cancel All" with the prompt open and
// nothing happened. The cause was not here — the dialog is window-modal, so the
// click never reached the page at all — and the fix moved the abort into the
// dialog. That makes this path, which had no caller before, the one the button
// now depends on, so it is worth driving for real.
test("runner: cancelAll while a job is parked at the prompt settles the whole batch", async () => {
    const { jobs, cleanup } = collidingJobs(6);
    try {
        const held = heldPromise();
        let spawned = 0;
        let idleCount = 0;

        const runner = new JobRunner({
            ffmpegPath: "ffmpeg",
            concurrency: 1,
            spawn: () => {
                spawned++;
                const child = fakeChild();
                setImmediate(() => child.emit("close", 0));
                return child;
            },
            conflictResolver: () => held.promise,
        });
        runner.on("idle", () => { idleCount++; });

        runner.enqueueAll(jobs);
        runner.start();
        await settle();

        assert.equal(spawned, 0, "nothing converts until the first prompt is answered");

        // The order main uses: the runner is told first, and the resolver only
        // then returns, because the parked job cannot be killed from outside.
        runner.cancelAll();
        held.release({ action: "cancel" });
        for (let i = 0; i < 40; i++) await settle();

        assert.equal(spawned, 0, "aborting a run must not start a conversion on the way out");
        assert.deepEqual([...new Set(jobs.map(j => j.status))], [STATUS.CANCELLED],
            "every card ends Cancelled — the parked one and the five behind it");
        assert.equal(idleCount, 1, "the run must end, or the footer never leaves Cancel All");
    } finally {
        cleanup();
    }
});

// ---------------------------------------------------------------------------
// One press of Cancel All, one dialog
// ---------------------------------------------------------------------------

// The fix above moved the abort into the dialog, and a re-QA pass then found it
// still declined only the file it was answered on: every remaining collision
// opened a prompt of its own, so six files wanted six presses of a button
// labelled All. Two things behind that, both about where a batch ends.

test("runner: an abort does not survive the next start, so it cannot live here", () => {
    // Every job:run nudges the pool with start(), and start() clears the abort.
    // That is fine while a batch is one run — but the renderer submits each card
    // separately and main probes each one before enqueueing it, so a batch whose
    // first file is answered before its last file has finished probing empties
    // the pool, ends the run, and starts a new one. main therefore keeps the
    // abort itself, for as long as any job:run of the batch is outstanding.
    const runner = new JobRunner({ ffmpegPath: "ffmpeg" });

    runner.start();
    runner.cancelAll();
    assert.equal(runner._cancelledAll, true);

    runner.start();
    assert.equal(runner._cancelledAll, false,
        "start() forgets the abort, which is why the runner cannot be asked whether the batch was cancelled");
});

test("runner: one Cancel All ends a batch whose files are still arriving", async () => {
    // main's conflict resolver in miniature — prompts serialised so only one
    // dialog is ever open, and an abort held outside the runner for the life of
    // the batch. Transcribed rather than imported because it lives in main.js,
    // which cannot be loaded without Electron; the pool it drives is the real
    // one, and the pool is where the jobs that were never asked about sit.
    const { jobs, cleanup } = collidingJobs(6);
    try {
        let batchAborted = false;
        let chain = Promise.resolve();
        let dialogs = 0;
        let spawned = 0;

        const runner = new JobRunner({
            ffmpegPath: "ffmpeg",
            concurrency: 4,
            spawn: () => {
                spawned++;
                const child = fakeChild();
                setImmediate(() => child.emit("close", 0));
                return child;
            },
            conflictResolver: () => {
                const mine = chain.then(() => {
                    if (batchAborted) return { action: "cancel" };
                    dialogs++;
                    // The user presses Cancel All on the first dialog they see.
                    batchAborted = true;
                    runner.cancelAll();
                    return { action: "cancel" };
                });
                chain = mine.then(() => {}, () => {});
                return mine;
            },
        });

        // Each file reaches the pool as its own job:run, once its probe returns.
        for (const job of jobs) {
            runner.enqueue(job);
            runner.start();
            for (let i = 0; i < 5; i++) await settle();
        }
        for (let i = 0; i < 40; i++) await settle();

        assert.equal(dialogs, 1, "one press of Cancel All, one dialog — not one per file");
        assert.equal(spawned, 0, "an aborted batch converts nothing on its way out");
        assert.deepEqual([...new Set(jobs.map(j => j.status))], [STATUS.CANCELLED],
            "every card ends Cancelled, including the ones that arrived after the abort");
    } finally {
        cleanup();
    }
});

// ---------------------------------------------------------------------------
// Replacing a file that is already there
// ---------------------------------------------------------------------------

/**
 * A runner whose fake ffmpeg either writes `written` to the path it was given
 * (its last argument) and exits 0, or writes a little and fails, as ffmpeg
 * does on its own input ("cannot edit existing files in-place").
 */
function replacingRunner({ fail, written = "new" }) {
    const seen = [];
    const runner = new JobRunner({
        ffmpegPath: "ffmpeg",
        concurrency: 1,
        spawn: (_cmd, args) => {
            const target = args[args.length - 1];
            seen.push(target);
            const child = fakeChild();
            setImmediate(() => {
                if (fail) {
                    // ffmpeg refuses an in-place edit without opening the
                    // output, so only a different target is touched.
                    if (!fs.existsSync(target)) fs.writeFileSync(target, "partial");
                    child.emit("close", 1);
                } else {
                    fs.writeFileSync(target, written);
                    child.emit("close", 0);
                }
            });
            return child;
        },
    });
    return { runner, seen };
}

async function runOne(runner, job) {
    const done = new Promise(resolve => runner.once("idle", resolve));
    runner.enqueue(job);
    runner.start();
    await done;
}

test("runner: a failed Replace onto the input itself leaves the input in place", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dfc-runner-"));
    try {
        const input = path.join(dir, "clip.mp4");
        fs.writeFileSync(input, "original");
        const job = createJob({ inputPath: input, targetExt: "mp4", output: { onConflict: CONFLICT.OVERWRITE } });

        const { runner, seen } = replacingRunner({ fail: true });
        await runOne(runner, job);

        assert.equal(job.status, STATUS.ERROR);
        assert.notEqual(seen[0], input, "ffmpeg is never pointed at its own input");
        assert.equal(fs.readFileSync(input, "utf8"), "original", "the input survives the failure");
        assert.deepEqual(fs.readdirSync(dir), ["clip.mp4"], "no staging file is left behind");
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("runner: a successful Replace onto the input swaps the new file in", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dfc-runner-"));
    try {
        const input = path.join(dir, "clip.mp4");
        fs.writeFileSync(input, "original");
        const job = createJob({ inputPath: input, targetExt: "mp4", output: { onConflict: CONFLICT.OVERWRITE } });

        const { runner } = replacingRunner({ fail: false, written: "converted" });
        await runOne(runner, job);

        assert.equal(job.status, STATUS.DONE);
        assert.equal(job.outputPath, input);
        assert.equal(fs.readFileSync(input, "utf8"), "converted");
        assert.deepEqual(fs.readdirSync(dir), ["clip.mp4"]);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("runner: a failed Replace keeps the file it would have replaced", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dfc-runner-"));
    try {
        const input = path.join(dir, "clip.mov");
        const existing = path.join(dir, "clip.mp4");
        fs.writeFileSync(input, "");
        fs.writeFileSync(existing, "keep me");
        const job = createJob({ inputPath: input, targetExt: "mp4", output: { onConflict: CONFLICT.OVERWRITE } });

        const { runner } = replacingRunner({ fail: true });
        await runOne(runner, job);

        assert.equal(job.status, STATUS.ERROR);
        assert.equal(fs.readFileSync(existing, "utf8"), "keep me");
        assert.deepEqual(fs.readdirSync(dir).sort(), ["clip.mov", "clip.mp4"]);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("runner: an empty output is a failure, and replaces nothing", async () => {
    const { jobs, cleanup } = collidingJobs(1);
    try {
        const target = jobs[0].inputPath.replace(/mov$/, "mp4");
        fs.writeFileSync(target, "the old one");
        jobs[0].output.onConflict = CONFLICT.OVERWRITE;
        const runner = new JobRunner({
            ffmpegPath: "ffmpeg",
            spawn: (_command, args) => {
                const child = fakeChild();
                child.stderr = Object.assign(new EventEmitter(), { setEncoding() {} });
                fs.writeFileSync(args.at(-1), "no streams");
                setImmediate(() => {
                    child.stderr.emit("data", "[out#0/mp4 @ 0] Output file is empty, nothing was encoded(check -ss / -t / -frames parameters if used)\n");
                    child.emit("close", 0);
                });
                return child;
            },
        });
        const idle = new Promise(resolve => runner.on("idle", resolve));
        runner.enqueueAll(jobs);
        runner.start();
        const { results } = await idle;
        assert.deepEqual([results[0].status, results[0].error], [STATUS.ERROR, "Nothing was converted. Try a longer trim."]);
        assert.equal(fs.readFileSync(target, "utf8"), "the old one");
        assert.deepEqual(fs.readdirSync(path.dirname(target)).sort(), ["clip0.mov", "clip0.mp4"]);
    } finally {
        cleanup();
    }
});

test("runner: a conversion ffmpeg can't time says so from the start, and others don't", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dfc-runner-"));
    try {
        for (const [video, expected] of [[{ fps: 27, tickRate: 240 }, [null, null, 100, 100]], [{ fps: 25, tickRate: 25 }, [0, 100, 100]]]) {
            const runner = new JobRunner({
                ffmpegPath: "ffmpeg",
                spawn: (_command, args) => {
                    const child = fakeChild();
                    fs.writeFileSync(args.at(-1), "converted");
                    child.stdout = Object.assign(new EventEmitter(), { setEncoding() {} });
                    setImmediate(() => {
                        // What ffmpeg reports once this encoder hands everything over.
                        child.stdout.emit("data", "out_time_us=0\nprogress=continue\n");
                        child.stdout.emit("data", "out_time_us=0\nprogress=end\n");
                        child.emit("close", 0);
                    });
                    return child;
                },
            });
            const seen = [];
            runner.on("progress", ({ percent }) => seen.push(percent));
            const job = createJob({ inputPath: path.join(dir, "a.mp4"), targetExt: "webp", mode: "transcode" });
            job.inputMeta = { ok: true, duration: 10, hasVideo: true, video };
            const idle = new Promise(resolve => runner.on("idle", resolve));
            runner.enqueueAll([job]);
            runner.start();
            await idle;
            assert.deepEqual(seen, expected);
        }
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});
