"use strict";

// The trim pictures' own logic, in frame-view.js: a page script, so it is run
// here with stand-ins for the few things of the page it touches.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const vm = require("vm");

const source = fs.readFileSync(path.join(__dirname, "..", "src", "frame-view.js"), "utf8");
const pause = (ms) => new Promise(resolve => setTimeout(resolve, ms));

/** frame-view.js, with `previewFrame` answering for the main process. */
function load(previewFrame = async () => null) {
    const context = vm.createContext({ api: { previewFrame }, setTimeout, clearTimeout });
    vm.runInContext(`${source}\nthis.out = { framePreviewer, neighbourPoint, evenlySpaced };`, context);
    return context.out;
}

const frames = (...points) => points.map(point => ({ point, time: point, data: `picture ${point}` }));
const trimOf = (span, { single = false, filePath = "a.mp4" } = {}) => ({
    source: () => ({ filePath, meta: { duration: span.duration, video: { fps: 25 } } }),
    single: () => single,
    span: () => span,
    spec: () => ({ start: span.start || null, end: span.end >= span.duration ? null : span.end }),
});

test("stepping: the next and previous frames are the source's own, not the frame rate's", () => {
    const { neighbourPoint } = load();
    const span = { start: 1.5, end: 8, duration: 10 };
    const reply = { frames: frames(0.9, 1.5, 1.512, 4), index: 1, opens: false, closes: false };
    assert.equal(neighbourPoint(reply, trimOf(span), "start", 1), 1.512);
    assert.equal(neighbourPoint(reply, trimOf(span), "start", -1), 0.9);
});

test("stepping: an end stops at the other end, and at the clip's own", () => {
    const { neighbourPoint } = load();
    const span = { start: 1, end: 1.04, duration: 2 };
    const reply = { frames: frames(1, 1.04, 1.08), index: 0, opens: true, closes: false };
    assert.equal(neighbourPoint(reply, trimOf(span), "start", 1), null, "the start would reach the end");
    assert.equal(neighbourPoint(reply, trimOf(span), "start", -1), null, "nothing before the first frame");
    assert.equal(neighbourPoint(reply, trimOf(span, { single: true }), "start", 1), 1.04, "a single frame has no other end");

    // The end's own frames: each one's point is where the next begins, and the
    // last one's is the end of the clip.
    const ends = { frames: [{ point: 1.04, time: 1 }, { point: 1.08, time: 1.04 }, { point: null, time: 1.08 }], index: 0, opens: false, closes: true };
    assert.equal(neighbourPoint(ends, trimOf(span), "end", 1), 1.08);
    assert.equal(neighbourPoint({ ...ends, index: 1 }, trimOf({ ...span, end: 1.08 }), "end", 1), 2);
    assert.equal(neighbourPoint({ ...ends, index: 2 }, trimOf({ ...span, end: 2 }), "end", 1), null);
});

test("stepping: past what has been read isn't mistaken for the end of the clip", () => {
    const { neighbourPoint } = load();
    const reply = { frames: frames(1, 1.04), index: 1, opens: false, closes: false };
    assert.equal(neighbourPoint(reply, trimOf({ start: 1.04, end: 5, duration: 9 }), "start", 1), undefined);
    assert.equal(neighbourPoint(null, trimOf({ start: 1.04, end: 5, duration: 9 }), "start", 1), undefined);
});

test("stepping: two frames inside one millisecond don't stop it", () => {
    const { neighbourPoint } = load();
    const reply = { frames: frames(1, 1, 1.04), index: 0, opens: false, closes: false };
    assert.equal(neighbourPoint(reply, trimOf({ start: 1, end: 5, duration: 9 }), "start", 1), 1.04);
});

test("stepping: an uneven source is told from an even one, rounding aside", () => {
    const { evenlySpaced } = load();
    const at = (...times) => ({ frames: times.map(time => ({ time })) });
    assert.equal(evenlySpaced(at(1, 1.033, 1.067, 1.1), 1001 / 30000), true, "29.97 in whole milliseconds");
    assert.equal(evenlySpaced(at(1, 1.04, 1.5), 0.04), false);
    assert.equal(evenlySpaced(null, 0.04), true, "nothing read, so nothing says otherwise");
});

// The dialog's own part of it is in renderer.js, which can't be loaded whole
// here: these run its functions by themselves.
const renderer = fs.readFileSync(path.join(__dirname, "..", "src", "renderer.js"), "utf8").replace(/\r\n/g, "\n");
const page = fs.readFileSync(path.join(__dirname, "..", "src", "index.html"), "utf8");
function fromRenderer(names, globals) {
    const code = names.map((name) => {
        const found = new RegExp(`^(async )?function ${name}\\([\\s\\S]*?^}`, "m").exec(renderer);
        assert.ok(found, `${name}() is in renderer.js`);
        return found[0];
    });
    const context = vm.createContext(globals);
    vm.runInContext(`${code.join("\n")}\nthis.out = { ${names.join()} };`, context);
    return context.out;
}

test("single frame: untouched it has no position, so each file's own middle is taken; 0:00 is the first", () => {
    const trimState = { start: 5, end: 10, duration: 10, available: true, middle: true };
    let single = true;
    const { readTrim } = fromRenderer(["readTrim"], { trimState, isSingleFrame: () => single });
    assert.equal(readTrim().start, null);
    Object.assign(trimState, { start: 0, middle: false });
    assert.equal(readTrim().start, 0);
    single = false;
    assert.equal(readTrim().start, null, "a span from 0:00 starts where the file does");
});

test("the range's end is kept through Single Frame, and through any other choice in the dialog", () => {
    const trimState = { duration: 0, start: 0, end: 0, rangeEnd: null, available: false, placed: false, middle: false };
    let single = false, duration = 10;
    const none = () => {}, box = { classList: { toggle: none } };
    const { setupTrim, setTrimPoint, readTrim } = fromRenderer(["setupTrim", "setTrimPoint", "readTrim"], {
        trimState, isSingleFrame: () => single, trimScopeDuration: () => duration, trimSample: () => ({ meta: { duration } }), $: () => box,
        setTrimEntryError: none, renderTrim: none, requestFramePreviews: none, schedulePreview: none,
    });
    const span = () => { const { start, end } = readTrim(); return [start, end]; };
    setupTrim();
    assert.deepEqual(span(), [null, null], "the whole file");

    setTrimPoint("start", 2);
    setTrimPoint("end", 6);
    setupTrim();   // another codec, or another format
    assert.deepEqual(span(), [2, 6]);

    single = true;
    setupTrim();
    assert.deepEqual([trimState.end, ...span()], [10, 2, null], "one frame can go anywhere in the file");
    single = false;
    setupTrim();
    assert.deepEqual(span(), [2, 6]);

    // Moved within the range, the frame is its new start. Moved past the end, there's no range left.
    single = true;
    setupTrim();
    setTrimPoint("start", 4);
    single = false;
    setupTrim();
    assert.deepEqual(span(), [4, 6]);
    single = true;
    setupTrim();
    setTrimPoint("start", 8);
    single = false;
    setupTrim();
    assert.deepEqual(span(), [8, null]);

    setTrimPoint("end", 9);
    duration = 7;
    setupTrim();
    assert.equal(trimState.end, 7, "never past the file's own");
});

test("bulk edit: the trim shows the longest file, which its slider runs the length of", () => {
    const jobs = [{ id: "a", meta: { ok: true, duration: 10 } }, { id: "b", meta: { ok: true, duration: 60 } }, { id: "c", meta: { ok: true, duration: 90 } }];
    const { trimSample } = fromRenderer(["trimSample"], { jobs, modalScope: ["a", "b"], trimState: { duration: 60 }, modalSample: () => jobs[0] });
    assert.equal(trimSample().id, "b");
});

test("join: trimming any clip changes the plan", () => {
    const seen = [];
    const joinClips = [{ trim: { start: null, end: null } }, { trim: { start: null, end: null } }];
    const { joinPlan } = fromRenderer(["isJoinClipTrimmed", "joinPlan"], {
        joinClips, $: () => ({ value: "mp4" }),
        display: { compareClips: () => ({}), describeJoinPlan: (_c, options) => { seen.push(options.trimmed); } },
    });
    joinPlan([]);
    joinClips[1].trim.end = 4;
    joinPlan([]);
    assert.deepEqual(seen, [false, true]);
});

test("the dialog says what was agreed", () => {
    const words = page.replace(/\s+/g, " ");
    for (const text of ["> Frames in Range <", "> Single Frame <", ">Copying can keep a few extra frames.<"]) assert.ok(words.includes(text), text);
    assert.ok(!page.includes("jm-frames-estimate"), "the count is over the slider");
    assert.doesNotMatch(renderer, /This frame/);
});

/** An <img> in its figure, as far as the previewer looks. */
function picture() {
    const classes = new Set();
    return {
        dataset: {}, src: "", classes,
        removeAttribute() { this.src = ""; },
        closest: () => ({ classList: { add: c => classes.add(c), remove: c => classes.delete(c) } }),
    };
}

test("previews: the last picture stays, waiting, until its own next one lands", async () => {
    const asked = [];
    const { framePreviewer } = load((request) => new Promise(answer => asked.push({ request, answer })));
    const paint = framePreviewer(), img = picture();
    const answer = (i, name) => asked[i].answer({ frames: [{ data: name }], index: 0 });

    const span = { start: 1, end: 5, duration: 10 };
    paint(trimOf(span), [[img, "start"]]);
    await pause(300);
    answer(0, "one");
    await pause(5);
    assert.deepEqual([img.src, img.classes.has("waiting")], ["one", false]);

    span.start = 2;
    paint(trimOf(span), [[img, "start"]]);
    await pause(300);
    assert.deepEqual([img.src, img.classes.has("waiting")], ["one", true]);

    // Moved on before the second landed: it's a late one, and is dropped.
    span.start = 3;
    paint(trimOf(span), [[img, "start"]]);
    answer(1, "two");
    await pause(300);
    assert.deepEqual([img.src, img.classes.has("waiting")], ["one", true]);
    assert.equal(asked[2].request.start, 3);
    answer(2, "three");
    await pause(5);
    assert.deepEqual([img.src, img.classes.has("waiting")], ["three", false]);
});

test("previews: moving one end leaves the other's picture alone, and another file's is never left up", async () => {
    const { framePreviewer } = load(async ({ which, start, end }) => ({ frames: [{ data: `${which} ${start} ${end}` }], index: 0 }));
    const paint = framePreviewer(), first = picture(), last = picture();
    const span = { start: 1, end: 5, duration: 10 };
    const both = [[first, "start"], [last, "end"]];
    paint(trimOf(span), both);
    await pause(300);

    span.start = 2;
    paint(trimOf(span), both);
    await pause(200);
    assert.deepEqual([first.classes.has("waiting"), last.classes.has("waiting")], [true, false]);
    await pause(100);
    assert.equal(first.src, "start 2 5");

    paint(trimOf(span, { filePath: "b.mp4" }), both);
    assert.deepEqual([first.src, last.src], ["", ""]);
});
