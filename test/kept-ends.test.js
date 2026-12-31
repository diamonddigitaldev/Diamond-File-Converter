"use strict";

// When the frames a trim keeps are read, and when they aren't: main.js and
// frames.js as they are, with a stand-in for FFmpeg that says what ran together.
// The frames themselves are in test/frames.test.js.

const test = require("node:test");
const assert = require("node:assert/strict");
const childProcess = require("child_process");
const { EventEmitter } = require("events");
const fs = require("fs");
const path = require("path");
const vm = require("vm");

const started = [];       // the file each FFmpeg was started on, in order
const running = new Map();
let mostFiles = 0;
let onStart = () => {};

// Before frames.js, which takes spawn as it loads.
childProcess.spawn = (_command, args) => {
    const child = new EventEmitter();
    Object.assign(child, { stdout: new EventEmitter(), stderr: new EventEmitter(), kill() {} });
    const file = args[args.indexOf("-i") + 1];
    started.push(file);
    running.set(child, file);
    mostFiles = Math.max(mostFiles, new Set(running.values()).size);
    onStart(file);
    setTimeout(() => { running.delete(child); child.emit("close", 1); }, 5);
    return child;
};

const job = require("../src/core/job");
const { Batches } = require("../src/core/batches");
const { readsFrames } = require("../src/core/ffmpeg-args");
const { readKeptEnds } = require("../src/core/frames");

/** main.js's own functions for a submitted job, with the runner replaced by a list. */
function submitting(read = readKeptEnds, probe = async () => ({ ok: false, error: "not asked for" }), clipProblem = () => null) {
    const main = fs.readFileSync(path.join(__dirname, "..", "src", "main.js"), "utf8");
    const code = ["readKeptEndsInTurn", "noPicture", "runSubmittedJob", "runSubmittedJoin"].map((name) => {
        const found = new RegExp(`^(async )?function ${name}\\([\\s\\S]*?^}`, "m").exec(main);
        assert.ok(found, `${name}() is in main.js`);
        return found[0];
    });
    const exported = [];
    const batches = new Batches({ cancelInRunner() {}, ask: async () => ({ choice: "skip", all: false }) });
    const context = vm.createContext({
        ...job, path, batches, readsFrames, readKeptEnds: read, clipProblem,
        appSettings: () => ({ outputRouting: "alongside", outputDir: null, nameTemplate: "{name}", onConflict: "ask" }),
        probe: { probe },
        kit: { log: { warn() {}, error() {} } },
        getFfmpegPath: () => "ffmpeg",
        runJobToCompletion: async (one) => { exported.push(one.id); return { jobId: one.id, status: job.STATUS.DONE }; },
    });
    vm.runInContext(`let reading = Promise.resolve();\n${code.join("\n")}\nthis.out = { runSubmittedJob, runSubmittedJoin };`, context);
    started.length = 0;
    mostFiles = 0;
    onStart = () => {};
    return { ...context.out, batches, exported };
}

const INPUT_META = { ok: true, duration: 10, hasVideo: true, video: { fps: 25 } };

const card = (id, video) => ({
    id, inputPath: `${id}.mp4`, targetExt: "mkv", trim: { start: 1, end: 3 }, inputMeta: INPUT_META, ...(video ? { video } : {}),
});

test("a batch at another frame rate has its frames read one file at a time", async () => {
    const { runSubmittedJob, batches, exported } = submitting();
    const ids = Array.from({ length: 8 }, (_, i) => `card-${i}`);
    await Promise.all(ids.map(id => batches.run("batch", id, () => runSubmittedJob(card(id, { fps: 10 })))));

    assert.equal(new Set(started).size, 8, "every file is read");
    assert.equal(mostFiles, 1, "and never two at once");
    assert.equal(exported.length, 8, "and every card is still converted");
});

/** A batch whose files' details arrive when the test says. */
function arriving(ids) {
    const details = {};
    const h = submitting(undefined, (file) => new Promise((resolve) => { details[file.replace(".mp4", "")] = () => resolve(INPUT_META); }));
    const results = {};
    for (const id of ids) {
        h.batches.run("batch", id, () => h.runSubmittedJob({ id, inputPath: `${id}.mp4`, targetExt: "mkv" })).then((r) => { results[id] = r.status; });
    }
    return { ...h, details, results, settle: () => new Promise(setImmediate) };
}

test("cards are queued in their own order, whichever file's details arrive first", async () => {
    const h = arriving(["a", "b", "c"]);
    assert.deepEqual(Object.keys(h.details), ["a", "b", "c"], "every file is read at once");
    h.details.c();
    h.details.b();
    await h.settle();
    assert.deepEqual(h.exported, []);
    h.details.a();
    await h.settle();
    assert.deepEqual(h.exported, ["a", "b", "c"]);
});

test("frames are read in the cards' order, so the first card doesn't wait for the others'", async () => {
    const details = {};
    const { runSubmittedJob, batches, exported } = submitting(undefined, (file) => new Promise((resolve) => { details[file] = () => resolve(INPUT_META); }));
    const readFirst = [];
    onStart = (file) => { if (!readFirst.some(([f]) => f === file)) readFirst.push([file, exported.length]); };
    const all = Promise.all(["a", "b", "c"].map(id => batches.run("batch", id, () => runSubmittedJob({ ...card(id, { fps: 10 }), inputMeta: undefined }))));
    for (const file of ["c.mp4", "b.mp4", "a.mp4"]) { details[file](); await new Promise(setImmediate); }
    await all;
    assert.deepEqual(readFirst, [["a.mp4", 0], ["b.mp4", 1], ["c.mp4", 2]], "each is converting before the next is read");
    assert.deepEqual(exported, ["a", "b", "c"]);
});

test("a card cancelled or refused doesn't hold up the ones after it, or let them past the ones before", async () => {
    const h = arriving(["a", "b", "c", "d"]);
    h.details.d();
    h.details.c();
    h.batches.cancelJob("b");
    await h.settle();
    assert.deepEqual(h.exported, [], "a is still being read");
    h.batches.cancelJob("c");
    await h.settle();
    assert.equal(h.results.c, job.STATUS.CANCELLED, "a cancelled one doesn't wait its turn");
    h.details.a();
    await h.settle();
    assert.deepEqual(h.exported, ["a", "d"], "b's details never arrived");
});

test("a batch with no trimmed picture to write reads nothing first", async () => {
    const { runSubmittedJob, batches, exported } = submitting();
    const cards = [{ ...card("whole"), trim: { start: null, end: null } }, card("copied", { mode: "copy" }),
        { ...card("sound"), targetExt: "mp3" }, { ...card("song"), inputMeta: { ...INPUT_META, hasVideo: false } }];
    await Promise.all(cards.map(one => batches.run("batch", one.id, () => runSubmittedJob(one))));
    assert.deepEqual([started.length, exported.length], [0, 4]);
});

test("a trim with no picture in it is refused, and nothing is exported", async () => {
    const { runSubmittedJob, runSubmittedJoin, batches, exported } = submitting(async (_ffmpeg, one) => (one.join ? one.join.clips[1].inputPath : one.inputPath));
    const converted = await batches.run("batch", "a", () => runSubmittedJob(card("a")));
    assert.deepEqual([converted.status, converted.error], [job.STATUS.ERROR, "This trim has no picture. Extend it."]);

    const clip = { inputPath: "one.mp4", trim: { start: 1, end: 3 }, duration: 10, hasVideo: true, hasAudio: false, width: 128, height: 32, fps: 25 };
    const spec = { id: "join", clips: [clip, { ...clip, inputPath: "two.mp4" }], strategy: "filter", targetExt: "mp4", output: { dir: "out", name: "joined" } };
    const joined = await batches.run("join", "join", () => runSubmittedJoin(spec), "join");
    assert.deepEqual([joined.status, joined.error], [job.STATUS.ERROR, "The trim of two.mp4 has no picture. Extend it."]);
    assert.deepEqual(exported, []);
});

test("a clip that changes while its frames are read is called changed, not a trim with no picture", async () => {
    let changed = false;
    const { runSubmittedJoin, batches, exported } = submitting(async (_ffmpeg, one) => {
        changed = true;
        return one.join.clips[1].inputPath;
    }, undefined, () => (changed ? "two.mp4 has changed. Remove it and add it again." : null));
    const clip = { inputPath: "one.mp4", trim: { start: 1, end: 3 }, duration: 10, hasVideo: true, hasAudio: false, width: 128, height: 32, fps: 25 };
    const spec = { id: "join", clips: [clip, { ...clip, inputPath: "two.mp4" }], strategy: "filter", targetExt: "mp4", output: { dir: "out", name: "joined" } };
    const joined = await batches.run("join", "join", () => runSubmittedJoin(spec), "join");
    assert.deepEqual([joined.status, joined.error, exported.length], [job.STATUS.ERROR, "two.mp4 has changed. Remove it and add it again.", 0]);
});

test("a cancelled card isn't read, and doesn't hold up the next batch", async () => {
    const { runSubmittedJob, batches, exported } = submitting();
    onStart = () => { onStart = () => {}; batches.cancelJob("b"); };
    const results = await Promise.all(["a", "b", "c"].map(id => batches.run("batch", id, () => runSubmittedJob(card(id, { fps: 10 })))));
    assert.deepEqual([...new Set(started)], ["a.mp4", "c.mp4"]);
    assert.equal(results[1].status, job.STATUS.CANCELLED);
    assert.deepEqual(exported, ["a", "c"]);
});

test("a join cancelled while its frames are read stops after the clip being read, and exports nothing", async () => {
    const { runSubmittedJoin, batches, exported } = submitting();
    onStart = (file) => { if (file === "2.mp4") batches.cancelJob("join"); };
    const clips = [1, 2, 3, 4].map(n => ({
        inputPath: `${n}.mp4`, trim: { start: 1, end: 3 }, duration: 10, hasVideo: true, hasAudio: false, width: 128, height: 32, fps: 25,
    }));
    const spec = { id: "join", clips, strategy: "filter", targetExt: "mp4", output: { dir: "out", name: "joined" } };
    const result = await batches.run("join", "join", () => runSubmittedJoin(spec), "join");

    assert.deepEqual([...new Set(started)], ["1.mp4", "2.mp4"]);
    assert.equal(result.status, job.STATUS.CANCELLED);
    assert.deepEqual(exported, [], "the runner, which makes the part file, never gets it");
});
