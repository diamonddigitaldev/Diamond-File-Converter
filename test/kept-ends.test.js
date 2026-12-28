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
const { evensOut } = require("../src/core/ffmpeg-args");
const { readKeptEnds } = require("../src/core/frames");

/** main.js's own functions for a submitted job, with the runner replaced by a list. */
function submitting() {
    const main = fs.readFileSync(path.join(__dirname, "..", "src", "main.js"), "utf8");
    const code = ["readKeptEndsInTurn", "runSubmittedJob", "runSubmittedJoin"].map((name) => {
        const found = new RegExp(`^(async )?function ${name}\\([\\s\\S]*?^}`, "m").exec(main);
        assert.ok(found, `${name}() is in main.js`);
        return found[0];
    });
    const exported = [];
    const batches = new Batches({ cancelInRunner() {}, ask: async () => ({ choice: "skip", all: false }) });
    const context = vm.createContext({
        ...job, batches, evensOut, readKeptEnds,
        appSettings: () => ({ outputRouting: "alongside", outputDir: null, nameTemplate: "{name}", onConflict: "ask" }),
        probe: { probe: async () => ({ ok: false, error: "not asked for" }) },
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

test("a batch at its own frame rate reads nothing first", async () => {
    const { runSubmittedJob, batches, exported } = submitting();
    await Promise.all(["a", "b"].map(id => batches.run("batch", id, () => runSubmittedJob(card(id)))));
    assert.deepEqual([started.length, exported.length], [0, 2]);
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
