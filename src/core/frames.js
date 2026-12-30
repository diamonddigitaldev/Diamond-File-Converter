"use strict";

// The frames at either end of a trim, as the conversion will cut them.
//
// Working out which frame a time lands on from the frame rate is wrong for any
// file whose frames aren't evenly spaced, and now and then for one whose are.
// So the pictures come out of ffmpeg together with each frame's own timestamp,
// in one run, and the frames a trim keeps are picked from those with the same
// arithmetic ffmpeg-args.js's command leads ffmpeg to: seek to `-ss`, then keep
// every frame before `trim=end`. What is shown is what is written.
//
// A start can fall while a picture is held, and that one is on screen then, not
// the next. It's the first frame kept, unless the next is due so soon that no
// one could tell, which leaves an ordinary video's cuts as they were.

const { spawn } = require("child_process");

const { trimsPicture, picksFrame, checksRate, checksClipRate, averagesLess, clipRate, STEADY_FPS, frameTime, readInput, readsFromZero, FROM_ZERO } = require("./ffmpeg-args");

// How far to look for frames when none are where the frame rate says, each a
// multiple of the last: a screen recording can hold one frame for a minute.
const WIDEN = 6;
const MAX_TRIES = 6;
const DEFAULT_STEP = 0.04;
const MAX_RATE = 240;
// A whole file's rate is checked in this many places, over this many seconds of
// each, or more where that's few frames.
const PLACES = 6;
const PLACE_FOR = 2;
const PLACE_FRAMES = 60;
const PLACE_MOST = 30;
const HELD_FOR = 0.1;       // seconds a picture must stay up after a start, to be the first
const TIMEOUT_MS = 20000;   // for everything one request decodes
const CONVERT_TIMEOUT_MS = 60000;   // the same for a conversion, which goes wrong without it

/** Seconds to whole microseconds, by way of the millisecond the command is written to. */
const toMicros = (seconds) => Math.round(Number(seconds) * 1000) * 1000;

/** ffmpeg's own rounding of a time to a stream's clock: to the nearest tick, halves away from zero. */
function toTicks(micros, { num, den }) {
    const ticks = Math.floor((Math.abs(micros) * den) / (num * 1e6) + 0.5);
    return micros < 0 ? -ticks : ticks;
}

/** The stretch of a source to decode: every frame with its time on stderr, and its picture on stdout. */
function buildWindowArgs({ inputPath, from = 0, to = null, limit = null, width, height }) {
    const args = ["-hide_banner", "-nostdin"];
    args.push(...readInput(inputPath, from, to != null ? Math.max(0.001, to - from) : null));
    // Renumbered once their times are read: unevenly spaced frames can share a
    // tick of the encoder's clock, and the second of a pair would be dropped.
    args.push("-an", "-sn", "-dn",
        "-vf", `${readsFromZero(inputPath, from) ? `${FROM_ZERO},` : ""}showinfo=checksum=0,settb=1/25,setpts=N,scale=w='min(${width},iw)':h='min(${height},ih)':force_original_aspect_ratio=decrease:force_divisible_by=2`);
    if (limit != null) args.push("-frames:v", String(limit));
    args.push("-fps_mode", "passthrough", "-enc_time_base", "1/25", "-f", "image2pipe", "-c:v", "mjpeg", "-q:v", "4", "-");
    return args;
}

/** What showinfo said: the stream's clock, the rate ffmpeg takes it for, the file's start, and each frame's tick. */
function parseWindowLog(log) {
    const clock = /\[Parsed_showinfo[^\]]*\] config in time_base: (\d+)\/(\d+)(?:, frame_rate: (\d+)\/(\d+))?/.exec(log);
    if (!clock) return null;
    // Kept as microseconds: it is what ffmpeg adds to a seek.
    const start = /^\s+Duration: .*?, start: (-?\d+)\.(\d{6})/m.exec(log);
    const startMicros = start ? Number(`${start[1]}${start[2]}`) : 0;
    const lines = [...log.matchAll(/^\[Parsed_showinfo[^\]]*\] n: *\d+ pts: *(-?\d+|NOPTS)(?:.*? duration: *(\d+))?/gm)];
    return {
        clock: { num: Number(clock[1]), den: Number(clock[2]) }, rate: clock[3] / clock[4] || null, startMicros,
        ticks: lines.map(m => Number(m[1])), lengths: lines.map(m => Number(m[2]) || 0),
    };
}

/** Split a run of JPEGs. An end marker can't occur inside a picture's data, so one followed by a start is a join. */
function splitJpegs(buffer) {
    const out = [];
    let at = 0;
    while (at < buffer.length) {
        const next = buffer.indexOf(Buffer.from([0xff, 0xd9, 0xff, 0xd8]), at);
        const end = next === -1 ? buffer.length : next + 2;
        out.push(buffer.subarray(at, end));
        at = end;
    }
    return out;
}

/** Run one window. Null when ffmpeg failed, ran past `deadline` or was `stopped`. */
function decodeWindow(ffmpegPath, request, deadline, stopped = () => false) {
    return new Promise((resolve) => {
        const child = spawn(ffmpegPath, buildWindowArgs(request), { windowsHide: true });
        const pictures = [], log = [];
        // A pathological source must not leave an ffmpeg running behind a
        // dialog the user has already closed.
        const watch = setInterval(() => { if (stopped() || Date.now() > deadline) child.kill(); }, 100);
        child.stdout.on("data", (chunk) => pictures.push(chunk));
        child.stderr.on("data", (chunk) => log.push(chunk));
        const finish = (value) => {
            clearInterval(watch);
            resolve(value);
        };
        child.on("error", () => finish(null));
        child.on("close", (code) => {
            if (code !== 0) return finish(null);
            const read = parseWindowLog(Buffer.concat(log).toString("utf8"));
            // A stretch with no frame in it at all never gets as far as a clock.
            if (!read) return finish(pictures.length === 0 ? { frames: [] } : null);
            // The decoded times are counted from the seek point; back to the source's own.
            const offset = toTicks((request.from > 0 ? toMicros(request.from) : 0) + read.startMicros, read.clock);
            const jpegs = splitJpegs(Buffer.concat(pictures));
            // A picture against another frame's time is worse than none.
            if (request.limit == null && jpegs.length !== read.ticks.length) return finish(null);
            const frames = read.ticks.slice(0, jpegs.length)
                .map((tick, i) => ({ tick: tick + offset, length: read.lengths[i], jpeg: jpegs[i] }))
                .filter(f => Number.isFinite(f.tick));
            finish({ ...read, frames });
        });
    });
}

/** Which frames `start` and `end` keep, as a test on a frame's tick. Null means that end was never moved. */
function keeper({ clock, startMicros }, start, end, held = false) {
    const origin = toTicks((start > 0 ? toMicros(start) : 0) + startMicros, clock);
    // A held picture is kept however short the trim is beside the clock's ticks.
    const length = end == null ? Infinity : Math.max(held ? 1 : 0, toTicks(toMicros(end - (start ?? 0)), clock));
    return {
        from: (tick) => !(start > 0) || tick >= origin,
        before: (tick) => tick - origin < length,
    };
}

const secondsOf = (tick, { clock, startMicros }) => (tick * clock.num) / clock.den - startMicros / 1e6;

/**
 * How long four frames in a row usually take, as { n, span, margin }, or as many
 * as there are, from when each comes. Four, as a file may keep times to the
 * millisecond and film is often held for two and three ticks in turn; usually, as
 * a phone's or a camera's can each be a few out. Where too few are left to say
 * what's usual, it's the longest, with a wider margin. Null for a single frame.
 */
function paceOf(times) {
    const n = Math.min(4, times.length - 1);
    if (n < 1) return null;
    const spans = times.slice(n).map((time, i) => time - times[i]).sort((a, b) => a - b);
    return spans.length < 3 ? { n, span: spans.at(-1), margin: 0.9 } : { n, span: spans[Math.floor((spans.length - 1) / 2)], margin: 0.97 };
}

/** The rate that pace is, where it's over `rate`; otherwise 0. */
const paceOver = (rate, { n, span, margin }) => ((n / (span + 0.001)) * margin > rate ? n / span : 0);

/** When each of a stretch's frames comes, in seconds from where it starts, read without decoding any. Null when ffmpeg failed. */
function frameTimes(ffmpegPath, { inputPath, from, length }, stopped, deadline) {
    return new Promise((resolve) => {
        const args = ["-v", "error", "-nostdin", ...readInput(inputPath, from, length), "-map", "0:v:0", "-c", "copy", "-f", "framecrc", "-"];
        const child = spawn(ffmpegPath, args, { windowsHide: true, stdio: ["ignore", "pipe", "ignore"] });
        // A file that's slow to seek in can take a while, and may be cancelled.
        const watch = setInterval(() => { if (stopped() || Date.now() > deadline) child.kill(); }, 100);
        const out = [];
        child.stdout.on("data", (chunk) => out.push(chunk));
        const finish = (value) => {
            clearInterval(watch);
            resolve(value);
        };
        child.on("error", () => finish(null));
        child.on("close", (code) => {
            const text = Buffer.concat(out).toString("latin1");
            const clock = /^#tb 0: (\d+)\/(\d+)/m.exec(text);
            if (code !== 0 || !clock) return finish(null);
            // Stream, when it's decoded, when it's shown. Copying starts at the key
            // frame before `from`, which puts what comes first below zero.
            const times = [...text.matchAll(/^0, *-?\d+, *(\d+),/gm)].map(m => (Number(m[1]) * clock[1]) / clock[2]).sort((a, b) => a - b);
            // A VP8 can hold frames that are never shown, a millisecond after the one before.
            finish(times.filter((time, i) => i === 0 || time - times[i - 1] > 0.002));
        });
    });
}

/**
 * How fast frames at these times come, where that's over `rate`; otherwise 0. A
 * few in a row show it between pauses. Many show a smaller difference, as any
 * one frame can be a few milliseconds out and a right file a hair fast.
 */
function quickerThan(rate, times) {
    const pace = paceOf(times);
    if (!pace) return 0;
    const n = Math.max(24, Math.ceil(0.8 * rate));
    const spans = times.slice(n).map((time, i) => time - times[i]).sort((a, b) => a - b);
    const span = spans[Math.floor((spans.length - 1) / 2)];
    return Math.max(paceOver(rate, pace), (n / (span + 0.006)) * 0.995 > rate ? n / span : 0);
}

/** The rate ffmpeg would write a source at. An H.264's own header can state half of `tickRate`, and it goes by that where the average is well off. */
const writtenRate = (tickRate, guessed) => (tickRate <= 210 && guessed > 0 ? Math.min(tickRate, guessed) : tickRate);

/**
 * The rate a whole file's frames come at, where that's faster than it states.
 * Null when it isn't, or can't be told. Read in a few places, as reading all of
 * a long file would take a while.
 */
async function quickerThanStated(ffmpegPath, { inputPath, duration, fps, tickRate }, stopped, timeout) {
    const deadline = Date.now() + timeout;
    let rate = tickRate;
    if (Math.abs(1 - fps / tickRate) > 0.1) {
        const first = await decodeWindow(ffmpegPath, { inputPath, limit: 1, width: 64, height: 64 }, deadline, stopped);
        if (stopped()) return null;
        rate = writtenRate(tickRate, first?.rate);
    }
    const length = Math.min(PLACE_MOST, Math.max(PLACE_FOR, PLACE_FRAMES / rate));
    const places = duration > length * PLACES
        ? Array.from({ length: PLACES }, (_, i) => ({ from: floorMs(((duration - length) * i) / (PLACES - 1)), length }))
        : [{ from: 0, length: duration > 0 ? null : length }];
    const read = await Promise.all(places.map(place => frameTimes(ffmpegPath, { inputPath, ...place }, stopped, deadline)));
    const quick = Math.max(...read.map(times => quickerThan(rate, times ?? [])));
    return quick > 0 ? Math.min(MAX_RATE, Math.ceil(quick - 0.01)) : null;
}

/** When each frame comes that a join takes from a clip, from the start of its trim or file. All of them, as a burst could fall anywhere. */
function clipTimes(ffmpegPath, { inputPath, trim }, stopped, timeout) {
    const from = trim?.start > 0 ? trim.start : 0;
    return frameTimes(ffmpegPath, { inputPath, from, length: trim?.end != null ? trim.end - from : null }, stopped, Date.now() + timeout);
}

/**
 * The slowest steady rate that keeps the frames of every clip in a join, up to 60.
 * `read` has the times of those that average less than they state: the average
 * leaves frames out where there are pauses, and what's stated can be a clock's
 * rate, far over any frame's. The other clips are kept to the rates they need.
 */
function joinRate(clips, read) {
    const others = Math.max(0, ...clips.filter(c => c.hasVideo !== false && !read.has(c)).map(clipRate));
    const averages = [...read.keys()].map(c => c.fps);
    const rates = [others, ...averages];
    for (const [{ tickRate }, times] of read) {
        rates.push(tickRate);
        for (const n of [4, 24]) {
            const spans = times.slice(n).map((time, i) => time - times[i]).sort((a, b) => a - b);
            // To the millionth: at 23.98, film at 23.976 is out by a frame within minutes.
            const usual = Math.round((n / spans[Math.floor((spans.length - 1) / 2)]) * 1e6) / 1e6;
            // Twice the usual leaves room for frames that come early, where that's still well under 60.
            rates.push(usual, usual * 2 <= STEADY_FPS / 2 ? usual * 2 : usual);
        }
    }
    // A short file's average can come out a little high.
    const least = Math.max(others, ...averages.map(fps => fps * 0.98));
    // Two frames ffmpeg rounds to one place leave one. One in a thousand may go,
    // as a stray early frame isn't worth a faster join. The millionth is for half a
    // place, which a decimal can put just under.
    const keeps = (times, rate) => times.length - new Set(times.map(time => Math.round(time * rate + 1e-6))).size <= times.length / 1000;
    const all = [...read.values()];
    const suits = (rate) => {
        const failed = all.findIndex(times => !keeps(times, rate));
        // It's likely to fail the next rate too, so it goes first.
        if (failed > 0) all.unshift(...all.splice(failed, 1));
        return failed < 0;
    };
    return [...new Set(rates)].filter(rate => rate >= least && rate < STEADY_FPS).sort((a, b) => a - b).find(suits)
        ?? Math.max(STEADY_FPS, others, ...[...read.keys()].map(clipRate));
}

const floorMs = (seconds) => Math.max(0, Math.floor(seconds * 1000 + 1e-3) / 1000);

/**
 * The frame from before `start` that is still on screen then, as { from }: the
 * time to read from to have it. Empty when there's none, or when the next is due
 * at once and, before `end`, is there to open on instead. Null when ffmpeg failed.
 */
async function heldOver(ffmpegPath, { inputPath, start, end }, deadline) {
    const small = { inputPath, width: 64, height: 64 };
    const after = await decodeWindow(ffmpegPath, { ...small, from: start, limit: 1 }, deadline);
    if (!after) return null;
    const next = after.frames.length > 0 ? secondsOf(after.frames[0].tick, after) : null;
    // On a clock of a few ticks a second, ffmpeg's rounding finds it by itself.
    if (next !== null && start - next > 0.001) return { from: floorMs(next) };
    if (next !== null && next - start <= HELD_FOR && (end === null || next < end)) return {};
    for (let back = 0.5; ; back *= 4) {
        const from = floorMs(start - back);
        const read = await decodeWindow(ffmpegPath, { ...small, from, to: start + 0.001 }, deadline);
        if (!read) return null;
        const origin = read.clock ? toTicks(toMicros(start) + read.startMicros, read.clock) : 0;
        const up = read.frames.findLast(f => f.tick < origin);
        if (up) {
            // The source's last picture can be over by then, with only sound left.
            const over = next === null && secondsOf(up.tick + up.length, read) - start < 0.001;
            return over ? {} : { from: floorMs(secondsOf(up.tick, read)) };
        }
        if (from === 0) return {};
    }
}

/**
 * The frame at one end of a trim, and `around` frames either side of it.
 *
 * @param {string} ffmpegPath
 * @param {object} request
 * @param {string} request.inputPath
 * @param {"start"|"end"} request.which   the first frame kept, or the last
 * @param {number|null} request.start     the trim, as the job carries it
 * @param {number|null} request.end
 * @param {number} request.duration       the source's length, in seconds
 * @param {number|null} [request.fps]     roughly how far apart its frames are
 * @param {number} [request.around]       neighbours wanted on each side
 * @param {number|null} [request.heldFrom]  when the picture held over the start came
 *                                        up, where that's known; null for none
 * @param {number} [request.timeout]
 * @returns {Promise<null | {
 *   frames: { point: number|null, time: number, length: number, jpeg: Buffer }[],
 *   index: number,    // the frame kept; -1 when the trim keeps none
 *   held: boolean,    // the trim opens on a picture from before its start, still on screen then
 *   none: boolean,    // ... known for certain, not for want of looking further
 *   opens: boolean,   // frames[0] is the source's first
 *   closes: boolean,  // the last of frames is the source's last
 *   pace: null | { n: number, span: number, margin: number },   // the seconds n frames take around there
 *   rate: number|null,   // the frame rate ffmpeg takes the source for
 * }>}  A frame's `point` is where this end of the trim goes to make it the one
 *      kept: null for the end of the source.
 */
async function framesAt(ffmpegPath, request) {
    const deadline = Date.now() + (request.timeout ?? TIMEOUT_MS);
    const { inputPath, which, duration, around = 0, width = 640, height = 360 } = request;
    let start = request.start > 0 ? request.start : null;
    const end = request.end ?? null;
    const step = request.fps > 0 ? 1 / request.fps : DEFAULT_STEP;
    let point = which === "start" ? (start ?? 0) : (end ?? duration);
    // Settled once, and only if it can matter: whether a picture is held over the start.
    let held = false, asked = start === null || request.heldFrom !== undefined;
    if (request.heldFrom != null) {
        held = true;
        start = request.heldFrom;
        if (which === "start") point = start;
    }

    // A frame to spare on each side, since a point rarely sits right on one.
    let back = (around + (which === "end" ? 2.5 : around > 0 ? 1.5 : 0)) * step;
    // Enough of them to tell how fast they come, where that's asked: at the
    // source's end there are none after it to go by.
    if (request.pace) back = Math.max(back, 8.5 * step);
    let ahead = (around + 2.5) * step;
    for (let tries = 0; tries < MAX_TRIES; tries++) {
        const from = floorMs(point - back);
        const to = point + ahead < duration ? floorMs(point + ahead) : null;
        const alone = around === 0 && which === "start" && back === 0;
        const read = await decodeWindow(ffmpegPath, { inputPath, from, to: alone ? null : to, limit: alone ? 1 : null, width, height }, deadline);
        if (!read) return null;

        const { frames } = read;
        const kept = frames.length > 0 ? keeper(read, start, end, held) : null;
        const index = which === "start"
            ? frames.findIndex(f => kept.from(f.tick) && kept.before(f.tick))
            : frames.findLastIndex(f => kept.from(f.tick) && kept.before(f.tick));
        // A clock as slow as an AVI's of a few frames a second rounds the end
        // differently from where a held picture came up.
        const slow = read.clock && read.clock.num / read.clock.den > 0.05;
        const unsure = which === "start" ? index === -1 || secondsOf(frames[index].tick, read) - start > HELD_FOR : index === -1 && from <= start;
        if (!asked && (slow || unsure)) {
            asked = true;
            const over = await heldOver(ffmpegPath, { inputPath, start, end }, deadline);
            if (!over) return null;
            if (over.from !== undefined) {
                // From here on it's a trim that starts when that picture came up.
                held = true;
                start = over.from;
                if (which === "start") point = start;
                else back = Math.max(back, point - start + (around + 1.5) * step);
                tries--;
                continue;
            }
        }
        const opens = from === 0;
        const closes = !alone && to === null;
        // None is an answer only once everything that could hold one has been seen.
        const settled = index !== -1 || (which === "start" ? alone || closes || (end != null && to >= end) : opens || from <= (start ?? 0));
        const behind = index === -1 ? 0 : index;
        const beyond = index === -1 ? 0 : frames.length - 1 - index;
        // The end needs the frame after each one shown, to say where it stops.
        const wantBeyond = around + (which === "end" && around > 0 ? 1 : 0);
        const enoughBack = opens || behind >= around;
        const enoughAhead = alone || closes || beyond >= wantBeyond;
        if ((settled && enoughBack && enoughAhead) || tries === MAX_TRIES - 1) {
            const lo = index === -1 ? 0 : Math.max(0, index - around);
            const hi = index === -1 ? 0 : Math.min(frames.length, index + around + 1);
            const shown = frames.slice(lo, hi).map((f, i) => ({
                time: secondsOf(f.tick, read),
                length: (f.length * read.clock.num) / read.clock.den,
                point: which === "start" ? startPoint(frames, lo + i, read) : endPoint(frames, lo + i, read, start, closes),
                jpeg: f.jpeg,
            }));
            return { frames: shown, index: index === -1 ? -1 : index - lo, held, none: index === -1 && settled, opens: opens && lo === 0, closes: closes && hi === frames.length, pace: paceOf(frames.map(f => secondsOf(f.tick, read))), rate: read.rate };
        }
        // None before the end so far: at worst it's the one held over the start.
        const toHeld = held ? point - start + (around + 1.5) * step : 0;
        if (!settled && which === "end") back = toHeld > back ? toHeld : back * WIDEN;
        else if (!enoughBack) back *= WIDEN;
        if (!settled && which === "start") ahead *= WIDEN;
        if (!enoughAhead) ahead *= WIDEN;
    }
    return null;
}

/**
 * Give a job the times of the frames its trims keep, which ffmpeg-args.js needs
 * to end the picture on the last one and hold it for as long as the source did:
 * a join's trimmed clips, or a conversion that trims a picture or takes a
 * single one. A whole file or clip is given its real rate, where it states less.
 * `stopped` is asked between clips whether to carry on.
 *
 * @returns {Promise<string|null>} The first file whose trim keeps no frame at
 *      all, as it's after the last. Null when every trim has one, or that
 *      can't be told.
 */
async function readKeptEnds(ffmpegPath, job, stopped = () => false, timeout = CONVERT_TIMEOUT_MS) {
    if (job.join) {
        if (job.join.strategy !== "filter") return null;
        const read = new Map();
        // One clip at a time, however many there are to join.
        for (const clip of job.join.clips) {
            if (stopped()) return null;
            if (clip.hasVideo === false) continue;
            const { none, kept } = await keptEnds(ffmpegPath, clip, stopped, timeout);
            if (none) return clip.inputPath;
            clip.trim = { ...clip.trim, kept };
            // A rate chosen for the join settles it.
            if (job.join.output?.video?.fps || stopped()) continue;
            if (averagesLess(clip)) {
                // Too long to read, it's what's stated.
                const times = await clipTimes(ffmpegPath, clip, stopped, timeout);
                if (times) read.set(clip, times);
                else clip.fps = Math.max(clip.fps, Math.min(STEADY_FPS, clip.tickRate));
            } else if (checksClipRate(clip)) clip.quick = await quickerThanStated(ffmpegPath, clip, stopped, timeout);
        }
        if (read.size > 0) job.join.rate = joinRate(job.join.clips, read);
    } else if (picksFrame(job)) {
        // Where ffmpeg-args.js takes a single frame from. Nothing is refused:
        // ffmpeg says for itself when there isn't one.
        const { inputPath, trim, inputMeta } = job;
        const start = frameTime(job);
        const { duration, video } = inputMeta;
        const found = await framesAt(ffmpegPath, { inputPath, which: "start", start, end: null, duration, fps: video?.fps, width: 64, height: 64, timeout });
        if (found?.held && found.index >= 0) job.trim = { ...trim, kept: { lead: start - floorMs(found.frames[found.index].time) } };
    } else if (trimsPicture(job)) {
        const { inputPath, trim, inputMeta } = job;
        const { none, kept } = await keptEnds(ffmpegPath,
            { inputPath, trim, duration: inputMeta?.duration, fps: inputMeta?.video?.fps, tickRate: inputMeta?.video?.tickRate }, stopped, timeout);
        if (none) return inputPath;
        job.trim = { ...trim, kept };
    } else if (checksRate(job)) {
        const { inputPath, inputMeta } = job;
        const quick = await quickerThanStated(ffmpegPath, { inputPath, duration: inputMeta.duration, fps: inputMeta.video.fps, tickRate: inputMeta.video.tickRate }, stopped, timeout);
        if (quick) job.inputMeta = { ...inputMeta, video: { ...inputMeta.video, quick } };
    }
    return null;
}

/**
 * The times of the first and last frames a trim keeps and of when the last one
 * goes, counted from where the trim starts, as `kept`. That is null when nothing
 * is trimmed, the source can't be read or it gives no frame rate to hold its
 * last frame by. `kept.lead` is how long before the start the first one came up,
 * for one held over it. `kept.quick` is the rate frames come at, where that's
 * faster than the source states, `tickRate`. `none` is true when the trim is known to keep no frame.
 */
async function keptEnds(ffmpegPath, { inputPath, trim, duration, fps, tickRate }, stopped, timeout) {
    const start = trim?.start > 0 ? trim.start : 0;
    if (!(duration > 0) || !(fps > 0) || (!start && trim?.end == null)) return { none: false, kept: null };
    const request = { inputPath, start, end: trim.end, duration, fps, width: 64, height: 64, timeout };
    const first = await framesAt(ffmpegPath, { ...request, which: "start" });
    if (!first || stopped()) return { none: false, kept: null };
    const held = first.held && first.index >= 0;
    // A neighbour of the last one, to tell a frame held to the cut from the source's end.
    const last = await framesAt(ffmpegPath, { ...request, which: "end", around: 1, pace: true, heldFrom: held ? floorMs(first.frames[first.index].time) : null });
    if (!(first.index >= 0) || !(last?.index >= 0)) return { none: Boolean(first.none && last?.none), kept: null };
    // Frames before a start of 0:00 don't exist, so neither do negative times.
    const from = (reply) => Math.max(0, reply.frames[reply.index].time - start);
    const ending = last.frames[last.index];
    const cut = trim.end != null ? trim.end - start - from(last) : Infinity;
    const left = ending.length - Math.max(0, start - ending.time);
    const shown = last.closes && last.index === last.frames.length - 1 ? Math.min(cut, left) : cut;
    // A cut can fall right behind a frame, which still has its ordinary length.
    // The average rate alone can't say what that is: over a second, for a
    // recording that is mostly still.
    const before = last.frames[last.index - 1];
    const ordinary = Math.min(1 / fps, ending.length || Infinity, before ? ending.time - before.time : Infinity);
    const lead = held ? Math.round((start - floorMs(first.frames[first.index].time)) * 1000) / 1000 : 0;
    const pace = tickRate > 0 && last.pace ? paceOver(writtenRate(tickRate, last.rate), last.pace) : 0;
    const quick = pace > 0 ? Math.min(MAX_RATE, Math.ceil(pace)) : null;
    return { none: false, kept: { first: from(first), last: from(last), until: from(last) + Math.max(ordinary, shown), ...(lead > 0 ? { lead } : {}), ...(quick ? { quick } : {}) } };
}

/**
 * Where the start goes to keep a frame first. Down to the millisecond the
 * command carries, never up: a start past a frame's own time drops the frame.
 */
function startPoint(frames, i, read) {
    return floorMs(secondsOf(frames[i].tick, read));
}

/** Where the end goes to keep a frame last: the time of the one after it, or null for the source's own end. */
function endPoint(frames, i, read, start, closes) {
    const next = frames[i + 1];
    if (!next) return closes ? null : floorMs(secondsOf(frames[i].tick, read) + DEFAULT_STEP);
    const at = secondsOf(next.tick, read);
    const middle = (at + secondsOf(frames[i].tick, read)) / 2;
    // A coarse clock (an AVI's ticks once a frame) can round the next frame's
    // own time to the wrong side; halfway between the two never lands there.
    for (const point of [floorMs(at), floorMs(at) + 0.001, floorMs(middle)]) {
        const kept = keeper(read, start, point);
        if (kept.before(frames[i].tick) && !kept.before(next.tick)) return Math.round(point * 1000) / 1000;
    }
    return floorMs(at);
}

module.exports = { TIMEOUT_MS, framesAt, readKeptEnds, buildWindowArgs, parseWindowLog, splitJpegs, toTicks, keeper };
