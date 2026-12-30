"use strict";

// Every encoder the app offers, with the FFmpeg it ships: they're picked by
// name, and a build without one only says so once a conversion has failed.

const test = require("node:test");
const assert = require("node:assert/strict");
const { execFile } = require("child_process");
const fs = require("fs");
const os = require("os");
const path = require("path");

const { FORMATS, KIND, MODE } = require("../src/core/formats");
const { buildArgs, buildJoinArgs } = require("../src/core/ffmpeg-args");
const { createJob } = require("../src/core/job");

const ffmpeg = require("ffmpeg-static");
const skip = !ffmpeg || !fs.existsSync(ffmpeg);

let dir;
test.before(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), "dfc-encoders-")); });
test.after(() => fs.rmSync(dir, { recursive: true, force: true }));

/** Run ffmpeg to its end, or stop it after `ms`: { code, stdout, stderr }. */
const run = (args, ms = 60000) => new Promise((resolve) => {
    execFile(ffmpeg, args, { windowsHide: true, timeout: ms, maxBuffer: 1e7 }, (err, stdout, stderr) => {
        resolve({ code: err ? err.code ?? "stopped" : 0, stdout, stderr });
    });
});

let source;
function clip() {
    source ??= (async () => {
        const file = path.join(dir, "source.mkv");
        // No 4:2:0 to start with, which a few players need of AV1.
        const { code, stderr } = await run(["-y", "-f", "lavfi", "-i", "testsrc2=s=320x180:r=25:d=1", "-f", "lavfi", "-i", "sine=440:d=1:r=48000",
            "-pix_fmt", "yuv444p", "-c:v", "ffv1", "-c:a", "pcm_s16le", file]);
        assert.equal(code, 0, stderr);
        return file;
    })();
    return source;
}

test("the bundled FFmpeg has every encoder the app offers", { skip }, async () => {
    const { stdout } = await run(["-hide_banner", "-encoders"]);
    // By its own name, or by its codec's: "msmpeg4 ... (codec msmpeg4v3)".
    const has = new Set([...stdout.matchAll(/^ [VAS][A-Z.]{5} (\S+)(?:.*\(codec (\S+)\))?/gm)].flatMap(m => [m[1], m[2]]));
    assert.ok(has.has("libx264"), "the list was read");
    const offered = new Set(["libwebp_anim", ...Object.values(FORMATS).flatMap(f => [...(f.videoCodecs ?? []), ...(f.audioCodecs ?? [])])]);
    assert.deepEqual([...offered].filter(name => !has.has(name)), []);
});

test.describe("encoders", { concurrency: 4 }, () => {
    for (const { ext, kind, videoCodecs = [], audioCodecs = [] } of Object.values(FORMATS)) {
        if (kind === KIND.IMAGE) continue;
        // A picture's encoder beside the format's own sound, then each sound's beside its own picture.
        const pairs = kind === KIND.VIDEO
            ? [...videoCodecs.map(codec => ({ video: { codec } })), ...audioCodecs.map(codec => ({ audio: { codec } }))]
            : audioCodecs.map(codec => ({ audio: { codec } }));
        for (const chosen of pairs) {
            test(`${ext} converts with ${chosen.video?.codec ?? chosen.audio.codec}`, { skip }, async () => {
                const inputPath = await clip();
                const job = createJob({ inputPath, targetExt: ext, ...chosen, ...(kind === KIND.AUDIO ? { mode: MODE.EXTRACT } : {}) });
                job.inputMeta = { duration: 1, hasVideo: true, video: { fps: 25, tickRate: 25 } };
                const outputPath = path.join(dir, `${ext}-${chosen.video?.codec ?? chosen.audio.codec}.${ext}`);
                const made = await run(buildArgs(job, { outputPath, progress: false }));
                assert.equal(made.code, 0, made.stderr.slice(-600));
                const read = await run(["-v", "error", "-i", outputPath, "-f", "null", "-"]);
                assert.deepEqual([read.code, read.stderr], [0, ""], "and what it wrote can be read back");
            });
        }
    }

    test("AV1 is written at a usable speed, in colours every player takes, alone and joined", { skip }, async () => {
        const inputPath = await clip();
        const job = createJob({ inputPath, targetExt: "mp4", video: { codec: "libaom-av1", crf: 35 } });
        const part = { inputPath, trim: {}, duration: 1, hasVideo: true, hasAudio: true, width: 320, height: 180, fps: 25, sampleRate: 48000 };
        const join = { strategy: "filter", clips: [part, part], output: { ext: "mp4", video: { codec: "libaom-av1", crf: 35 } } };
        for (const [name, args] of [
            ["alone", buildArgs(job, { outputPath: path.join(dir, "alone.mp4"), progress: false })],
            ["joined", buildJoinArgs(join, { outputPath: path.join(dir, "joined.mp4"), progress: false })],
        ]) {
            // Without it, two seconds of 720p took over a minute.
            assert.equal(args[args.indexOf("-cpu-used") + 1], "6", name);
            assert.equal(args[args.indexOf("-crf") + 1], "35", name);
            assert.ok(!args.includes("-preset"), "it has no presets");
            const { code, stderr } = await run(args);
            assert.equal(code, 0, stderr.slice(-600));
            const { stderr: info } = await run(["-i", path.join(dir, `${name}.mp4`)]);
            assert.match(info, /Video: av1 .*yuv420p\(/, name);
        }
    });
});
