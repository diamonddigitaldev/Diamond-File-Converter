"use strict";

// Whether a join's clips are still the files that were added.
//
// FFmpeg can end a join as a success with a clip left out, or with only part of
// one in it, and doesn't always say so. So each file's size and time are noted
// when it's added, and a join with one that has changed since is refused.

const fs = require("fs");
const path = require("path");

const CLIP_UNREADABLE = "One of the clips can't be read.";

/** The file's size and time, or null when it can't be found. */
async function stampOf(inputPath) {
    try {
        const { size, mtimeMs } = await fs.promises.stat(inputPath);
        return { size, mtimeMs };
    } catch (_) {
        return null;
    }
}

/** What to tell the person about the first clip that's gone or has changed since it was added, or null. */
function clipProblem(clips) {
    for (const { inputPath, stamp } of clips) {
        let now;
        try {
            now = fs.statSync(inputPath);
        } catch (_) {
            return CLIP_UNREADABLE;
        }
        if (now.size !== stamp?.size || now.mtimeMs !== stamp.mtimeMs) return `${path.basename(inputPath)} has changed. Remove it and add it again.`;
    }
    return null;
}

module.exports = { CLIP_UNREADABLE, stampOf, clipProblem };
