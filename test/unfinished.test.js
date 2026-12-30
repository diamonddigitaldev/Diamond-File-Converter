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
const { scanPaths } = require("../src/core/scan");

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

    // Never let go, it's an error. The old file is still there, and so is the finished one.
    fs.writeFileSync(path.join(h.dir, "clip.mp4"), "old");
    const refused = h.convert("clip.mov"), fresh = h.convert("new.mov");
    h.children[2].succeed();
    h.children[3].succeed();
    await wait(2500);
    assert.deepEqual([refused.status, refused.error], [STATUS.ERROR, "Couldn't replace the existing file. The new one is saved as clip.dfc-partial.mp4."]);
    assert.deepEqual([fresh.status, fresh.error], [STATUS.ERROR, "Couldn't rename the finished file. It's saved as new.dfc-partial.mp4."]);
    assert.deepEqual([h.read("clip.mp4"), h.read("clip.dfc-partial.mp4"), h.read("new.dfc-partial.mp4")], ["old", "all", "all"]);
    assert.deepEqual(files(h.dir), ["clip.dfc-partial.mp4", "clip.mov", "clip.mp4", "new.dfc-partial.mp4", "new.mov", "other.mov"]);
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
    assert.deepEqual([files(h.dir), files(old)], [["clip", "clip.dfc-partial", "clip.mov"], ["frame_000001.png"]]);
    fs.rmSync(path.join(h.dir, "clip.dfc-partial"), { recursive: true });

    // Neither can be renamed for a moment: the old one waits aside, and goes once the new one is in.
    let refusals = 2;
    fs.renameSync = (from, to) => {
        if (path.basename(to) === "clip" && refusals-- > 0) throw Object.assign(new Error("in use"), { code: "EPERM" });
        return renameSync(from, to);
    };
    const done = h.convert("clip.mov", frames);
    h.children[1].succeed();
    assert.deepEqual(files(h.dir), ["clip.dfc-old", "clip.dfc-partial", "clip.mov"]);
    await wait(400);
    assert.equal(done.status, STATUS.DONE);
    assert.deepEqual([files(h.dir), files(old)], [["clip", "clip.mov"], ["frame_%06d.png"]]);

    // Cancelled just then, the old one gets its name back.
    refusals = 2;
    const cancelled = h.convert("clip.mov", frames);
    h.children[2].succeed();
    h.runner.cancel(cancelled.id);
    assert.equal(cancelled.status, STATUS.CANCELLED);
    assert.deepEqual([files(h.dir), files(old)], [["clip", "clip.mov"], ["frame_%06d.png"]]);

    // Quitting waits for it too.
    refusals = 3;
    h.convert("clip.mov", frames);
    h.children[3].succeed();
    assert.deepEqual(files(h.dir), ["clip.dfc-old", "clip.dfc-partial", "clip.mov"]);
    h.runner.cancelAll();
    await wait(600);
    assert.deepEqual([files(h.dir), files(old)], [["clip", "clip.mov"], ["frame_%06d.png"]]);
    h.runner.start();

    // Never let go, cancelling says where the old one is.
    refusals = Infinity;
    const lost = h.convert("clip.mov", frames);
    h.children[4].succeed();
    // Clearing up blocks while something has the new one open, so it's not done on every try.
    const { rmSync } = fs;
    let clearings = 0;
    t.after(() => { fs.rmSync = rmSync; });
    fs.rmSync = (target, ...rest) => { clearings += path.basename(target) === "clip.dfc-partial"; return rmSync(target, ...rest); };
    h.runner.cancel(lost.id);
    await wait(2500);
    fs.rmSync = rmSync;
    assert.equal(clearings, 2);
    assert.deepEqual([lost.status, lost.error, files(h.dir)], [STATUS.ERROR, "Cancelled, but the old folder is now clip.dfc-old.", ["clip.dfc-old", "clip.mov"]]);
    renameSync(path.join(h.dir, "clip.dfc-old"), old);

    // And without cancelling, the error says where both are.
    const stuck = h.convert("clip.mov", frames);
    h.children[5].succeed();
    await wait(2500);
    assert.equal(stuck.error, "Couldn't replace the existing file. The new one is saved as clip.dfc-partial. The old one is clip.dfc-old.");
    assert.deepEqual(files(h.dir), ["clip.dfc-old", "clip.dfc-partial", "clip.mov"]);
});

test("unfinished: a name picked at the end is this job's until it's saved", async (t) => {
    const h = harness(t);
    const { renameSync } = fs;
    t.after(() => { fs.renameSync = renameSync; });
    const first = h.convert("clip.mov");
    fs.writeFileSync(path.join(h.dir, "clip.mp4"), "someone else's");
    let refusals = 1;
    fs.renameSync = (...args) => {
        if (refusals-- > 0) throw Object.assign(new Error("in use"), { code: "EBUSY" });
        return renameSync(...args);
    };
    h.children[0].succeed();
    const second = h.convert("clip.avi", { output: { onConflict: CONFLICT.UNIQUE } });
    await wait(300);
    h.children[1].succeed();
    assert.deepEqual([first, second].map(job => path.basename(job.outputPath)), ["clip (1).mp4", "clip (2).mp4"]);
});

test("unfinished: adding a folder passes over what isn't finished, and what's added by hand is taken", async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dfc-scan-partial-"));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    for (const folder of ["clip.dfc-partial", "clip.dfc-old (1)"]) {
        fs.mkdirSync(path.join(dir, folder));
        fs.writeFileSync(path.join(dir, folder, "frame_000001.png"), "");
    }
    for (const file of ["clip.mov", "clip.dfc-partial.mp4", "clip.dfc-partial (1).mp4", "about dfc-partial.mp4"]) fs.writeFileSync(path.join(dir, file), "");
    const found = await scanPaths([dir]);
    assert.deepEqual(found.files.map(file => path.basename(file)).sort(), ["about dfc-partial.mp4", "clip.mov"]);
    assert.deepEqual(new Set(found.skipped.map(item => `${path.basename(item.path)} ${item.reason}`)),
        new Set(["clip.dfc-old (1)", "clip.dfc-partial", "clip.dfc-partial (1).mp4", "clip.dfc-partial.mp4"].map(name => `${name} unfinished`)));
    assert.equal((await scanPaths([path.join(dir, "clip.dfc-partial.mp4")])).files.length, 1);
});

test("unfinished: long names and long paths convert, to one file or many", { skip }, async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dfc-long-"));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
    const clip = path.join(dir, "clip.mp4");
    const made = spawnSync(ffmpeg, ["-v", "error", "-f", "lavfi", "-i", "testsrc2=s=64x64:r=5:d=1", "-pix_fmt", "yuv420p", clip]);
    assert.equal(made.status, 0, String(made.stderr));
    // Windows' own limit is 260 for a whole path, and every system's is 255 for a name.
    const upTo = 257 - dir.length - 5;
    for (const [label, name] of [["a path just under 260", "n".repeat(upTo)], ["a name of 255", "n".repeat(251)]]) {
        for (const [spec, count] of [[{ targetExt: "mkv" }, null], [{ targetExt: "png", mode: "frames" }, 5]]) {
            const runner = new JobRunner({ ffmpegPath: ffmpeg });
            const job = createJob({ inputPath: clip, ...spec, output: { nameTemplate: name, onConflict: CONFLICT.OVERWRITE } });
            const idle = new Promise(resolve => runner.on("idle", resolve));
            runner.enqueue(job);
            runner.start();
            await idle;
            assert.equal(job.status, STATUS.DONE, `${label} ${spec.targetExt}: ${job.error}`);
            assert.equal(path.basename(job.outputPath), count ? name : `${name}.mkv`);
            if (count) assert.equal(files(job.outputPath).length, count);
            assert.deepEqual(files(dir).filter(file => file.includes("dfc-partial")), []);
        }
    }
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
