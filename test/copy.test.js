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
