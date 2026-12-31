"use strict";

// What the trim controls show, against the files the app writes. Each frame of
// a test clip carries its own number, drawn as black and white blocks, so a
// picture and a file can be asked which frame they hold.

const test = require("node:test");
const assert = require("node:assert/strict");
const { spawn } = require("child_process");
const fs = require("fs");
const net = require("net");
const os = require("os");
const path = require("path");

const { framesAt, readKeptEnds, toTicks, splitJpegs } = require("../src/core/frames");
const { buildArgs, buildJoinArgs } = require("../src/core/ffmpeg-args");
const { createJob } = require("../src/core/job");

const ffmpeg = require("ffmpeg-static");
const skip = !ffmpeg || !fs.existsSync(ffmpeg);

const [WIDTH, HEIGHT, COUNT, BITS] = [128, 32, 90, 8];

let dir;
test.before(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), "dfc-frames-")); });
test.after(() => fs.rmSync(dir, { recursive: true, force: true }));

/** Run ffmpeg to its end, or to `ms`, as one that never ends must fail: { status, stdout, stderr }. */
function runToEnd(args, input, ms = 30000) {
    return new Promise((resolve, reject) => {
        const child = spawn(ffmpeg, args, { windowsHide: true, timeout: ms, killSignal: "SIGKILL" });
        const stdout = [], stderr = [];
        child.stdout.on("data", chunk => stdout.push(chunk));
        child.stderr.on("data", chunk => stderr.push(chunk));
        child.stdin.on("error", () => {});   // ffmpeg may stop reading once it has enough
        child.on("error", reject);
        child.on("close", status => resolve({ status, stdout: Buffer.concat(stdout), stderr: Buffer.concat(stderr).toString() }));
        child.stdin.end(input);
    });
}

async function run(args, input) {
    const { status, stdout, stderr } = await runToEnd(["-hide_banner", "-loglevel", "error", "-y", ...args], input);
    assert.equal(status, 0, stderr);
    return stdout;
}

/** Every frame, its number in blocks 16px wide, the lowest bit first. */
function numbered() {
    const raw = Buffer.alloc(WIDTH * HEIGHT * COUNT);
    for (let n = 0; n < COUNT; n++) {
        for (let y = 0; y < HEIGHT; y++) {
            for (let bit = 0; bit < BITS; bit++) {
                if ((n >> bit) & 1) raw.fill(235, ((n * HEIGHT + y) * WIDTH) + bit * 16, ((n * HEIGHT + y) * WIDTH) + bit * 16 + 16);
            }
        }
    }
    return raw;
}

const X264 = ["-c:v", "libx264", "-preset", "ultrafast", "-g", "30", "-crf", "8", "-pix_fmt", "yuv420p"];
const AV1 = { codec: "libaom-av1" };
// From ffmpeg 7, which Linux has, an MP4 can end as its last frame starts, where that
// has no length of its own, and it isn't shown. So the last is given one.
const lasts = (ticks) => ["-bsf:v", `setts=pts=PTS:dts=DTS:duration=${ticks}`];
const CLIPS = {
    "even.mp4":   { rate: "25", fps: 25, codec: [...X264, "-bf", "2"] },
    "ntsc.mp4":   { rate: "30000/1001", fps: 29.97, codec: X264 },
    // Screen recordings and phone clips: gaps of every length, one of them half a second.
    "uneven.mkv": { rate: "25", fps: 20, codec: ["-vf", "settb=1/1000,setpts='(N*0.04+0.03*mod(N*7,5)/5+0.5*floor(N/30))/TB'",
        "-enc_time_base", "1/1000", "-fps_mode", "passthrough", ...X264] },
    // Ten frames in a row, then a wait: closer together than its average rate.
    "bursts.mp4": { rate: "25", fps: 18.94, codec: ["-vf", "settb=1/90000,setpts='(N*0.017+0.4*floor(N/10))/TB'",
        "-enc_time_base", "1/90000", "-fps_mode", "passthrough", ...X264, "-video_track_timescale", "90000", ...lasts(3600)] },
    // Its clock ticks once a frame.
    "coarse.avi": { rate: "25", fps: 25, codec: ["-c:v", "mpeg4", "-q:v", "2", "-g", "30"] },
    // A still screen: frame 30 is held for three seconds.
    "held.mp4":   { rate: "25", fps: 14, codec: ["-vf", "settb=1/90000,setpts='(N*0.04+3*gt(N,30))/TB'",
        "-enc_time_base", "1/90000", "-fps_mode", "passthrough", ...X264, "-video_track_timescale", "90000", ...lasts(3600)] },
    // The same as most recorders write it, which doesn't say how long a frame is held.
    "reordered.mp4": { rate: "25", fps: 14, codec: ["-vf", "settb=1/90000,setpts='(N*0.04+3*gt(N,30))/TB'",
        "-enc_time_base", "1/90000", "-fps_mode", "passthrough", ...X264, "-bf", "2", "-video_track_timescale", "90000", ...lasts(3600)] },
    // 60 a second that averages far fewer, as a recording of a mostly still screen does.
    "quick.mp4": { rate: "60", fps: 20, codec: ["-vf", "settb=1/90000,setpts='(N/60+1*gt(N,40)+1*gt(N,80))/TB'",
        "-enc_time_base", "1/90000", "-fps_mode", "passthrough", ...X264, "-bf", "2", "-video_track_timescale", "90000", ...lasts(1500)] },
    // So unevenly timed that it states the rate of its clock, 90,000, and
    // ffmpeg goes by its average instead. A second's hold every 45 frames.
    "clocked.mp4": { rate: "25", fps: 19.4, tickRate: 90000, codec: ["-vf", "settb=1/90000,setpts='(N/25+floor(N/45)+mod(N*N*37+N*1009,2311)/90000)/TB'",
        "-enc_time_base", "1/90000", "-fps_mode", "passthrough", ...X264, "-bf", "2", "-video_track_timescale", "90000"] },
    // Twelve frames at 240 a second, then a hold, over and over.
    "rushed.mp4": { rate: "25", fps: 13, tickRate: 240, codec: ["-vf", "settb=1/90000,setpts='(N/240+floor(N/12)*0.93)/TB'",
        "-enc_time_base", "1/90000", "-fps_mode", "passthrough", ...X264, "-bf", "2", "-video_track_timescale", "90000"] },
    // Ends on a burst whose last frame is held for two seconds.
    "settles.mp4": { rate: "25", fps: 17, tickRate: 240, codec: ["-vf", "settb=1/90000,setpts='if(lt(N,78),N*0.04,3.12+(N-78)/240)/TB'",
        "-enc_time_base", "1/90000", "-fps_mode", "passthrough", ...X264, "-bf", "0", "-video_track_timescale", "90000",
        "-bsf:v", "setts=pts=PTS:dts=DTS:duration=if(gte(N\\,89)\\,2/TB\\,DURATION)"] },
    // Stiller: a short burst, then a frame every eight seconds or so.
    "sparse.mp4": { rate: "25", fps: 0.6, codec: ["-frames:v", "20", "-vf", "settb=1/90000,setpts='if(lt(N,15),N*0.04,0.6+(N-15)*7.8)/TB'",
        "-enc_time_base", "1/90000", "-fps_mode", "passthrough", ...X264, "-video_track_timescale", "90000"] },
    // An ordinary 60 a second.
    "sixty.mp4": { rate: "60", fps: 60, tickRate: 60, codec: X264 },
    // Says 25 a second, and runs at 30.
    "wrong.mkv": { rate: "25", fps: 25, tickRate: 25, codec: [...X264, "-bf", "0", "-bsf:v", "setts=time_base=1/90000:pts=N*3000:dts=N*3000:duration=3000"] },
    // 30 a second, with every fourth frame 5 ms late, as phones and cameras can be.
    "jitter.mkv": { rate: "30", fps: 30, tickRate: 30, codec: [...X264, "-bf", "0", "-bsf:v", "setts=time_base=1/90000:pts=N*3000+450*eq(mod(N\\,4)\\,3):dts=N*3000+450*eq(mod(N\\,4)\\,3)"] },
    // Says 25, and runs at 27.5.
    "slightly.mkv": { rate: "25", fps: 25, tickRate: 25, codec: [...X264, "-bf", "0", "-bsf:v", "setts=time_base=1/90000:pts=N*36000/11:dts=N*36000/11:duration=3272"] },
    // Says 100, and runs at 120.
    "faster.mkv": { rate: "100", fps: 100, tickRate: 100, codec: [...X264, "-bf", "0", "-bsf:v", "setts=time_base=1/90000:pts=N*750:dts=N*750:duration=750"] },
    // Its picture says 30 inside, and it runs at 60 with half a second's pause after every 50.
    "paused.mp4": { rate: "30", fps: 45, tickRate: 60, codec: [...X264, "-bf", "0", "-video_track_timescale", "90000",
        "-bsf:v", "setts=time_base=1/90000:pts=N*1500+45000*floor(N/50):dts=N*1500+45000*floor(N/50):duration=1500"] },
    // Film, 24 a second, each frame held for two and three sixtieths in turn.
    "pulldown.mp4": { rate: "24", fps: 24.13, tickRate: 60, codec: [...X264, "-bf", "0", "-video_track_timescale", "90000",
        "-bsf:v", "setts=time_base=1/90000:pts=N*3750-750*mod(N\\,2):dts=N*3750-750*mod(N\\,2)"] },
    // Says 60, and runs at 61.5.
    "hair.mkv": { rate: "60", fps: 60, tickRate: 60, codec: [...X264, "-bf", "0", "-bsf:v", "setts=time_base=1/90000:pts=N*60000/41:dts=N*60000/41:duration=1463"] },
    // Two a second, and its clock ticks no faster.
    "slides.avi": { rate: "2", fps: 2, tickRate: 2, codec: ["-c:v", "mpeg4", "-q:v", "2"] },
    // Under two pictures a second, reordered.
    "slow.mp4": { rate: "1.5", fps: 1.5, tickRate: 1.5, codec: [...X264, "-bf", "2"] },
    // The sound starts a second and a half before the picture, and clicks every half second.
    "late.mp4": { rate: "25", fps: 25, tickRate: 25, codec: ["-f", "lavfi", "-i", "aevalsrc='if(lt(mod(t\\,0.5)\\,0.05)\\,sin(2*PI*1000*t)\\,0)':s=48000:d=5",
        "-map", "0:v", "-map", "1:a", "-vf", "setpts=PTS+1.5/TB", ...X264, "-c:a", "aac"], sound: true },
    // Clicks too, over a picture held for three seconds.
    "clicks.mp4": { rate: "25", fps: 14, tickRate: 25, codec: ["-f", "lavfi", "-i", "aevalsrc='if(lt(mod(t\\,0.5)\\,0.05)\\,sin(2*PI*1000*t)\\,0)':s=48000:d=6.6",
        "-map", "0:v", "-map", "1:a", "-vf", "settb=1/90000,setpts='(N*0.04+3*gt(N,30))/TB'", "-enc_time_base:v", "1/90000", "-fps_mode", "passthrough", ...X264,
        "-c:a", "aac", "-video_track_timescale", "90000"], sound: true },
    // Reordered frames in the two formats ffmpeg can't seek the first moments of, with clicks as above.
    ...Object.fromEntries([["start.flv", [...X264, "-c:a", "aac"]], ["start.avi", ["-c:v", "mpeg4", "-q:v", "2", "-g", "30", "-c:a", "libmp3lame"]]].map(([name, codec]) =>
        [name, { rate: "25", fps: 25, tickRate: 25, codec: ["-f", "lavfi", "-i", "aevalsrc='if(lt(mod(t\\,0.5)\\,0.05)\\,sin(2*PI*1000*t)\\,0)':s=48000:d=3.6",
            "-map", "0:v", "-map", "1:a", ...codec, "-bf", "2"], sound: true }])),
    // The sound runs on for four seconds without a picture.
    "tail.mp4":   { rate: "25", fps: 25, codec: ["-f", "lavfi", "-i", "sine=440:d=7.6", "-map", "0:v", "-map", "1:a", ...X264, "-c:a", "aac"], duration: 7.6 },
};

const made = new Map();
function clip(name) {
    if (!made.has(name)) made.set(name, make(name));
    return made.get(name);
}

async function make(name) {
    const { rate, codec, fps, tickRate, duration } = CLIPS[name];
    const file = path.join(dir, name);
    await run(["-f", "rawvideo", "-pix_fmt", "gray", "-s", `${WIDTH}x${HEIGHT}`, "-r", rate, "-i", "-", ...codec, file], numbered());
    return { inputPath: file, fps, tickRate, duration: duration ?? await lengthOf(file) };
}

async function lengthOf(file) {
    const { stderr } = await runToEnd(["-hide_banner", "-i", file]);
    const [, h, m, s] = /Duration: (\d+):(\d+):([\d.]+)/.exec(stderr);
    return h * 3600 + m * 60 + Number(s);
}

/** How long a GIF holds each of its frames, in milliseconds, as it's stored. */
function gifHolds(file) {
    return [...fs.readFileSync(file).toString("latin1").matchAll(/\x21\xf9\x04[^](..)[^]\x00\x2c/gs)]
        .map(([, delay]) => (delay.charCodeAt(0) + delay.charCodeAt(1) * 256) * 10);
}

/** How long an animated WebP holds each of its frames, in milliseconds. ffmpeg can write one but not read it. */
function webpHolds(file) {
    const data = fs.readFileSync(file);
    const holds = [];
    for (let at = 12; at + 8 <= data.length; at += 8 + data.readUInt32LE(at + 4) + data.readUInt32LE(at + 4) % 2) {
        if (data.toString("latin1", at, at + 4) === "ANMF") holds.push(data.readUIntLE(at + 8 + 12, 3));
    }
    return holds;
}

/** The numbers of the frames in a file, a picture, or a folder of them. */
async function numbersIn(source, input) {
    const raw = await run([...(input ? ["-f", "mjpeg"] : []), "-i", source, "-map", "0:v:0", "-fps_mode", "passthrough",
        "-vf", `scale=${WIDTH}:${HEIGHT},format=gray`, "-f", "rawvideo", "-"], input);
    const numbers = [];
    for (let at = 0; at < raw.length; at += WIDTH * HEIGHT) {
        let n = 0;
        for (let bit = 0; bit < BITS; bit++) if (raw[at + 16 * WIDTH + bit * 16 + 8] > 128) n |= 1 << bit;
        numbers.push(n);
    }
    return numbers;
}
const numberOf = async (frame) => (await numbersIn("-", frame.jpeg))[0];

let exports_ = 0;
async function exported(source, trim, { targetExt = "mkv", mode, video, out = path.join(dir, `out-${exports_++}`) } = {}) {
    const outputPath = mode === "frames" ? out : `${out}.${targetExt}`;
    if (mode === "frames") fs.mkdirSync(out);
    const job = createJob({ inputPath: source.inputPath, targetExt, trim, ...(mode ? { mode } : {}), ...(video ? { video } : {}) });
    job.inputMeta = { duration: source.duration, video: { fps: source.fps, tickRate: source.tickRate } };
    await readKeptEnds(ffmpeg, job);
    const result = await runToEnd(buildArgs(job, { outputPath, progress: false }));
    assert.equal(result.status, 0, result.stderr.slice(-400));
    return numbersIn(mode === "frames" ? path.join(out, `frame_%06d.${targetExt}`) : outputPath);
}

const shown = (source, which, trim, around = 0) => framesAt(ffmpeg, { ...source, which, ...trim, around });

// Cuts on a frame's own time, and cuts that fall between two.
const TRIMS = [
    { start: 0.4, end: 1.2 },
    { start: 0.415, end: 1.337 },
    { start: 1.021, end: 1.688 },
    { start: null, end: 0.733 },
    { start: 2.017, end: null },
    { start: 0.055, end: 0.915 },
];

// Each waits on ffmpeg, so a few at a time.
test.describe("frames", { concurrency: 4 }, () => {

// Not the two whose pictures hold for most of each second: some of these trims would fall inside a hold.
for (const name of Object.keys(CLIPS).filter(n => !["sparse.mp4", "rushed.mp4", "sixty.mp4", "slides.avi", "slow.mp4", "late.mp4", "clicks.mp4", "jitter.mkv", "slightly.mkv", "faster.mkv", "paused.mp4", "hair.mkv", "pulldown.mp4"].includes(n))) {
    test(`${name}, the frames shown are the first and last in the file`, { skip }, async () => {
        const source = await clip(name);
        for (const [i, trim] of TRIMS.entries()) {
            for (const around of [0, 7]) {
                const first = await shown(source, "start", trim, around);
                const last = await shown(source, "end", trim, around);
                const file = await exported(source, trim, [{}, { targetExt: "mp4" }, { targetExt: "png", mode: "frames" }][(i + (around ? 1 : 0)) % 3]);
                const label = `${name} ${trim.start}–${trim.end}, ${around} around`;
                assert.deepEqual([await numberOf(first.frames[first.index]), await numberOf(last.frames[last.index])],
                    [file[0], file.at(-1)], label);
            }
        }
    });

    test(`${name}, the time given for each neighbour makes it the one kept`, { skip }, async () => {
        const source = await clip(name);
        const trim = { start: 0.415, end: 1.337 };
        const first = await shown(source, "start", trim, 3);
        const last = await shown(source, "end", trim, 3);
        for (const step of [-2, 1, 3]) {
            const start = first.frames[first.index + step];
            const end = last.frames[last.index + step];
            assert.equal((await exported(source, { ...trim, start: start.point }))[0], await numberOf(start), `${name}: start at ${start.point}`);
            assert.equal((await exported(source, { ...trim, end: end.point })).at(-1), await numberOf(end), `${name}: end at ${end.point}`);
        }
        // Neighbours, one apart, in order.
        const numbers = await Promise.all(first.frames.map(numberOf));
        assert.deepEqual(numbers, numbers.map((_, i) => numbers[0] + i));
    });
}

test("the start and the end of a clip are known as such", { skip }, async () => {
    const source = await clip("even.mp4");
    const first = await shown(source, "start", { start: null, end: null }, 4);
    assert.deepEqual([first.opens, first.index, first.frames[0].point], [true, 0, 0]);
    const last = await shown(source, "end", { start: null, end: null }, 4);
    assert.equal(last.closes, true);
    assert.equal(await numberOf(last.frames[last.index]), COUNT - 1);
    assert.equal(last.frames.at(-1).point, null, "to the end of the source, however long its sound is");
});

test("where the sound runs on, the last frame is still the last picture", { skip }, async () => {
    const source = await clip("tail.mp4");
    const last = await shown(source, "end", { start: 1, end: null });
    assert.equal(await numberOf(last.frames[last.index]), COUNT - 1);
    // No picture is kept at all here, which is said rather than shown wrongly.
    const none = await shown(source, "start", { start: 6, end: null });
    assert.equal(none.index, -1);
});

test("a trim between two frames keeps the one that's up", { skip }, async () => {
    const source = await clip("even.mp4"), trim = { start: 1.21, end: 1.23 };
    for (const which of ["start", "end"]) {
        const { frames, index } = await shown(source, which, trim);
        assert.equal(await numberOf(frames[index]), 30, which);
    }
    for (const targetExt of ["mp4", "gif", "avi"]) assert.deepEqual([...new Set(await exported(source, trim, { targetExt }))], [30], targetExt);
});

test("a single frame with no position asked for is shown as the one written", { skip }, async () => {
    const source = await clip("even.mp4");
    const middle = Math.round((source.duration / 2) * 1000) / 1000;
    const found = await shown(source, "start", { start: middle, end: null });
    assert.deepEqual([await numberOf(found.frames[found.index])],
        await exported(source, { start: null, end: null }, { targetExt: "png", mode: "thumbnail" }));
    // And 0:00, when that is what was asked for, is the first.
    assert.deepEqual(await exported(source, { start: 0, end: null }, { targetExt: "png", mode: "thumbnail" }), [0]);
});

for (const name of ["even.mp4", "ntsc.mp4", "uneven.mkv", "bursts.mp4", "coarse.avi", "tail.mp4", "held.mp4", "wrong.mkv"]) {
    test(`${name} trimmed in a join starts and ends on the frames shown`, { skip }, async () => {
        const source = await clip(name);
        for (const trim of [...TRIMS, { start: 0.338, end: 0.815 }, { start: 0.868, end: 2.335 }, { start: null, end: 1.886 }]) {
            const part = { ...source, trim, hasVideo: true, hasAudio: false, width: WIDTH, height: HEIGHT };
            const outputPath = path.join(dir, `join-${exports_++}.mp4`);
            const job = { join: { strategy: "filter", clips: [part, { ...part }], output: { ext: "mp4", video: { crf: 8 } } } };
            await readKeptEnds(ffmpeg, job);
            const args = buildJoinArgs(job.join, { outputPath, progress: false });
            const result = await runToEnd(args);
            assert.equal(result.status, 0, result.stderr.slice(-400));
            const file = await numbersIn(outputPath);
            const first = await shown(source, "start", trim);
            const last = await shown(source, "end", trim);
            assert.deepEqual([file[0], file.at(-1)], [await numberOf(first.frames[first.index]), await numberOf(last.frames[last.index])],
                `${name} ${trim.start}–${trim.end}`);
        }
    });
}

for (const name of ["even.mp4", "uneven.mkv", "bursts.mp4", "coarse.avi"]) {
    test(`${name} at another frame rate still starts and ends on the frames shown`, { skip }, async () => {
        const source = await clip(name);
        for (const [i, trim] of TRIMS.entries()) {
            const first = await shown(source, "start", trim);
            const last = await shown(source, "end", trim);
            const fps = [10, 5, 60][i % 3];
            const file = await exported(source, trim, { ...[{ targetExt: "png", mode: "frames" }, { targetExt: "mp4" }][i % 2], video: { fps } });
            assert.deepEqual([file[0], file.at(-1)], [await numberOf(first.frames[first.index]), await numberOf(last.frames[last.index])],
                `${name} ${trim.start}–${trim.end} at ${fps}`);
        }
    });
}

test("evening out adds no frames to a clip that was even", { skip }, async () => {
    const source = await clip("even.mp4");
    assert.deepEqual(await exported(source, { start: 0.4, end: 1.2 }, { video: { fps: 25 } }), Array.from({ length: 20 }, (_, i) => i + 10));
    assert.equal((await exported(source, { start: 0.4, end: 1.2 }, { video: { fps: 10 } })).length, 8);
});

test("a trimmed clip in a join ends, whatever comes after it", { skip }, async () => {
    const source = await clip("even.mp4");
    const whole = { ...source, trim: { start: null, end: null }, hasVideo: true, hasAudio: false, width: WIDTH, height: HEIGHT };
    const cut = { ...whole, trim: { start: 0.6, end: 2.96 } };
    for (const [label, clips, count] of [["then whole", [cut, whole], 59 + COUNT], ["after whole", [whole, cut], COUNT + 59],
        ["between", [whole, cut, whole], 2 * COUNT + 59], ["then a longer one", [cut, { ...whole, trim: { start: 0.2, end: null } }], 59 + COUNT - 5]]) {
        const outputPath = path.join(dir, `ends-${exports_++}.mp4`);
        const job = { join: { strategy: "filter", clips: clips.map(c => ({ ...c })), output: { ext: "mp4", video: { crf: 8 } } } };
        await readKeptEnds(ffmpeg, job);
        // Killed after ten seconds: the fault this is here for never ended.
        const { status } = await runToEnd(buildJoinArgs(job.join, { outputPath, progress: false }), undefined, 10000);
        assert.equal(status, 0, `${label} never finished`);
        assert.equal((await numbersIn(outputPath)).length, count, label);
    }
});

for (const name of ["held.mp4", "reordered.mp4"]) {
    test(`${name}, silent and still to the cut, keeps its full length in every format`, { skip }, async () => {
        const source = await clip(name);
        for (const targetExt of ["mp4", "mov", "mkv", "webm", "avi", "wmv", "flv", "gif"]) {
            const job = createJob({ inputPath: source.inputPath, targetExt, trim: { start: 1, end: 3.5 } });
            job.inputMeta = { duration: source.duration, video: { fps: source.fps, tickRate: 25 } };
            await readKeptEnds(ffmpeg, job);
            const outputPath = path.join(dir, `still-${exports_++}.${targetExt}`);
            const { status, stderr } = await runToEnd(buildArgs(job, { outputPath, progress: false }));
            assert.equal(status, 0, stderr.slice(-400));
            const length = await lengthOf(outputPath);
            assert.ok(Math.abs(length - 2.5) < 0.2, `${targetExt}: ${length}s, not 2.5s`);
            assert.equal((await numbersIn(outputPath)).at(-1), 30, targetExt);
        }
    });
}

test("only the last frame is given its length up to the cut", { skip }, async () => {
    for (const [name, trim] of [["reordered.mp4", { start: 0.1, end: 0.28 }], ["reordered.mp4", { start: 1, end: 3.5 }], ["quick.mp4", { start: 0.107, end: 2.135 }], ["quick.mp4", { start: 0.107, end: 1.5 }]]) {
        const source = await clip(name);
        for (const targetExt of ["mkv", "webm", "mp4", "gif"]) {
            const job = createJob({ inputPath: source.inputPath, targetExt, trim });
            job.inputMeta = { duration: source.duration, video: { fps: source.fps, tickRate: Number(CLIPS[name].rate) } };
            await readKeptEnds(ffmpeg, job);
            const outputPath = path.join(dir, `last-${exports_++}.${targetExt}`);
            // As they're handed to the file, before it rounds them to its own clock.
            const args = buildArgs(job, { outputPath, progress: false });
            const { status, stdout, stderr } = await runToEnd([...args.slice(0, -1), "-an", "-f", "framecrc", "-"]);
            assert.equal(status, 0, stderr.slice(-400));
            const base = /#tb 0: (\d+)\/(\d+)/.exec(String(stdout));
            const packets = String(stdout).split("\n").filter(l => l.startsWith("0,")).map(l => l.split(",").map(Number))
                .map(([, , at, length]) => [at, at + length].map(n => (n * base[1]) / base[2])).sort((a, b) => a[0] - b[0]);
            const label = `${name} ${trim.start}–${trim.end} to ${targetExt}`;
            const early = packets.slice(0, -1).filter(([, ends], i) => ends > packets[i + 1][0] + 0.002);
            assert.deepEqual(early, [], label);
            const span = trim.end - trim.start;
            assert.ok(Math.abs(packets.at(-1)[1] - span) < 0.045, `${label}: ends at ${packets.at(-1)[1]}, not ${span}`);
        }
    }
});

test("a held ending keeps its length whatever rate the source states", { skip }, async () => {
    const source = await clip("clocked.mp4");
    const short = [];
    for (let i = 0; i < 24; i++) {
        const trim = { start: (1755 - i * 5) / 1000, end: 2.5 };
        const targetExt = i % 2 ? "mkv" : "webm";
        const job = createJob({ inputPath: source.inputPath, targetExt, trim });
        job.inputMeta = { duration: source.duration, video: { fps: source.fps, tickRate: 90000 } };
        await readKeptEnds(ffmpeg, job);
        const outputPath = path.join(dir, `clocked-${exports_++}.${targetExt}`);
        const { status, stderr } = await runToEnd(buildArgs(job, { outputPath, progress: false }));
        assert.equal(status, 0, stderr.slice(-400));
        const length = await lengthOf(outputPath);
        if (length < trim.end - trim.start - 0.1) short.push(`${trim.start} to ${targetExt}: ${length}s`);
    }
    assert.deepEqual(short, []);
});

/** When each frame of a clip comes up, by its number, read from the start with nothing skipped. */
async function timesOf({ inputPath }) {
    const { stderr } = await runToEnd(["-i", inputPath, "-map", "0:v:0", "-vf", "showinfo", "-fps_mode", "passthrough", "-f", "null", "-"]);
    return [...stderr.matchAll(/pts_time:\s*([\d.]+)/g)].map(([, at]) => Number(at));
}

// One test each, so that they run beside each other: every one writes 18 files.
for (const [name, trim] of [
    ["held.mp4", { start: 1.5, end: 4.6 }], ["held.mp4", { start: 3.9, end: null }], ["held.mp4", { start: 1.5, end: 3.5 }],
    ["reordered.mp4", { start: 2.2, end: 5 }],
    ["clocked.mp4", { start: 2, end: 4 }], ["clocked.mp4", { start: 1.9, end: 2.5 }],
    ["rushed.mp4", { start: 0.3, end: 1.5 }],
    ["settles.mp4", { start: 3.6, end: 4.8 }],
]) {
    test(`${name} ${trim.start}–${trim.end}, a trim that starts while a picture is held opens on that picture, for as long as it's still up`, { skip }, async () => {
        const wrong = [];
        const source = await clip(name);
        const times = await timesOf(source);
        const up = times.findLastIndex(at => at <= trim.start);
        const change = (times[up + 1] ?? Infinity) - trim.start;
        const wanted = (trim.end ?? source.duration) - trim.start;
        const { frames, index, held } = await shown(source, "start", trim);
        assert.deepEqual([held, await numberOf(frames[index])], [true, up], `${name} ${trim.start}, shown`);
        for (const [targetExt, video] of [["mp4"], ["mov"], ["mkv"], ["webm"], ["flv"], ["avi"], ["wmv"], ["gif"], ["mkv", { codec: "mpeg4" }], ["mp4", { fps: 30 }], ["gif", { fps: 10 }], ...["mp4", "mkv", "webm"].map(ext => [ext, AV1])]) {
            const out = path.join(dir, `up-${exports_++}`), file = `${out}.${targetExt}`;
            const numbers = await exported(source, trim, { targetExt, video, out });
            const changes = numbers.findIndex(n => n !== up);
            const length = await lengthOf(file);
            const at = changes === -1 ? null : (await timesOf({ inputPath: file }))[changes];
            const label = `${name} ${trim.start}–${trim.end} ${targetExt} ${JSON.stringify(video)}`;
            if (numbers[0] !== up || (change < wanted ? !(Math.abs(at - change) < 0.11) : at !== null) || !(Math.abs(length - wanted) < 0.2)) {
                wrong.push(`${label}: opens on ${numbers[0]}, not ${up}; changes at ${at}, not ${change}; ${length}s, not ${wanted}s`);
            }
        }
        const pictures = await exported(source, trim, { targetExt: "png", mode: "frames" });
        assert.equal(pictures[0], up, `${name} ${trim.start}, images`);
        assert.deepEqual(await exported(source, { start: trim.start, end: null }, { targetExt: "png", mode: "thumbnail" }), [up], `${name} ${trim.start}, one frame`);

        const part = { ...source, trim, hasVideo: true, hasAudio: false, width: WIDTH, height: HEIGHT };
        const job = { join: { strategy: "filter", clips: [part, { ...part }], output: { ext: "mp4", video: { crf: 8 } } } };
        await readKeptEnds(ffmpeg, job);
        const outputPath = path.join(dir, `up-${exports_++}.mp4`);
        const { status, stderr } = await runToEnd(buildJoinArgs(job.join, { outputPath, progress: false }));
        assert.equal(status, 0, stderr.slice(-400));
        const joined = await numbersIn(outputPath);
        if (joined[0] !== up || !(Math.abs(await lengthOf(outputPath) - 2 * wanted) < 0.2)) wrong.push(`${name} ${trim.start} joined: opens on ${joined[0]}, not ${up}; ${await lengthOf(outputPath)}s`);
        assert.deepEqual(wrong, []);
    });
}

/** When each click in a file's sound ends, near enough. */
async function clicksIn(file) {
    const { stderr } = await runToEnd(["-i", file, "-vn", "-af", "silencedetect=n=-20dB:d=0.1", "-f", "null", "-"]);
    return [...stderr.matchAll(/silence_end: ([\d.]+)/g)].map(([, at]) => Number(at));
}

for (const [name, trim, first] of [["late.mp4", { start: 0.3, end: 4 }, 1.5], ["clicks.mp4", { start: 2.3, end: 5 }, 0]]) {
    test(`${name}, a trim keeps its opening sound, in step with the picture, when the picture comes late or is held`, { skip }, async () => {
        const wrong = [];
        const source = await clip(name);
        const inputMeta = { duration: source.duration, hasVideo: true, hasAudio: true, video: { fps: source.fps, tickRate: source.tickRate, start: first } };
        const wanted = [];
        for (let at = Math.ceil(trim.start * 2) / 2; at < trim.end; at += 0.5) wanted.push(at - trim.start);
        const check = async (label, args) => {
            const { status, stderr } = await runToEnd(args);
            assert.equal(status, 0, `${label}: ${stderr.slice(-400)}`);
            const heard = await clicksIn(args.at(-1));
            // Each of them, and none from outside the trim: a copy that wasn't cut has more.
            if (!wanted.every(at => heard.some(one => Math.abs(one - at) < 0.08)) || heard.length > wanted.length + 1) wrong.push(`${label}: ${heard}, not ${wanted}`);
            const most = args.at(-1).includes("joined") ? 2 * (trim.end - trim.start) : trim.end - trim.start;
            const length = await lengthOf(args.at(-1));
            // An AAC file's length is only ever a guess.
            if (!/\.aac$/.test(args.at(-1)) && Math.abs(length - most) > 0.2) wrong.push(`${label}: ${length}s, not ${most}s`);
        };
        const copied = { audio: { mode: "copy" } };
        for (const [targetExt, more] of [["mp4"], ["mkv"], ["webm"], ["avi"], ["flv"], ["mp4", copied], ["mkv", copied], ["mkv", { ...copied, video: { fps: 30 } }], ["mp4", { video: { fps: 30 } }],
            ["mp3"], ["wav"], ["m4a", copied], ["aac", copied],
            ...(name === "late.mp4" ? ["mp4", "mkv"].map(ext => [ext, { video: { mode: "copy" }, ...copied }]) : [])]) {
            const job = createJob({ inputPath: source.inputPath, targetExt, trim, ...more });
            job.inputMeta = inputMeta;
            await readKeptEnds(ffmpeg, job);
            await check(`${name} ${targetExt} ${JSON.stringify(more)}`, buildArgs(job, { outputPath: path.join(dir, `heard-${exports_++}.${targetExt}`), progress: false }));
        }
        const part = { ...source, trim, hasVideo: true, hasAudio: true, sampleRate: 48000, width: WIDTH, height: HEIGHT };
        const job = { join: { strategy: "filter", clips: [part, { ...part }], output: { ext: "mp4", video: {} } } };
        await readKeptEnds(ffmpeg, job);
        for (let at = trim.end - trim.start + wanted[0]; at < 2 * (trim.end - trim.start); at += 0.5) wanted.push(at);
        await check(`${name} joined`, buildJoinArgs(job.join, { outputPath: path.join(dir, `heard-joined-${exports_++}.mp4`), progress: false }));
        assert.deepEqual(wrong, []);
    });
}

for (const name of ["start.flv", "start.avi"]) {
    test(`${name}, a trim from its first moments keeps the right picture and sound`, { skip }, async () => {
        const source = await clip(name);
        const times = await timesOf(source);
        const inputMeta = { duration: source.duration, hasVideo: true, hasAudio: true, video: { fps: 25, tickRate: 25 } };
        const wrong = [];
        for (const start of [0.001, 0.02, 0.05, 0.1, 0.13, 0.19, 0.21]) {
            const trim = { start, end: start + 1.2 };
            // An AVI's clock ticks once a frame, and ffmpeg goes to the nearest.
            const from = name.endsWith(".avi") ? Math.round(start * 25) / 25 : start;
            const first = times.findIndex(at => at > from - 0.0005), final = times.findLastIndex(at => at < from + 1.2 - 0.0005);
            const check = (label, number, wanted = first) => { if (number !== wanted) wrong.push(`${start} ${label}: ${number}, not ${wanted}`); };
            for (const around of [0, 4]) {
                const { frames, index } = await shown(source, "start", trim, around);
                check(`shown, ${around} around`, await numberOf(frames[index]));
            }
            const run_ = async (label, targetExt, more) => {
                const job = createJob({ inputPath: source.inputPath, targetExt, trim, ...more });
                job.inputMeta = inputMeta;
                await readKeptEnds(ffmpeg, job);
                const out = path.join(dir, `first-${exports_++}`), file = `${out}.${targetExt}`;
                if (more?.mode === "frames") fs.mkdirSync(out);
                const { status, stderr } = await runToEnd(buildArgs(job, { outputPath: more?.mode === "frames" ? out : file, progress: false }));
                assert.equal(status, 0, `${label}: ${stderr.slice(-400)}`);
                return more?.mode === "frames" ? path.join(out, `frame_%06d.${targetExt}`) : file;
            };
            const heard = async (label, file, length = 1.2) => {
                const clicks = await clicksIn(file), wanted = [0.5 - start, 1 - start];
                if (!wanted.every(at => clicks.some(one => Math.abs(one - at) < 0.08))) wrong.push(`${start} ${label}: clicks at ${clicks}, not ${wanted}`);
                const lasts = await lengthOf(file);
                if (Math.abs(lasts - length) > 0.12) wrong.push(`${start} ${label}: ${lasts}s, not ${length}s`);
            };
            const copied = { audio: { mode: "copy" } };
            for (const [targetExt, more] of [["mp4"], ["mkv", copied], ["gif"], ["mp4", { video: { fps: 30 } }], ["png", { mode: "frames" }]]) {
                const label = `${targetExt} ${JSON.stringify(more)}`;
                const file = await run_(label, targetExt, more);
                const numbers = await numbersIn(file);
                check(label, numbers[0]);
                check(`${label}, last`, numbers.at(-1), final);
                if (["mp4", "mkv"].includes(targetExt)) await heard(label, file);
            }
            check("single frame", (await numbersIn(await run_("single frame", "png", { mode: "thumbnail" })))[0]);
            for (const [targetExt, more] of [["mp3"], ["mkv", { video: { mode: "drop" }, ...copied }]]) await heard(`${targetExt} alone`, await run_("sound", targetExt, more));
            // Copied, it starts on the keyframe before, which is the first.
            check("copied", (await numbersIn(await run_("copied", name.slice(-3), { video: { mode: "copy" }, ...copied })))[0], 0);

            const part = { ...source, trim, hasVideo: true, hasAudio: true, sampleRate: 48000, width: WIDTH, height: HEIGHT };
            const job = { join: { strategy: "filter", clips: [part, { ...part }], output: { ext: "mp4", video: { crf: 8 } } } };
            await readKeptEnds(ffmpeg, job);
            const joined = path.join(dir, `first-${exports_++}.mp4`);
            const { status, stderr } = await runToEnd(buildJoinArgs(job.join, { outputPath: joined, progress: false }));
            assert.equal(status, 0, stderr.slice(-400));
            const numbers = await numbersIn(joined);
            check("joined", numbers[0]);
            check("joined, second", numbers.find((n, i) => n < numbers[i - 1]));
            await heard("joined", joined, 2.4);
        }
        assert.deepEqual(wrong, []);
    });
}

test("an FLV with sound is written whatever the pictures' timing, whole, trimmed or joined", { skip }, async () => {
    for (const name of ["slow.mp4", "sparse.mp4", "clocked.mp4"]) {
        const source = await clip(name);
        const withSound = path.join(dir, `sound-${name}`);
        await run(["-i", source.inputPath, "-f", "lavfi", "-i", `sine=d=${source.duration}`, "-c:v", "copy", "-c:a", "aac", withSound]);
        const whole = { ...source, inputPath: withSound };
        for (const trim of [{ start: null, end: null }, { start: 1.1, end: source.duration - 1 }]) {
            const out = path.join(dir, `flv-${exports_++}`);
            await exported(whole, trim, { targetExt: "flv", out });
            const wanted = (trim.end ?? source.duration) - (trim.start ?? 0), length = await lengthOf(`${out}.flv`);
            // ffmpeg 7 holds the last picture for one more frame at the average rate.
            assert.ok(length > wanted - 0.8 && length < wanted + 1 / source.fps + 0.2, `${name} ${JSON.stringify(trim)}: ${length}s, not ${wanted}s`);
        }
        const part = { ...whole, trim: { start: null, end: null }, hasVideo: true, hasAudio: true, sampleRate: 48000, width: WIDTH, height: HEIGHT };
        const outputPath = path.join(dir, `flv-${exports_++}.flv`);
        const { status, stderr } = await runToEnd(buildJoinArgs({ strategy: "filter", clips: [part, part], output: { ext: "flv", video: {} } }, { outputPath, progress: false }));
        assert.equal(status, 0, `${name} joined: ${stderr.slice(-400)}`);
    }
});

test("a GIF of a 60 fps video plays at its real speed", { skip }, async () => {
    for (const [name, trim, video] of [["sixty.mp4", { start: null, end: null }], ["sixty.mp4", { start: 0.31, end: 1.2 }], ["sixty.mp4", { start: null, end: null }, { fps: 60 }], ["quick.mp4", { start: null, end: null }]]) {
        const source = { ...(await clip(name)), tickRate: 60 };
        const out = path.join(dir, `fast-${exports_++}`);
        await exported(source, trim, { targetExt: "gif", video, out });
        const holds = gifHolds(`${out}.gif`), wanted = (trim.end ?? source.duration) - (trim.start ?? 0);
        const length = holds.reduce((sum, ms) => sum + ms, 0) / 1000;
        assert.ok(Math.min(...holds) >= 20, `${name}: a frame of ${Math.min(...holds)} ms`);
        assert.ok(Math.abs(length - wanted) < 0.06, `${name}: ${length}s, not ${wanted}s`);
    }
});

test("a trim that starts while a picture is held keeps every frame after it, and says its full length", { skip }, async () => {
    // Two holds of a second, in 60 a second: frames 41 to 80 run from 1.683 to 2.333.
    const source = { ...(await clip("quick.mp4")), tickRate: 60 }, trim = { start: 1.2, end: 2.6 };
    for (const [targetExt, codec] of [["avi"], ["wmv"], ["mp4", "mpeg4"], ["mp4"], ["mkv"], ["flv"]]) {
        const numbers = await exported(source, trim, { targetExt, ...(codec ? { video: { codec } } : {}) });
        assert.deepEqual([...new Set(numbers)], Array.from({ length: 41 }, (_, i) => 40 + i), `${targetExt} ${codec ?? ""}`);
    }
    // Reordered frames, with no sound to give the file its length.
    const slow = await clip("slow.mp4");
    for (const targetExt of ["mp4", "mov", "mkv", "avi"]) {
        const out = path.join(dir, `said-${exports_++}`);
        const numbers = await exported(slow, { start: 2.4, end: 11 }, { targetExt, out });
        assert.deepEqual([...new Set(numbers)], Array.from({ length: 14 }, (_, i) => 3 + i), targetExt);
        const length = await lengthOf(`${out}.${targetExt}`);
        // The last one keeps its ordinary length, two thirds of a second.
        assert.ok(length > 8.5 && length < 9.1, `${targetExt}: ${length}s, not 8.6s`);
    }
});

test("an AVI of a few frames a second starts and ends on the frames shown", { skip }, async () => {
    const source = await clip("slides.avi");
    for (const trim of [{ start: 1.3, end: 2.6 }, { start: 1.3, end: 2.9 }, { start: 2.2, end: 4.4 }, { start: 3.45, end: 6.2 }, { start: 1.1, end: 1.3 },
        // Shorter than half a tick.
        { start: 0.1, end: 0.2 }, { start: 1.05, end: 1.2 }]) {
        const wanted = [];
        for (const which of ["start", "end"]) {
            const { frames, index } = await shown(source, which, trim);
            wanted.push(await numberOf(frames[index]));
        }
        for (const targetExt of ["mp4", "mkv", "avi", "gif"]) {
            const file = await exported(source, trim, { targetExt });
            assert.deepEqual([file[0], file.at(-1)], wanted, `${trim.start}–${trim.end} ${targetExt}`);
        }
    }
});

test("a picture held for most of a minute is found at both ends of a trim inside it", { skip }, async () => {
    const file = path.join(dir, "long-hold.mp4");
    await run(["-f", "rawvideo", "-pix_fmt", "gray", "-s", `${WIDTH}x${HEIGHT}`, "-r", "25", "-i", "-", "-vf", "settb=1/90000,setpts='(N*0.04+50*gt(N,60))/TB'",
        "-enc_time_base", "1/90000", "-fps_mode", "passthrough", ...X264, "-video_track_timescale", "90000", file], numbered());
    const source = { inputPath: file, fps: 1.7, duration: await lengthOf(file) };
    for (const start of [3, 20, 50]) for (const which of ["start", "end"]) for (const around of [0, 5]) {
        const { frames, index } = await shown(source, which, { start, end: start + 0.4 }, around);
        assert.equal(await numberOf(frames[index]), 60, `${which} of ${start}, ${around} around`);
        assert.equal(await numberOf(frames[index + (around ? 1 : 0)]), around ? 61 : 60);
    }
});

test("a trim that starts just before the next picture opens on that one", { skip }, async () => {
    const source = await clip("held.mp4");
    const next = (await timesOf(source))[31];
    for (const [before, number] of [[0.09, 31], [0.12, 30], [0, 31]]) {
        assert.equal((await exported(source, { start: Math.floor((next - before) * 1000) / 1000, end: null }))[0], number, `${before}s before it`);
    }
});

test("a trim that starts while a picture is held opens at once, with sound or without", { skip }, async () => {
    // Bursts of twelve start at 0.98 and 1.96, after a picture held from the last one.
    // The second trim keeps that picture and only the first frame of a burst.
    for (const [name, trim, count, exts] of [
        ["rushed.mp4", { start: 0.3, end: 1.5 }, 13, ["mp4", "mov", "mkv", "webm", "flv"]],
        ["rushed.mp4", { start: 0.3, end: 0.983 }, 2, ["mp4", "mov", "mkv", "webm", "flv"]],
        ["held.mp4", { start: 2, end: 5 }, 20, ["mp4", "mov", "mkv", "webm", "flv"]],
    ]) {
        const source = await clip(name);
        for (const targetExt of exts) {
            const job = createJob({ inputPath: source.inputPath, targetExt, trim });
            job.inputMeta = { duration: source.duration, video: { fps: source.fps, tickRate: source.tickRate } };
            await readKeptEnds(ffmpeg, job);
            const args = buildArgs(job, { outputPath: path.join(dir, `opens-${exports_++}.${targetExt}`), progress: false });
            // With sound, or the file would simply start at its first frame.
            const sound = ["-f", "lavfi", "-t", String(trim.end - trim.start), "-i", "anullsrc=r=48000"];
            args.splice(args.lastIndexOf(source.inputPath) + 1, 0, ...sound);
            const { status, stderr } = await runToEnd(args);
            assert.equal(status, 0, stderr.slice(-400));
            assert.equal((await numbersIn(args.at(-1))).length, count, targetExt);
            // Counted from where the sound starts: an FLV puts both off by the same, and counts that in its length.
            const info = (await runToEnd(["-i", args.at(-1), "-map", "0:v:0", "-fps_mode", "passthrough", "-vf", "showinfo", "-f", "null", "-"])).stderr;
            const at = Number(/pts_time:\s*([\d.]+)/.exec(info)[1]);
            assert.ok(at < 0.05, `${targetExt} opens at ${at}s`);
            // Without sound, which would give the file its length whatever the picture's.
            const silent = path.join(dir, `opens-${exports_++}.${targetExt}`);
            assert.equal((await runToEnd(buildArgs(job, { outputPath: silent, progress: false }))).status, 0);
            const length = await lengthOf(silent);
            if (targetExt !== "flv") assert.ok(Math.abs(length - (trim.end - trim.start)) < 0.1, `${targetExt}: ${length}s`);
        }
    }
});

test("an unevenly timed recording's rate reaches the encoder, whole or trimmed", { skip }, async () => {
    const source = await clip("clocked.mp4");
    // Encoders share their bits out by it. WebM writes down the one its encoder was given.
    for (const trim of [{ start: null, end: null }, { start: 0.5, end: 4 }, { start: 0.5, end: null }]) {
        const job = createJob({ inputPath: source.inputPath, targetExt: "webm", trim });
        job.inputMeta = { duration: source.duration, video: { fps: source.fps, tickRate: source.tickRate } };
        await readKeptEnds(ffmpeg, job);
        const args = buildArgs(job, { outputPath: path.join(dir, `rate-${exports_++}.webm`), progress: false });
        const { status, stderr } = await runToEnd(args);
        assert.equal(status, 0, stderr.slice(-400));
        const fps = Number(/ ([\d.]+) fps/.exec((await runToEnd(["-i", args.at(-1)])).stderr)?.[1]);
        assert.ok(Math.abs(fps - source.fps) < 3, `${JSON.stringify(trim)}: ${fps} fps`);
    }
});

for (const name of ["clocked.mp4", "rushed.mp4"]) {
    test(`${name}, every frame is kept in every video format, whole or trimmed`, { skip }, async () => {
        const source = await clip(name);
        const all = Array.from({ length: COUNT }, (_, i) => i);
        // These two are written at a steady 60, which repeats frames, and can't hold any that come faster.
        const steady = ["wmv", "avi"];
        const once = (numbers, targetExt) => steady.includes(targetExt) ? numbers.filter((n, i) => n !== numbers[i - 1]) : numbers;
        for (const [targetExt, video] of [["mkv"], ["webm"], ["mp4"], ["mov"], ["flv"], ["mkv", AV1], ["webm", AV1], ["mp4", AV1], ...(name === "clocked.mp4" ? steady.map(ext => [ext]) : [])]) {
            const label = `${targetExt} ${video?.codec ?? ""}`;
            assert.deepEqual(once(await exported(source, { start: null, end: null }, { targetExt, video }), targetExt), all, `${label}, whole`);
            const trim = { start: 0.4, end: 1.9 };
            const first = await shown(source, "start", trim), last = await shown(source, "end", trim);
            const from = await numberOf(first.frames[first.index]), to = await numberOf(last.frames[last.index]);
            assert.deepEqual(once(await exported(source, trim, { targetExt, video }), targetExt), all.slice(from, to + 1), `${label}, trimmed`);
        }
    });
}

for (const [name, least] of [["clocked.mp4", 80], ["rushed.mp4", 20]]) {
    test(`${name}, an unevenly timed recording on a steady rate lasts as long as its trim, and opens and ends on the frames shown`, { skip }, async () => {
        const outputs = [["gif"], ["gif", { fps: 10 }], ["mp4", { fps: 30 }], ["mkv", { fps: 30 }], ["mp4", { codec: "mpeg4" }]];
        const source = await clip(name);
        // The last two start while a picture is held. Of clocked.mp4, the very last keeps one frame.
        for (const trim of [{ start: null, end: null }, { start: 0.4, end: 1.9 }, { start: 1.9, end: 4 }, { start: 1.96, end: 2.803 }]) {
            const wanted = (trim.end ?? source.duration) - (trim.start ?? 0);
            const [from, to] = trim.end == null ? [0, COUNT - 1] : await Promise.all(["start", "end"].map(async (which) => {
                const { frames, index } = await shown(source, which, trim);
                return numberOf(frames[index]);
            }));
            for (const [targetExt, video] of outputs) {
                const label = `${name} ${JSON.stringify(trim)} ${targetExt} ${JSON.stringify(video)}`;
                const out = path.join(dir, `steady-${exports_++}`);
                const numbers = await exported(source, trim, { targetExt, video, out });
                const length = await lengthOf(`${out}.${targetExt}`);
                if (targetExt === "gif") {
                    // One held for less is shown for a tenth of a second, and the whole plays too slowly.
                    const holds = gifHolds(`${out}.gif`);
                    assert.equal(holds.length, numbers.length, label);
                    assert.ok(Math.min(...holds) >= 20, `${label}: a frame of ${Math.min(...holds)} ms`);
                }
                assert.ok(Math.abs(length - wanted) < 0.12, `${label}: ${length}s for ${wanted}s`);
                if (trim.end != null) assert.deepEqual([numbers[0], numbers.at(-1)], [from, to], label);
                else if (!video) assert.ok(new Set(numbers).size >= least, `${label}: ${new Set(numbers).size} frames`);
            }
        }
    });
}

test("an animated WebP of an unevenly timed recording plays at its real speed, holds the right pictures and stores none twice", { skip }, async () => {
    const whole = { start: null, end: null };
    for (const [name, trims] of [
        ["clocked.mp4", [whole, { start: 0.4, end: 1.9 }, { start: 1.9, end: 4 }]],
        ["rushed.mp4", [whole, { start: 0.4, end: 2.03 }, { start: 1.9, end: 4 }]],
        ["settles.mp4", [whole, { start: 1, end: 4 }]],
    ]) {
        const source = await clip(name);
        for (const trim of trims) {
            const label = `${name} ${JSON.stringify(trim)}`;
            const job = createJob({ inputPath: source.inputPath, targetExt: "webp", trim, mode: "transcode" });
            job.inputMeta = { duration: source.duration, video: { fps: source.fps, tickRate: source.tickRate } };
            await readKeptEnds(ffmpeg, job);
            const outputPath = path.join(dir, `anim-${exports_++}.webp`);
            const args = buildArgs(job, { outputPath, progress: false });
            const { status, stderr } = await runToEnd(args);
            assert.equal(status, 0, stderr.slice(-400));
            const holds = webpHolds(outputPath);
            const wanted = (trim.end ?? source.duration) - (trim.start ?? 0);
            const length = holds.reduce((sum, ms) => sum + ms, 0) / 1000;
            assert.ok(Math.abs(length - wanted) < 0.1, `${label}: ${length}s for ${wanted}s`);
            assert.ok(Math.min(...holds) >= 20, `${label}: a frame of ${Math.min(...holds)} ms`);

            // The same frames, a fiftieth of a second each, in a file that can be read back.
            const readable = `${outputPath}.mkv`;
            const inputs = args.slice(0, args.indexOf("-c:v"));
            assert.equal((await runToEnd([...inputs, ...X264, "-an", readable])).status, 0);
            const runs = [];
            for (const n of await numbersIn(readable)) {
                if (runs.at(-1)?.n === n) runs.at(-1).ticks++;
                else runs.push({ n, ticks: 1 });
            }
            assert.deepEqual(holds, runs.map(({ ticks }) => ticks * 20), label);
            const last = trim.end == null ? COUNT - 1 : await shown(source, "end", trim).then(({ frames, index }) => numberOf(frames[index]));
            // Whole, rushed.mp4 stops in the middle of a burst, and its last few frames share a tick.
            if (name !== "rushed.mp4" || trim.end != null) assert.equal(runs.at(-1).n, last, label);
            // After a burst it's the burst's last frame that stays up.
            if (name === "rushed.mp4") {
                for (const { n, ticks } of runs.slice(1, -1)) if (ticks > 25) assert.equal(n % 12, 11, `${label}: ${n} is held`);
            }
        }
    }
});

test("a trim of a file that runs faster than it states keeps every frame, to the last one shown", { skip }, async () => {
    const source = await clip("wrong.mkv");
    const { stderr } = await runToEnd(["-i", source.inputPath]);
    assert.match(stderr, /25 fps, 25 tbr/, "it does state 25");
    const wrong = [];
    for (const trim of [{ start: 0.4, end: 1.6 }, { start: null, end: 1.61 }, { start: 1.3, end: null }]) {
        const [from, to] = await Promise.all(["start", "end"].map(async (which) => {
            const { frames, index } = await shown(source, which, trim);
            return numberOf(frames[index]);
        }));
        for (const [targetExt, video] of [["mp4"], ["mkv"], ["mov"], ["webm"], ["flv"], ["gif"], ["avi"], ["wmv"], ["mp4", { codec: "mpeg4" }]]) {
            const numbers = await exported(source, trim, { targetExt, video });
            const once = numbers.filter((n, i) => n !== numbers[i - 1]);
            if (once[0] !== from || once.at(-1) !== to || once.length !== to - from + 1) wrong.push(`${trim.start}–${trim.end} ${targetExt} ${video?.codec ?? ""}: ${once.length} frames, ${once[0]} to ${once.at(-1)}, not ${from} to ${to}`);
        }
    }
    assert.deepEqual(wrong, []);
    // One that states its rate rightly is left at it, however its frames jitter.
    for (const name of ["even.mp4", "ntsc.mp4", "sixty.mp4", "jitter.mkv", "pulldown.mp4"]) {
        const right = await clip(name);
        for (const end of [1.1, 1.13, 1.17, 1.2, 1.24, right.duration - 0.02, right.duration - 0.05, right.duration - 0.09, null]) {
            const job = createJob({ inputPath: right.inputPath, targetExt: "mp4", trim: { start: 0.4, end } });
            job.inputMeta = { duration: right.duration, video: { fps: right.fps, tickRate: right.tickRate ?? right.fps } };
            await readKeptEnds(ffmpeg, job);
            assert.equal(job.trim.kept.quick, undefined, `${name} to ${end}`);
        }
    }
    // Nor does it take much, wherever the trim ends.
    const slightly = await clip("slightly.mkv");
    for (const end of [1.2, slightly.duration - 0.02, null]) {
        const job = createJob({ inputPath: slightly.inputPath, targetExt: "mp4", trim: { start: 0.4, end } });
        job.inputMeta = { duration: slightly.duration, video: { fps: 25, tickRate: 25 } };
        await readKeptEnds(ffmpeg, job);
        assert.equal(job.trim.kept.quick, 28, `slightly.mkv to ${end}`);
    }
    // A burst at the trim's end isn't the pace of the rest: only a source that states over 60 goes past it.
    for (const [tickRate, rate] of [[30, "60"], [100, "167"]]) {
        const job = createJob({ inputPath: "a.mkv", targetExt: "avi", trim: { start: 0.4, end: 1.2 } });
        job.inputMeta = { duration: 2, video: { fps: tickRate, tickRate } };
        job.trim.kept = { first: 0, last: 0.8, until: 0.82, quick: 167 };
        assert.match(buildArgs(job, { outputPath: "a.avi" }).join(" "), new RegExp(`fps=${rate}\\b`), `states ${tickRate}`);
    }
    // At a steady rate, one that's over 60 keeps as many as it can.
    const faster = await clip("faster.mkv");
    for (const targetExt of ["avi", "wmv", "mkv"]) {
        const kept = new Set(await exported(faster, { start: 0.1, end: 0.6 }, { targetExt }));
        assert.ok(kept.size >= 57, `${targetExt}: ${kept.size} of 60 frames`);
    }
});

test("a whole file that runs faster than it states keeps every frame", { skip }, async () => {
    const all = Array.from({ length: COUNT }, (_, i) => i);
    const wrong = [];
    for (const name of ["wrong.mkv", "slightly.mkv", "paused.mp4", "hair.mkv"]) {
        const source = await clip(name);
        if (name === "paused.mp4") assert.match((await runToEnd(["-i", source.inputPath, "-vf", "showinfo", "-frames:v", "1", "-f", "null", "-"])).stderr,
            /60 tbr[^]*frame_rate: 30\/1/, "it states 60, and ffmpeg takes it for 30");
        // An AVI and a WMV are put on 60 a second, which repeats frames.
        for (const [targetExt, video] of [["mp4"], ["mov"], ["mkv"], ["webm"], ["flv"], ["gif"], ["avi"], ["wmv"], ["mp4", { codec: "mpeg4" }]]) {
            // A GIF goes no faster than 50, and one over 60 can't all fit at 60.
            if (targetExt === "gif" && source.tickRate === 60 || name === "hair.mkv" && (["avi", "wmv"].includes(targetExt) || video)) continue;
            const numbers = await exported(source, { start: null, end: null }, { targetExt, video });
            const once = numbers.filter((n, i) => n !== numbers[i - 1]);
            if (once.join() !== all.join()) wrong.push(`${name} ${targetExt} ${video?.codec ?? ""}: ${once.length} of ${COUNT} frames`);
        }
    }
    assert.deepEqual(wrong, []);
    // So does a trim of one.
    assert.deepEqual(await exported(await clip("paused.mp4"), { start: null, end: 1.7 }, { targetExt: "mp4" }), all.slice(0, 72));
    // A rate someone chose is kept to.
    const chosen = await exported(await clip("wrong.mkv"), { start: null, end: null }, { targetExt: "mp4", video: { fps: 10 } });
    assert.ok(chosen.length <= 31, `${chosen.length} frames at 10 a second`);
});

test("a whole file that states its rate rightly is converted as it was", { skip }, async () => {
    // With the rate that ffprobe gives each.
    const RIGHT = { "even.mp4": 25, "ntsc.mp4": 29.97, "sixty.mp4": 60, "jitter.mkv": 30, "coarse.avi": 25, "slides.avi": 2, "slow.mp4": 1.5,
        "held.mp4": 25, "reordered.mp4": 25, "late.mp4": 25, "tail.mp4": 25, "start.flv": 25, "start.avi": 25, "pulldown.mp4": 60 };
    for (const [name, tickRate] of Object.entries(RIGHT)) {
        const source = await clip(name);
        for (const targetExt of ["mp4", "mkv", "webm", "avi", "gif"]) {
            const job = createJob({ inputPath: source.inputPath, targetExt });
            job.inputMeta = { duration: source.duration, video: { fps: source.fps, tickRate } };
            const before = buildArgs(job, { outputPath: `a.${targetExt}` });
            assert.equal(await readKeptEnds(ffmpeg, job), null);
            assert.deepEqual(buildArgs(job, { outputPath: `a.${targetExt}` }), before, `${name} to ${targetExt}`);
        }
    }
    // Five frames, the last of them 5 ms early.
    const few = path.join(dir, "few.mkv");
    await run(["-f", "lavfi", "-i", "testsrc2=s=64x64:r=30", "-frames:v", "5", ...X264, "-bf", "0",
        "-bsf:v", "setts=time_base=1/90000:pts=N*3000-450*eq(N\\,4):dts=N*3000-450*eq(N\\,4)", few]);
    const short = createJob({ inputPath: few, targetExt: "avi" });
    short.inputMeta = { duration: await lengthOf(few), video: { fps: 30, tickRate: 30 } };
    await readKeptEnds(ffmpeg, short);
    assert.equal(short.inputMeta.video.quick, undefined, "five frames");
    // A VP8 with frames that are never shown, each with a time of its own.
    const file = path.join(dir, "hidden.webm");
    const vp8 = ["-f", "lavfi", "-i", "testsrc2=s=160x96:r=30", "-t", "6", "-c:v", "libvpx", "-b:v", "300k", "-auto-alt-ref", "1", "-lag-in-frames", "25", "-enc_time_base", "1/1000", "-passlogfile", `${file}-log`];
    await run([...vp8, "-pass", "1", "-f", "null", "-"]);
    await run([...vp8, "-pass", "2", file]);
    const packets = (await run(["-i", file, "-c", "copy", "-f", "framecrc", "-"])).toString().match(/^0,/gm).length;
    assert.ok(packets > 184, `${packets} packets for 180 frames`);
    const job = createJob({ inputPath: file, targetExt: "avi" });
    job.inputMeta = { duration: 6, video: { fps: 30, tickRate: 30 } };
    await readKeptEnds(ffmpeg, job);
    assert.equal(job.inputMeta.video.quick, undefined);
});

test("a long file is checked in several places, and one that can't be read is left alone", { skip }, async () => {
    // Says 25, and runs at 50 for five seconds near its middle.
    const file = path.join(dir, "partly.mkv");
    await run(["-f", "lavfi", "-i", "testsrc2=s=64x64:r=25", "-frames:v", "1625", ...X264, "-bf", "0",
        "-bsf:v", "setts=time_base=1/90000:pts=if(lt(N\\,600)\\,N*3600\\,if(lt(N\\,850)\\,2160000+(N-600)*1800\\,2610000+(N-850)*3600))"
            + ":dts=if(lt(N\\,600)\\,N*3600\\,if(lt(N\\,850)\\,2160000+(N-600)*1800\\,2610000+(N-850)*3600))", file]);
    const quick = async (inputPath, duration) => {
        const job = createJob({ inputPath, targetExt: "mp4" });
        job.inputMeta = { duration, video: { fps: 25, tickRate: 25 } };
        assert.equal(await readKeptEnds(ffmpeg, job), null);
        return job.inputMeta.video.quick;
    };
    assert.equal(await quick(file, await lengthOf(file)), 50);
    // Times kept to the millisecond can round it up by one.
    assert.ok([30, 31].includes(await quick((await clip("wrong.mkv")).inputPath, null)), "with no duration, its beginning is read");
    assert.equal(await quick(path.join(dir, "missing.mkv"), 9), undefined);
});

test("cancelling stops the check of a file's rate at once", { skip }, async () => {
    // A source that never answers.
    const sockets = [];
    const server = net.createServer(socket => sockets.push(socket.on("error", () => {})));
    await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
    try {
        // The second's average is far off what it states, which takes another read first.
        for (const fps of [25, 10]) {
            const job = createJob({ inputPath: `tcp://127.0.0.1:${server.address().port}/a.mkv`, targetExt: "mp4" });
            job.inputMeta = { duration: 65, video: { fps, tickRate: 25 } };
            let cancelled = false;
            setTimeout(() => { cancelled = true; }, 300);
            const began = Date.now();
            await readKeptEnds(ffmpeg, job, () => cancelled, 15000);
            const took = Date.now() - began;
            assert.ok(took >= 250 && took < 5000, `${fps}: ${took} ms`);
        }
    } finally {
        for (const socket of sockets) socket.destroy();
        server.close();
    }
});
/** Join clips, each { name, trim }, as the app does: the job, its command and the new file's frames. */
async function joinedUp(parts, { targetExt = "mp4", video = {} } = {}) {
    const clips = await Promise.all(parts.map(async ({ name, trim = { start: null, end: null } }) =>
        ({ ...(await clip(name)), trim, hasVideo: true, hasAudio: false, width: WIDTH, height: HEIGHT })));
    const job = { join: { strategy: "filter", clips, output: { ext: targetExt, video } } };
    const outputPath = path.join(dir, `join-${exports_++}.${targetExt}`);
    assert.equal(await readKeptEnds(ffmpeg, job), null);
    const args = buildJoinArgs(job.join, { outputPath, progress: false });
    const { status, stderr } = await runToEnd(args);
    assert.equal(status, 0, stderr.slice(-400));
    return { job, args, numbers: (await numbersIn(outputPath)).filter((n, i, file) => n !== file[i - 1]) };
}
const rateOf = (args) => Number(/fps=(?:fps=)?([\d.]+)/.exec(args[args.indexOf("-filter_complex") + 1])[1]);

test("a join keeps every frame of a clip that runs faster than it states, whole or trimmed", { skip }, async () => {
    const some = (from, to) => Array.from({ length: to - from + 1 }, (_, i) => from + i);
    const all = some(0, COUNT - 1);
    const wrong = [];
    for (const [label, parts, wanted, options] of [
        ["two whole", [{ name: "wrong.mkv" }, { name: "wrong.mkv" }], [...all, ...all]],
        ["two whole, WebM", [{ name: "wrong.mkv" }, { name: "wrong.mkv" }], [...all, ...all], { targetExt: "webm" }],
        ["two whole, AVI", [{ name: "wrong.mkv" }, { name: "wrong.mkv" }], [...all, ...all], { targetExt: "avi" }],
        ["different rates", [{ name: "slightly.mkv" }, { name: "even.mp4" }, { name: "wrong.mkv" }, { name: "ntsc.mp4" }], [...all, ...all, ...all, ...all]],
        ["the header states half", [{ name: "even.mp4" }, { name: "paused.mp4" }], [...all, ...all]],
        // Frames come every thirtieth: 12 is at 0.4 and 48 at 1.6.
        ["trimmed", [{ name: "wrong.mkv", trim: { start: 0.4, end: 1.61 } }, { name: "wrong.mkv", trim: { start: null, end: 1.61 } }], [...some(12, 48), ...some(0, 48)]],
        ["trimmed and whole", [{ name: "wrong.mkv", trim: { start: 0.4, end: 1.61 } }, { name: "even.mp4" }], [...some(12, 48), ...all]],
        ["whole and trimmed", [{ name: "wrong.mkv" }, { name: "even.mp4", trim: { start: 0.4, end: 1.2 } }], [...all, ...some(10, 29)]],
    ]) {
        const { args, numbers } = await joinedUp(parts, options);
        if (rateOf(args) !== 60 || numbers.join() !== wanted.join()) wrong.push(`${label}: ${numbers.length} of ${wanted.length} frames, at ${rateOf(args)}`);
    }
    assert.deepEqual(wrong, []);
    // Says 100, and runs at 120: over 60, a join goes as fast as its clips.
    // Times kept to the millisecond can round it up a little, and put two frames in one place.
    const { args, numbers } = await joinedUp([{ name: "faster.mkv" }, { name: "even.mp4" }]);
    assert.ok(rateOf(args) >= 120 && rateOf(args) <= 125, `at ${rateOf(args)}`);
    assert.ok(numbers.length >= 176, `${numbers.length} of 180 frames`);
    // A rate chosen for the join is kept to.
    assert.equal(rateOf((await joinedUp([{ name: "wrong.mkv" }, { name: "even.mp4" }], { video: { fps: 24 } })).args), 24);
});

test("a join of clips that state their rate rightly is written as it was", { skip }, async () => {
    const RIGHT = { "even.mp4": 25, "ntsc.mp4": 29.97, "sixty.mp4": 60, "jitter.mkv": 30, "coarse.avi": 25, "slow.mp4": 1.5,
        "clocked.mp4": 90000, "rushed.mp4": 240, "pulldown.mp4": 60 };
    for (const [name, tickRate] of Object.entries(RIGHT)) {
        const source = await clip(name);
        for (const trim of [{ start: null, end: null }, { start: 0.4, end: 1.2 }]) {
            const part = { ...source, tickRate, trim, hasVideo: true, hasAudio: false, width: WIDTH, height: HEIGHT };
            const job = { join: { strategy: "filter", clips: [part, { ...part }], output: { ext: "mp4", video: {} } } };
            await readKeptEnds(ffmpeg, job);
            const rate = rateOf(buildJoinArgs(job.join, { outputPath: "a.mp4" }));
            // Film averages a little high over a file this short. It's 24.
            const right = name === "pulldown.mp4" ? 24 : source.fps;
            assert.equal(rate, tickRate > 210 ? 60 : right, `${name} ${JSON.stringify(trim)}`);
        }
    }
});

test("a join keeps every frame of a recording with pauses, at no more than it needs", { skip }, async () => {
    const all = Array.from({ length: COUNT }, (_, i) => i);
    const wrong = [];
    // What each states, and the rate its join is written at. The last three state their clock's.
    for (const [name, tickRate, most] of [["quick.mp4", 60, 60], ["held.mp4", 25, 25], ["reordered.mp4", 25, 25], ["bursts.mp4", 60, 60],
        ["held.mp4", 1000, 25.01], ["reordered.mp4", 90000, 25.01], ["even.mp4", 90000, 25]]) {
        const source = { ...(await clip(name)), tickRate, hasVideo: true, hasAudio: false, width: WIDTH, height: HEIGHT };
        for (const [trim, wanted] of [[{ start: null, end: null }, all], [{ start: 0.4, end: null }, null]]) {
            const job = { join: { strategy: "filter", clips: [{ ...source, trim }, { ...source, trim }], output: { ext: "mp4", video: { crf: 8 } } } };
            assert.equal(await readKeptEnds(ffmpeg, job), null);
            const outputPath = path.join(dir, `join-${exports_++}.mp4`);
            const args = buildJoinArgs(job.join, { outputPath, progress: false });
            const { status, stderr } = await runToEnd(args);
            assert.equal(status, 0, stderr.slice(-400));
            const numbers = (await numbersIn(outputPath)).filter((n, i, file) => n !== file[i - 1]);
            const once = wanted ?? all.slice(numbers[0]);
            if (rateOf(args) > most || numbers.join() !== [...once, ...once].join()) wrong.push(`${name} stating ${tickRate}, from ${trim.start}: ${numbers.length} of ${2 * once.length} frames, at ${rateOf(args)}`);
        }
    }
    assert.deepEqual(wrong, []);
    // Film, whose average comes out a little high over a short file: it isn't sped up.
    const film = { ...(await clip("pulldown.mp4")), fps: 24.304, trim: { start: null, end: null }, hasVideo: true, hasAudio: false, width: WIDTH, height: HEIGHT };
    const films = { join: { strategy: "filter", clips: [film, { ...film }], output: { ext: "mp4", video: {} } } };
    await readKeptEnds(ffmpeg, films);
    assert.equal(rateOf(buildJoinArgs(films.join, { outputPath: "a.mp4" })), 24);
    // Five a second with a long pause, from a clock that says 1,000.
    const slow = path.join(dir, "slowly.mkv");
    await run(["-f", "lavfi", "-i", "testsrc2=s=64x64:r=5", "-frames:v", "60", ...X264, "-bf", "0",
        "-bsf:v", "setts=time_base=1/90000:pts=N*18000+900000*gt(N\\,30):dts=N*18000+900000*gt(N\\,30)", slow]);
    const part = { inputPath: slow, duration: 22, fps: 2.7, tickRate: 1000, trim: { start: null, end: null }, hasVideo: true, hasAudio: false, width: 64, height: 64 };
    const even = { ...(await clip("even.mp4")), tickRate: 25, trim: { start: null, end: null }, hasVideo: true, hasAudio: false, width: WIDTH, height: HEIGHT };
    for (const [clips, most] of [[[part, { ...part }], 10], [[{ ...part }, even], 25]]) {
        const job = { join: { strategy: "filter", clips, output: { ext: "mp4", video: {} } } };
        await readKeptEnds(ffmpeg, job);
        const rate = rateOf(buildJoinArgs(job.join, { outputPath: "a.mp4" }));
        assert.ok(rate >= 5 && rate <= most, `at ${rate}, not up to ${most}`);
    }
});

test("a join of a recording that ends as its last frame starts keeps every frame it shows", { skip }, async () => {
    // Its header is made to end there, as ffmpeg 7 writes it: the length its edit list plays for.
    const file = path.join(dir, "ends-early.mp4");
    const data = fs.readFileSync((await clip("held.mp4")).inputPath);
    const list = data.indexOf("elst") + 4;
    assert.equal(data.readUInt32BE(list + 4), 1, "one edit");
    data.writeUInt32BE(6560, list + 8);
    fs.writeFileSync(file, data);
    const shows = await numbersIn(file);
    assert.deepEqual(shows, Array.from({ length: COUNT - 1 }, (_, i) => i));
    const part = { inputPath: file, duration: 6.56, fps: 14, tickRate: 25, trim: { start: null, end: null }, hasVideo: true, hasAudio: false, width: WIDTH, height: HEIGHT };
    const job = { join: { strategy: "filter", clips: [part, { ...part }], output: { ext: "mp4", video: { crf: 8 } } } };
    assert.equal(await readKeptEnds(ffmpeg, job), null);
    const outputPath = path.join(dir, `join-${exports_++}.mp4`);
    const { status, stderr } = await runToEnd(buildJoinArgs(job.join, { outputPath, progress: false }));
    assert.equal(status, 0, stderr.slice(-400));
    assert.deepEqual((await numbersIn(outputPath)).filter((n, i, all) => n !== all[i - 1]), [...shows, ...shows]);
});

test("a join of long film with pulldown, or of pictures that open half a frame late, isn't sped up", { skip }, async () => {
    // Film at 23.976, held for two and three fields at 59.94, for over three minutes.
    const film = path.join(dir, "film.mp4");
    const held = "1001*(2*N+floor(N/2))";
    await run(["-f", "lavfi", "-i", "color=s=64x64:r=24", "-frames:v", "5200", ...X264, "-preset", "ultrafast", "-bf", "0", "-video_track_timescale", "60000",
        "-bsf:v", `setts=time_base=1/60000:pts=${held}:dts=${held}`, film]);
    // 25 a second, with a pause every 30, opening 20 ms after the sound.
    const late = path.join(dir, "opens-late.mp4");
    const times = "N*3600+45000*floor(N/30)+1800";
    await run(["-f", "lavfi", "-i", "color=s=64x64:r=25", "-f", "lavfi", "-i", "sine=440:d=5", "-map", "0:v", "-map", "1:a", "-frames:v", "90", ...X264, "-bf", "0", "-c:a", "aac",
        "-video_track_timescale", "90000", "-bsf:v", `setts=time_base=1/90000:pts=${times}:dts=${times}`, late]);
    for (const [inputPath, duration, fps, tickRate, right] of [[film, 217, 23.98, 59.94, 24000 / 1001], [late, 5, 19.5, 25, 25]]) {
        const part = { inputPath, duration, fps, tickRate, trim: { start: null, end: null }, hasVideo: true, hasAudio: false, width: 64, height: 64 };
        const job = { join: { strategy: "filter", clips: [part, { ...part }], output: { ext: "mp4", video: {} } } };
        await readKeptEnds(ffmpeg, job);
        const rate = rateOf(buildJoinArgs(job.join, { outputPath: "a.mp4" }));
        assert.ok(Math.abs(rate - right) < 1e-5, `${path.basename(inputPath)} at ${rate}`);
    }
});

test("a join's rate suits all its clips at once, and pictures that open between two of its frames", { skip }, async () => {
    // Up to 11 ms out, with a pause every 30. The sound opens the file, and the picture 20 ms later.
    const offset = path.join(dir, "offset.mp4");
    const times = "N*3600+990*mod(N*7\\,5)/4+45000*floor(N/30)";
    await run(["-f", "rawvideo", "-pix_fmt", "gray", "-s", `${WIDTH}x${HEIGHT}`, "-r", "25", "-i", "-", "-f", "lavfi", "-i", "sine=440:d=5", "-map", "0:v", "-map", "1:a",
        ...X264, "-bf", "0", "-c:a", "aac", "-video_track_timescale", "90000", "-bsf:v", `setts=time_base=1/90000:pts=${times}+1800:dts=${times}+1800`, offset], numbered());
    const paused = { inputPath: offset, duration: await lengthOf(offset), fps: 19.5, tickRate: 25, hasVideo: true, hasAudio: false, width: WIDTH, height: HEIGHT };
    const ntsc = { ...(await clip("ntsc.mp4")), tickRate: 29.97, hasVideo: true, hasAudio: false, width: WIDTH, height: HEIGHT };
    const clocked = { ...(await clip("clocked.mp4")), hasVideo: true, hasAudio: false, width: WIDTH, height: HEIGHT };
    const whole = { start: null, end: null };
    const wrong = [];
    for (const [label, clips] of [["alone", [{ ...paused, trim: whole }, { ...paused, trim: whole }]], ["trimmed", [{ ...paused, trim: { start: 0.39, end: 2.1 } }, { ...paused, trim: { start: 0.417, end: 1.9 } }]],
        ["beside 29.97", [{ ...paused, trim: whole }, { ...ntsc, trim: whole }]], ["uneven, trimmed, beside 29.97", [{ ...clocked, trim: { start: 0.31, end: 1.7 } }, { ...ntsc, trim: whole }]]]) {
        const job = { join: { strategy: "filter", clips, output: { ext: "mp4", video: { crf: 8 } } } };
        await readKeptEnds(ffmpeg, job);
        const outputPath = path.join(dir, `join-${exports_++}.mp4`);
        const args = buildJoinArgs(job.join, { outputPath, progress: false });
        const { status, stderr } = await runToEnd(args);
        assert.equal(status, 0, stderr.slice(-400));
        const numbers = (await numbersIn(outputPath)).filter((n, i, file) => n !== file[i - 1]);
        const skipped = numbers.filter((n, i) => i > 0 && n > numbers[i - 1] + 1).length;
        if (skipped > 0 || rateOf(args) > 60) wrong.push(`${label}: ${skipped} gaps in ${numbers.length} frames, at ${rateOf(args)}`);
    }
    assert.deepEqual(wrong, []);
});

test("clocked.mp4 keeps every frame in a join", { skip }, async () => {
    const part = { ...(await clip("clocked.mp4")), trim: { start: null, end: null }, hasVideo: true, hasAudio: false, width: WIDTH, height: HEIGHT };
    const outputPath = path.join(dir, `join-${exports_++}.mp4`);
    const args = buildJoinArgs({ strategy: "filter", clips: [part, part], output: { ext: "mp4", video: { crf: 8 } } }, { outputPath, progress: false });
    const { status, stderr } = await runToEnd(args);
    assert.equal(status, 0, stderr.slice(-400));
    const all = Array.from({ length: COUNT }, (_, i) => i);
    assert.deepEqual((await numbersIn(outputPath)).filter((n, i, file) => n !== file[i - 1]), [...all, ...all]);
});

test("a trim with no picture in it is told apart from one with a picture", { skip }, async () => {
    for (const [name, trim, empty] of [
        ["held.mp4", { start: 1.5, end: 3.5 }, false], ["reordered.mp4", { start: 1.5, end: 3.5 }, false],
        ["tail.mp4", { start: 5, end: 7 }, true], ["tail.mp4", { start: 5, end: null }, true], ["tail.mp4", { start: 3.7, end: 3.9 }, true],
        ["even.mp4", { start: 1.001, end: 1.03 }, false], ["even.mp4", { start: 1.001, end: 1.05 }, false],
        ["held.mp4", { start: 1, end: 3.5 }, false], ["held.mp4", { start: 1.5, end: 4.3 }, false], ["tail.mp4", { start: 3, end: 7 }, false],
    ]) {
        const source = await clip(name);
        const label = `${name} ${trim.start}–${trim.end}`;
        const wanted = empty ? source.inputPath : null;
        for (const [targetExt, mode] of [["mp4"], ["avi"], ["png", "frames"]]) {
            const job = createJob({ inputPath: source.inputPath, targetExt, trim, ...(mode ? { mode } : {}) });
            job.inputMeta = { duration: source.duration, video: { fps: source.fps } };
            assert.equal(await readKeptEnds(ffmpeg, job), wanted, `${label} ${targetExt}`);
        }
        const whole = { ...(await clip("even.mp4")), trim: { start: null, end: null }, hasVideo: true };
        assert.equal(await readKeptEnds(ffmpeg, { join: { strategy: "filter", clips: [whole, { ...source, trim, hasVideo: true }] } }), wanted, `${label} join`);
    }
    const unreadable = createJob({ inputPath: path.join(dir, "missing.mp4"), targetExt: "mp4", trim: { start: 1, end: 2 } });
    unreadable.inputMeta = { duration: 9, video: { fps: 25 } };
    assert.equal(await readKeptEnds(ffmpeg, unreadable), null, "not being able to look isn't an answer");
});

test("a mostly still recording ends where the trim does", { skip }, async () => {
    const source = await clip("sparse.mp4");
    for (const targetExt of ["mp4", "mov", "mkv"]) {
        const job = createJob({ inputPath: source.inputPath, targetExt, trim: { start: 0.4, end: 8 } });
        job.inputMeta = { duration: source.duration, video: { fps: source.fps, tickRate: 25 } };
        const outputPath = path.join(dir, `sparse-${exports_++}.${targetExt}`);
        const { status, stderr } = await runToEnd(buildArgs(job, { outputPath, progress: false }));
        assert.equal(status, 0, stderr.slice(-400));
        const length = await lengthOf(outputPath);
        assert.ok(Math.abs(length - 7.6) < 0.2, `${targetExt}: ${length}s, not 7.6s`);
    }
});

test("a mostly still recording cut while it moves ends there too", { skip }, async () => {
    const source = await clip("sparse.mp4");
    const trim = { start: 0.08, end: 0.48 };
    const lengths = [];
    for (const targetExt of ["mp4", "gif"]) {
        const job = createJob({ inputPath: source.inputPath, targetExt, trim, video: { fps: 10 } });
        job.inputMeta = { duration: source.duration, video: { fps: source.fps, tickRate: 25 } };
        await readKeptEnds(ffmpeg, job);
        lengths.push([targetExt, 0.4, buildArgs(job, { outputPath: path.join(dir, `moves-${exports_++}.${targetExt}`), progress: false })]);
    }
    const part = { ...source, trim, hasVideo: true, hasAudio: false, width: WIDTH, height: HEIGHT };
    const even = { ...(await clip("even.mp4")), trim: { start: null, end: null }, hasVideo: true, hasAudio: false, width: WIDTH, height: HEIGHT };
    const job = { join: { strategy: "filter", clips: [part, even], output: { ext: "mp4", video: {} } } };
    await readKeptEnds(ffmpeg, job);
    lengths.push(["join", 4, buildJoinArgs(job.join, { outputPath: path.join(dir, `moves-${exports_++}.mp4`), progress: false })]);
    for (const [label, wanted, args] of lengths) {
        const { status, stderr } = await runToEnd(args);
        assert.equal(status, 0, stderr.slice(-400));
        const length = await lengthOf(args.at(-1));
        assert.ok(Math.abs(length - wanted) < 0.15, `${label}: ${length}s, not ${wanted}s`);
    }
});

test("a trim shorter than one frame of the new rate keeps both its ends", { skip }, async () => {
    const file = await exported(await clip("even.mp4"), { start: 0.429, end: 0.909 }, { targetExt: "mp4", video: { fps: 1 } });
    assert.deepEqual(file, [11, 22]);
});

test("a frame held up to the cut is held as long in the file", { skip }, async () => {
    const source = await clip("held.mp4");
    const near = async (args, wanted, label) => {
        const { status, stderr } = await runToEnd(args);
        assert.equal(status, 0, stderr.slice(-400));
        const length = await lengthOf(args.at(-1));
        assert.ok(Math.abs(length - wanted) < 0.2, `${label}: ${length}s, not ${wanted}s`);
    };
    for (const [targetExt, video] of [["mp4"], ["mkv"], ["webm"], ["mov"], ["avi"], ["gif"], ["mp4", { fps: 10 }], ["gif", { fps: 10 }]]) {
        const job = createJob({ inputPath: source.inputPath, targetExt, trim: { start: 1, end: 3.5 }, ...(video ? { video } : {}) });
        job.inputMeta = { duration: source.duration, video: { fps: source.fps } };
        await readKeptEnds(ffmpeg, job);
        await near(buildArgs(job, { outputPath: path.join(dir, `held-${exports_++}.${targetExt}`), progress: false }), 2.5, `${targetExt} ${video?.fps ?? "as it is"}`);
    }
    const part = { ...source, trim: { start: 1, end: 3.5 }, hasVideo: true, hasAudio: false, width: WIDTH, height: HEIGHT };
    const job = { join: { strategy: "filter", clips: [part, { ...part, trim: { start: 0, end: 0.4 } }], output: { ext: "mp4", video: {} } } };
    await readKeptEnds(ffmpeg, job);
    await near(buildJoinArgs(job.join, { outputPath: path.join(dir, `held-${exports_++}.mp4`), progress: false }), 2.9, "join");
});

test("where the sound runs on, a changed frame rate doesn't hold the last picture", { skip }, async () => {
    const file = await exported(await clip("tail.mp4"), { start: 2, end: 6 }, { targetExt: "png", mode: "frames", video: { fps: 10 } });
    assert.ok(file.length <= 17, `${file.length} pictures for 1.6 seconds`);
});

test("a single frame is the one shown, whatever frame rate was set", { skip }, async () => {
    assert.deepEqual(await exported(await clip("even.mp4"), { start: 1, end: null }, { targetExt: "png", mode: "thumbnail", video: { fps: 1 } }), [25]);
});

test("something that can't be read gives nothing", { skip }, async () => {
    const file = path.join(dir, "not-a-video.mp4");
    fs.writeFileSync(file, "words");
    assert.equal(await framesAt(ffmpeg, { inputPath: file, which: "start", start: 0, end: null, duration: 5, fps: 25 }), null);
});

test("ticks round as ffmpeg's do, halves away from zero", () => {
    const clock = { num: 1, den: 25 };
    assert.equal(toTicks(60000, clock), 2);
    assert.equal(toTicks(-60000, clock), -2);
    assert.equal(toTicks(50000, clock), 1);
});

test("a run of pictures is split where one ends and the next begins", () => {
    const one = Buffer.from([0xff, 0xd8, 1, 0xff, 0xd9]), two = Buffer.from([0xff, 0xd8, 2, 2, 0xff, 0xd9]);
    assert.deepEqual(splitJpegs(Buffer.concat([one, two])), [one, two]);
    assert.deepEqual(splitJpegs(Buffer.alloc(0)), []);
});

});
