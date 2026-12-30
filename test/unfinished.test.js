"use strict";

// A file that isn't finished never looks as if it is: it's written under a name
// of its own, and goes when the app quits. Finished files, and old ones about to
// be replaced, stay.

const test = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("events");
const { spawn, spawnSync } = require("child_process");
const fs = require("fs");
const os = require("os");
const path = require("path");

const { JobRunner } = require("../src/core/runner");
const { createJob, createJoinJob, CONFLICT, STATUS } = require("../src/core/job");
const { getStagingPath } = require("../src/core/paths");

const ffmpeg = require("ffmpeg-static");
const skip = !ffmpeg || !fs.existsSync(ffmpeg);

const wait = (ms) => new Promise(resolve => setTimeout(resolve, ms));
const files = (dir) => fs.readdirSync(dir).sort();

/** A runner on an ffmpeg that writes part of its file at once, and the rest when told to. */
function harness(t) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dfc-unfinished-"));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const children = [];
    const runner = new JobRunner({
        concurrency: 2,
        spawn: (_command, args) => {
            const target = args.at(-1), child = new EventEmitter();
            child.stdout = child.stderr = { setEncoding() {}, on() {} };
            child.args = args;
            fs.writeFileSync(target, "part");
            child.succeed = () => { fs.writeFileSync(target, "all"); child.emit("close", 0); };
            child.kill = () => { child.killed = true; setTimeout(() => child.emit("close", null), 20); };
            children.push(child);
            return child;
        },
    });
    const convert = (name, options = {}) => {
        const inputPath = path.join(dir, name);
        fs.writeFileSync(inputPath, "source");
        const job = createJob({ inputPath, targetExt: "mp4", output: { onConflict: CONFLICT.OVERWRITE }, ...options });
        runner.enqueue(job);
        runner.start();
        return job;
    };
    const read = (name) => fs.readFileSync(path.join(dir, name), "utf8");
    return { dir, runner, children, convert, read };
}

test("unfinished: a new file has its own name only once it's whole", async (t) => {
    const h = harness(t);
    const job = h.convert("clip.mov");
    assert.deepEqual(files(h.dir), ["clip.dfc-partial.mp4", "clip.mov"]);
    h.children[0].succeed();
    assert.deepEqual(files(h.dir), ["clip.mov", "clip.mp4"]);
    assert.deepEqual([job.status, job.outputPath, h.read("clip.mp4")], [STATUS.DONE, path.join(h.dir, "clip.mp4"), "all"]);
});

test("unfinished: a file that takes the name meanwhile isn't written over", async (t) => {
    const h = harness(t);
    const job = h.convert("clip.mov");
    fs.writeFileSync(path.join(h.dir, "clip.mp4"), "someone else's");
    h.children[0].succeed();
    assert.deepEqual([h.read("clip.mp4"), h.read("clip (1).mp4")], ["someone else's", "all"]);
    assert.equal(job.outputPath, path.join(h.dir, "clip (1).mp4"));
});

test("unfinished: a finished file something else has open is saved once it's let go", async (t) => {
    const h = harness(t);
    const { renameSync } = fs;
    t.after(() => { fs.renameSync = renameSync; });
    let refusals = 2;
    fs.renameSync = (...args) => {
        if (refusals-- > 0) throw Object.assign(new Error("in use"), { code: "EBUSY" });
        return renameSync(...args);
    };
    const saved = h.convert("clip.mov");
    h.children[0].succeed();
    assert.equal(saved.status, STATUS.RUNNING);
    await wait(500);
    assert.deepEqual([saved.status, h.read("clip.mp4")], [STATUS.DONE, "all"]);

    // Cancelled while it's waiting, it goes.
    refusals = Infinity;
    const cancelled = h.convert("other.mov");
    h.children[1].succeed();
    h.runner.cancel(cancelled.id);
    assert.equal(cancelled.status, STATUS.CANCELLED);

    // Never let go, it's an error, and the old file is still there.
    const refused = h.convert("clip.mov");
    h.children[2].succeed();
    await wait(2500);
    assert.equal(refused.status, STATUS.ERROR);
    assert.equal(h.read("clip.mp4"), "all");
    assert.deepEqual(files(h.dir), ["clip.mov", "clip.mp4", "other.mov"]);
});

test("unfinished: a folder of frames that can't take the old one's place leaves it there", async (t) => {
    const h = harness(t);
    const old = path.join(h.dir, "clip");
    fs.mkdirSync(old);
    fs.writeFileSync(path.join(old, "frame_000001.png"), "old");
    const { renameSync } = fs;
    t.after(() => { fs.renameSync = renameSync; });
    fs.renameSync = (from, to) => {
        if (from.includes("dfc-partial")) throw Object.assign(new Error("no"), { code: "EIO" });
        return renameSync(from, to);
    };
    const frames = { targetExt: "png", mode: "frames" };
    const refused = h.convert("clip.mov", frames);
    h.children[0].succeed();
    assert.equal(refused.status, STATUS.ERROR);
    assert.deepEqual([files(h.dir), files(old)], [["clip", "clip.mov"], ["frame_000001.png"]]);

    fs.renameSync = renameSync;
    const done = h.convert("clip.mov", frames);
    h.children[1].succeed();
    assert.equal(done.status, STATUS.DONE);
    assert.deepEqual([files(h.dir), files(old)], [["clip", "clip.mov"], ["frame_%06d.png"]]);
});

test("unfinished: a name with no room for more is shortened until it's finished", () => {
    for (const long of [`${"a".repeat(250)}.mp4`, `${"\u00e9".repeat(125)}.mp4`]) {
        const name = path.basename(getStagingPath(path.join(os.tmpdir(), long), false, () => false));
        assert.ok(Buffer.byteLength(name) <= 240, `${Buffer.byteLength(name)} bytes`);
        assert.match(name, /\.dfc-partial\.mp4$/);
    }
});

test("quitting: unfinished files go, and finished ones and those being replaced stay", async (t) => {
    const h = harness(t);
    h.convert("done.mov");
    h.children[0].succeed();
    fs.writeFileSync(path.join(h.dir, "old.mp4"), "old");
    const replacing = h.convert("old.mov"), fresh = h.convert("new.mov"), queued = h.convert("queued.mov");

    let gone = false;
    const quitting = h.runner.shutDown().then(() => { gone = true; });
    await null;
    assert.equal(gone, false, "it waits for each ffmpeg");
    await quitting;
    assert.deepEqual([replacing, fresh, queued].map(job => job.status), Array(3).fill(STATUS.CANCELLED));
    assert.deepEqual(files(h.dir), ["done.mov", "done.mp4", "new.mov", "old.mov", "old.mp4", "queued.mov"]);
    assert.deepEqual([h.read("done.mp4"), h.read("old.mp4")], ["all", "old"]);

    const late = h.convert("late.mov");
    assert.equal(late.status, STATUS.CANCELLED, "nothing starts once it's quitting");
    assert.equal(h.children.length, 3);
});

test("quitting: an ffmpeg that won't stop doesn't hold the app, and leaves nothing", async (t) => {
    const h = harness(t);
    const clips = ["one.mov", "two.mov"].map(name => ({ inputPath: path.join(h.dir, name), duration: 1 }));
    const join = createJoinJob({ clips, targetExt: "mp4", strategy: "demuxer", output: { dir: h.dir, nameTemplate: "joined" } });
    h.runner.enqueue(join);
    h.runner.start();
    const [child] = h.children, list = child.args[child.args.indexOf("-i") + 1];
    assert.ok(fs.existsSync(list), "the join's list of files");
    child.kill = () => {};
    const started = performance.now();
    await h.runner.shutDown(100);
    assert.ok(performance.now() - started < 1000);
    assert.deepEqual(files(h.dir), []);
    assert.ok(!fs.existsSync(path.dirname(list)), "nor the folder its list was in");
});

test("quitting: with nothing under way there's nothing to wait for", async () => {
    await new JobRunner().shutDown(60000);
});

for (const [name, spec] of [["a video", { targetExt: "webm" }], ["frames", { targetExt: "png", mode: "frames" }], ["a join", null]]) {
    test(`quitting: ${name} FFmpeg is part-way through is removed`, { skip }, async (t) => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dfc-quit-"));
        t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
        const inputPath = path.join(dir, "clip.mp4");
        const made = spawnSync(ffmpeg, ["-v", "error", "-f", "lavfi", "-i", "testsrc2=s=1280x720:r=30:d=30", "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", inputPath]);
        assert.equal(made.status, 0, String(made.stderr));
        const pids = [];
        const runner = new JobRunner({ ffmpegPath: ffmpeg, spawn: (...args) => { const child = spawn(...args); pids.push(child.pid); return child; } });
        const clip = { inputPath, duration: 30, hasVideo: true, hasAudio: false, width: 1280, height: 720, fps: 30 };
        const job = spec ? createJob({ inputPath, ...spec, output: { nameTemplate: "out" } })
            : createJoinJob({ clips: [clip, clip], targetExt: "webm", strategy: "filter", output: { dir, nameTemplate: "out" } });
        runner.enqueue(job);
        runner.start();
        const partial = () => files(dir).find(file => file.includes("dfc-partial"));
        for (let i = 0; i < 200 && !partial(); i++) await wait(20);
        await wait(300);
        assert.deepEqual([files(dir).length, Boolean(partial())], [2, true], String(files(dir)));

        await runner.shutDown();
        assert.equal(job.status, STATUS.CANCELLED);
        assert.deepEqual(files(dir), ["clip.mp4"]);
        assert.throws(() => process.kill(pids[0], 0), "its ffmpeg has gone");
    });
}
