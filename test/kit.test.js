"use strict";

// What DFC takes from the house kit, checked with the kit's own helpers: the
// accent meets WCAG 2.2 AA in both themes, the app's menu items need a
// modifier, every one of the app's own IPC handlers goes through
// kit.ipc.handle() (which answers the app's own page only), and the page loads
// the kit's styles and scripts in the order they need.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const { assertAccentContrast, assertNoBareAccelerators, assertBuildExtendsKit } = require("@diamonddigitaldev/electron-kit/testing");

const { IPC, SETTINGS_DEFAULTS } = require("../src/constants");
const { menuItems } = require("../src/menu");

const read = (file) => fs.readFileSync(path.join(__dirname, "..", "src", file), "utf8");

test("the accent meets WCAG 2.2 AA in both themes", () => {
    assertAccentContrast(path.join(__dirname, "..", "src", "styles", "accent.css"));
});

test("the app's menu items each need a modifier", () => {
    const items = menuItems({ openFiles: () => {}, openFolder: () => {} });
    assertNoBareAccelerators(items);
    assert.deepEqual(items.map(i => [i.label, i.accelerator]), [
        ["Open Files", "CmdOrCtrl+O"],
        ["Open Folder", "CmdOrCtrl+Shift+O"],
    ]);
});

test("every one of the app's own handlers goes through kit.ipc.handle()", () => {
    const main = read("main.js");
    assert.ok(!/ipcMain/.test(main), "main.js must not register a handler straight on ipcMain: it would answer any page");

    // Every channel the page invokes has its handler, and pushes have none.
    const pushes = [IPC.JOB_PROGRESS, IPC.JOB_STATUS, IPC.CONFLICT_ASK];
    const handled = [...main.matchAll(/kit\.ipc\.handle\(IPC\.([A-Z_]+)/g)].map(m => IPC[m[1]]);
    assert.deepEqual(handled.sort(), Object.values(IPC).filter(c => !pushes.includes(c)).sort());
});

test("the updater is the kit's: DFC passes updates, and has no updater or update boxes of its own", () => {
    const main = read("main.js");
    assert.match(main, /\.start\(\{[^]*?updates: \{\},/, "kit.start() gets the updates option");
    assert.ok(!/electron-updater|autoUpdater|setupAutoUpdater/.test(main), "main.js leaves electron-updater to the kit");
    assert.ok(!/Update Available|Update Ready/.test(main), "no native update boxes");
    assert.ok(!fs.existsSync(path.join(__dirname, "..", "src", "core", "version.js")), "the version rules are the kit's (its main exports them as version)");
    // The kit's own rule, as DFC relied on it: a pre-release never reaches Stable, and nothing older is offered.
    const { version } = require("@diamonddigitaldev/electron-kit/main");
    assert.equal(version.isOfferableUpdate("2.0.0", "2.0.0-beta.2", "beta"), true);
    assert.equal(version.isOfferableUpdate("2.1.0-beta.1", "2.0.0", "stable"), false);
    assert.equal(version.isOfferableUpdate("1.0.0", "2.0.0-alpha.1", "stable"), false);
});

test("the build is the kit's config(), with DFC's own: its 22 types and its right-click entry, on files and folders", () => {
    const build = require("../electron-builder.cjs");
    assertBuildExtendsKit(build);
    assert.equal(require("../package.json").build, undefined, "electron-builder would read package.json's build first");
    assert.ok(!fs.existsSync(path.join(__dirname, "..", "installer.nsh")), "the kit's installer adds the right-click entry");
    assert.deepEqual(build.publish, { provider: "github", owner: "diamonddigitaldev", repo: "Diamond-File-Converter" });
    assert.equal(build.appId, "com.diamonddigitaldev.diamondfileconverter");
    // The same ID in main.js, for Windows' notifications and taskbar grouping.
    assert.match(read("main.js"), /\.start\(\{[^]*?appId: "com\.diamonddigitaldev\.diamondfileconverter",/);
    assert.equal(build.fileAssociations, undefined, "the kit's installer asks for each type instead");
    const script = fs.readFileSync(build.nsis.include, "utf8");
    for (const ext of ["mp3", "wma", "mp4", "flv", "jpg", "tiff"]) assert.ok(script.includes(`DiamondFileConverter.${ext}`), ext);
    assert.equal(script.match(/WriteRegStr SHELL_CONTEXT "Software\\Classes\\\.[a-z0-9]+\\OpenWithProgids"/g)?.length, 22);
    // The key installer.nsh wrote, so an install upgraded from it shows the entry once.
    assert.ok(script.includes("Software\\Classes\\*\\shell\\DiamondFileConverter"));
    assert.ok(script.includes("Software\\Classes\\Directory\\shell\\DiamondFileConverter"));
    assert.ok(script.includes("Convert with Diamond File Converter"));
});

test("the Credits tab is given the app's name, not package.json's npm name", () => {
    // app.getName() is "diamond-file-converter", which also names the userData folder, so it stays.
    assert.match(read("main.js"), /\.start\(\{[^]*?name: APP_NAME,/);
    assert.equal(require("../package.json").name, "diamond-file-converter");
    assert.ok(!("productName" in require("../package.json")), "a top-level productName would move userData, and every saved setting");
});

test("the settings defaults are ones the kit takes", () => {
    // kit.start() throws at launch on either; this says so before then.
    assert.ok(!Object.hasOwn(SETTINGS_DEFAULTS, "navCollapsed"), "navCollapsed is the kit's own setting");
    assert.deepEqual(JSON.parse(JSON.stringify(SETTINGS_DEFAULTS)), SETTINGS_DEFAULTS, "every default is a JSON value");
});

test("the page links the kit's styles after Bootstrap's and before its own, and loads kit.js before display.js and renderer.js", () => {
    const html = read("index.html");
    const order = (list) => list.map(needle => {
        const at = html.indexOf(needle);
        assert.ok(at >= 0, `index.html loads ${needle}`);
        return at;
    });
    const styles = order([
        "bootstrap/dist/css/bootstrap.min.css",
        "material-icons/iconfont/round.css",
        "electron-kit/css/kit.css",
        "styles/accent.css",
        "\"styles.css\"",
    ]);
    assert.deepEqual(styles, [...styles].sort((a, b) => a - b), "Bootstrap, Material Icons, kit.css, accent.css, then styles.css");
    // kit.js before display.js, which takes the house's wording from its kit.format.
    const scripts = order(["bootstrap.bundle.min.js\"", "electron-kit/page/kit.js\"", "src=\"core/display.js\"", "src=\"renderer.js\""]);
    assert.deepEqual(scripts, [...scripts].sort((a, b) => a - b));
    assert.ok(!/styles\/tokens\.css/.test(html), "the kit's kit.css holds the tokens now");
});

test("renderer.js declares nothing named after a global the bridges or the kit set", () => {
    // It's a classic script, so a top-level const kitAPI collides with
    // window.kitAPI: "Identifier 'kitAPI' has already been declared", and the
    // whole script never runs.
    const renderer = read("renderer.js");
    for (const name of ["kitAPI", "electronAPI", "pathAPI", "kit"]) {
        assert.ok(!new RegExp(`^(const|let|var|function|class)\\s+${name}\\b`, "m").test(renderer), `renderer.js declares ${name}`);
    }
});

test("the app's styles leave the kit's shell alone", () => {
    // The rail, the header and the view switching are the kit's (kit.css).
    const css = read("styles.css");
    for (const selector of [".nav-rail", ".nav-item", ".nav-collapse", ".app-frame", ".app-header", ".app-title", "popup-window"]) {
        assert.ok(!css.includes(selector), `styles.css must not restyle ${selector}`);
    }
    // The fill as text fails AA in one theme: text in the accent uses its text shade.
    assert.ok(!/(^|[\s{;])color:\s*var\(--accent\)/m.test(css), "accent text uses var(--accent-text)");
});

test("every scrollbar is the kit's, with its gap beside the content", () => {
    // A width of DFC's own took the kit's 8px gap away, and Chromium ignores
    // the kit's bar wherever a standard scrollbar property is set.
    const styled = read("styles.css") + read("index.html") + read("renderer.js");
    assert.ok(!/::-webkit-scrollbar|scrollbar-(width|color|gutter)\s*:|scrollbar(Width|Color)/.test(styled),
        "leave scrollbars to the kit's kit.css");
    const kitCss = fs.readFileSync(require.resolve("@diamonddigitaldev/electron-kit/css/kit.css"), "utf8");
    assert.match(kitCss, /--scrollbar-gap:/, "a kit from before the gap leaves the bar against the content");
});

test("the installed electron-store is one the kit takes", () => {
    const range = require("@diamonddigitaldev/electron-kit/package.json").peerDependencies["electron-store"];
    assert.match(range, /^\^\d+\./, "the kit's range is one major");
    const root = path.join(__dirname, "..");
    const { version } = JSON.parse(fs.readFileSync(path.join(root, "node_modules", "electron-store", "package.json"), "utf8"));
    assert.equal(version.split(".")[0], range.slice(1).split(".")[0], `the kit needs electron-store ${range}`);
});

test("the shared parts are the kit's: no toast, prompt, drop zone, action bar or progress bar of DFC's own", () => {
    const renderer = read("renderer.js");
    const html = read("index.html");
    const css = read("styles.css");
    for (const own of ["function toast(", "function confirmDialog(", "dragDepth", "getPathForFile"]) {
        assert.ok(!renderer.includes(own), `renderer.js has ${own}`);
    }
    for (const call of ["kit.ui.toast(", "kit.ui.confirm(", "kit.ui.dropZone(", "kit.ui.actionBar(", "kit.ui.progress(", "kit.keys.onKey(", "kit.format.countOf("]) {
        assert.ok(renderer.includes(call), `renderer.js uses ${call}`);
    }
    for (const markup of ["confirm-modal", "toast-host", "drop-zone", "join-drop", "overall-bar", "btn-convert"]) {
        assert.ok(!html.includes(markup), `index.html has ${markup}`);
    }
    for (const rule of [".toast-", ".drop-zone", ".drop-label", ".action-status", ".card-progress .bar", "@keyframes slide"]) {
        assert.ok(!css.includes(rule), `styles.css has ${rule}`);
    }
});

test("Convert's and Join's files are in the kit's list box, with the drop zone in it", () => {
    // The box scrolls inside and lights while files are dragged over. The drop
    // zone fills it only when it's straight inside.
    const renderer = read("renderer.js");
    const css = read("styles.css");
    for (const [box, zone] of [["convert-box", "convertZone"], ["join-box", "joinZone"]]) {
        assert.match(read("index.html"), new RegExp(`<div id="${box}" class="kit-list-box">`));
        assert.ok(renderer.includes(`$("${box}").prepend(${zone});`), `${zone} goes straight in ${box}`);
        assert.match(renderer, new RegExp(`\\b${zone}\\.hidden = `), `${zone} is hidden once there are files`);
    }
    for (const own of [".grid-scroll", ".join-scroll", ".empty-state", ".drag-over"]) {
        assert.ok(!css.includes(own), `styles.css has ${own}`);
    }
});

test("a view changed while the page starts has its drop zones, and closing Folder Options never browses", () => {
    const renderer = read("renderer.js");
    const start = renderer.slice(renderer.indexOf("FORMATS = await api.getFormats();"), renderer.indexOf('$("convert-box").prepend(convertZone);'));
    assert.equal(start.match(/\bawait\b/g).length, 1, "nothing is waited for between the formats and the drop zones");
    assert.match(renderer, /if \(!isOpen\(\) \|\| !e\.target\.closest\("\.kit-drop-zone"\)[^]*?e\.stopPropagation\(\);\r?\n    \}, true\);/);
});

test("the kit's action bar can change Convert's words, so \"Convert 2 Selected\" is shown", () => {
    // A kit whose update() has no runLabel ignores it without a word: the
    // button would keep saying "Convert" while running only the selection.
    // electron-kit #90 added it; this fails on any kit before it.
    const kitPage = fs.readFileSync(require.resolve("@diamonddigitaldev/electron-kit/page/kit.js"), "utf8");
    assert.match(kitPage, /function update\(\{[^}]*\brunLabel\b[^}]*\} = \{\}\)/,
        "update DFC's electron-kit to a version whose actionBar().update() takes runLabel");
});

test("the bulk bar keeps its words on one line each, and wraps instead", () => {
    // At 880x600, the smallest window, "2 selected", "Convert selected to" and
    // "Bulk Edit" each broke over two lines.
    const css = read("styles.css").replace(/\r\n/g, "\n");
    assert.match(css, /\n\.bulk-bar \{\n    display: flex;\n    flex-wrap: wrap;/);
    assert.match(css, /\.bulk-bar label,\n\.bulk-bar \.btn,\n#bulk-count \{\n    white-space: nowrap;/);
    const bar = read("index.html").match(/<div id="bulk-bar"[^]*?\n        <\/div>/)[0];
    assert.match(bar, /class="bulk-space"[^]*class="bulk-actions"/, "the spacer goes before the buttons");
    assert.ok(!/ms-auto/.test(bar), "an auto margin would carry wrapped buttons to the right of their own line");
});

test("the Title Case slips DESIGN.md lists are fixed: buttons and titles are Title Case", () => {
    const text = read("renderer.js") + read("index.html");
    for (const slip of ["Bulk edit", "Add more", "Write them", "Show in folder", "Open folder", "Show them", "Advanced options", "That is a lot of images", "Folder options"]) {
        assert.ok(!text.includes(slip), `"${slip}" is still sentence case`);
    }
});

test("what Restart Now asks about is cleared however a conversion or a join ends, a throw included", () => {
    const renderer = read("renderer.js");
    assert.match(renderer, /busy: \(\) => \(inFlight\.size > 0 \? "A conversion is running\." : joinRunning \? "A join is running\." : null\)/);
    assert.match(renderer, /\} finally \{\r?\n\s+if \(fromBar\) converting = false;/);
    assert.match(renderer, /\} finally \{\r?\n\s+joinRunning = null;/);
});

test("progress of null is \"not known\": a card's and Join's bars slide, never sit at 0% or read null%", () => {
    const renderer = read("renderer.js");
    assert.match(renderer, /progress\.set\(typeof job\.progress === "number" \? job\.progress : null\)/);
    assert.match(renderer, /setJoinProgress\(typeof percent === "number" \? percent : null\)/);
    assert.ok(!/style\.width = `\$\{percent\}%`/.test(renderer), "Join's bar used to read \"null%\"");
});

test("Join's bar has \"Joining XX%\" under it, and its settings lock while it runs", () => {
    const renderer = read("renderer.js");
    const html = read("index.html");
    assert.match(html, /id="join-progress-text"/);
    assert.match(renderer, /`Joining \$\{Math\.round\(/);
    assert.match(renderer, /: "Joining…";/);
    // The list and Add More go inert and grey; the side's fields are disabled.
    // The scroller itself is never inert, or a long list couldn't be scrolled.
    assert.match(renderer, /\$\("join-clips"\)\.inert = locked;/);
    assert.ok(!/\$\("join-box"\)\.inert\b/.test(renderer), "an inert scroller loses its scrollbar");
    assert.match(renderer, /\["join-format", "join-name", "btn-join-browse"\]\) \$\(id\)\.disabled = locked;/);
    // A drop during a join doesn't change what's being joined.
    assert.match(renderer, /if \(joinRunning\) \{\r?\n\s+kit\.ui\.toast\("Wait for the join to finish/);
});

test("every icon is hidden from screen readers, and every icon-only button has a name", () => {
    const html = read("index.html");
    const spans = html.match(/<span class="material-icons-round[^>]*>/g) ?? [];
    assert.ok(spans.length > 0);
    for (const span of spans) assert.match(span, /aria-hidden="true"/, span);
    const renderer = read("renderer.js");
    const made = renderer.match(/(\w+)\.className = "material-icons-round[^"]*";/g) ?? [];
    for (const line of made) {
        const name = line.split(".")[0];
        assert.ok(renderer.includes(`${name}.setAttribute("aria-hidden", "true");`), `${name} isn't aria-hidden`);
    }
});

test("text beside an icon is marked, so the kit levels the two", () => {
    // In a button it's any span after the icon: bare text there sits lower.
    const html = read("index.html"), renderer = read("renderer.js");
    const beside = [...html.matchAll(/<span class="material-icons-round[^>]*>[a-z_]+<\/span>([^\n]*)/g)].map(m => m[1].trim());
    assert.ok(beside.some(rest => rest === "<span>Add Files</span>"), "the scan reads the page");
    assert.deepEqual(beside.filter(rest => rest && !rest.startsWith("<")), []);
    for (const name of ["card-name", "card-from", "status-text"]) assert.ok(renderer.includes(`"${name} kit-beside-icon"`), name);
    const kitCss = fs.readFileSync(require.resolve("@diamonddigitaldev/electron-kit/css/kit.css"), "utf8");
    assert.match(kitCss, /\.kit-beside-icon,\n\.btn > \.material-icons-round \+ span/, "a kit from before that does nothing with it");
});

test("the enlarged frame's dialog is the kit's own: its width, what it starts on and its line of help", () => {
    const view = read("frame-view.js"), css = read("styles.css");
    const options = /kit\.ui\.dialog\(\{[^]*?\n    \}\);/.exec(view)[0];
    for (const option of [/\bwide: true/, /\bfocus: \(\) => thumbs\[end\]/, /\bnote: FRAME_VIEW_HINT/]) assert.match(options, option);
    assert.match(css, /\.frame-dialog \{[^}]*--dialog-width:/);
    assert.doesNotMatch(css, /frame-dialog[^{}]*\{[^}]*(user-select|max-width)|frame-dialog \.kit-dialog-footer/);
    assert.doesNotMatch(view + read("renderer.js") + css, /kit-gap/);
});

test("no icon can be selected or copied", () => {
    // The kit's rule covers its own class only, and !important in the app's would beat it.
    const kitCss = fs.readFileSync(require.resolve("@diamonddigitaldev/electron-kit/css/kit.css"), "utf8");
    assert.match(kitCss, /\n\.material-icons-round \{\n    user-select: none !important;/);
    const css = read("styles.css");
    assert.ok(!/user-select:[^;]*!important/.test(css));
    assert.ok(!/font-family:[^;]*Material/i.test(css + read("index.html") + read("renderer.js") + read("frame-view.js")), "an icon by any other class");
    assert.ok(!/material-icons(?!-round|\/|\b-round)/.test(read("renderer.js") + read("frame-view.js")));
});

test("ffmpeg and ffprobe are packed per platform, where main.js looks for them, and only once", () => {
    const build = require("../electron-builder.cjs");
    const main = read("main.js");
    const exe = { win: ".exe", linux: "" };
    for (const platform of ["win", "linux"]) {
        const to = build[platform].extraResources.map((r) => r.to).sort();
        assert.deepEqual(to, [`ffmpeg/ffmpeg${exe[platform]}`, `ffmpeg/ffprobe${exe[platform]}`], platform);
    }
    assert.equal(build.extraResources, undefined, "no extraResources for every platform: each takes its own binaries");
    assert.match(main, /const EXE = process\.platform === "win32" \? "\.exe" : "";/);
    assert.match(main, /path\.join\(process\.resourcesPath, "ffmpeg", `ffmpeg\$\{EXE\}`\)/);
    assert.match(main, /path\.join\(process\.resourcesPath, "ffmpeg", `ffprobe\$\{EXE\}`\)/);
    // The packages' own binaries (every platform's ffprobe) stay out of app.asar.unpacked: 415 MB in 2.0.0.
    assert.ok(build.files.includes("!node_modules/ffprobe-static/bin/**"));
    assert.ok(build.files.includes("!node_modules/ffmpeg-static/ffmpeg{,.exe}"));
    assert.equal(build.linux.icon, "src/assets/diamondfileconverter.png");
});

test("the Windows installer is the one called Setup: Linux's files are named for the app and version only", () => {
    const build = require("../electron-builder.cjs");
    assert.equal(build.artifactName, "Diamond-File-Converter-${version}.${ext}");
    // The installer's name is what its update files point at: unchanged from 2.0.0.
    assert.equal(build.nsis.artifactName, "Diamond-File-Converter-Setup-${version}.${ext}");
    assert.equal(build.linux.artifactName, undefined, "Linux takes the top-level name");
});
