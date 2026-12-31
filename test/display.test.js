"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");

const fs = require("fs");
const path = require("path");
const vm = require("vm");

const d = require("../src/core/display");
const { STATUS } = require("../src/core/job");
const formats = require("../src/core/formats");

// The renderer receives this map over IPC; display.js takes it as an argument
// because it cannot require core/formats itself.
const TARGETS = Object.fromEntries(
    formats.SUPPORTED_EXTENSIONS.map(ext => [ext, formats.targetsFor(ext)])
);

// ---------------------------------------------------------------------------
// formatting
// ---------------------------------------------------------------------------

test("display: a timecode keeps the fraction a duration rounds away", () => {
    assert.equal(d.formatTimecode(65), "1:05");
    assert.equal(d.formatTimecode(65.04), "1:05.04");
    assert.equal(d.formatTimecode(3723.5), "1:02:03.50", "two places at least, so times line up");
    assert.equal(d.formatTimecode(1.0344), "0:01.034", "to the millisecond, no further");
    assert.equal(d.formatTimecode(0.7000000000000001), "0:00.70", "float noise is not a fraction");
    assert.equal(d.formatTimecode(null), null);
    assert.equal(d.formatTimecode(-1), null);
});

test("display: a typed time reads back, and a mistake is told apart from a blank", () => {
    assert.equal(d.parseTimecode("83"), 83);
    assert.equal(d.parseTimecode("83.5"), 83.5);
    assert.equal(d.parseTimecode("1:23"), 83);
    assert.equal(d.parseTimecode(" 1:23.04 "), 83.04);
    assert.equal(d.parseTimecode("1:02:03.5"), 3723.5);
    assert.equal(d.parseTimecode("0:.5"), 0.5);
    assert.equal(d.parseTimecode(""), null, "blank means no limit");
    assert.equal(d.parseTimecode(null), null);
    for (const bad of ["abc", "1:75", "1.5:00", "-3", "1:2:3:4", "1::2", "1:", "3e2"]) {
        assert.ok(Number.isNaN(d.parseTimecode(bad)), `${bad} is not a time`);
    }
    assert.equal(d.formatTimecode(d.parseTimecode("1:23.04")), "1:23.04", "round trips");
});

test("trim: a typed start or end lands exactly as typed", () => {
    const state = { start: 0, end: 60, duration: 60 };
    assert.deepEqual(d.checkTrimEntry("start", "1.04", state), { value: 1.04 });
    assert.deepEqual(d.checkTrimEntry("end", "0:30.5", state), { value: 30.5 });
    assert.deepEqual(d.checkTrimEntry("start", "", state), { value: 0 }, "blank start is the beginning");
    assert.deepEqual(d.checkTrimEntry("end", "", state), { value: 60 }, "blank end is the end");
});

test("trim: a typed span that would be empty or backwards is refused", () => {
    const state = { start: 10, end: 20, duration: 60 };
    assert.match(d.checkTrimEntry("start", "20", state).error, /before the end/);
    assert.match(d.checkTrimEntry("start", "25", state).error, /before the end/);
    assert.match(d.checkTrimEntry("end", "10", state).error, /after the start/);
    assert.match(d.checkTrimEntry("end", "0:05", state).error, /after the start/);
    assert.match(d.checkTrimEntry("start", "1:00", { ...state, end: 60 }).error, /inside the clip/);
    assert.match(d.checkTrimEntry("end", "1:01", state).error, /past the end/);
    assert.match(d.checkTrimEntry("start", "soon", state).error, /like 1:23/);
});

test("trim: typing back the length a box showed is never refused as too long", () => {
    const state = { start: 0, end: 9.743673, duration: 9.743673 };
    const shown = d.formatTimecode(state.duration);
    assert.equal(shown, "0:09.744");
    assert.deepEqual(d.checkTrimEntry("end", shown, state), { value: 9.743673 });
});

// ---------------------------------------------------------------------------
// trim stepping
// ---------------------------------------------------------------------------

const VIDEO_25 = { ok: true, hasVideo: true, isStill: false, video: { fps: 25 } };
const SONG_WITH_ART = { ok: true, hasVideo: false, isStill: true, video: { fps: null } };

test("trim: a step is a second, or with Shift a frame of video and a tenth of anything else", () => {
    assert.equal(d.trimStep(VIDEO_25, false), 1);
    assert.equal(d.trimStep(VIDEO_25, true), 0.04);
    assert.equal(d.trimStep({ ok: true, hasVideo: false, video: null }, true), 0.1);
    assert.equal(d.trimStep(SONG_WITH_ART, true), 0.1, "cover art has no frames to step through");
    assert.equal(d.trimStep(null, true), 0.1);
    // 29.97 is a rounding of 30000/1001, and an hour in, the two are 3.6ms apart:
    // enough to put the start just past the frame it was meant for.
    const ntsc = { ok: true, hasVideo: true, video: { fps: 29.97, fpsExact: { num: 30000, den: 1001 } } };
    assert.equal(d.trimStep(ntsc, true), 1001 / 30000);
});

test("trim: an ordinary drag lands on whole seconds, never a fraction", () => {
    const at = (seconds) => d.placeTrimHandle("start", seconds, { start: 0, end: 60, duration: 60, step: 1 });
    assert.equal(at(3.47), 3);
    assert.equal(at(3.5), 4);
    assert.equal(at(-2), 0);
});

test("trim: a fine step lands on a frame, and never rounds past the frame it was put on", () => {
    // Frame 31 at 29.97fps starts at 1.03437s. Rounded to 1.035 it would be
    // after the frame's own timestamp, and ffmpeg would start a frame later.
    const step = 1 / 29.97;
    const placed = d.snapToStep(31 * step, step);
    assert.equal(placed, 1.034);
    assert.ok(placed <= 31 * step && placed > 30 * step);

    assert.equal(d.snapToStep(3, 0.04), 3, "whole seconds survive a frame grid");
    assert.equal(d.snapToStep(0.7, 0.1), 0.7);
});

test("trim: the two handles always keep at least one step between them", () => {
    const state = { start: 5, end: 10, duration: 60, step: 1 };
    assert.equal(d.placeTrimHandle("start", 12, state), 9, "start stops a second short of the end");
    assert.equal(d.placeTrimHandle("end", 2, state), 6, "end stops a second past the start");

    const fine = { start: 5, end: 10, duration: 60, step: 0.04 };
    assert.equal(d.placeTrimHandle("start", 10, fine), 9.96, "one frame apart, not zero");
    assert.equal(d.placeTrimHandle("end", 5, fine), 5.04);
});

test("trim: the end of a clip that is not a whole number of seconds is still reachable", () => {
    const state = { start: 0, end: 12.48, duration: 12.48, step: 1 };
    assert.equal(d.placeTrimHandle("end", 12.2, state), 12.48, "near enough the end is the end");
    assert.equal(d.placeTrimHandle("end", 11.8, state), 12);
    assert.equal(d.placeTrimHandle("start", 12.48, state), 11, "and the start stays on a whole second below it");
});

// ---------------------------------------------------------------------------
// card content
// ---------------------------------------------------------------------------

test("display: metadata line is null until the probe lands", () => {
    // The card must render before this returns anything.
    assert.equal(d.describeMeta(null, "mp4"), null);
    assert.equal(d.describeMeta({ pending: true }, "mp4"), null);
});

test("display: a failed probe reads as unreadable, not as still loading", () => {
    // probe() resolves { ok: false } rather than rejecting, so a corrupt file
    // used to be indistinguishable from a slow one and sat on "Reading…"
    // forever — even after a conversion had already failed against it.
    assert.equal(d.describeMeta({ ok: false, error: "Invalid data" }, "mp4"), "MP4 · unreadable");
    assert.equal(d.describeMeta({ ok: false }, null), "Unreadable file");
});

test("display: metadata line covers video and audio differently", () => {
    const video = d.describeMeta({
        ok: true, duration: 65, size: 1048576, hasVideo: true,
        video: { width: 1920, height: 1080, codec: "h264" },
    }, "mp4");
    assert.equal(video, "1920×1080 · 1:05 · h264 · 1.0 MB");

    const audio = d.describeMeta({
        ok: true, duration: 185, size: 5242880, hasVideo: false,
        audio: { codec: "mp3" },
    }, "mp3");
    assert.equal(audio, "3:05 · mp3 · 5.0 MB");
});

test("display: a probe with nothing useful falls back to the extension", () => {
    assert.equal(d.describeMeta({ ok: true }, "png"), "PNG");
});

test("display: status tells the user what to do when no format is chosen", () => {
    const noTarget = d.describeStatus({ status: STATUS.PENDING, targetExt: null });
    assert.equal(noTarget.tone, "warning");
    assert.match(noTarget.text, /format/i);

    assert.equal(d.describeStatus({ status: STATUS.PENDING, targetExt: "mp4" }).tone, "ready");
    assert.equal(d.describeStatus({ status: STATUS.RUNNING }).tone, "running");
    assert.equal(d.describeStatus({ status: STATUS.CANCELLED }).tone, "muted");
});

test("display: a finished job surfaces its real failure reason", () => {
    const failed = d.describeStatus({ status: STATUS.ERROR, error: "Invalid data found" });
    assert.equal(failed.text, "Failed: Invalid data found");
    assert.equal(d.describeStatus({ status: STATUS.ERROR, error: "no such file" }).text, "Failed: No such file");
    assert.equal(d.describeStatus({ status: STATUS.ERROR }).text, "Failed: The conversion stopped.");
    assert.equal(failed.tone, "danger");
});

test("display: a frames job reports its frame count, not just 'Converted'", () => {
    const frames = d.describeStatus({ status: STATUS.DONE, isDirectory: true, fileCount: 30 });
    assert.equal(frames.text, "Converted · 30 Frames");

    const single = d.describeStatus({ status: STATUS.DONE, isDirectory: false });
    assert.equal(single.text, "Converted");
});

test("display: a card's words while it converts are Dropgate's, with \"convert\" for \"upload\"", () => {
    const waiting = { id: "a", status: STATUS.PENDING, targetExt: "mp4" };
    assert.deepEqual(d.describeStatus(waiting, new Set(["a"])), { text: "Queued.", tone: "muted" });
    assert.deepEqual(d.describeStatus(waiting, new Set(["b"])), { text: "Ready", tone: "ready" });
    assert.equal(d.describeStatus({ status: STATUS.RUNNING, progress: 42.9 }).text, "Converting 42%");
    assert.equal(d.describeStatus({ status: STATUS.RUNNING, progress: null }).text, "Converting…", "never null%");
});

test("display: summary counts every outcome", () => {
    const jobs = [
        { status: STATUS.DONE }, { status: STATUS.DONE },
        { status: STATUS.ERROR },
        { status: STATUS.CANCELLED }, { status: STATUS.SKIPPED },
    ];
    assert.equal(d.summarise(jobs), "2 Files Converted · 1 Failed · 1 Skipped · 1 Cancelled");
    // Skipping every file (Apply to All Remaining with Skip) isn't cancelling.
    assert.equal(d.summarise(Array(5).fill({ status: STATUS.SKIPPED })), "5 Files Skipped");
    assert.equal(d.summarise([{ status: STATUS.DONE }]), "1 File Converted");
    assert.equal(d.summarise([]), "Nothing converted");
});

test("display: overall progress counts finished jobs as complete", () => {
    assert.equal(d.overallProgress([]), 0);
    assert.equal(d.overallProgress([{ status: STATUS.DONE }, { status: STATUS.PENDING, progress: 0 }]), 50);
    assert.equal(d.overallProgress([{ status: STATUS.RUNNING, progress: 50 }]), 50);
    // A failed job is finished, not stuck — it must not hold the bar back.
    assert.equal(d.overallProgress([{ status: STATUS.ERROR }, { status: STATUS.DONE }]), 100);
});

test("overallProgress: a run that can't say how far along it is slides, until something moves", () => {
    const unknown = { status: STATUS.RUNNING, progress: null };
    const queued = { status: STATUS.PENDING, progress: 0 };
    assert.equal(d.overallProgress([unknown]), null);
    assert.equal(d.overallProgress([unknown, queued]), null);
    assert.equal(d.overallProgress([unknown, { status: STATUS.RUNNING, progress: 0 }]), null);
    assert.equal(d.overallProgress([unknown, { status: STATUS.RUNNING, progress: 50 }]), 25);
    assert.equal(d.overallProgress([unknown, { status: STATUS.DONE }]), 50);
    assert.equal(d.overallProgress([{ status: STATUS.CANCELLED, progress: null }]), 100);
});

// ---------------------------------------------------------------------------
// selection
// ---------------------------------------------------------------------------

const IDS = ["a", "b", "c", "d", "e"];

test("selection: a plain click replaces the selection", () => {
    const r = d.resolveSelection(IDS, new Set(["a"]), "c", {}, "a");
    assert.deepEqual([...r.selection], ["c"]);
    assert.equal(r.anchor, "c");
});

test("selection: ctrl+click toggles", () => {
    const added = d.resolveSelection(IDS, new Set(["a"]), "c", { ctrl: true }, "a");
    assert.deepEqual([...added.selection].sort(), ["a", "c"]);

    const removed = d.resolveSelection(IDS, new Set(["a", "c"]), "c", { ctrl: true }, "a");
    assert.deepEqual([...removed.selection], ["a"]);
});

test("selection: shift+click selects a range in either direction", () => {
    const forward = d.resolveSelection(IDS, new Set(["b"]), "d", { shift: true }, "b");
    assert.deepEqual([...forward.selection], ["b", "c", "d"]);

    const backward = d.resolveSelection(IDS, new Set(["d"]), "b", { shift: true }, "d");
    assert.deepEqual([...backward.selection], ["b", "c", "d"]);

    assert.equal(forward.anchor, "b", "the anchor survives a shift range");
});

test("selection: ctrl+shift extends rather than replacing", () => {
    const r = d.resolveSelection(IDS, new Set(["e"]), "c", { ctrl: true, shift: true }, "b");
    assert.deepEqual([...r.selection].sort(), ["b", "c", "e"]);
});

test("selection: clicking inside a multi-selection keeps it", () => {
    // Otherwise acting on a group would collapse it to one card first.
    const r = d.resolveSelection(IDS, new Set(["a", "b", "c"]), "b", {}, "a");
    assert.deepEqual([...r.selection].sort(), ["a", "b", "c"]);
    assert.equal(r.anchor, "b");
});

test("selection: clicking outside a multi-selection replaces it", () => {
    const r = d.resolveSelection(IDS, new Set(["a", "b"]), "e", {}, "a");
    assert.deepEqual([...r.selection], ["e"]);
});

test("selection: a stale anchor degrades to a plain click", () => {
    const r = d.resolveSelection(IDS, new Set(), "c", { shift: true }, "zzz");
    assert.deepEqual([...r.selection], ["c"]);
});

test("selection: removals cannot strand ids", () => {
    const pruned = d.pruneSelection(new Set(["a", "gone", "c"]), IDS);
    assert.deepEqual([...pruned].sort(), ["a", "c"]);
});

// ---------------------------------------------------------------------------
// bulk target resolution
// ---------------------------------------------------------------------------

test("targets: a single source offers everything it can become", () => {
    const t = d.commonTargets(["mp4"], TARGETS);
    const exts = t.map(x => x.ext);
    assert.ok(exts.includes("mkv"), "same-kind");
    assert.ok(exts.includes("mp3"), "cross-kind extraction");
    assert.ok(exts.includes("png"), "frame export");
});

test("targets: a mixed selection offers only the intersection", () => {
    // Video and audio share audio targets, but a video-only target such as mkv
    // must not be offered, or bulk-setting it would produce invalid jobs.
    const t = d.commonTargets(["mp4", "mp3"], TARGETS).map(x => x.ext);
    assert.ok(t.includes("mp3"));
    assert.ok(t.includes("flac"));
    assert.ok(!t.includes("mkv"), "mp3 cannot become mkv");
    assert.ok(!t.includes("png"), "mp3 cannot become png");
});

test("targets: an impossible mix offers nothing rather than something invalid", () => {
    // Images cannot become audio, audio cannot become images.
    assert.deepEqual(d.commonTargets(["mp3", "png"], TARGETS), []);
});

test("targets: empty and unknown input is handled", () => {
    assert.deepEqual(d.commonTargets([], TARGETS), []);
    assert.deepEqual(d.commonTargets([null, undefined], TARGETS), []);
});

test("targets: grouping puts same-kind formats first", () => {
    const groups = d.groupTargets(d.commonTargets(["mp4"], TARGETS));
    assert.equal(groups[0].group, "Video", "video sources lead with video targets");
    assert.ok(groups.length > 1, "cross-kind groups still offered");
});

test("display: kind icons cover every kind and fall back safely", () => {
    assert.equal(d.iconForKind("audio"), "audio_file");
    assert.equal(d.iconForKind("video"), "video_file");
    assert.equal(d.iconForKind("image"), "image");
    assert.equal(d.iconForKind("nonsense"), "insert_drive_file");
});

// ---------------------------------------------------------------------------
// dual-load guards
//
// display.js is required here in Node AND loaded as a plain <script> by the
// renderer, which has no Node access. Either of these regressing would leave
// the grid unable to render, so they are asserted rather than assumed.
// ---------------------------------------------------------------------------

const DISPLAY_SRC = fs.readFileSync(path.join(__dirname, "..", "src", "core", "display.js"), "utf8");

test("display.js requires nothing but the kit's format, under Node only, so it can load as a plain browser script", () => {
    const code = DISPLAY_SRC
        .replace(/\/\*[\s\S]*?\*\//g, "")
        .replace(/(^|[^:])\/\/.*$/gm, "$1");
    const requires = [...code.matchAll(/\brequire\s*\(\s*"([^"]+)"\s*\)/g)].map(([, name]) => name);
    assert.deepEqual(requires, ["@diamonddigitaldev/electron-kit/format"]);
    assert.match(DISPLAY_SRC, /module\.exports\s*=\s*factory\(require\("@diamonddigitaldev\/electron-kit\/format"\)\)/, "must still export for Node, with the kit's format");
    assert.match(DISPLAY_SRC, /root\.display\s*=\s*factory\(root\.kit\.format\)/, "must still attach to window for the renderer, with kit.js's format");
});

test("the house's wording is the kit's: display.js keeps no copy of it", () => {
    for (const name of ["plural", "countOf", "groupDigits", "formatDuration", "formatBytes", "formatEta"]) {
        assert.ok(!new RegExp(`function ${name}\\b`).test(DISPLAY_SRC), `display.js defines ${name}`);
        assert.equal(d[name], undefined, `display.js exports ${name}`);
    }
});

test("display.js STATUS mirrors core/job.js exactly", () => {
    // display.js inlines these because it cannot import job.js.
    assert.deepEqual(d.STATUS, STATUS);
});

test("the renderer only reaches display through the global it exports", () => {
    const renderer = fs.readFileSync(path.join(__dirname, "..", "src", "renderer.js"), "utf8");
    assert.ok(!/\brequire\s*\(/.test(
        renderer.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1")
    ), "renderer.js must not call require()");
    assert.match(renderer, /window\.display/, "renderer must take display from the global");

    // Compare actual <script src> order, not raw substring positions — prose in
    // a comment can otherwise mention a filename ahead of its real tag.
    const html = fs.readFileSync(path.join(__dirname, "..", "src", "index.html"), "utf8");
    const srcs = [...html.matchAll(/<script[^>]+src="([^"]+)"/g)].map(m => m[1]);

    const displayAt = srcs.findIndex(s => s.endsWith("core/display.js"));
    assert.ok(srcs.indexOf("frame-view.js") > displayAt && srcs.indexOf("frame-view.js") < srcs.indexOf("renderer.js"),
        "renderer.js uses frame-view.js as it loads");
    const rendererAt = srcs.findIndex(s => s.endsWith("renderer.js"));

    assert.ok(displayAt !== -1, "index.html must load core/display.js");
    assert.ok(rendererAt !== -1, "index.html must load renderer.js");
    assert.ok(displayAt < rendererAt, "display.js must be loaded before renderer.js");
});

test("every target the grid can offer carries what the UI needs to render it", () => {
    for (const [ext, targets] of Object.entries(TARGETS)) {
        for (const t of targets) {
            assert.ok(t.ext && t.label && t.group, `${ext} -> target missing ext/label/group`);
            assert.equal(typeof t.sameKind, "boolean", `${ext} -> ${t.ext} missing sameKind`);
        }
    }
});

// ---------------------------------------------------------------------------
// pluralisation
//
// "1 still need a format" and "1 frames" both shipped because each call site
// wrote its own ternary. Everything counted now goes through these helpers.
// ---------------------------------------------------------------------------

test("a single extracted frame is '1 Frame', not '1 Frames'", () => {
    assert.equal(d.describeStatus({ status: STATUS.DONE, isDirectory: true, fileCount: 1 }).text, "Converted · 1 Frame");
    assert.equal(d.describeStatus({ status: STATUS.DONE, isDirectory: true, fileCount: 30 }).text, "Converted · 30 Frames");
});

test("summary agrees at one", () => {
    assert.equal(d.summarise([{ status: STATUS.DONE }]), "1 File Converted");
    assert.equal(d.summarise([{ status: STATUS.DONE }, { status: STATUS.DONE }]), "2 Files Converted");
});

/** Drop comments so an example in a doc block is not read as real code. */
function stripSource(code) {
    return code
        .replace(/\/\*[\s\S]*?\*\//g, "")
        .replace(/(^|[^:])\/\/.*$/gm, "$1");
}

test("no inline pluralisation ternaries remain in the UI code", () => {
    // Catches the `n === 1 ? "file" : "files"` shape that caused the bugs.
    const pattern = /\?\s*["'](\w+)["']\s*:\s*["']\1s["']/;
    for (const rel of ["src/renderer.js", "src/frame-view.js", "src/core/display.js"]) {
        const code = stripSource(fs.readFileSync(path.join(__dirname, "..", rel), "utf8"));
        const hit = code.match(pattern);
        assert.equal(hit, null,
            `${rel} still pluralises inline (${hit && hit[0]}) — use display.plural/countOf`);
    }
});

test("every counted string in the renderer goes through the helper", () => {
    const code = stripSource(fs.readFileSync(path.join(__dirname, "..", "src", "renderer.js"), "utf8"));
    // Template literals that interpolate a count straight before a plural noun,
    // e.g. `${n} files`, without going through countOf.
    const raw = [...code.matchAll(/\$\{(?!display\.(countOf|plural))[^}]+\}\s+(files|frames|folders)\b/g)];
    assert.deepEqual(raw.map(m => m[0]), [],
        "found a raw count followed by a plural noun — route it through display.countOf");
});

// ---------------------------------------------------------------------------
// New Job dialog
//
// The dialog is driven entirely from the format capability graph, so an
// invalid combination is unreachable rather than merely rejected on submit.
// ---------------------------------------------------------------------------

const DESCRIPTORS = formats.FORMATS;

test("dialog: an audio target offers no video controls", () => {
    const s = d.applicableSections("mp4", "mp3", DESCRIPTORS, "extract");
    assert.equal(s.video, false);
    assert.equal(s.audio, true);
    assert.equal(s.resize, false);
    assert.equal(s.image, false);
});

test("dialog: an image target offers no audio controls", () => {
    const s = d.applicableSections("jpg", "png", DESCRIPTORS, "transcode");
    assert.equal(s.audio, false);
    assert.equal(s.image, true, "a still image exposes its own quality knob");
    assert.equal(s.trim, false, "trimming a single still is meaningless");
    assert.equal(s.frames, false, "one picture in, one picture out");
});

test("dialog: an animated image target can still be trimmed", () => {
    assert.equal(d.applicableSections("mp4", "gif", DESCRIPTORS, "transcode").trim, true);
    assert.equal(d.applicableSections("mp4", "webp", DESCRIPTORS, "transcode").trim, true);
});

test("dialog: pulling frames out of a video is a span, not a trim", () => {
    // The same still target means different things depending on where it came
    // from: one picture from another picture has nothing to choose, but frames
    // from a video are entirely a question of which ones.
    const frames = d.applicableSections("mp4", "png", DESCRIPTORS, "frames");
    assert.equal(frames.frames, true);
    assert.equal(frames.trim, false, "it is offered as frames instead");

    const single = d.applicableSections("mp4", "png", DESCRIPTORS, "thumbnail");
    assert.equal(single.frames, true);

    // ...and it is not offered where there is nothing moving to pick from.
    assert.equal(d.applicableSections("png", "jpg", DESCRIPTORS, "transcode").frames, false);
});

test("dialog: an image source is never asked about audio", () => {
    // An animated GIF into MP4 transcodes into a video container, which would
    // otherwise show a full Audio section for a source that has none.
    assert.equal(d.applicableSections("gif", "mp4", DESCRIPTORS, "transcode").audio, false);
    assert.equal(d.applicableSections("png", "mp4", DESCRIPTORS, "assemble").audio, false);
    assert.equal(d.applicableSections("mp4", "mkv", DESCRIPTORS, "transcode").audio, true);
});

test("dialog: a picture target is not asked to pick a video codec", () => {
    // Exporting frames to PNG was offering an encoder preset and a target
    // bitrate above the controls that decide anything. Resizing and sampling
    // still apply, so this is narrower than hiding the section outright.
    assert.equal(d.applicableSections("mp4", "png", DESCRIPTORS, "frames").videoEncode, false);
    assert.equal(d.applicableSections("png", "jpg", DESCRIPTORS, "transcode").videoEncode, false);
    assert.equal(d.applicableSections("mp4", "gif", DESCRIPTORS, "transcode").videoEncode, false);
    assert.equal(d.applicableSections("mp4", "mkv", DESCRIPTORS, "transcode").videoEncode, true);
    assert.equal(d.applicableSections("mp4", "mp3", DESCRIPTORS, "extract").videoEncode, false);
});

test("dialog: a video target offers everything", () => {
    const s = d.applicableSections("mp4", "mp4", DESCRIPTORS, "transcode");
    assert.equal(s.video, true);
    assert.equal(s.audio, true);
    assert.equal(s.trim, true);
    assert.equal(s.resize, true);
});

test("dialog: an unknown target offers nothing rather than throwing", () => {
    const s = d.applicableSections("mp4", "nope", DESCRIPTORS, "transcode");
    assert.deepEqual(s, { video: false, videoEncode: false, audio: false, image: false, trim: false, frames: false, resize: false });
});

test("dialog: codec choices come from the container's own capabilities", () => {
    const mp4 = d.codecOptions("mp4", DESCRIPTORS, "video").map(o => o.value);
    assert.ok(mp4.includes("libx264"));
    assert.ok(!mp4.includes("libvpx-vp9"), "MP4 must not offer VP9");

    const webm = d.codecOptions("webm", DESCRIPTORS, "video").map(o => o.value);
    assert.ok(webm.includes("libvpx-vp9"));
    assert.ok(!webm.includes("libx264"), "WebM must not offer H.264");

    // Every offered codec must be one validateJob would accept.
    for (const ext of formats.SUPPORTED_EXTENSIONS) {
        for (const stream of ["video", "audio"]) {
            for (const opt of d.codecOptions(ext, DESCRIPTORS, stream)) {
                const list = stream === "audio" ? DESCRIPTORS[ext].audioCodecs : DESCRIPTORS[ext].videoCodecs;
                assert.ok(list.includes(opt.value), `${ext} offered ${opt.value} for ${stream}`);
            }
        }
    }
});

test("dialog: codecs get readable labels, unknown ones pass through", () => {
    assert.equal(d.CODEC_LABELS.libx264, "H.264");
    assert.equal(d.codecOptions("mp4", DESCRIPTORS, "audio")[0].label, "AAC");
});

test("dialog: stream copy is offered only where the container supports it", () => {
    assert.equal(d.canStreamCopy("mp4", DESCRIPTORS, "transcode"), true);
    assert.equal(d.canStreamCopy("png", DESCRIPTORS, "transcode"), false);
    assert.equal(d.canStreamCopy("nope", DESCRIPTORS, "transcode"), false);
});

test("dialog: extracting audio only copies when the stream already fits", () => {
    // Every audio container claims stream-copy support, so without the codec
    // check an AAC-carrying MP4 offers a copy into MP3, passes validation, and
    // then fails inside ffmpeg.
    const aac = { ok: true, audio: { codec: "aac" } };
    assert.equal(d.canStreamCopy("m4a", DESCRIPTORS, "extract", aac), true, "m4a carries aac");
    assert.equal(d.canStreamCopy("mp3", DESCRIPTORS, "extract", aac), false, "mp3 cannot");

    // The table names encoders, a probe names codecs, and ffmpeg's own
    // -encoders output spells out the three that differ. Comparing them raw
    // would refuse a copy that works perfectly.
    const mp3 = { ok: true, audio: { codec: "mp3" } };
    assert.equal(d.canStreamCopy("mp3", DESCRIPTORS, "extract", mp3), true, "libmp3lame is codec mp3");
    assert.equal(d.canStreamCopy("ogg", DESCRIPTORS, "extract", { ok: true, audio: { codec: "vorbis" } }), true);
    assert.equal(d.canStreamCopy("opus", DESCRIPTORS, "extract", { ok: true, audio: { codec: "opus" } }), true);
    assert.equal(d.canStreamCopy("flac", DESCRIPTORS, "extract", mp3), false, "flac cannot carry mp3");

    // Unprobed, or nothing to copy: refuse rather than offer a maybe.
    assert.equal(d.canStreamCopy("mp3", DESCRIPTORS, "extract", null), false);
    assert.equal(d.canStreamCopy("mp3", DESCRIPTORS, "extract", { ok: false }), false);
});

test("display: a frame count says roughly what you are about to get", () => {
    const meta = { ok: true, duration: 600, video: { fps: 30 } };
    assert.equal(d.describeOutput("frames", null, meta), "About 18,000 Images");
    assert.equal(d.describeOutput("frames", { start: 10, end: 15 }, meta), "About 150 Images");
    assert.equal(d.describeOutput("thumbnail", null, meta), "1 Image");

    // Nothing to say about conversions that do not make images.
    assert.equal(d.describeOutput("transcode", null, meta), null);
    assert.equal(d.describeOutput("extract", null, meta), null);

    // Nor before the probe lands, or without a frame rate to go on.
    assert.equal(d.describeOutput("frames", null, null), null);
    assert.equal(d.describeOutput("frames", null, { ok: true, duration: 10 }), null);
    assert.equal(d.describeOutput("frames", null, { ok: false }), null);
});

test("display: a frame range is clamped to the material that exists", () => {
    const meta = { ok: true, duration: 10, video: { fps: 25 } };
    assert.equal(d.estimateFrames("frames", { start: 0, end: 999 }, meta), 250);
    assert.equal(d.estimateFrames("frames", { start: 8, end: 4 }, meta), 1, "never fewer than one");
});

test("dialog: image quality descriptors carry their real range", () => {
    const jpg = d.qualityDescriptor("jpg", DESCRIPTORS);
    assert.equal(jpg.flag, "-q:v");
    assert.equal(jpg.inverted, true, "JPEG quality runs backwards");

    const webp = d.qualityDescriptor("webp", DESCRIPTORS);
    assert.equal(webp.max, 100);
    assert.equal(d.qualityDescriptor("mp4", DESCRIPTORS), null);
});

test("dialog: settings summary describes only what was changed", () => {
    assert.equal(d.summariseSettings(null), null);
    assert.equal(d.summariseSettings({}), null, "an untouched job has no summary");

    assert.equal(
        d.summariseSettings({ video: { codec: "libx264", crf: 20, width: 1280, height: 720 } }),
        "H.264 · CRF 20 · 1280×720"
    );
    assert.equal(d.summariseSettings({ video: { mode: "copy" } }), "Copy Video");
    assert.equal(d.summariseSettings({ audio: { mode: "drop" } }), "No Audio");
    assert.equal(d.summariseSettings({ video: { mode: "drop" }, audio: { mode: "copy" } }), "No Video · Copy Audio");
    // Units and names keep their own spelling.
    assert.equal(d.summariseSettings({ video: { preset: "medium", height: 720, fps: 30 } }), "Medium · auto×720 · 30 fps");
    assert.equal(d.summariseSettings({ output: { routing: "mirror" } }), "Mirrored");
    assert.equal(d.summariseSettings({ output: { routing: "custom" } }), "Custom Folder");
    assert.equal(d.summariseSettings({ audio: { codec: "aac", bitrate: 192, channels: 1 } }), "AAC · 192k · Mono");
    assert.equal(d.summariseSettings({ image: { quality: 3 } }), "Q3");
    assert.equal(d.summariseSettings({ trim: { start: 5, end: 65 } }), "Trim 0:05–1:05");
    assert.equal(d.summariseSettings({ trim: { start: 5 } }), "Trim 0:05–End");
    assert.equal(d.summariseSettings({ trim: { start: 4, end: 8.4 } }), "Trim 0:04–0:08.40", "exactly, not to the second");
    assert.equal(d.summariseSettings({ output: { nameTemplate: "{name}-web" } }), "Renamed");
    assert.equal(d.summariseSettings({ output: { nameTemplate: "{name}" } }), null, "the default is not a change");
});

// Found by QA on alpha.5. Setting only "If it already exists" and pressing
// Apply persisted correctly and reopened correctly, but produced no summary
// line — so a setting that had genuinely stuck looked like it had not, which
// is the same complaint the Apply-order bug produced for a different reason.
test("dialog: the summary describes a conflict policy, which is a change like any other", () => {
    assert.equal(d.summariseSettings({ output: { onConflict: "skip" } }), "Skip Existing");
    assert.equal(d.summariseSettings({ output: { onConflict: "overwrite" } }), "Overwrite");
    assert.equal(d.summariseSettings({ output: { onConflict: "unique" } }), "Save as New");

    assert.equal(d.summariseSettings({ output: { onConflict: "ask" } }), null,
        "ask is the default and must stay silent, like alongside and {name}");

    // It joins the rest rather than replacing it.
    assert.equal(
        d.summariseSettings({ video: { mode: "copy" }, output: { onConflict: "skip" } }),
        "Copy Video · Skip Existing"
    );
});

test("dialog: compacting drops blanks so format defaults still apply", () => {
    const compacted = d.compactSettings({
        video: { codec: "libx264", crf: null, bitrate: "", preset: "slow" },
        audio: { codec: null, bitrate: null },
        trim: { start: null, end: null },
    });
    assert.deepEqual(compacted, { video: { codec: "libx264", preset: "slow" } });
    assert.deepEqual(d.compactSettings({}), {});
    assert.deepEqual(d.compactSettings(null), {});
});

test("dialog: a compacted spec keeps zero, which is a real value", () => {
    // CRF 0 is lossless — dropping it as falsy would silently change the job.
    assert.deepEqual(d.compactSettings({ video: { crf: 0 } }), { video: { crf: 0 } });
    assert.deepEqual(d.compactSettings({ trim: { start: 0 } }), { trim: { start: 0 } });
});

// ---------------------------------------------------------------------------
// alpha.2 test-pass regressions
// ---------------------------------------------------------------------------

test("keys: the grid's keys go through the kit's guard, for Convert only, and no keydown handler of its own", () => {
    // The kit's guard (kit.keys.onKey()) is what keeps a focused <select> from
    // counting as typing (it keeps focus after an option is picked, and used to
    // swallow the next Escape, Delete or Ctrl+A anywhere in the app), a
    // checkbox from counting as one either, and a prompt or the settings dialog
    // owning the keyboard while it's open (Delete must not remove the very
    // cards being edited behind it). The kit's tests hold it to all three.
    const renderer = stripSource(fs.readFileSync(path.join(__dirname, "..", "src", "renderer.js"), "utf8"));
    assert.match(renderer, /kit\.keys\.onKey\(\(e\) => \{[\s\S]*?\}, \{ view: "convert" \}\);/,
        "the grid's Ctrl+A, Delete and Escape must go through kit.keys.onKey(), for Convert only");
    assert.ok(!/document\.addEventListener\("keydown"/.test(renderer.replace(/document\.addEventListener\("keydown", \(e\) => \{\s*if \(e\.key === "Escape" && isOpen\(\)\)/, "")),
        "the grid must not have a keydown handler of its own beside the kit's (the folder popover's Escape is its own)");
});

test("convert: an already-converted card is not resubmitted", () => {
    // Fixing one failed file and pressing Convert used to resubmit the whole
    // finished batch, colliding with every output the previous run wrote.
    // startConversion runs display.runScope (held by "the renderer runs,
    // enables and labels Convert from the same scope", below).
    const jobs = [
        { id: "fixed", targetExt: "mp4", status: STATUS.PENDING },
        { id: "done", targetExt: "mp4", status: STATUS.DONE },
    ];
    for (const selection of [new Set(), new Set(["fixed", "done"])]) {
        assert.deepEqual(d.runScope(jobs, selection).map(j => j.id), ["fixed"],
            "Convert must skip cards that already converted; Convert Again is what re-runs one");
    }
});

// ---------------------------------------------------------------------------
// A converted card: locked until Convert Again (Will, 2026-10-15). Its options
// could be changed and nothing would ever run them: Convert skips a Done card,
// and Retry was only offered on a failed one.
// ---------------------------------------------------------------------------

test("card: a converted card is locked, as a card in the run is, and nothing else is", () => {
    const inFlight = new Set(["queued"]);
    assert.equal(d.isLocked({ id: "queued", status: STATUS.PENDING }, inFlight), true);
    assert.equal(d.isLocked({ id: "a", status: STATUS.DONE }, inFlight), true);
    for (const status of [STATUS.PENDING, STATUS.ERROR, STATUS.CANCELLED, STATUS.SKIPPED]) {
        assert.equal(d.isLocked({ id: "a", status }, inFlight), false, status);
    }
});

test("card: a converted card offers Convert Again beside its folder, and only it", () => {
    const labels = (job) => d.cardActions(job).map(a => a.label);
    assert.deepEqual(labels({ status: STATUS.DONE, outputPath: "C:\\out\\clip.mp4" }), ["Show in Folder", "Convert Again"]);
    assert.deepEqual(labels({ status: STATUS.DONE, outputPath: "C:\\out\\clip", isDirectory: true }), ["Open Folder", "Convert Again"]);
    assert.deepEqual(labels({ status: STATUS.DONE, outputPath: null }), ["Convert Again"],
        "a Done card without a path can still be converted again");
    for (const job of [{ status: STATUS.DONE, outputPath: "x" }, { status: STATUS.ERROR }, { status: STATUS.RUNNING }, { status: STATUS.PENDING }]) {
        for (const { label } of d.cardActions(job)) {
            assert.match(label, /^[A-Z][a-z]*( ([A-Z][a-z]*|a|an|and|in|of|on|or|the|to))*$/, `"${label}" is in Title Case`);
        }
    }
});

test("card: Convert while it waits, Cancel until it ends, Retry if it didn't convert, as Dropgate's cards", () => {
    const only = (job, inFlight) => {
        const actions = d.cardActions(job, inFlight);
        assert.equal(actions.length, 1);
        return [actions[0].label, actions[0].variant, actions[0].disabled];
    };
    const waiting = { id: "a", status: STATUS.PENDING, targetExt: "mp4" };
    assert.deepEqual(only(waiting), ["Convert", "btn-primary", false]);
    assert.deepEqual(only({ ...waiting, targetExt: null }), ["Convert", "btn-primary", true], "greyed out: its status asks for a format");
    assert.deepEqual(only(waiting, new Set(["a"])), ["Cancel", "btn-outline-danger", false], "queued");
    assert.deepEqual(only({ ...waiting, status: STATUS.RUNNING }, new Set(["a"])), ["Cancel", "btn-outline-danger", false]);
    for (const status of [STATUS.ERROR, STATUS.CANCELLED, STATUS.SKIPPED]) {
        assert.deepEqual(only({ ...waiting, status }), ["Retry", "btn-outline-secondary", false], status);
    }
});

test("card: Convert Again sends the card back to Ready with its format and options, unlocked", () => {
    const settings = { video: { crf: 30 } };
    const job = {
        id: "a", ext: "mov", targetExt: "mp4", settings, status: STATUS.DONE, progress: 100,
        error: null, outputPath: "C:\\out\\clip", isDirectory: true, fileCount: 30,
    };
    d.reopen(job);
    assert.deepEqual(d.describeStatus(job), { text: "Ready", tone: "ready" });
    assert.equal(d.isLocked(job, new Set()), false, "its format and Advanced Options open again");
    assert.equal(job.targetExt, "mp4");
    assert.equal(job.settings, settings, "the options it converted with are kept, to change or run as they are");
    assert.deepEqual([job.progress, job.outputPath, job.isDirectory, job.fileCount], [0, null, false, 0]);
    assert.deepEqual(d.cardActions(job).map(a => a.label), ["Convert"], "its buttons go with the Converted");
});

test("card: the renderer takes the lock, the buttons and the reset from display.js", () => {
    // The renderer can't be loaded here, so this holds it to the rules above:
    // a Convert Again it wires, and no lock or reset of its own beside them.
    const renderer = stripSource(fs.readFileSync(path.join(__dirname, "..", "src", "renderer.js"), "utf8"));
    assert.match(renderer, /function isLocked\(job\) \{\s*return display\.isLocked\(job, inFlight\);\s*\}/);
    assert.match(renderer, /const wanted = display\.cardActions\(job, inFlight\);/);
    for (const id of ["convert", "cancel", "reveal", "retry", "convertAgain"]) {
        assert.match(renderer, new RegExp(`\\b${id}: \\(\\) =>`), `the card wires ${id}`);
    }
    assert.match(renderer, /convertAgain: \(\) => \{\s*reopenJob\(job\);/);
    assert.equal(renderer.match(/job\.status = "pending"/g)?.length ?? 0, 1,
        "only convertJobs sets a card pending itself; every reset is display.reopen()");
});

// ---------------------------------------------------------------------------
// Convert with cards selected (Will, 2026-12-04): the bar's run button says
// how many it will run and runs only those, as Dropgate's "Upload 2 Selected".
// Convert used to run every card whatever was selected.
// ---------------------------------------------------------------------------

const RUN_JOBS = [
    { id: "a", targetExt: "mp4", status: STATUS.PENDING },
    { id: "b", targetExt: "mp3", status: STATUS.PENDING },
    { id: "c", targetExt: "png", status: STATUS.ERROR },
    { id: "d", targetExt: "mp4", status: STATUS.DONE },
    { id: "e", targetExt: null, status: STATUS.PENDING },
];
const ids = (jobs) => jobs.map(j => j.id);

test("convert: with nothing selected, Convert runs every card with a format that hasn't converted", () => {
    assert.deepEqual(ids(d.runScope(RUN_JOBS, new Set())), ["a", "b", "c"]);
    assert.equal(d.runLabel(RUN_JOBS, new Set()), "Convert");
});

test("convert: with one card selected, Convert runs it alone and says so", () => {
    assert.deepEqual(ids(d.runScope(RUN_JOBS, new Set(["b"]))), ["b"]);
    assert.equal(d.runLabel(RUN_JOBS, new Set(["b"])), "Convert 1 Selected");
});

test("convert: with several selected, Convert runs those and counts them", () => {
    assert.deepEqual(ids(d.runScope(RUN_JOBS, new Set(["a", "b", "c"]))), ["a", "b", "c"]);
    assert.equal(d.runLabel(RUN_JOBS, new Set(["a", "b", "c"])), "Convert 3 Selected");
    assert.deepEqual(ids(d.runScope(RUN_JOBS, new Set(["c", "a"]))), ["a", "c"], "in the cards' order");
});

test("convert: the count is what it will run, never a converted card or one without a format", () => {
    const selection = new Set(["a", "d", "e"]);
    assert.deepEqual(ids(d.runScope(RUN_JOBS, selection)), ["a"]);
    assert.equal(d.runLabel(RUN_JOBS, selection), "Convert 1 Selected");
    const nothing = new Set(["d", "e"]);
    assert.deepEqual(d.runScope(RUN_JOBS, nothing), []);
    assert.equal(d.runLabel(RUN_JOBS, nothing), "Convert Selected", "no number when none of them can run");
});

test("convert: the bar's words describe the run while it runs, and every card once it's over", () => {
    const [done, first, second, left] = [STATUS.DONE, STATUS.PENDING, STATUS.PENDING, STATUS.PENDING]
        .map((status, i) => ({ id: String(i), targetExt: "mp4", status }));
    const jobs = [done, first, second, left];
    const run = [first, second];
    assert.equal(d.barSummary([first, left], [], false), "2 files queued");
    assert.equal(d.barSummary(jobs, run, true), "Converting 2 files…", "a card an earlier run converted isn't this run's");
    first.status = STATUS.RUNNING;
    assert.equal(d.barSummary(jobs, run, true), "Converting 2 files…");
    first.status = STATUS.DONE;
    second.status = STATUS.ERROR;
    assert.equal(d.barSummary(jobs, run, true), "1 File Converted · 1 Failed");
    assert.equal(d.barSummary(jobs, run, false), "2 Files Converted · 1 Failed");
});

/** As much of an element as a card's buttons and the frame need. */
class FakeElement {
    constructor() {
        this.children = [];
        this.dataset = {};
        this.heard = [];
        const classes = this.classes = new Set();
        this.classList = { toggle: (name, on) => (on ? classes.add(name) : classes.delete(name)) };
    }
    get hidden() { return this.classes.has("d-none"); }
    addEventListener(_type, fn) { this.heard.push(fn); }
    replaceChildren(...children) { this.children = children; }
    contains(other) { return this.children.includes(other); }
    querySelector() { return this.children.find((c) => !c.disabled) ?? null; }
    focus() { FakeElement.focused = this; }
    click() { if (!this.disabled) for (const fn of this.heard) fn({ stopPropagation() {} }); }
}

/**
 * Convert's own functions from renderer.js, run here on a list of jobs with
 * the page left out: `bar` is what the action bar was last given, each card
 * has its real buttons, and each api.runJob() waits in `sent` until it's
 * finished by hand.
 */
function convertHarness(statuses) {
    const renderer = fs.readFileSync(path.join(__dirname, "..", "src", "renderer.js"), "utf8").replace(/\r\n/g, "\n");
    const fn = (name) => renderer.match(new RegExp(`\\n((?:async )?function ${name}\\([^]*?\\n\\})`))[1];
    const line = (start) => renderer.split("\n").find((text) => text.startsWith(start));
    const handler = (name) => renderer.match(new RegExp(`\\n(api\\.${name}\\([^]*?\\n\\}\\);)`))[1];
    const format = require("@diamonddigitaldev/electron-kit/format");
    const parts = {};
    const cards = {};
    const calls = { sent: [], cancelled: [], cancelledAll: 0, toasts: [] };
    const context = vm.createContext({
        display: d, kit: { format, ui: { toast: (text) => calls.toasts.push(text) } }, sent: new Map(), probes: new Map(), calls,
        FRAME_CONFIRM_THRESHOLD: 1000, FORMATS: { aliases: {}, conversionMap: { wav: { type: "audio" } } },
        p: path.posix, statuses,
        $: (id) => (parts[id] ??= new FakeElement()),
        cardOf: (id) => (cards[id] ??= (() => {
            const actions = new FakeElement(), target = new FakeElement();
            return { actions, target, querySelector: (s) => (s === ".card-actions" ? actions : target) };
        })()),
        document: { createElement: () => new FakeElement(), get activeElement() { return FakeElement.focused; } },
    });
    vm.runInContext(`
        let jobs = statuses.map((status, i) => ({ id: String(i), filePath: i + ".wav", targetExt: "mp3", status, progress: 0 }));
        let selection = new Set(), converting = false, inFlight = new Set(), lastRun = [], runListed = "", bar = null, made = 0;
        let joinRunning = null, joinProgress = null, convertZone = {};
        const actionBar = { update: (state) => { bar = state; } };
        const main = {};
        const api = {
            runJob: (spec) => {
                calls.sent.push(spec);
                return new Promise((done, fail) => sent.set(spec.id, { done, fail }));
            },
            probeFile: (file) => new Promise((done, fail) => probes.set(file, { done, fail })),
            cancelJob: (id) => calls.cancelled.push(id),
            cancelConversions: () => { calls.cancelledAll++; },
            onJobProgress: (heard) => { main.progress = heard; },
            onJobStatus: (heard) => { main.status = heard; },
        };
        const orderedIds = () => jobs.map((j) => j.id);
        const samePath = (a, b) => a === b, generateId = () => "new" + made++;
        const frameCountOf = () => 0, withMirrorRoot = () => ({});
        const lockBulkControls = () => {};
        const updateCard = (job) => { if (jobs.includes(job)) renderCardActions(cardOf(job.id), job); renderActionBar(); };
        const render = () => { renderFrame(); for (const job of jobs) renderCardActions(cardOf(job.id), job); renderActionBar(); };
        ${["addFiles", "probeNewJobs", "removeJobs", "reopenJob", "renderFrame", "renderCardActions", "makeAction", "renderActionBar",
            "startConversion", "convertJobs", "cancelConversions", "applyResult", "announce", "reportIngest"].map(fn).join("\n")}
        ${line("const findJob = ")}
        ${line("const underWay = ")}
        ${["onJobProgress", "onJobStatus"].map(handler).join("\n")}
        render();
    `, context);
    const settle = () => new Promise(setImmediate);
    return {
        do: (code) => vm.runInContext(code, context),
        bar: () => vm.runInContext("bar", context),
        barShown: () => !parts["action-bar"].hidden,
        calls,
        buttons: (id) => cards[id].actions.children.map((b) => b.textContent),
        button: (id, label) => cards[id].actions.children.find((b) => b.textContent === label),
        press: (id, label) => cards[id].actions.children.find((b) => b.textContent === label).click(),
        probed: async (file, meta) => { context.probes.get(file).done(meta); await settle(); },
        finish: async (...ids) => { for (const id of ids) context.sent.get(id).done({ status: "done" }); await settle(); },
        end: async (id, status) => { context.sent.get(id).done({ status }); await settle(); },
        throws: async (id) => { context.sent.get(id).fail(new Error("gone")); await settle(); },
    };
}

test("trim: what's kept goes under the two boxes, in Advanced Options and in Join, only when it doesn't fit between them", () => {
    const renderer = fs.readFileSync(path.join(__dirname, "..", "src", "renderer.js"), "utf8").replace(/\r\n/g, "\n");
    const fn = (name) => renderer.match(new RegExp(`\\n(function ${name}\\([^]*?\\n\\})`))[1];
    // Two boxes of 120px and two gaps of 12px, beside a text of 113px: 377px in all.
    const context = vm.createContext({ getComputedStyle: () => ({ columnGap: "12px" }) });
    vm.runInContext(fn("fitKept"), context);
    const under = (clientWidth, offsetWidth, textContent = "Keeping 0:09.000") => {
        let is = null;
        const row = { clientWidth, querySelectorAll: () => [{ offsetWidth: 120 }, { offsetWidth: 120 }], classList: { toggle: (name, on) => { is = [name, on]; } } };
        context.fitKept(row, { offsetWidth, textContent });
        return is;
    };
    assert.deepEqual(under(377, 113), ["kept-under", false]);
    assert.deepEqual(under(376, 113), ["kept-under", true]);
    // A shorter text stays between them in the same space.
    assert.deepEqual(under(376, 90), ["kept-under", false]);
    assert.deepEqual(under(353, 90), ["kept-under", true]);
    // The frames line, which is wider.
    assert.deepEqual(under(494, 230), ["kept-under", false]);
    assert.deepEqual(under(493, 230), ["kept-under", true]);
    assert.deepEqual(under(200, 0, ""), ["kept-under", false], "a single frame has no line");
    assert.equal(under(0, 113), null, "a panel that isn't showing is left as it was");
    // It's asked at every width, about the longest text the file can give, and the class moves the text.
    assert.match(renderer, /new ResizeObserver\(\(\) => fitKept\(fields, ruler\)\)\.observe\(fields\);/);
    assert.match(renderer, /new ResizeObserver\(\(\) => fitKept\(keptRow, \$\("jm-trim-kept-ruler"\)\)\)\.observe\(keptRow\);/);
    assert.ok(renderer.includes('ruler.textContent = single ? "" : line(Math.floor(trimState.duration), ".000", null);'));
    assert.ok(renderer.includes('textContent: `Keeping ${display.formatTimecode(Math.floor(duration)) ?? "0:00"}.000`'));
    const css = fs.readFileSync(path.join(__dirname, "..", "src", "styles.css"), "utf8");
    assert.match(css, /\.trim-fields\.kept-under \{ flex-wrap: wrap;/);
    assert.match(css, /\.trim-fields\.kept-under \.trim-kept \{ order: 1; flex: 1 0 100%;/);
});

test("trim: what's kept is measured again whenever its text changes", () => {
    const renderer = fs.readFileSync(path.join(__dirname, "..", "src", "renderer.js"), "utf8").replace(/\r\n/g, "\n");
    const kept = { parentElement: {} }, ruler = {};
    const draw = (mode, meta) => {
        const fitted = [];
        const context = vm.createContext({
            $: (id) => id === "jm-trim-kept" ? kept : ruler, display: d,
            framesMode: () => mode !== "plain", isSingleFrame: () => mode === "single",
            trimState: { start: 2, end: 6.4, duration: 60 }, readTrim: () => ({ start: 2, end: 6.4 }), trimSample: () => ({ meta }),
            fitKept: (row, by) => fitted.push([row === kept.parentElement, by === ruler, ruler.textContent]),
        });
        vm.runInContext(`${renderer.match(/\nfunction renderKept\([^]*?\n\}/)[0]}\nrenderKept();`, context);
        assert.deepEqual(fitted, [[true, true, ruler.textContent]]);
        return [kept.textContent, ruler.textContent];
    };
    const meta = { ok: true, duration: 60, hasVideo: true, video: { fps: 25 } };
    assert.deepEqual(draw("plain", meta), ["Keeping 0:04.40", "Keeping 1:00.000"]);
    assert.deepEqual(draw("range", meta), ["Covering 0:04.40 · About 110 Images", "Covering 1:00.000 · About 1,500 Images"]);
    assert.deepEqual(draw("range", undefined), ["Covering 0:04.40", "Covering 1:00.000"]);
    assert.deepEqual(draw("single", meta), ["", ""]);
});

test("card: its Convert converts that file alone, and its Cancel stops that file alone", async () => {
    const h = convertHarness(["pending", "pending", "pending"]);
    h.press("1", "Convert");
    assert.deepEqual(h.calls.sent.map((s) => s.id), ["1"]);
    assert.deepEqual([h.buttons("0"), h.buttons("1"), h.buttons("2")], [["Convert"], ["Cancel"], ["Convert"]]);
    h.press("2", "Convert");
    h.press("1", "Cancel");
    assert.deepEqual(h.calls.cancelled, ["1"]);
    await h.end("1", "cancelled");
    assert.deepEqual([h.buttons("1"), h.buttons("2")], [["Retry"], ["Cancel"]]);
});

test("card: Retry goes back to Ready, and Convert runs it again", async () => {
    const h = convertHarness(["pending", "pending"]);
    h.press("0", "Convert");
    await h.end("0", "error");
    h.press("0", "Retry");
    assert.equal(h.calls.sent.length, 1, "Retry sends nothing itself, as Dropgate's");
    assert.deepEqual(h.buttons("0"), ["Convert"]);
    assert.equal(h.bar().summary, "2 files queued");
    assert.equal(h.bar().percent, 0);
    h.press("0", "Convert");
    assert.deepEqual(h.calls.sent.map((s) => s.id), ["0", "0"]);
});

test("card: the keyboard's focus follows the button as it changes", () => {
    const h = convertHarness(["pending"]);
    h.button("0", "Convert").focus();
    h.press("0", "Convert");
    assert.equal(FakeElement.focused, h.button("0", "Cancel"));
});

test("convert: a card's run and the bar's overlap, and no file is sent twice", async () => {
    const h = convertHarness(["pending", "pending", "pending"]);
    h.press("0", "Convert");
    assert.equal(h.bar().running, false, "the bar can still run the rest");
    assert.equal(h.bar().summary, "Converting 1 file…");
    assert.equal(h.bar().canClear, false);
    h.do(`selection = new Set(["0", "1"]); renderActionBar();`);
    assert.equal(h.bar().runLabel, "Convert 1 Selected", "the one under way isn't counted");
    h.do(`selection = new Set(["0"]); renderActionBar();`);
    assert.deepEqual([h.bar().runLabel, h.bar().canRun], ["Convert Selected", false]);

    h.do(`selection = new Set(); startConversion(); convertJobs([jobs[0], jobs[1]]);`);
    assert.deepEqual(h.calls.sent.map((s) => s.id), ["0", "1", "2"]);
    assert.notEqual(h.calls.sent[0].batch, h.calls.sent[1].batch, "each run is its own batch");
    assert.equal(h.calls.sent[1].batch, h.calls.sent[2].batch);
    assert.equal(h.bar().running, true);
    assert.equal(h.bar().summary, "Converting 3 files…");

    // The bar's run ends first: its button is Convert again, and the card's file is still counted.
    await h.finish("1", "2");
    assert.equal(h.bar().running, false);
    assert.equal(h.bar().summary, "2 Files Converted");
    assert.equal(h.bar().percent, 67);
    assert.equal(h.bar().canClear, false);
    await h.finish("0");
    assert.equal(h.bar().summary, "3 Files Converted");
    assert.equal(h.bar().percent, 100);
    assert.equal(h.bar().canClear, true);
});

test("convert: cancelling several cards together says so once", async () => {
    const h = convertHarness(["pending", "pending", "pending", "pending"]);
    for (const id of ["0", "1", "2"]) h.press(id, "Convert");
    h.do("cancelConversions();");
    assert.equal(h.calls.cancelledAll, 1);
    // Pressed again before they've stopped, it's still said once.
    await h.end("0", "cancelled");
    h.do("cancelConversions();");
    await h.end("1", "cancelled");
    await h.end("2", "cancelled");
    assert.deepEqual(h.calls.toasts, ["Conversion cancelled."]);

    // The next one is said again, by the bar's Cancel or by a card's own.
    h.press("3", "Convert");
    await h.end("3", "cancelled");
    assert.equal(h.calls.toasts.length, 2);
});

test("ingest: the message about what was added starts with a capital", () => {
    const h = convertHarness([]);
    const say = (what) => {
        h.do(`reportIngest(${JSON.stringify({ added: 0, skipped: [], duplicates: 0, truncated: false, found: 0, ...what })})`);
        return h.calls.toasts.at(-1);
    };
    const skipped = [{ path: "notes.txt", reason: "unsupported" }];
    assert.equal(say({ skipped, duplicates: 1 }), "Skipped 1, 1 already in the list.");
    assert.equal(say({ added: 2, skipped }), "Added 2 files, skipped 1.");
    assert.equal(say({ truncated: true, found: 5000 }), "Stopped at 5,000 files because the folder is very large.");
});

test("convert: a join on its own doesn't turn the bar's button into Cancel", () => {
    const h = convertHarness(["pending"]);
    h.do(`joinRunning = "join"; render();`);
    assert.deepEqual([h.bar().running, h.bar().canRun, h.bar().summary], [false, true, "1 file queued"]);
    h.do(`jobs = []; render();`);
    assert.equal(h.barShown(), false);
});

test("convert: a card sent back to Ready mid-run leaves the run, so the bar still ends full", async () => {
    const h = convertHarness(["pending", "pending"]);
    h.do("startConversion();");
    await h.end("0", "cancelled");
    h.press("0", "Retry");
    assert.equal(h.bar().summary, "Converting 1 file…");
    await h.finish("1");
    assert.equal(h.bar().percent, 100);
});

test("convert: removing every card leaves the bar and its Cancel until the files are done", async () => {
    for (const start of ["startConversion();", "convertJobs([jobs[0]]); convertJobs([jobs[1]]);"]) {
        const h = convertHarness(["pending", "pending"]);
        h.do(`${start} removeJobs(["0", "1"]);`);
        assert.equal(h.barShown(), true, start);
        assert.equal(h.bar().running, true, "with no card left, the bar's Cancel is the only one");
        assert.equal(h.bar().summary, "Converting 2 files…");
        await h.finish("0");
        assert.equal(h.barShown(), true);
        await h.finish("1");
        assert.equal(h.barShown(), false, "nothing left to say");
        assert.equal(h.bar().running, false);
    }
});

test("convert: a file removed while it converts and added again gets its card back, not a second run", async () => {
    const h = convertHarness(["pending", "pending"]);
    h.press("0", "Convert");
    h.do(`removeJobs(["0"]); addFiles(["0.wav"]);`);
    assert.deepEqual(h.do("jobs.map(j => j.id).join()"), "1,0", "a new card could be converted onto the same output");
    assert.deepEqual(h.buttons("0"), ["Cancel"]);
    h.do("startConversion();");
    assert.deepEqual(h.calls.sent.map((s) => s.id), ["0", "1"]);
    await h.finish("0", "1");
    assert.deepEqual(h.buttons("0"), ["Convert Again"]);

    // Once it's over, the file is added as new.
    h.do(`removeJobs(["0"]); addFiles(["0.wav"]);`);
    assert.equal(h.do("jobs.at(-1).id"), "new2");
});

test("convert: a card that comes back is as it was, with what was read while it was gone", async () => {
    const h = convertHarness(["pending"]);
    h.do(`jobs[0].meta = null; jobs[0].mirrorRoot = "/music"; probeNewJobs();`);
    h.press("0", "Convert");
    h.do(`removeJobs(["0"]);`);
    await h.probed("0.wav", { ok: true, durationSec: 4 });
    // Added on its own, a file comes with its own folder as the root.
    h.do(`addFiles(["0.wav"], "/music/2023");`);
    assert.equal(h.do("jobs[0].meta.durationSec"), 4, "it read \"Reading…\" for good");
    assert.equal(h.do("jobs[0].mirrorRoot"), "/music", "mirrored from the narrower folder, it would land flat");
});

test("convert: a file that couldn't be sent has failed, and isn't left converting", async () => {
    const h = convertHarness(["pending", "pending"]);
    h.do("startConversion();");
    await h.throws("0");
    assert.deepEqual([h.buttons("0"), h.buttons("1")], [["Retry"], ["Cancel"]]);
    assert.equal(h.bar().running, true, "the other one still is");
    await h.finish("1");
    assert.equal(h.do("inFlight.size"), 0);
    assert.equal(h.bar().running, false);
});

test("convert: cards removed while they convert are still counted, and the bar isn't left full of them", async () => {
    // Looked up in the cards still listed, a run of removed ones read "Converting 0 files…".
    const h = convertHarness(["pending", "pending", "pending"]);
    h.do(`selection = new Set(["0", "1"]); startConversion(); lastRun[0].status = "running"; removeJobs(["0", "1"]);`);
    assert.equal(h.bar().summary, "Converting 2 files…");
    assert.equal(h.bar().detail, "1 running");
    await h.finish("0", "1");
    assert.equal(h.bar().running, false);
    assert.equal(h.bar().summary, "1 file queued");
    assert.equal(h.bar().percent, 0, "the card left hasn't converted");
});

test("convert: what main says about a removed card still reaches the bar", () => {
    const h = convertHarness(["pending", "pending"]);
    h.do(`startConversion(); removeJobs(["0"]);`);
    h.do(`main.status({ jobId: "0", status: "running" });`);
    assert.equal(h.bar().detail, "1 running");
    h.do(`main.progress({ jobId: "0", percent: 50 });`);
    assert.equal(h.bar().percent, 25, "half of one of the run's two files");
});

test("convert: a run of the selection ends full, until files are added, during it or after", async () => {
    const after = convertHarness(["pending", "pending", "pending"]);
    after.do(`selection = new Set(["0"]); startConversion();`);
    await after.finish("0");
    assert.equal(after.bar().percent, 100);
    after.do(`addFiles(["new.wav"])`);
    assert.equal(after.bar().percent, 25);

    const during = convertHarness(["pending", "pending"]);
    during.do(`startConversion(); addFiles(["a.wav", "b.wav"]);`);
    assert.equal(during.bar().summary, "Converting 2 files…");
    await during.finish("0", "1");
    assert.equal(during.bar().percent, 50);
});

test("convert: the renderer runs, enables and labels Convert from the same scope", () => {
    const renderer = stripSource(fs.readFileSync(path.join(__dirname, "..", "src", "renderer.js"), "utf8"));
    const start = renderer.slice(renderer.indexOf("function startConversion()"));
    assert.match(start, /^function startConversion\(\) \{\s*return convertJobs\(display\.runScope\(jobs, selection, inFlight\), \{ fromBar: true \}\);/,
        "Convert runs the selection's cards, or every card with none selected");
    assert.match(renderer, /canRun: display\.runScope\(jobs, selection, inFlight\)\.length > 0,/);
    assert.match(renderer, /runLabel: display\.runLabel\(jobs, selection, inFlight\),/);
    assert.match(renderer, /const summary = display\.barSummary\(jobs, lastRun, active\);/);
    assert.match(renderer, /percent: display\.overallProgress\(lastRun\.length > 0 \? lastRun : jobs\),/);
    const selectionRender = renderer.slice(renderer.indexOf("function renderSelection()"), renderer.indexOf("function lockBulkControls()"));
    assert.match(selectionRender, /renderActionBar\(\);/, "the label follows every change of selection");
});

test("dialog: a codec pick is recorded before the controls are rebuilt", () => {
    // syncModalControls repopulates these selects from dataset.wanted, so
    // without this the user's pick was overwritten by the value the dialog
    // opened with — dropping the codec on Apply and leaving Quality stuck on
    // "Target bitrate", because the effective codec fell back to the
    // container default (mpeg4 for AVI), which has no constant-quality mode.
    const renderer = stripSource(fs.readFileSync(path.join(__dirname, "..", "src", "renderer.js"), "utf8"));
    assert.match(renderer, /dataset\.wanted = e\.target\.value/,
        "a change on the codec selects must write dataset.wanted");

    const recordAt = renderer.indexOf("dataset.wanted = e.target.value");
    const syncAt = renderer.indexOf('addEventListener("change", syncModalControls)', recordAt);
    assert.ok(recordAt !== -1 && syncAt !== -1 && recordAt < syncAt,
        "the pick must be recorded before syncModalControls rebuilds the select");
});

test("display: the renderer's mode agrees with the job model's, everywhere", () => {
    // display.js cannot require core/job.js, so effectiveMode() reimplements
    // defaultModeFor(). This is the guard that stops the two drifting — the
    // same treatment STATUS gets, and for the same reason.
    const { defaultModeFor } = require("../src/core/job");
    const metas = [
        null,
        { ok: true, isStill: true, duration: null },
        { ok: true, isStill: false, duration: 5 },
        { ok: true },
        { ok: false },
    ];

    let checked = 0;
    for (const sourceExt of formats.SUPPORTED_EXTENSIONS) {
        for (const target of TARGETS[sourceExt]) {
            for (const meta of metas) {
                const job = { ext: sourceExt, targetExt: target.ext, meta };
                assert.equal(
                    d.effectiveMode(job, TARGETS, DESCRIPTORS),
                    defaultModeFor(sourceExt, target.ext, meta),
                    `${sourceExt} -> ${target.ext} with ${JSON.stringify(meta)}`
                );
                checked++;
            }
        }
    }
    assert.ok(checked > 800, `expected the whole matrix, walked ${checked}`);
});

test("display: a mode chosen by hand is not second-guessed", () => {
    const job = { ext: "mp4", targetExt: "png", meta: { ok: true, isStill: false, duration: 60 }, settings: { mode: "thumbnail" } };
    assert.equal(d.effectiveMode(job, TARGETS, DESCRIPTORS), "thumbnail");
    assert.equal(d.effectiveMode({ ext: "mp4", targetExt: null }, TARGETS, DESCRIPTORS), null);
    assert.equal(d.effectiveMode({ ext: "mp4", targetExt: "nope" }, TARGETS, DESCRIPTORS), null);
});

// ---------------------------------------------------------------------------
// Joining
//
// The choice between the concat demuxer and the concat filter is a fact about
// the clips, not a setting. Getting it wrong in the permissive direction
// produces a file that plays wrongly rather than an error, so these compare
// the fields ffmpeg actually cares about.
// ---------------------------------------------------------------------------

function clip(over = {}) {
    return {
        ok: true, hasVideo: true, hasAudio: true,
        formatName: "mov,mp4,m4a,3gp,3g2,mj2",
        video: { codec: "h264", width: 1920, height: 1080, fpsExact: { num: 30, den: 1 },
                 timeBase: "1/15360", sar: "1:1", pixelFormat: "yuv420p" },
        audio: { codec: "aac", sampleRate: 48000, channels: 2, sampleFormat: "fltp" },
        ...over,
    };
}

test("join: identical clips are joined without re-encoding", () => {
    const result = d.compareClips([clip(), clip()]);
    assert.equal(result.compatible, true);
    assert.deepEqual(result.differences, []);
    assert.equal(d.describeJoinPlan(result).strategy, "demuxer");

    // Trimmed, they can't be: a copy would not cut on the frame chosen.
    const trimmed = d.describeJoinPlan(result, { trimmed: true });
    assert.equal(trimmed.strategy, "filter");
    assert.doesNotMatch(trimmed.headline, /These match/);
});

test("join: an .mp4 and a .mov are the same container as far as ffmpeg cares", () => {
    // ffprobe reports every name the demuxer handles, so the two are identical
    // strings here. Comparing containers with === would still be wrong for the
    // general case, which is why it is a set intersection.
    assert.equal(d.sameContainer("mov,mp4,m4a,3gp,3g2,mj2", "mov,mp4,m4a,3gp,3g2,mj2"), true);
    assert.equal(d.sameContainer("matroska,webm", "mov,mp4,m4a"), false);
    assert.equal(d.sameContainer("matroska,webm", "webm"), true);
    assert.equal(d.sameContainer(null, "mp4"), false);
});

test("join: frame rates that round the same are still different rates", () => {
    // 30000/1001 and 2997/100 both display as 29.97. Stream-copying them
    // together produces a file whose timestamps drift, so the exact rational
    // is what the comparison uses and `fps` is only ever for showing a person.
    const ntsc = clip({ video: { ...clip().video, fpsExact: { num: 30000, den: 1001 } } });
    const nearly = clip({ video: { ...clip().video, fpsExact: { num: 2997, den: 100 } } });

    const result = d.compareClips([ntsc, nearly]);
    assert.equal(result.compatible, false);
    assert.deepEqual(result.differences.map(x => x.field), ["fps"]);
    assert.equal(d.describeJoinPlan(result).strategy, "filter");

    // ...but the same rate written two ways is the same rate.
    const sixtyOverTwo = clip({ video: { ...clip().video, fpsExact: { num: 60, den: 2 } } });
    assert.equal(d.compareClips([clip(), sixtyOverTwo]).compatible, true);
});

test("join: a time base difference alone forces a re-encode", () => {
    const other = clip({ video: { ...clip().video, timeBase: "1/12800" } });
    const result = d.compareClips([clip(), other]);
    assert.equal(result.compatible, false);
    assert.deepEqual(result.differences.map(x => x.field), ["timeBase"]);
});

test("join: every mismatch is named, so the UI can say why", () => {
    const other = clip({
        video: { ...clip().video, width: 1280, height: 720, pixelFormat: "yuv422p" },
        audio: { ...clip().audio, sampleRate: 44100 },
    });
    const plan = d.describeJoinPlan(d.compareClips([clip(), other]));
    assert.equal(plan.strategy, "filter");
    assert.deepEqual(plan.reasons, ["width", "height", "pixel format", "sample rate"]);
    assert.match(plan.headline, /re-encoded/);
});

test("join: a file ffmpeg cannot read is refused rather than compared", () => {
    // probe returns { ok: false } with no `video` at all, so every field would
    // read undefined and match any other unreadable clip.
    const result = d.compareClips([clip(), { ok: false, error: "cannot read" }]);
    assert.equal(result.compatible, false);
    assert.equal(result.blocked, "unreadable");
    assert.equal(result.blockedIndex, 1);
    assert.equal(d.describeJoinPlan(result).strategy, "blocked");
});

test("join: video and audio-only files cannot be joined to each other", () => {
    const audioOnly = clip({ hasVideo: false, video: null, formatName: "mp3" });
    assert.equal(d.compareClips([clip(), audioOnly]).blocked, "mixed-kinds");

    // A silent clip onto one with sound would need a track synthesising.
    const silent = clip({ hasAudio: false, audio: null });
    assert.equal(d.compareClips([clip(), silent]).blocked, "mixed-audio");

    // Audio-only throughout is a perfectly good join.
    assert.equal(d.compareClips([audioOnly, audioOnly]).blocked, null);
});

test("join: GIF is never offered as a destination", () => {
    // Its palette pass and the concat both want -filter_complex, and the two
    // do not stack. Refused rather than half-supported.
    const targets = d.joinTargets([clip(), clip()], formats.FORMATS);
    assert.ok(!targets.includes("gif"));
    assert.ok(targets.includes("mp4"));

    const audioOnly = clip({ hasVideo: false, video: null });
    const audioTargets = d.joinTargets([audioOnly, audioOnly], formats.FORMATS);
    assert.ok(audioTargets.includes("mp3"));
    assert.ok(!audioTargets.includes("mp4"), "audio cannot be joined into a video container");
});

test("join: one clip needs no comparison", () => {
    assert.equal(d.compareClips([clip()]).compatible, true);
    assert.equal(d.compareClips([]).compatible, true);
});

test("join: matching clips are copied only into their own container, else re-encoded", () => {
    // Two WAVs copied into an MP3 is PCM in a file that can't hold it: ffmpeg
    // refused it ("Could not write header"), found by the M3 agent pass, as
    // MP3 is the first format Join offers for audio.
    const wav = { ok: true, hasVideo: false, hasAudio: true, duration: 2, formatName: "wav", audio: { codec: "pcm_s16le", sampleRate: 44100, channels: 1 } };
    const comparison = d.compareClips([wav, wav]);
    assert.equal(comparison.compatible, true);
    assert.equal(d.describeJoinPlan(comparison, { targetExt: "wav", metas: [wav, wav] }).strategy, "demuxer");
    const intoMp3 = d.describeJoinPlan(comparison, { targetExt: "mp3", metas: [wav, wav] });
    assert.equal(intoMp3.strategy, "filter");
    assert.match(intoMp3.headline, /joined into MP3, not their own format, so they'll be re-encoded/);
    const mp4 = { ...wav, formatName: "mov,mp4,m4a,3gp,3g2,mj2" };
    assert.equal(d.joinCopiesInto([mp4, mp4], "mp4"), true);
    assert.equal(d.joinCopiesInto([mp4, mp4], "mkv"), false);
    // With no target named, the comparison alone decides, as before.
    assert.equal(d.describeJoinPlan(comparison).strategy, "demuxer");
});
