"use strict";

// Two files that convert to the same output name, such as clip.mov and
// clip.avi both to clip.mp4. Whichever way they meet, neither result may be
// written over or deleted without the person being asked. Driven through the
// real runner and batches, with an ffmpeg that writes a real file: part of it
// just after it starts, and the rest when the test lets it finish.

const test = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("events");
const fs = require("fs");
const os = require("os");
const path = require("path");

const { Batches } = require("../src/core/batches");
const { JobRunner } = require("../src/core/runner");
const { createJob, createJoinJob, CONFLICT, STATUS } = require("../src/core/job");

const settle = () => new Promise((resolve) => setTimeout(resolve, 5));

function harness(t, { concurrency = 4 } = {}) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dfc-names-"));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const children = new Map();   // source name -> its ffmpeg
    const asked = [];             // the prompts shown: { name, answer(choice, all) }
    const results = {};           // source name -> { status, name }

    const batches = new Batches({
        cancelInRunner: (id) => runner.cancel(id),
        ask: (candidate) => new Promise((resolve) => {
            asked.push({ name: path.basename(candidate), answer: (choice, all = false) => resolve({ choice, all }) });
        }),
    });
    const runner = new JobRunner({
        concurrency,
        conflictResolver: (job, candidate, look) => batches.resolveConflict(job, candidate, look),
        spawn: (_ffmpeg, args) => {
            const source = path.basename(args[args.indexOf("-i") + 1]);
            const target = args[args.length - 1];
            const child = new EventEmitter();
            child.stdout = child.stderr = { setEncoding() {}, on() {} };
            child.target = target;
            child.kill = () => { child.killed = true; };
            child.succeed = () => { fs.writeFileSync(target, `all of ${source}`); child.emit("close", 0); };
            child.end = (code) => child.emit("close", code);
            // As the real one does, it creates its output a moment after it starts.
            setImmediate(() => { if (fs.existsSync(dir)) fs.writeFileSync(target, `part of ${source}`); });
            children.set(source, child);
            return child;
        },
    });

    function run(batch, id, work, kind, probing) {
        return batches.run(batch, id, async () => {
            await probing;
            const job = work();
            job.submittedAt = batches.startedAt(id);
            return new Promise((resolve) => {
                const heard = (payload) => {
                    if (payload.jobId !== id || payload.status === STATUS.RUNNING) return;
                    runner.off("status", heard);
                    resolve(payload);
                };
                runner.on("status", heard);
                runner.enqueue(job);
                runner.start();
            });
        }, kind).then((result) => {
            results[id] = { status: result.status, name: result.outputPath ? path.basename(result.outputPath) : null };
        });
    }

    /** Convert a source to `ext`, as part of a batch. Its own name is its id. */
    function convert(source, batch, { onConflict = CONFLICT.ASK, ext = "mp4", probing } = {}) {
        const inputPath = path.join(dir, source);
        if (!fs.existsSync(inputPath)) fs.writeFileSync(inputPath, `source ${source}`);
        run(batch, source, () => createJob({ id: source, inputPath, targetExt: ext, output: { onConflict } }), "conversion", probing);
    }

    /** Join two files into `name`.mp4. The first one's name is its id. */
    function join(source, name) {
        const clips = [source, "second.mov"].map((file) => {
            const inputPath = path.join(dir, file);
            fs.writeFileSync(inputPath, file);
            return { inputPath, duration: 1, stamp: fs.statSync(inputPath) };
        });
        run(source, source, () => createJoinJob({
            id: source, clips, targetExt: "mp4", output: { dir, nameTemplate: name },
        }), "join");
    }

    const read = (name) => { try { return fs.readFileSync(path.join(dir, name), "utf8"); } catch (_) { return null; } };
    const write = (name, text) => fs.writeFileSync(path.join(dir, name), text);
    const leftovers = () => fs.readdirSync(dir).filter((name) => name.includes("dfc-partial"));
    return { dir, runner, batches, children, asked, results, convert, join, read, write, leftovers };
}

test("names: two files of one run with the same output name are both kept", async (t) => {
    const h = harness(t);
    h.convert("clip.mov", "bar");
    h.convert("clip.avi", "bar");
    await settle();
    assert.deepEqual(h.asked.map((p) => p.name), ["clip.mp4"], "the second is asked about, and only the second");
    h.asked[0].answer("unique");
    await settle();
    for (const child of h.children.values()) child.succeed();
    await settle();
    assert.equal(h.read("clip.mp4"), "all of clip.mov");
    assert.equal(h.read("clip (1).mp4"), "all of clip.avi");
    assert.deepEqual(h.results, {
        "clip.mov": { status: STATUS.DONE, name: "clip.mp4" },
        "clip.avi": { status: STATUS.DONE, name: "clip (1).mp4" },
    });
});

test("names: a card's own run beside the bar's is asked about too", async (t) => {
    const h = harness(t);
    h.convert("clip.mov", "bar");
    h.convert("clip.avi", "its own");
    await settle();
    assert.equal(h.asked.length, 1);
    h.asked[0].answer("skip");
    await settle();
    h.children.get("clip.mov").succeed();
    await settle();
    assert.equal(h.results["clip.avi"].status, STATUS.SKIPPED);
    assert.equal(h.read("clip.mp4"), "all of clip.mov");
});

test("names: cancelling one of two doesn't delete the other's file", async (t) => {
    const h = harness(t);
    h.convert("clip.mov", "bar");
    h.convert("clip.avi", "its own");
    await settle();
    h.asked[0]?.answer("unique");
    await settle();
    h.children.get("clip.mov").succeed();
    h.batches.cancelJob("clip.avi");
    h.children.get("clip.avi").end(null);
    await settle();
    assert.equal(h.read("clip.mp4"), "all of clip.mov");
    assert.equal(h.read("clip (1).mp4"), null, "the cancelled one leaves nothing behind");
});

test("names: Save as New gives every file its own name, asked once for all", async (t) => {
    const h = harness(t);
    h.write("clip.mp4", "there before");
    for (const source of ["clip.mov", "clip.avi", "clip.mkv"]) h.convert(source, "bar");
    await settle();
    h.asked[0].answer("unique", true);
    await settle();
    assert.equal(h.asked.length, 1);
    for (const child of h.children.values()) child.succeed();
    await settle();
    assert.equal(h.read("clip.mp4"), "there before");
    assert.deepEqual([1, 2, 3].map((n) => h.read(`clip (${n}).mp4`)).sort(),
        ["all of clip.avi", "all of clip.mkv", "all of clip.mov"]);
});

test("names: the Save as New setting never picks a name another file is being written to", async (t) => {
    const h = harness(t);
    h.convert("clip.mov", "bar", { onConflict: CONFLICT.UNIQUE });
    h.convert("clip.avi", "its own", { onConflict: CONFLICT.UNIQUE });
    await settle();
    for (const child of h.children.values()) child.succeed();
    await settle();
    assert.equal(h.read("clip.mp4"), "all of clip.mov");
    assert.equal(h.read("clip (1).mp4"), "all of clip.avi");
    assert.equal(h.asked.length, 0);
});

test("names: Overwrite, for all, covers the files that were there and not this run's own results", async (t) => {
    const h = harness(t);
    h.write("clip.mp4", "there before");
    h.write("other.mp4", "there before");
    for (const source of ["clip.mov", "clip.avi", "other.mov"]) h.convert(source, "bar");
    await settle();
    h.asked[0].answer("overwrite", true);
    await settle();
    assert.deepEqual(h.asked.map((p) => p.name), ["clip.mp4", "clip.mp4"], "clip.avi would replace clip.mov's result");
    h.asked[1].answer("unique");
    await settle();
    assert.equal(h.asked.length, 2, "a file that was there before takes the answer");
    for (const child of h.children.values()) child.succeed();
    await settle();
    assert.equal(h.read("clip.mp4"), "all of clip.mov");
    assert.equal(h.read("clip (1).mp4"), "all of clip.avi");
    assert.equal(h.read("other.mp4"), "all of other.mov");
});

for (const concurrency of [1, 4]) {
    test(`names: the Overwrite setting asks before replacing this run's own result, ${concurrency} at a time`, async (t) => {
        const h = harness(t, { concurrency });
        h.convert("clip.mov", "bar", { onConflict: CONFLICT.OVERWRITE });
        h.convert("clip.avi", "bar", { onConflict: CONFLICT.OVERWRITE });
        await settle();
        if (concurrency === 1) {
            h.children.get("clip.mov").succeed();
            await settle();
        }
        assert.deepEqual(h.asked.map((p) => p.name), ["clip.mp4"]);
        h.asked[0].answer("unique");
        await settle();
        if (concurrency > 1) h.children.get("clip.mov").succeed();
        h.children.get("clip.avi").succeed();
        await settle();
        assert.equal(h.read("clip.mp4"), "all of clip.mov");
        assert.equal(h.read("clip (1).mp4"), "all of clip.avi");
    });
}

test("names: the Overwrite setting still replaces an earlier run's result without asking", async (t) => {
    const h = harness(t);
    h.convert("clip.mov", "first", { onConflict: CONFLICT.OVERWRITE });
    await settle();
    h.children.get("clip.mov").succeed();
    await settle();
    h.convert("clip.avi", "second", { onConflict: CONFLICT.OVERWRITE });
    await settle();
    assert.equal(h.asked.length, 0);
    h.children.get("clip.avi").succeed();
    await settle();
    assert.equal(h.read("clip.mp4"), "all of clip.avi");
});

test("names: Overwrite, once asked, waits for the file it replaces to be finished", async (t) => {
    const h = harness(t);
    h.convert("clip.mov", "bar");
    h.convert("clip.avi", "its own");
    await settle();
    h.asked[0].answer("overwrite");
    await settle();
    h.children.get("clip.avi").succeed();
    await settle();
    assert.deepEqual([h.read("clip.mp4"), h.read("clip.dfc-partial.mp4")], [null, "part of clip.mov"], "still being written");
    assert.equal(h.results["clip.avi"], undefined);
    h.children.get("clip.mov").succeed();
    await settle();
    assert.equal(h.read("clip.mp4"), "all of clip.avi", "the answer was to replace it");
    assert.equal(h.results["clip.avi"].status, STATUS.DONE);
    assert.deepEqual(h.leftovers(), []);
});

test("names: a cancelled file doesn't take the one waiting to replace it with it", async (t) => {
    const h = harness(t);
    h.convert("clip.mov", "bar");
    h.convert("clip.avi", "its own");
    await settle();
    h.asked[0].answer("overwrite");
    await settle();
    h.children.get("clip.avi").succeed();
    h.batches.cancelJob("clip.mov");
    h.children.get("clip.mov").end(null);
    await settle();
    assert.equal(h.read("clip.mp4"), "all of clip.avi");
    assert.equal(h.results["clip.mov"].status, STATUS.CANCELLED);
});

test("names: a file waiting to replace another can be cancelled", async (t) => {
    const h = harness(t);
    h.convert("clip.mov", "bar");
    h.convert("clip.avi", "its own");
    await settle();
    h.asked[0].answer("overwrite");
    await settle();
    h.children.get("clip.avi").succeed();
    h.batches.cancelJob("clip.avi");
    await settle();
    assert.equal(h.results["clip.avi"]?.status, STATUS.CANCELLED, "its ffmpeg has already ended, so nothing else would settle it");
    h.children.get("clip.mov").succeed();
    await settle();
    assert.equal(h.read("clip.mp4"), "all of clip.mov");
    assert.deepEqual(h.leftovers(), []);
});

test("names: two files replacing the same one don't share a part-written file", async (t) => {
    const h = harness(t);
    h.write("clip.mp4", "there before");
    h.convert("clip.mov", "bar");
    h.convert("clip.avi", "its own");
    await settle();
    h.asked[0].answer("overwrite");
    // Answered before either has created its file, as "Overwrite" twice in a hurry is.
    for (let i = 0; i < 100 && h.asked.length < 2; i++) await null;
    h.asked[1].answer("overwrite");
    await settle();
    assert.equal(h.asked.length, 2, "asked once for each file, not again");
    assert.notEqual(h.children.get("clip.mov").target, h.children.get("clip.avi").target);
    h.children.get("clip.avi").succeed();
    h.children.get("clip.mov").end(1);
    await settle();
    assert.equal(h.results["clip.mov"].status, STATUS.ERROR);
    assert.equal(h.read("clip.mp4"), "all of clip.avi");
    assert.deepEqual(h.leftovers(), []);
});

test("names: Overwrite said of the old file is asked again if another job has replaced it meanwhile", async (t) => {
    const h = harness(t);
    h.write("clip.mp4", "there before");
    h.convert("clip.mov", "bar");
    await settle();
    h.convert("clip.avi", "its own", { onConflict: CONFLICT.OVERWRITE });
    await settle();
    h.children.get("clip.avi").succeed();
    await settle();
    h.asked[0].answer("overwrite");
    await settle();
    assert.equal(h.asked.length, 2);
    assert.equal(h.read("clip.mp4"), "all of clip.avi");
    h.asked[1].answer("unique");
    await settle();
    h.children.get("clip.mov").succeed();
    await settle();
    assert.equal(h.read("clip (1).mp4"), "all of clip.mov");
});

test("names: the Skip setting asks about another file's result, which may yet fail", async (t) => {
    const h = harness(t);
    h.convert("clip.mov", "bar", { onConflict: CONFLICT.SKIP });
    h.convert("clip.avi", "bar", { onConflict: CONFLICT.SKIP });
    await settle();
    assert.equal(h.results["clip.avi"], undefined, "skipped for a file that isn't there");
    assert.deepEqual(h.asked.map((p) => p.name), ["clip.mp4"]);
    h.children.get("clip.mov").end(1);
    await settle();
    h.asked[0].answer("unique");
    await settle();
    h.children.get("clip.avi").succeed();
    await settle();
    assert.equal(h.read("clip.mp4"), "all of clip.avi", "the name is free again");
});

test("names: Skip, for all, said of a file that was there, doesn't cover this run's results", async (t) => {
    const h = harness(t);
    h.write("other.mp4", "there before");
    for (const source of ["other.mov", "clip.mov", "clip.avi", "clip.mkv"]) h.convert(source, "bar");
    await settle();
    h.asked[0].answer("skip", true);
    await settle();
    assert.deepEqual(h.asked.map((p) => p.name), ["other.mp4", "clip.mp4"]);
    h.asked[1].answer("skip", true);
    await settle();
    assert.equal(h.asked.length, 2, "said of a result, it covers the rest of them");
    assert.equal(h.results["clip.mkv"].status, STATUS.SKIPPED);
});

test("names: Save as New, for all, covers this run's results too", async (t) => {
    const h = harness(t);
    h.write("other.mp4", "there before");
    for (const source of ["other.mov", "clip.mov", "clip.avi"]) h.convert(source, "bar");
    await settle();
    h.asked[0].answer("unique", true);
    await settle();
    assert.equal(h.asked.length, 1);
    for (const child of h.children.values()) child.succeed();
    await settle();
    assert.equal(h.read("clip.mp4"), "all of clip.mov");
    assert.equal(h.read("clip (1).mp4"), "all of clip.avi");
});

test("names: Overwrite, for all, said of a result doesn't undo Skip, for all, said of the files that were there", async (t) => {
    const h = harness(t, { concurrency: 8 });
    h.write("a.mp4", "there before");
    h.write("z.mp4", "there before");
    for (const source of ["a.mov", "clip.mov", "clip.avi", "z.mov"]) h.convert(source, "bar");
    await settle();
    h.asked[0].answer("skip", true);
    await settle();
    assert.equal(h.asked[1].name, "clip.mp4");
    h.asked[1].answer("overwrite", true);
    await settle();
    for (const child of h.children.values()) child.succeed();
    await settle();
    assert.equal(h.results["z.mov"].status, STATUS.SKIPPED);
    assert.equal(h.read("z.mp4"), "there before");
    assert.equal(h.read("clip.mp4"), "all of clip.avi");
});

for (const [choice, status] of [["unique", STATUS.DONE], ["skip", STATUS.SKIPPED]]) {
    test(`names: ${choice}, for all, takes over from an earlier Overwrite, for all`, async (t) => {
        const h = harness(t, { concurrency: 8 });
        h.write("a.mp4", "there before");
        h.write("z.mp4", "there before");
        for (const source of ["a.mov", "clip.mov", "clip.avi", "z.mov"]) h.convert(source, "bar");
        await settle();
        h.asked[0].answer("overwrite", true);
        await settle();
        h.asked[1].answer(choice, true);
        await settle();
        for (const child of h.children.values()) child.succeed();
        await settle();
        assert.equal(h.asked.length, 2);
        assert.equal(h.read("a.mp4"), "all of a.mov");
        assert.equal(h.read("z.mp4"), "there before");
        assert.equal(h.results["z.mov"].status, status);
    });
}

for (const [setting, status, kept] of [[CONFLICT.SKIP, STATUS.SKIPPED, "there before"], [CONFLICT.OVERWRITE, STATUS.DONE, "all of clip.avi"]]) {
    test(`names: a card set to ${setting} keeps to it once only the file that was there is left`, async (t) => {
        const h = harness(t, { concurrency: 8 });
        h.write("clip.mp4", "there before");
        h.write("other.mp4", "there before");
        h.convert("other.mov", "bar");
        h.convert("clip.mov", "bar", { onConflict: CONFLICT.OVERWRITE });
        h.convert("clip.avi", "bar", { onConflict: setting });
        await settle();
        h.children.get("clip.mov").end(1);
        await settle();
        // The opposite of the card's own setting.
        h.asked[0].answer(setting === CONFLICT.SKIP ? "overwrite" : "skip", true);
        await settle();
        h.children.get("clip.avi")?.succeed();
        await settle();
        assert.equal(h.asked.length, 1);
        assert.equal(h.results["clip.avi"].status, status);
        assert.equal(h.read("clip.mp4"), kept);
    });
}

test("names: a prompt waiting its turn isn't shown once its name is free", async (t) => {
    const h = harness(t, { concurrency: 8 });
    for (const source of ["clip.mov", "foo.mov", "clip.avi", "foo.avi"]) h.convert(source, "bar");
    await settle();
    h.children.get("foo.mov").end(1);
    await settle();
    h.asked[0].answer("unique");
    await settle();
    assert.equal(h.asked.length, 1);
    h.children.get("foo.avi").succeed();
    await settle();
    assert.equal(h.read("foo.mp4"), "all of foo.avi");
});

test("names: a resolver that keeps saying write can't replace a result, or go round for good", async (t) => {
    const h = harness(t);
    let calls = 0;
    h.runner.conflictResolver = async () => {
        if (++calls > 50) throw new Error("asked without end");
        return { action: "write" };
    };
    h.convert("clip.mov", "bar");
    h.convert("clip.avi", "bar");
    await settle();
    for (const child of h.children.values()) child.succeed();
    await settle();
    assert.equal(calls, 2);
    assert.equal(h.read("clip.mp4"), "all of clip.mov");
    assert.equal(h.read("clip (1).mp4"), "all of clip.avi");
});

test("names: a file finished while a later one's details were read is still this run's result", async (t) => {
    const h = harness(t);
    let probed;
    h.convert("clip.avi", "bar", { onConflict: CONFLICT.OVERWRITE, probing: new Promise((resolve) => { probed = resolve; }) });
    h.convert("clip.mov", "bar", { onConflict: CONFLICT.OVERWRITE });
    await settle();
    h.children.get("clip.mov").succeed();
    await settle();
    probed();
    await settle();
    assert.deepEqual(h.asked.map((p) => p.name), ["clip.mp4"]);
});

test("names: an ffmpeg that fails and then closes leaves the file that took its name", async (t) => {
    const h = harness(t);
    h.convert("clip.mov", "bar");
    await settle();
    const failed = h.children.get("clip.mov");
    failed.emit("error", new Error("gone"));
    await settle();
    h.convert("clip.avi", "its own");
    await settle();
    failed.end(-1);
    await settle();
    assert.equal(h.results["clip.mov"].status, STATUS.ERROR);
    assert.equal(h.read("clip.dfc-partial.mp4"), "part of clip.avi");
    h.children.get("clip.avi").succeed();
    await settle();
    assert.equal(h.read("clip.mp4"), "all of clip.avi");
});

test("names: two sets of frames with the same name go into folders of their own", async (t) => {
    const h = harness(t);
    h.convert("clip.mov", "bar", { ext: "png" });
    h.convert("clip.avi", "bar", { ext: "png" });
    await settle();
    assert.deepEqual(h.asked.map((p) => p.name), ["clip"]);
    h.asked[0].answer("unique");
    await settle();
    for (const child of h.children.values()) child.succeed();
    await settle();
    assert.deepEqual([h.results["clip.mov"].name, h.results["clip.avi"].name], ["clip", "clip (1)"]);
});

test("names: a join and a conversion with the same output name are both kept", async (t) => {
    const h = harness(t);
    h.convert("clip.mov", "bar");
    h.join("first.mov", "clip");
    await settle();
    assert.deepEqual(h.asked.map((p) => p.name), ["clip.mp4"]);
    h.asked[0].answer("unique");
    await settle();
    for (const child of h.children.values()) child.succeed();
    await settle();
    assert.equal(h.read("clip.mp4"), "all of clip.mov");
    assert.equal(h.results["first.mov"].name, "clip (1).mp4");
    assert.match(h.read("clip (1).mp4"), /^all of /);
});

test("names: a join that waits to replace a file is kept, whatever happens to its clips meanwhile", async (t) => {
    // Its clip is the file being replaced, which the conversion changes, or it's deleted.
    for (const [name, meanwhile] of [["clip.mp4", () => {}], ["first.mov", (h) => fs.rmSync(path.join(h.dir, "first.mov"))]]) {
        const h = harness(t);
        h.convert("clip.mov", "bar", { onConflict: CONFLICT.OVERWRITE });
        await settle();
        h.join(name, "clip");
        await settle();
        h.asked[0].answer("overwrite");
        await settle();
        h.children.get(name).succeed();
        await settle();
        assert.equal(h.results[name], undefined, `${name}: it waits`);
        meanwhile(h);
        h.children.get("clip.mov").succeed();
        await settle();
        assert.equal(h.results[name].status, STATUS.DONE, name);
        assert.match(h.read("clip.mp4"), /^all of (?!clip\.mov)/, name);
        assert.deepEqual(h.leftovers(), [], name);
    }
});

test("names: a conversion started while a join writes the same name is asked about", async (t) => {
    const h = harness(t);
    h.join("first.mov", "clip");
    await settle();
    h.convert("clip.mov", "its own", { onConflict: CONFLICT.OVERWRITE });
    await settle();
    assert.deepEqual(h.asked.map((p) => p.name), ["clip.mp4"]);
});

test("names: names that differ only in case are the same file on Windows and macOS", { skip: process.platform === "linux" }, async (t) => {
    const h = harness(t);
    h.convert("clip.mov", "bar");
    h.convert("CLIP.avi", "bar");
    await settle();
    assert.equal(h.asked.length, 1);
});
