"use strict";

// The words the app shows. Comments are left alone: nobody using it reads them.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");

const SRC = path.join(__dirname, "..", "src");

/** Every string in a script, without its comments. */
function stringsOf(script) {
    const pieces = script.match(/\/\/[^\n]*|\/\*[^]*?\*\/|"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|`(?:\\.|[^`\\])*`/g) ?? [];
    return pieces.filter(piece => !/^\/[/*]/.test(piece));
}

test("copy: nothing the app shows has an em dash", () => {
    // The scan itself first, or a pattern that matched nothing would pass.
    assert.deepEqual(stringsOf('// a — b\nx("c — d"); /* e — f */ y(`g — ${h}`, \'i\');'), ['"c — d"', "`g — ${h}`", "'i'"]);

    const found = [];
    for (const file of fs.readdirSync(SRC, { recursive: true })) {
        const full = path.join(SRC, file);
        if (/\.js$/.test(file)) {
            found.push(...stringsOf(fs.readFileSync(full, "utf8")).filter(s => s.includes("—")).map(s => `${file}: ${s}`));
        } else if (/\.html$/.test(file)) {
            const page = fs.readFileSync(full, "utf8").replace(/<!--[^]*?-->/g, "");
            found.push(...page.split("\n").filter(line => /—|&mdash;|&#8212;/.test(line)).map(line => `${file}: ${line.trim()}`));
        }
    }
    assert.deepEqual(found, []);
});

test("copy: the app says \"can't\", not \"cannot\"", () => {
    const spelledOut = /\b(can|could|do|does|did|is|are|was|were|has|have|will|would) ?not\b|\b(they|it|you) will\b/i;
    const found = [];
    for (const file of fs.readdirSync(SRC, { recursive: true })) {
        const text = /\.(js|html)$/.test(file) ? fs.readFileSync(path.join(SRC, file), "utf8") : "";
        const shown = /\.js$/.test(file)
            // The log isn't shown.
            ? stringsOf(text.split("\n").filter(line => !/^\s*kit\.log\./.test(line)).join("\n"))
            : text.replace(/<!--[^]*?-->/g, "").split("\n");
        found.push(...shown.filter(s => spelledOut.test(s)).map(s => `${file}: ${s.trim()}`));
    }
    assert.deepEqual(found, []);

    // A tooltip has no full stop, and the same words under a heading do.
    assert.match(fs.readFileSync(path.join(SRC, "renderer.js"), "utf8"), /\.title = canTrim \? "" : "Duration isn't known for this file, so it can't be trimmed";/);
    assert.match(fs.readFileSync(path.join(SRC, "index.html"), "utf8"), /Duration isn't known for this file, so it can't be trimmed\.\s/);
});

test("copy: brackets in a dropdown entry start with a capital", () => {
    const renderer = fs.readFileSync(path.join(SRC, "renderer.js"), "utf8");
    const page = fs.readFileSync(path.join(SRC, "index.html"), "utf8");
    const entries = [
        // The entries in the page, and the one the script rewords.
        ...[...page.matchAll(/<option[^>]*>([^<]*)</g)].map(m => m[1]),
        ...stringsOf(renderer).filter(s => s.startsWith("\"Mirror the source folders")),
        // The lists the script fills from labels.
        ...stringsOf(fs.readFileSync(path.join(SRC, "core", "display.js"), "utf8")),
    ];
    assert.ok(entries.includes("\"Mirror the source folders (Add a folder to use this)\""));
    assert.deepEqual(entries.filter(entry => / \([a-z]/.test(entry)), []);
});

test("copy: the line over a trim's slider is in Title Case, in Advanced Options and in Join", () => {
    const strings = stringsOf(fs.readFileSync(path.join(SRC, "renderer.js"), "utf8")).filter(s => /covering|keeping/i.test(s));
    // Two in each, one of Join's measured but never seen, and a clip's line in Join.
    assert.equal(strings.length, 5);
    assert.deepEqual(strings.filter(s => !/^`(Covering|Keeping) \$\{/.test(s)), []);

    const { describeOutput } = require("../src/core/display");
    const meta = { ok: true, duration: 60, hasVideo: true, video: { fps: 25 } };
    assert.equal(describeOutput("frames", { start: 0, end: 4.4 }, meta), "About 110 Images");
    assert.equal(describeOutput("frames", { start: 0, end: 0.04 }, meta), "1 Image");
});

test("copy: no text is in Bootstrap's bright yellow, which can't be read on white", () => {
    const css = fs.readFileSync(path.join(SRC, "styles.css"), "utf8");
    assert.match(css, /\.card-output \{[^}]*[^-]color: var\(--bs-warning-text-emphasis\);/);
    assert.doesNotMatch(css, /[^-]color: var\(--bs-warning\);/);
});
