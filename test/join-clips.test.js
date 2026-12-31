"use strict";

// A join never says it worked with a clip, or part of one, left out. FFmpeg
// itself does: it ends as a success. main.js's own join, with the real runner
// and the bundled FFmpeg, on clips damaged after they were added.

const test = require("node:test");
const assert = require("node:assert/strict");
const { execFileSync } = require("child_process");
const fs = require("fs");
const os = require("os");
const path = require("path");
const vm = require("vm");

const ffmpeg = require("ffmpeg-static");
const probe = require("../src/core/probe");
const { JobRunner } = require("../src/core/runner");
const { stampOf, clipProblem } = require("../src/core/clips");
const job = require("../src/core/job");

probe.setFfprobePath(require("ffprobe-static").path);

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dfc-join-clips-"));
test.after(() => fs.rmSync(dir, { recursive: true, force: true }));

const VIDEO = (n) => ["-f", "lavfi", "-i", `testsrc2=s=160x90:r=25:d=1,hue=h=${n * 90}`, "-f", "lavfi", "-i", `sine=f=${300 * (n + 1)}:d=1`,
    "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-c:a", "aac"];
const KINDS = {
    "mp4": VIDEO,
    "fast.mp4": (n) => [...VIDEO(n), "-movflags", "+faststart"],
    "mkv": VIDEO,
    "mp3": (n) => ["-f", "lavfi", "-i", `sine=f=${300 * (n + 1)}:d=1`],
    "flac": (n) => ["-f", "lavfi", "-i", `anoisesrc=d=1:seed=${n}`],
};

const wipe = (file) => {
    const size = fs.statSync(file).size, handle = fs.openSync(file, "r+");
    fs.writeSync(handle, Buffer.alloc(Math.floor(size * 0.3)), 0, Math.floor(size * 0.3), Math.floor(size * 0.4));
    fs.closeSync(handle);
};
const shorten = (part) => (file) => fs.truncateSync(file, Math.floor(fs.statSync(file).size * part));
const DAMAGE = {
    "overwritten": (file) => fs.writeFileSync(file, "no longer a clip ".repeat(200)),
    "wiped in the middle": wipe,
    "cut in half": shorten(0.5),
    "cut just short": shorten(0.98),
    "emptied": (file) => fs.writeFileSync(file, ""),
    "deleted": (file) => fs.rmSync(file),
};

const made = new Map();
/** Three clips of a kind in a folder of their own, as the page has them once they're added. */
async function added(kind, count = 3) {
    if (!made.has(kind)) {
        made.set(kind, Array.from({ length: 3 }, (_, n) => {
            const file = path.join(dir, `${n}.${kind}`);
            execFileSync(ffmpeg, ["-v", "error", "-y", ...KINDS[kind](n), file]);
            return file;
        }));
    }
    const folder = fs.mkdtempSync(path.join(dir, "join-"));
    return Promise.all(made.get(kind).slice(0, count).map(async (from) => {
        const inputPath = path.join(folder, path.basename(from));
        fs.copyFileSync(from, inputPath);
        const stamp = await stampOf(inputPath);
        const meta = await probe.probe(inputPath);
        return { inputPath, stamp, duration: meta.duration, hasVideo: meta.hasVideo, hasAudio: meta.hasAudio,
            width: meta.video?.width, height: meta.video?.height, fps: meta.video?.fps, sampleRate: meta.audio?.sampleRate };
    }));
}

/** Join them over an older file. Resolves with the result, and what's in the folder besides the clips. */
async function join(clips, strategy, whileRunning = () => {}) {
    const main = fs.readFileSync(path.join(__dirname, "..", "src", "main.js"), "utf8");
    const found = /^async function runSubmittedJoin\([\s\S]*?^}/m.exec(main);
    const folder = path.dirname(clips[0].inputPath), ext = path.extname(clips[0].inputPath).slice(1);
    const output = path.join(folder, `joined.${ext}`);
    fs.writeFileSync(output, "older");
    const context = vm.createContext({
        ...job, clipProblem,
        appSettings: () => ({ onConflict: "overwrite" }),
        batches: { isCancelled: () => false },
        readKeptEndsInTurn: async () => null,
        kit: { log: { error() {} } },
        getFfmpegPath: () => ffmpeg,
        runJobToCompletion: (one) => new Promise((resolve) => {
            const runner = new JobRunner({ ffmpegPath: ffmpeg, concurrency: 1 });
            runner.on("status", (update) => {
                if (update.status === job.STATUS.RUNNING) whileRunning();
                else resolve(update);
            });
            runner.enqueue(one);
            runner.start();
        }),
    });
    vm.runInContext(`${found[0]}\nthis.run = runSubmittedJoin;`, context);
    const result = await context.run({ id: "join", clips, strategy, targetExt: ext, output: { dir: folder, nameTemplate: "joined" } });
    const names = clips.map(clip => path.basename(clip.inputPath));
    return { status: result.status, error: result.error, output, others: fs.readdirSync(folder).filter(name => !names.includes(name)) };
}

const GONE = "One of the clips can't be read.";
const CHANGED = (clip) => `${path.basename(clip.inputPath)} has changed. Remove it and add it again.`;
const LATER = new Date(Date.now() + 60000);

function assertRefused(result, words, what) {
    assert.deepEqual([result.status, result.error], [job.STATUS.ERROR, words], what);
    assert.deepEqual(result.others, [path.basename(result.output)], `${what}: nothing is left behind`);
    assert.equal(fs.readFileSync(result.output, "utf8"), "older", `${what}: the older file is as it was`);
}

for (const strategy of ["demuxer", "filter"]) {
    const how = strategy === "demuxer" ? "copies" : "re-encodes";

    test(`a join that ${how} fails when a clip was damaged after it was added, wherever it is`, async () => {
        const tries = Object.keys(KINDS).flatMap(kind => Object.keys(DAMAGE).flatMap(damage => [0, 1, 2].map(at => ({ kind, damage, at }))));
        const lane = async () => {
            for (let next = tries.pop(); next; next = tries.pop()) {
                const { kind, damage, at } = next, clips = await added(kind);
                DAMAGE[damage](clips[at].inputPath);
                assertRefused(await join(clips, strategy), damage === "deleted" ? GONE : CHANGED(clips[at]), `${kind}, clip ${at + 1} ${damage}`);
            }
        };
        await Promise.all([lane(), lane(), lane(), lane()]);
    });

    test(`a join that ${how} works when no clip has changed`, async () => {
        for (const kind of Object.keys(KINDS)) {
            const result = await join(await added(kind), strategy);
            assert.deepEqual([result.status, result.error], [job.STATUS.DONE, undefined], kind);
            assert.ok(fs.statSync(result.output).size > 1000, kind);
        }
    });

    test(`a join that ${how} fails when a clip changes or goes while it's running`, async () => {
        const changed = await added("mkv");
        assertRefused(await join(changed, strategy, () => fs.utimesSync(changed[2].inputPath, LATER, LATER)), CHANGED(changed[2]), "changed");
        const gone = await added("mkv");
        gone[1].inputPath = `${gone[1].inputPath}.not-there.mkv`;
        const runner = new JobRunner({ ffmpegPath: ffmpeg, concurrency: 1 });
        const result = await new Promise((resolve) => {
            runner.on("status", (update) => { if (update.status !== job.STATUS.RUNNING) resolve(update); });
            runner.enqueue(job.createJoinJob({ id: "gone", clips: gone, strategy, targetExt: "mkv", output: { dir: path.dirname(gone[0].inputPath), nameTemplate: "gone" } }));
            runner.start();
        });
        assert.deepEqual([result.status, result.error], [job.STATUS.ERROR, GONE], "gone once it was waiting to start");
    });
}

test("any change to a clip's size or time counts, and one with no note of either", async () => {
    const [clip, other] = await added("mp3", 2);
    assert.equal(clipProblem([clip, other, clip]), null, "the same file twice is fine");
    assert.equal(clipProblem([clip, { ...other, stamp: null }]), CHANGED(other));
    assert.equal(clipProblem([clip, { ...other, stamp: { ...other.stamp, size: other.stamp.size + 1 } }]), CHANGED(other));
    fs.utimesSync(other.inputPath, LATER, LATER);
    assert.equal(clipProblem([clip, other]), CHANGED(other));
    other.stamp = await stampOf(other.inputPath);
    assert.equal(clipProblem([clip, other]), null, "and adding it again puts it right");
    assert.equal(await stampOf(path.join(dir, "nothing.mp3")), null);
});

test("a join that copies fails when it stops at a clip that was damaged before it was added", async () => {
    const clips = await added("fast.mp4");
    wipe(clips[1].inputPath);
    clips[1].stamp = await stampOf(clips[1].inputPath);
    assertRefused(await join(clips, "demuxer"), GONE, "the clips after it would be left out");
});

test("the page and main note each clip as it's added, and hand that to the join", () => {
    const read = (name) => fs.readFileSync(path.join(__dirname, "..", "src", name), "utf8");
    assert.match(read("main.js"), /IPC\.PROBE_FILE, async \(_event, filePath\) => \{\s*const stamp = await stampOf\(filePath\);\s*return \{ \.\.\.await probe\.probe\(filePath\), stamp \};/);
    assert.match(read("renderer.js"), /\(\{ stamp: clip\.stamp, \.\.\.clip\.meta \} = await api\.probeFile\(clip\.filePath\)\);/);
    assert.match(read("renderer.js"), /stamp: clip\.stamp,\s*\}\)\),\s*targetExt: \$\("join-format"\)/);
});
