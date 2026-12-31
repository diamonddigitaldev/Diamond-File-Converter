"use strict";

// Wiring guards for main.js: the conflict policy, the settings migration,
// Credits, the theme, the menu and the preview. (Version comparison and the
// updater are the kit's now, with their tests; test/kit.test.js checks DFC
// takes them.)

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");

// ---------------------------------------------------------------------------
// Conflict policy wiring
//
// The resolver in main.js was unreachable because the job was built without
// the user's conflict setting, so createJob's default silently renamed every
// collision to "name (1).ext". The prompt is only reachable if the setting is
// actually threaded through.
// ---------------------------------------------------------------------------

test("conflict: the documented default is to ask, not to rename silently", () => {
    const { SETTINGS_DEFAULTS } = require("../src/constants");
    const { createJob, CONFLICT } = require("../src/core/job");

    assert.equal(SETTINGS_DEFAULTS.onConflict, "ask");
    assert.equal(createJob({ inputPath: "a.mp4", targetExt: "mkv" }).output.onConflict, CONFLICT.ASK);
});

// A wiring guard, not a behaviour test — it reads main.js as text and can only
// say the two ends are still tied together. It stays because untying them is
// the exact bug that shipped in alpha.1, and main has no seam to test through.
// The behaviour on the other side of this wiring is in test/runner.test.js.
test("conflict: main.js still threads the user's setting into the job", () => {
    const main = fs.readFileSync(path.join(__dirname, "..", "src", "main.js"), "utf8");
    assert.match(main, /onConflict:\s*settings\.onConflict/,
        "main.js must pass settings.onConflict into createJob, or the prompt is unreachable");
    assert.match(main, /conflictResolver:\s*resolveConflict/,
        "the runner must be given the resolver");
    assert.match(main, /function resolveConflict\(job, candidatePath, look\) \{\s*return batches\.resolveConflict\([^;]+, look\);/,
        "without look, Overwrite for all covers this run's own results");
    assert.match(main, /job\.submittedAt = batches\.startedAt\(job\.id\);[^]*?active\.enqueue\(job\);/,
        "timed from the press, not from when its details had been read");
});

// ---------------------------------------------------------------------------
// The other half of the same defect, found by QA on alpha.5 and reproduced by
// driving the running app. The card's own conflict choice was being defeated by
// a settings key v1 wrote and 2.0 has no screen for: an install carrying
// onConflict "unique" renamed every collision silently, whatever the card said
// and however many times the prompt was asked for.
// ---------------------------------------------------------------------------

test("settings: the keys 2.0 cannot reach are pruned, and nothing else is", () => {
    const { pruneLegacySettings } = require("../src/constants");

    const { settings, removed } = pruneLegacySettings({
        outputRouting: "alongside",
        outputDir: null,
        nameTemplate: "{name}",
        onConflict: "unique",
        navCollapsed: true,
        concurrency: 3,
        scan: { recursive: false },
    });

    assert.deepEqual(settings, { navCollapsed: true, concurrency: 3, scan: { recursive: false } });
    assert.deepEqual(removed.sort(), ["nameTemplate", "onConflict", "outputDir", "outputRouting"]);
});

test("settings: pruning survives an empty or missing object", () => {
    const { pruneLegacySettings } = require("../src/constants");

    assert.deepEqual(pruneLegacySettings(undefined), { settings: {}, removed: [] });
    assert.deepEqual(pruneLegacySettings(null), { settings: {}, removed: [] });
    assert.deepEqual(pruneLegacySettings({}), { settings: {}, removed: [] });
});

test("settings: the input is not mutated", () => {
    const { pruneLegacySettings } = require("../src/constants");

    const original = { onConflict: "unique", navCollapsed: true };
    pruneLegacySettings(original);
    assert.deepEqual(original, { onConflict: "unique", navCollapsed: true });
});

// The real-world shape this had to survive: electron-store's `defaults` replace
// the whole `settings` key the moment anything writes to it, and the renderer
// only ever writes `scan` and `navCollapsed`. Reading the key raw then hands
// back an object missing everything else, while `?? SETTINGS_DEFAULTS` never
// fires because the object it guards is present. Merging is the fix, and this
// pins the direction of the merge — persisted values must win over defaults.
test("settings: defaults fill the gaps a partial saved object leaves", () => {
    const { SETTINGS_DEFAULTS } = require("../src/constants");

    const persisted = { navCollapsed: true, scan: { recursive: false } };
    const merged = { ...SETTINGS_DEFAULTS, ...persisted };

    assert.equal(merged.onConflict, "ask", "a missing conflict policy must fall back to ask");
    assert.equal(merged.outputRouting, "alongside");
    assert.equal(merged.navCollapsed, true, "what was saved must win over the default");
    assert.deepEqual(merged.scan, { recursive: false });
});

// A wiring guard like the one above it. The migration is what makes the merge
// mean anything on an install that already carries a v1 value, and it must stay
// version-guarded — an unconditional prune would eat whatever a preferences
// screen writes, on the very next launch.
test("settings: main.js hands the kit the migration, which runs once per version, before anything reads a setting", () => {
    const main = fs.readFileSync(path.join(__dirname, "..", "src", "main.js"), "utf8");
    // The kit runs it as the store is first opened, and marks settingsSchema (2.0.0's own key), so it runs
    // once per version: the kit's tests hold it to that.
    assert.match(main, /settings:\s*\{\s*defaults:\s*SETTINGS_DEFAULTS,[\s\S]*?version:\s*SETTINGS_SCHEMA_VERSION,\s*migrate:\s*\(settings\)\s*=>\s*pruneLegacySettings\(settings\)\.settings,\s*obsoleteKeys:\s*LEGACY_STORE_KEYS,\s*\}/,
        "the kit must be given the defaults, the schema version, the prune and the orphaned store keys");
    assert.ok(!/migrateStore|new Store\(/.test(main), "main.js keeps no store or migration of its own");
    assert.match(main, /function appSettings\(\) \{\s*return kit\.settings\.get\(\);/,
        "settings must be read through the kit, with the defaults merged underneath");
});

// The settings file an earlier version saved, opened by the installed
// electron-store through the kit's own store, with main.js's options. The kit
// doesn't export its store, so it's loaded by its path.
function openSaved(t, file) {
    const { SETTINGS_DEFAULTS, SETTINGS_SCHEMA_VERSION, LEGACY_STORE_KEYS, pruneLegacySettings } = require("../src/constants");
    const kitRoot = path.dirname(require.resolve("@diamonddigitaldev/electron-kit/package.json"));
    const { createSettings } = require(path.join(kitRoot, "main", "store.js"));
    const Store = require("electron-store").default;

    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "dfc-settings-"));
    t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
    const saved = path.join(cwd, "config.json");
    fs.writeFileSync(saved, JSON.stringify(file, null, "\t"));
    const settings = createSettings({
        defaults: SETTINGS_DEFAULTS,
        version: SETTINGS_SCHEMA_VERSION,
        migrate: (s) => pruneLegacySettings(s).settings,
        obsoleteKeys: LEGACY_STORE_KEYS,
        // Outside Electron, electron-store has to be told where the file is.
        open: () => new Store({ cwd }),
    });
    return { settings, onDisk: () => JSON.parse(fs.readFileSync(saved, "utf8")) };
}

test("settings: a file electron-store 11 saved opens in the installed version, with nothing lost", (t) => {
    // As the 2.0.0 betas on electron-store 11 wrote it.
    const file = {
        windowBounds: { x: 120, y: 90, width: 1000, height: 700 },
        settings: {
            concurrency: 3,
            lastTargetByKind: { audio: "flac", video: "mkv" },
            navCollapsed: true,
            scan: { recursive: false, followSymlinks: true, kinds: ["audio", "video"] },
            lastOpenFolder: "D:\\Clips",
            autoDownloadUpdates: false,
            updateChannel: "beta",
        },
        settingsSchema: 2,
    };
    const { settings, onDisk } = openSaved(t, file);
    const loaded = settings.get();
    for (const [key, value] of Object.entries(file.settings)) assert.deepEqual(loaded[key], value, key);
    assert.deepEqual(settings.bounds.get(), file.windowBounds);
    assert.deepEqual(onDisk(), file, "opening it changes nothing");

    settings.set({ navCollapsed: false });
    assert.equal(onDisk().settings.navCollapsed, false, "and a change is saved to the same file");
    assert.deepEqual(onDisk().settings.lastTargetByKind, file.settings.lastTargetByKind);
});

test("settings: a file version 1 saved still migrates in the installed electron-store", (t) => {
    const { settings, onDisk } = openSaved(t, {
        settings: { onConflict: "unique", navCollapsed: true, concurrency: 2 },
        presets: [{ name: "Old" }],
    });
    const loaded = settings.get();
    assert.equal(loaded.onConflict, "ask", "a choice 2.0 can't show goes back to its default");
    assert.equal(loaded.concurrency, 2);
    assert.deepEqual(onDisk(), { settings: { navCollapsed: true, concurrency: 2 }, settingsSchema: 2 });
});

// Credits used to be a window of its own, with a guard against a second one,
// Escape handled in main, and a top-level Credits menu item. It's the last tab
// of the kit's Settings view now, from kit.start()'s credits.
test("credits: a tab of Settings, not a window or a menu item", () => {
    const main = fs.readFileSync(path.join(__dirname, "..", "src", "main.js"), "utf8");
    assert.ok(!fs.existsSync(path.join(__dirname, "..", "src", "credits.html")), "credits.html is gone");
    assert.ok(!/credits\.html|createCreditsWindow/.test(main), "main.js opens no Credits window");
    assert.match(main, /credits:\s*\{\s*lines:/, "the Credits tab gets DFC's credit lines");
    assert.match(main, /donate:\s*"https:\/\/buymeacoff\.ee\/willtda"/);

    const menu = fs.readFileSync(path.join(__dirname, "..", "src", "menu.js"), "utf8");
    assert.ok(!/label:\s*"Credits"/.test(menu + main), "no Credits menu item");
});

// Prompt serialisation used to be asserted here by matching three identifiers
// inside main.js as text. It never awaited a promise or observed an ordering,
// so a reordering that reintroduced the race would still have passed. Dialog
// ordering needs a real dialog; it is checked by hand instead — see the
// "Apply to all remaining files" cases in docs/MANUAL-TESTING.md. What the
// pool does around those prompts is covered properly in test/runner.test.js.

// The kit pushes an OS theme change to every window (theme:changed from
// nativeTheme), and its theme.js applies it, beside the media query.
test("theme: the page follows the OS theme through the kit, not code of its own", () => {
    const main = fs.readFileSync(path.join(__dirname, "..", "src", "main.js"), "utf8");
    assert.ok(!/nativeTheme|broadcastTheme/.test(main), "main.js leaves the theme push to the kit");

    const html = fs.readFileSync(path.join(__dirname, "..", "src", "index.html"), "utf8");
    const head = html.slice(0, html.indexOf("</head>"));
    assert.match(head, /<script src="\.\.\/node_modules\/@diamonddigitaldev\/electron-kit\/page\/theme\.js"><\/script>/,
        "the kit's theme.js must be in <head>, so the first paint is already in the OS theme");
    assert.ok(!/<script>/.test(head), "no inline theme script of its own");
});

test("menu: DevTools is never disabled", () => {
    // Whether Developer Tools open is the kit's call: F12 when the app runs
    // from source, never in a packaged build. The app sets nothing of its own.
    const main = fs.readFileSync(path.join(__dirname, "..", "src", "main.js"), "utf8");
    assert.ok(!/devTools:\s*false/.test(main),
        "devTools is not meant to be disabled; the loss was an accident of the custom menu");
});

// ---------------------------------------------------------------------------
// The three defects QA found on alpha.5 that were not the settings bug above.
// All three are guarded here rather than in a unit test because all three are
// wiring in main.js: what the menu registers, what the preview is handed, and
// what the prompt offers.
// ---------------------------------------------------------------------------

test("menu: an accelerator with no modifier steals every keystroke of that letter", () => {
    // Electron registers menu accelerators globally, whatever holds focus, so a
    // bare "C" opened Credits on every "c" typed into any text field in the app
    // — found by QA typing into the Name template box. Function keys are the
    // legitimate exception: F12 is a shortcut, not a character anyone types.
    //
    // Written as a scan rather than a check for the one binding, because the
    // same mistake is sitting in two sibling apps and would come back here the
    // moment a menu item is added without thinking about focus.
    // The app's items are in menu.js; the kit builds the rest of the menu, and refuses a bare one itself.
    const main = ["main.js", "menu.js"].map(f => fs.readFileSync(path.join(__dirname, "..", "src", f), "utf8")).join("\n");

    const bare = [...main.matchAll(/accelerator:\s*"([^"]+)"/g)]
        .map(m => m[1])
        .filter(a => !a.includes("+") && !/^F\d{1,2}$/.test(a));

    assert.deepEqual(bare, [],
        `an accelerator needs a modifier or a function key; found: ${bare.join(", ")}`);
});

test("preview: the command shown resolves a real destination, not a placeholder", () => {
    // The box exists to promise that what it shows is what will be executed,
    // and the output path — the argument a user is most likely to be checking —
    // was the one part of it that was stubbed.
    const main = fs.readFileSync(path.join(__dirname, "..", "src", "main.js"), "utf8");

    assert.ok(!/outputPath:\s*"<output>"/.test(main),
        "the preview must not stub the output path");
    assert.match(main, /paths\.resolveOutputPath\(job\)/,
        "the preview must resolve the destination with the same code the run uses");
});

test("conflict: \"File Already Exists\" is asked in the page, and carries the abort", () => {
    // It was a native box, window-modal: while it was open Windows blocked
    // every click on the app behind it, so the footer's own "Cancel All" was
    // unreachable. It's a prompt in the page now (kit.ui.confirm()'s batch
    // form, DESIGN §10), and the abort stays in it, since the footer is behind it.
    const main = fs.readFileSync(path.join(__dirname, "..", "src", "main.js"), "utf8");
    const renderer = fs.readFileSync(path.join(__dirname, "..", "src", "renderer.js"), "utf8");

    assert.ok(!/showMessageBox/.test(main), "no native box: \"File Already Exists\" is asked in the page");
    assert.match(main, /win\.webContents\.send\(IPC\.CONFLICT_ASK, \{ id, name: path\.basename\(candidatePath\), isDirectory: isFolder\(candidatePath, job\),\s*source: job\.join \? null : path\.basename\(job\.inputPath\) \}\)/,
        "main asks the page, with the names only");
    assert.match(renderer, /body: `\$\{name\} already exists\.`,\s*[^]{0,80}?detail: \(isDirectory \? "It's a folder\. " : ""\) \+ \(source \? `You're converting \$\{source\}\.` : "You're joining clips\."\),/,
        "the prompt says which file it's about");
    assert.match(renderer, /title: "File Already Exists",[\s\S]*?choices: \[\s*\{ value: "cancelAll", label: "Cancel All" \},\s*\{ value: "skip", label: "Skip This File" \},\s*\{ value: "overwrite", label: "Overwrite" \},\s*\{ value: "unique", label: "Save as New" \},\s*\],\s*cancel: "cancelAll",\s*defaultChoice: "unique",\s*applyToAll: true,/,
        "the prompt must offer a whole-run abort as well as a per-file answer, with Save as New the safe default");
    const { applyConflictChoice } = require("../src/core/batches");
    assert.deepEqual(applyConflictChoice("skip"), { action: "skip" },
        "Skip must settle the card as Skipped, which the runner already knows how to do");
});

test("conflict: the prompt calls it a folder when that's what is there", (t) => {
    const main = fs.readFileSync(path.join(__dirname, "..", "src", "main.js"), "utf8");
    const code = /^function isFolder\([\s\S]*?^}/m.exec(main)[0];
    const isFolder = new Function("fs", "formats", `${code} return isFolder;`)(fs, { producesDirectory: (mode) => mode === "frames" });
    const dir = fs.mkdtempSync(path.join(require("os").tmpdir(), "dfc-folder-"));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    fs.mkdirSync(path.join(dir, "clip.mp4"));
    fs.writeFileSync(path.join(dir, "clip"), "a file");
    assert.equal(isFolder(path.join(dir, "clip.mp4"), { mode: "video" }), true, "a folder where a video would go");
    assert.equal(isFolder(path.join(dir, "clip.mp4"), { join: {} }), true, "or a joined one");
    assert.equal(isFolder(path.join(dir, "clip"), { mode: "frames" }), false, "a file where images would go");
    assert.equal(isFolder(path.join(dir, "later"), { mode: "frames" }), true, "a folder that isn't made yet");
    assert.equal(isFolder(path.join(dir, "later.mp4"), { mode: "video" }), false);
});

test("conflict: Cancel All ends the run, not just the file it was answered on", () => {
    // What it ends, and that no prompt behind it is shown, is tested for real
    // in test/batches.test.js. This holds main.js to those batches.
    //
    // Escape is not a separate path: the prompt's cancel choice is Cancel All,
    // so it lands on the same branch.
    const main = fs.readFileSync(path.join(__dirname, "..", "src", "main.js"), "utf8");
    const renderer = fs.readFileSync(path.join(__dirname, "..", "src", "renderer.js"), "utf8");

    assert.match(main, /new Batches\(\{\s*cancelInRunner: \(jobId\) => getRunner\(\)\.cancel\(jobId\),\s*ask: askPage,\s*\}\)/);
    assert.match(main, /return batches\.resolveConflict\(job, candidatePath, /);
    assert.match(main, /IPC\.JOB_RUN, \(_event, \{ batch, \.\.\.spec \}\) => batches\.run\(batch \?\? spec\.id, spec\.id, /,
        "each run of the page's is a batch of its own");
    assert.match(main, /IPC\.JOB_CANCEL, \(_event, jobId\) => batches\.cancelJob\(jobId\)\)/);
    assert.match(main, /IPC\.QUEUE_CANCEL_ALL, \(\) => batches\.cancelConversions\(\)\)/);
    assert.match(main, /IPC\.JOIN_RUN, \(_event, spec\) => batches\.run\(spec\.id, spec\.id, \(\) => runSubmittedJoin\(spec\), "join"\)\)/,
        "a join must say it's one, or Convert's Cancel stops it too");
    assert.match(renderer, /abort: \{ onClick: cancelConversions \}/);
    assert.match(renderer, /\$\("btn-join-cancel"\)\.addEventListener\("click", \(\) => \{ if \(joinRunning\) api\.cancelJob\(joinRunning\); \}\)/);
    assert.match(main, /app\.on\("will-quit", \(event\) => \{\s*if \(!runner \|\| runner\.activeCount === 0\) return;\s*event\.preventDefault\(\);\s*if \(!runner\.closing\) runner\.shutDown\(\)\.then\(\(\) => app\.quit\(\)\);/,
        "quitting stops everything, and waits for it");
    assert.match(main, /await probe\.probe\(job\.inputPath\);[^]*?if \(batches\.isCancelled\(job\.id\)\) return [^;]+;\s*if \(empty\) return noPicture\(job, empty\);\s*const result = await batches\.queueInTurn\(job\.id, \(\) => runJobToCompletion\(job\)\);/,
        "a file cancelled while it was being probed must not be handed to the runner");
    assert.match(main, /if \(batches\.isCancelled\(job\.id\)\) return [^;]+;[^;]*?if \(empty\) return refused\(\) \?\? noPicture\(job, empty\);\s*const result = await runJobToCompletion\(job\);/,
        "nor a join cancelled while its frames were");
    assert.match(renderer, /cancel: "cancelAll",/,
        "Escape must resolve to Cancel All, which is what the checklist promises it does");
    assert.match(main, /CONFLICT_CHOICES\.includes\(answer\?\.choice\) \? answer\.choice : "cancelAll"/,
        "an answer that isn't one of the four is a dismissed prompt: Cancel All");
    assert.match(main, /win\.on\("closed", \(\) => answerAllConflicts\(\{ choice: "cancelAll", all: false \}\)\)/,
        "a prompt still open when the window goes is Cancel All, not a hang");
});
