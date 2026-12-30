"use strict";

// Output path resolution.
//
// v1 hardcoded the output directory to the input's own directory in both
// branches of the convert handler, so there was no destination concept at all.
// This module owns routing, name templating and conflict resolution.

const fs = require("fs");
const path = require("path");

const { OUTPUT_ROUTING, CONFLICT } = require("./job");
const formats = require("./formats");

const MAX_STAGED_STEM = 200;   // bytes

/**
 * The next free filename: "file (1).ext", "file (2).ext", ...
 * `isTaken` says which names aren't free. By default that's what is on disk;
 * the runner adds the names its other jobs are about to write.
 */
function getUniquePath(filePath, isTaken = fs.existsSync) {
    if (!isTaken(filePath)) return filePath;
    const ext = path.extname(filePath);
    const stem = path.basename(filePath, ext);
    const dir = path.dirname(filePath);
    let i = 1;
    let candidate;
    do {
        candidate = path.join(dir, `${stem} (${i})${ext}`);
        i++;
    } while (isTaken(candidate));
    return candidate;
}

/** The next free directory name: "dir (1)", "dir (2)", ... */
function getUniqueDirPath(dirPath, isTaken = fs.existsSync) {
    if (!isTaken(dirPath)) return dirPath;
    let i = 1;
    let candidate;
    do {
        candidate = `${dirPath} (${i})`;
        i++;
    } while (isTaken(candidate));
    return candidate;
}

/**
 * The same string for every spelling of one path, to compare paths by. Windows
 * and macOS don't tell "Clip.mp4" from "clip.mp4".
 */
function pathKey(filePath) {
    const full = path.resolve(filePath);
    return process.platform === "linux" ? full : full.toLowerCase();
}

/**
 * Expand a name template. Supported tokens:
 *   {name}   input basename without extension
 *   {ext}    target extension, no dot
 *   {src}    source extension, no dot
 *   {index}  1-based position in the batch
 *   {date}   YYYY-MM-DD
 *   {time}   HHMMSS
 * Unknown tokens are left alone rather than silently blanked, so a typo is
 * visible in the output filename instead of vanishing.
 */
function applyNameTemplate(template, context) {
    const now = context.now instanceof Date ? context.now : new Date();
    const pad = (n) => String(n).padStart(2, "0");

    const values = {
        name:   context.name ?? "",
        ext:    context.ext ?? "",
        src:    context.src ?? "",
        index:  context.index != null ? String(context.index) : "",
        date:   `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`,
        time:   `${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`,
    };

    return String(template ?? "{name}").replace(/\{(\w+)\}/g, (match, key) =>
        Object.prototype.hasOwnProperty.call(values, key) ? values[key] : match
    );
}

/** Strip characters Windows will not accept in a filename. */
function sanitiseName(name) {
    return String(name)
        .replace(/[<>:"/\\|?*\x00-\x1f]/g, "_")
        .replace(/[. ]+$/, "")
        .trim() || "output";
}

/** The directory a job's output belongs in, before conflict resolution. */
function resolveOutputDir(job) {
    const inputDir = path.dirname(job.inputPath);
    const routing = job.output?.routing ?? OUTPUT_ROUTING.ALONGSIDE;

    switch (routing) {
        case OUTPUT_ROUTING.FIXED:
            return job.output.dir ?? inputDir;

        case OUTPUT_ROUTING.MIRROR: {
            // Rebuild the input's position under the source root inside the
            // destination, so a nested folder ingest keeps its shape.
            const root = job.output.mirrorRoot;
            const dest = job.output.dir ?? inputDir;
            if (!root) return dest;
            const relative = path.relative(root, inputDir);
            if (!relative || relative.startsWith("..") || path.isAbsolute(relative)) return dest;
            return path.join(dest, relative);
        }

        case OUTPUT_ROUTING.ALONGSIDE:
        default:
            return inputDir;
    }
}

/**
 * Resolve the final output path for a job.
 *
 * Returns { outputPath, isDirectory, action } where action is "write",
 * "skip" or "ask". "ask" means the caller has to prompt, which is the one
 * decision this module deliberately does not make on its own.
 */
function resolveOutputPath(job, context = {}) {
    const targetExt = job.output.ext;
    const dir = resolveOutputDir(job);
    const inputExt = path.extname(job.inputPath);
    const stem = path.basename(job.inputPath, inputExt);

    const name = sanitiseName(applyNameTemplate(job.output.nameTemplate, {
        name: stem,
        ext: targetExt,
        src: job.sourceExt ?? inputExt.replace(/^\./, ""),
        index: context.index,
        now: context.now,
    }));

    const isDirectory = formats.producesDirectory(job.mode);
    const candidate = isDirectory ? path.join(dir, name) : path.join(dir, `${name}.${targetExt}`);

    const isTaken = context.isTaken ?? fs.existsSync;
    if (!isTaken(candidate)) return { outputPath: candidate, isDirectory, action: "write" };

    switch (job.output.onConflict) {
        case CONFLICT.OVERWRITE:
            return { outputPath: candidate, isDirectory, action: "write" };
        case CONFLICT.SKIP:
            return { outputPath: candidate, isDirectory, action: "skip" };
        case CONFLICT.ASK:
            return { outputPath: candidate, isDirectory, action: "ask" };
        case CONFLICT.UNIQUE:
        default:
            return {
                outputPath: isDirectory ? getUniqueDirPath(candidate, isTaken) : getUniquePath(candidate, isTaken),
                isDirectory,
                action: "write",
            };
    }
}

/**
 * Where to write an output until it has finished: "clip.dfc-partial.mp4" beside
 * "clip.mp4". The extension stays last because ffmpeg picks the muxer from it.
 */
function getStagingPath(outputPath, isDirectory, isTaken = fs.existsSync) {
    const ext = isDirectory ? "" : path.extname(outputPath);
    let stem = path.basename(outputPath, ext);
    // A file name can be 255 bytes long, and one near that has no room for more.
    while (Buffer.byteLength(stem) > MAX_STAGED_STEM) stem = [...stem].slice(0, -1).join("");
    const staged = path.join(path.dirname(outputPath), `${stem}.dfc-partial${ext}`);
    return isDirectory ? getUniqueDirPath(staged, isTaken) : getUniquePath(staged, isTaken);
}

/** Create the directory an output will be written into. */
function ensureParentDir(outputPath, isDirectory) {
    const dir = isDirectory ? outputPath : path.dirname(outputPath);
    fs.mkdirSync(dir, { recursive: true });
    return dir;
}

module.exports = {
    getUniquePath,
    getUniqueDirPath,
    pathKey,
    applyNameTemplate,
    sanitiseName,
    resolveOutputDir,
    resolveOutputPath,
    getStagingPath,
    ensureParentDir,
};
