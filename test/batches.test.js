"use strict";

// Runs that overlap: what a cancel or an answer to "File Already Exists"
// reaches when a card's own Convert is under way beside the bar's. Driven
// through the real runner, with an ffmpeg that closes when it's told to.

const test = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("events");
const fs = require("fs");
const os = require("os");
const path = require("path");

const { Batches } = require("../src/core/batches");
const { JobRunner } = require("../src/core/runner");
const { createJob, CONFLICT, STATUS } = require("../src/core/job");

const settle = () => new Promise((resolve) => setTimeout(resolve, 5));

/** The runner and the batches as main.js ties them, over files whose outputs exist (unless onConflict says otherwise). */
function overlapping(t, { concurrency = 4 } = {}) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dfc-batches-"));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const children = new Map();   // the staged or final output's stem -> its ffmpeg
    const asked = [];             // the prompts shown: { name, answer(choice, all) }
    const results = {};

    const batches = new Batches({
        cancelInRunner: (id) => runner.cancel(id),
        ask: (candidate, job) => new Promise((resolve) => {
            asked.push({ job: job.id, name: path.basename(candidate, ".mp4"), answer: (choice, all = false) => resolve({ choice, all }) });
        }),
    });
    const runner = new JobRunner({
        concurrency,
        conflictResolver: (job, candidate) => batches.resolveConflict(job, candidate),
        spawn: (_ffmpeg, args) => {
            const child = new EventEmitter();
            child.stdout = child.stderr = { setEncoding() {}, on() {} };
            child.kill = (signal) => { child.killed = signal ?? "SIGTERM"; };
            children.set(path.basename(args[args.indexOf("-i") + 1], ".mov"), child);
            return child;
        },
    });

    /** Submit one file in a batch. `probing` holds it, as main does while it reads the file's details. */
    function submit(name, batch, { onConflict = CONFLICT.ASK, probing = null, kind } = {}) {
        const inputPath = path.join(dir, `${name}.mov`);
        fs.writeFileSync(inputPath, "");
        if (onConflict === CONFLICT.ASK) fs.writeFileSync(path.join(dir, `${name}.mp4`), "");
        const job = createJob({ id: name, inputPath, targetExt: "mp4", output: { onConflict } });
        batches.run(batch, name, async () => {
            await probing;
            if (batches.isCancelled(name)) return { status: STATUS.CANCELLED };
            return new Promise((resolve) => {
                const heard = (payload) => {
                    if (payload.jobId !== name || payload.status === STATUS.RUNNING) return;
                    runner.off("status", heard);
                    resolve(payload);
                };
                runner.on("status", heard);
                runner.enqueue(job);
                runner.start();
            });
        }, kind).then((result) => { results[name] = result.status; });
    }
    return { batches, runner, children, asked, results, submit };
}

test("batches: an answer for all the files of one run isn't given to a card started beside it", async (t) => {
    const h = overlapping(t);
    h.submit("a", "bar");
    h.submit("b", "bar");
    await settle();
    h.asked[0].answer("overwrite", true);
    await settle();
    assert.deepEqual(h.asked.map((p) => p.name), ["a"], "b takes a's answer");
    assert.equal(h.asked[0].job, "a", "the prompt is told which job it's for");
    assert.ok(h.children.has("b"));

    h.submit("card", "its own");
    await settle();
    assert.deepEqual(h.asked.map((p) => p.name), ["a", "card"], "the card's file would have been overwritten without a word");
});

test("batches: Cancel All on one run's prompt ends that run, and no other", async (t) => {
    const h = overlapping(t);
    h.submit("card", "its own", { onConflict: CONFLICT.OVERWRITE });
    await settle();
    h.submit("a", "bar");
    h.submit("b", "bar");
    await settle();
    h.asked[0].answer("cancelAll");
    await settle();
    assert.deepEqual(h.results, { a: STATUS.CANCELLED, b: STATUS.CANCELLED });
    assert.equal(h.asked.length, 1, "no prompt for a file of a run that's over");
    assert.equal(h.children.get("card").killed, undefined, "the card's own conversion carries on");
});

test("batches: one job is cancelled wherever it has got to, and the others carry on", async (t) => {
    const h = overlapping(t, { concurrency: 1 });
    let probed;
    h.submit("running", "bar", { onConflict: CONFLICT.OVERWRITE });
    await settle();
    h.submit("queued", "bar", { onConflict: CONFLICT.OVERWRITE });
    h.submit("probing", "bar", { onConflict: CONFLICT.OVERWRITE, probing: new Promise((resolve) => { probed = resolve; }) });
    await settle();

    assert.equal(h.batches.cancelJob("queued"), true);
    assert.equal(h.batches.cancelJob("probing"), true);
    probed();
    await settle();
    assert.deepEqual(h.results, { queued: STATUS.CANCELLED, probing: STATUS.CANCELLED });
    assert.deepEqual([...h.children.keys()], ["running"], "neither was ever started");
    assert.equal(h.children.get("running").killed, undefined);

    h.batches.cancelJob("running");
    // Asked politely on Linux, ffmpeg spent seconds finishing a file that's then deleted.
    assert.equal(h.children.get("running").killed, "SIGKILL");
    h.children.get("running").emit("close", null);
    await settle();
    assert.equal(h.results.running, STATUS.CANCELLED);
    assert.equal(h.batches.cancelJob("running"), false, "it's over");
});

test("batches: a file started while the last cancelled one is closing isn't cancelled with it", async (t) => {
    const h = overlapping(t);
    h.submit("a", "bar", { onConflict: CONFLICT.OVERWRITE });
    h.submit("b", "bar", { onConflict: CONFLICT.OVERWRITE });
    await settle();
    h.batches.cancelConversions();
    h.submit("next", "its own", { onConflict: CONFLICT.OVERWRITE });
    await settle();
    for (const name of ["a", "b"]) h.children.get(name).emit("close", null);
    await settle();
    assert.deepEqual(h.results, { a: STATUS.CANCELLED, b: STATUS.CANCELLED });
    assert.ok(h.children.has("next"), "the runner's own cancelAll() cancels all it's given until it goes idle");
});

test("batches: cancelled while its prompt is open, a file isn't written whatever the answer", async (t) => {
    const h = overlapping(t);
    h.submit("a", "bar");
    await settle();
    h.batches.cancelConversions();
    h.asked[0].answer("overwrite");
    await settle();
    assert.equal(h.results.a, STATUS.CANCELLED);
    assert.equal(h.children.size, 0);
});

test("batches: Convert's Cancel stops every conversion and leaves the join, and Join's stops only the join", async (t) => {
    const h = overlapping(t);
    const overwrite = { onConflict: CONFLICT.OVERWRITE };
    h.submit("bar", "bar", overwrite);
    h.submit("card", "its own", overwrite);
    h.submit("join", "join", { ...overwrite, kind: "join" });
    await settle();
    h.batches.cancelConversions();
    assert.deepEqual(["bar", "card", "join"].map((name) => h.children.get(name).killed), ["SIGKILL", "SIGKILL", undefined]);

    h.submit("later", "later", overwrite);
    await settle();
    h.batches.cancelJob("join");
    assert.equal(h.children.get("join").killed, "SIGKILL");
    assert.equal(h.children.get("later").killed, undefined);
});

test("batches: quitting stops the conversions and the join", async (t) => {
    const h = overlapping(t);
    h.submit("card", "its own", { onConflict: CONFLICT.OVERWRITE });
    h.submit("join", "join", { onConflict: CONFLICT.OVERWRITE, kind: "join" });
    await settle();
    h.runner.cancelAll();
    assert.deepEqual(["card", "join"].map((name) => h.children.get(name).killed), ["SIGKILL", "SIGKILL"]);
});
