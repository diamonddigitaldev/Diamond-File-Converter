"use strict";

// ffmpeg argv construction.
//
// v1 delegated everything to fluent-ffmpeg and a single `.save(outputPath)`
// call, so the entire command was "read this, write that" and the output
// format was inferred from the file extension. This module builds the argv
// explicitly instead. It is a pure function of the job: no filesystem access,
// no spawning, no Electron. That is what makes it testable.

const path = require("path");
const formats = require("./formats");
const { STREAM_MODE } = require("./job");

// Codecs that take a constant-quality value via -crf. Everything else that
// supports a quality knob uses -q:v, which runs on an inverted scale.
const CRF_CODECS = new Set(["libx264", "libx265", "libaom-av1", "libvpx-vp9", "libvpx"]);
// Codecs whose -preset flag ffmpeg understands.
const PRESET_CODECS = new Set(["libx264", "libx265"]);
// At its own speed this encoder takes minutes over a second or two of video. 6 is
// the fastest it goes, and five times as fast as 5 for a file about 7% bigger.
const SPEED = { "libaom-av1": ["-cpu-used", "6", "-row-mt", "1"] };
// Codecs that need an explicit 8-bit 4:2:0 pixel format for player compatibility.
const NEEDS_YUV420P = new Set(["libx264", "libx265", "libaom-av1"]);

// Six digits, not four: ffmpeg widens the field rather than truncating, so
// %04d runs frame_9999 straight into frame_10000 and the directory stops
// sorting in capture order exactly when there are enough frames to care.
const FRAME_PATTERN = "frame_%06d";
const DEFAULT_ASSEMBLE_FPS = 25;

// Ticks a second for frames that keep their own times. It holds every usual rate.
const FINE_CLOCK = 60000;

// The older encoders take the clock for the frame rate, and at a fine one write
// many times the bitrate asked for. An AVI fills every tick with no frame in it,
// and a WMV states the clock as its rate. Those, and joins, get a steady rate,
// with this many places a second for unevenly timed frames to land in.
const TIMED_CODECS = new Set(["libx264", "libx265", "libvpx", "libvpx-vp9", "libaom-av1", "prores_ks"]);
const STEADY_CONTAINERS = new Set(["avi", "wmv"]);
const STEADY_FPS = 60;
// Anything that shows a GIF or an animated WebP holds a very short frame for a
// tenth of a second instead, so a quick burst would play in slow motion. This
// is the fastest a GIF can go.
const STEADY_IMAGE_FPS = 50;
// Seconds a trim can go without a picture before its sound is read on its own.
const LATE_PICTURE = 0.1;
// Where the picture's frames are stored out of order, ffmpeg looks 3/23 of a
// second ahead of a seek for one to start on. In these two, looking before the
// first finds one much later, or none. So near the start nothing is sought: the
// file is read from its beginning, and what falls before the start is dropped.
const SEEKS_PAST_START = new Set([".flv", ".avi"]);
const NEAR_START = 0.2;
const FROM_ZERO = "trim=start=0";
// An FLV takes no time earlier than its first packet's. Reordered frames start
// below zero, and with few pictures a second the encoder holds them back until
// the sound has already been written.
const FLV_DTS = "max(DTS\\,0)";
const DEFAULT_STILL_DURATION = 5; // seconds, for one image looped into a video

/**
 * Build the complete ffmpeg argument list for a job.
 *
 * @param {object} job          a job from core/job.js
 * @param {object} opts
 * @param {string} opts.outputPath  resolved by core/paths.js. For frame
 *                                  extraction this is the output *directory*.
 * @param {boolean} [opts.progress] emit machine-readable progress on stdout
 * @param {boolean} [opts.overwrite] pass -y (default true; the conflict policy
 *                                  is resolved before we ever get here)
 * @returns {string[]}
 */
function buildArgs(job, opts = {}) {
    const { outputPath, progress = true, overwrite = true } = opts;
    if (!outputPath) throw new Error("buildArgs requires an outputPath.");

    const mode = job.mode ?? formats.MODE.TRANSCODE;
    const target = formats.getFormat(job.output.ext);
    if (!target) throw new Error(`Unknown target format: ${job.output.ext}`);

    const args = ["-hide_banner", "-nostdin"];
    args.push(overwrite ? "-y" : "-n");

    const videoMode = job.video?.mode ?? STREAM_MODE.ENCODE;
    const audioMode = job.audio?.mode ?? STREAM_MODE.ENCODE;

    // -- Input ---------------------------------------------------------------

    const { start, end } = job.trim ?? {};
    const copying = videoMode === STREAM_MODE.COPY;
    // How much is kept, where the end was moved.
    const span = mode !== formats.MODE.ASSEMBLE && end != null && end > (start ?? 0) ? end - (start ?? 0) : null;

    // The picture on screen at the start can have come up before it, and is read
    // from when it did (frames.js, readKeptEnds()).
    const lead = !copying && mode !== formats.MODE.ASSEMBLE ? job.trim?.kept?.lead ?? 0 : 0;
    const seek = mode === formats.MODE.THUMBNAIL ? frameTime(job) : start;

    if (mode === formats.MODE.ASSEMBLE) {
        // A single still looped into a clip of a fixed length.
        const fps = job.video?.fps ?? DEFAULT_ASSEMBLE_FPS;
        if (seek > 0) args.push("-ss", formatSeconds(seek));
        args.push("-loop", "1", "-framerate", String(fps), "-i", job.inputPath);
        args.push("-t", formatSeconds(durationOrDefault(job, DEFAULT_STILL_DURATION)));
    } else {
        // Paired with the seek above, so it counts from the seek point rather
        // than from the start of the source. Before -i, where it stops the
        // reading: after it, ffmpeg compares the limit with times already
        // rounded to the output's frame rate, which kept a frame too many or
        // too few whenever a cut fell between two frames. Copied streams have
        // no filter to finish the job, and are limited on the way out.
        const takesSound = target.kind !== formats.KIND.IMAGE;
        const soundOnly = takesSound && (mode === formats.MODE.EXTRACT || videoMode === STREAM_MODE.DROP);
        const apart = takesSound && !soundOnly && soundApart(job);
        // Subtitles come from the one that's read from the start itself.
        if (apart) args.push("-an", ...(lead > 0 ? ["-sn"] : []));
        if (!soundOnly || !beforePicture(job)) {
            // Fast and frame-accurate for re-encodes; with -c copy it lands on
            // the nearest preceding keyframe, which is inherent to remuxing.
            args.push(...readInput(job.inputPath, seek - lead, span != null && !copying ? span + lead : null));
        }
        if (apart || (soundOnly && beforePicture(job))) args.push(...soundInput(job));
        if (apart && lead > 0) args.push("-map_chapters", "1");
        if (span != null && copying) args.push("-t", formatSeconds(span));
    }

    // -- Stream selection and filtering --------------------------------------

    const wantsPalette = target.ext === "gif" && videoMode !== STREAM_MODE.DROP;
    const videoFilters = buildVideoFilters(job, mode);
    // The exact end: every frame before it, and none from it on. core/frames.js
    // follows the same rule, so the last frame shown is the last one written.
    const hasPicture = target.kind !== formats.KIND.AUDIO && mode !== formats.MODE.EXTRACT;
    if (span != null && !copying && hasPicture) videoFilters.unshift(trimFilter(span, lead));
    if (!copying && mode !== formats.MODE.ASSEMBLE && readsFromZero(job.inputPath, seek - lead)) videoFilters.unshift(FROM_ZERO);

    if (wantsPalette) {
        // A generated palette is the difference between a usable GIF and a
        // 256-colour mess, and it is the one place the simple -vf chain cannot
        // express what we need.
        args.push("-filter_complex", buildPaletteChain(videoFilters));
    } else if (videoFilters.length > 0 && videoMode !== STREAM_MODE.DROP) {
        args.push("-vf", videoFilters.join(","));
    }

    // -- Video ---------------------------------------------------------------

    if (videoMode === STREAM_MODE.DROP || mode === formats.MODE.EXTRACT) {
        args.push("-vn");
    } else if (videoMode === STREAM_MODE.COPY) {
        args.push("-c:v", "copy");
    } else {
        const codec = job.video?.codec ?? target.defaultVideoCodec;
        // A steady rate repeats frames, and the usual WebP encoder stores each
        // repeat in full. This one merges them.
        const merges = codec === "libwebp" && (losesFrames(job) || lead > 0);
        if (codec) args.push("-c:v", merges ? "libwebp_anim" : codec);

        if (target.kind === formats.KIND.IMAGE) {
            pushImageQuality(args, job, target);
        } else {
            pushVideoQuality(args, job, codec);
        }

        if (codec && PRESET_CODECS.has(codec) && job.video?.preset) {
            args.push("-preset", job.video.preset);
        }
        args.push(...(SPEED[codec] ?? []));
        if (codec && NEEDS_YUV420P.has(codec)) {
            args.push("-pix_fmt", "yuv420p");
        }
        if (keepsTimes(job)) args.push("-fps_mode", "vfr", "-enc_time_base", `1/${packetClock(job)}`);
        // The trim filter ends the picture on its last frame but not how long
        // that one is held, and a still screen can hold a frame for minutes.
        // Where the output's rate is constant ffmpeg repeats it, which -t stops:
        // two frames late, as evening out can put the last one that far on.
        // evenOut() closes the picture itself, and needs no help that could cost
        // it a frame. Where the rate isn't constant the frame is written once
        // with its length, which is cut.
        let length = null;
        const flv = target.ext === "flv";
        if (span != null && hasPicture && mode === formats.MODE.TRANSCODE) {
            const { kept } = job.trim;
            const evened = kept && evensOut(job);
            if (!evened) args.push("-t", formatSeconds(span + lead + 2 / outputRate(job)));
            const upTo = (seconds) => `max(1\\,${formatSeconds(seconds + lead)}/TB-PTS)`;
            const short = `min(DURATION\\,${upTo(span)})`;
            // Many files don't say how long a frame is held, only when the next
            // one comes. The next is past the cut, so the last is given its
            // length here, from when it was read to go. Told from the one before
            // by half a tick of the clock both were rounded to, and a hair more: a
            // tie goes up, and the time read can be a tick of the source low.
            const tick = 1 / Math.min(packetClock(job), 500);
            length = kept && !evened
                ? `if(gt(PTS*TB\\,${(kept.last + (kept.last > 0 ? lead : 0) - tick / 2 + 2e-5).toFixed(6)})\\,${upTo(kept.until)}\\,${short})` : short;
        }
        // The first frame is shown from the start: one held over it is cut short
        // by as much as it was up before, and where the picture itself comes later,
        // its first is shown that much longer. Moved once it's encoded: ffmpeg 7's
        // setpts filter loses the frame rate, which the encoders share their bits
        // out by.
        if (lead > 0 && mode === formats.MODE.TRANSCODE && !steadyRate(job)) {
            const early = `${formatSeconds(lead)}/TB`;
            args.push("-bsf:v", `setts=pts=max(0\\,PTS-${early}):dts=if(N\\,max(DTS-${early}\\,PREV_OUTDTS+1)\\,${flv ? 0 : "min(DTS\\,0)"})`
                + `:duration=max(1\\,${length ?? "DURATION"}-${early}*eq(N\\,0))`);
        } else if (job.trim?.start > 0 && hasPicture && mode === formats.MODE.TRANSCODE && !steadyRate(job)) {
            args.push("-bsf:v", `setts=pts=PTS*gt(N\\,0):dts=${flv ? FLV_DTS : "if(N\\,DTS\\,min(DTS\\,0))"}:duration=${length ?? "DURATION"}+PTS*eq(N\\,0)`);
        } else if (length) {
            args.push("-bsf:v", `setts=pts=PTS:dts=${flv ? FLV_DTS : "DTS"}:duration=${length}`);
        } else if (flv) {
            args.push("-bsf:v", `setts=pts=PTS:dts=${FLV_DTS}`);
        }
    }

    // -- Audio ---------------------------------------------------------------

    const targetTakesAudio = target.kind !== formats.KIND.IMAGE;

    if (!targetTakesAudio || audioMode === STREAM_MODE.DROP) {
        args.push("-an");
    } else if (audioMode === STREAM_MODE.COPY) {
        args.push("-c:a", "copy");
        // Copied sound starts where the seek landed, which can be a good while
        // before the trim. With a copied picture they start there together.
        if (start > 0 && (!copying || beforePicture(job))) args.push("-bsf:a", `noise=drop=lt(pts*tb\\,0)${span != null ? `+gte(pts*tb\\,${formatSeconds(span)})` : ""}`);
    } else {
        const codec = job.audio?.codec ?? target.defaultAudioCodec;
        if (codec) args.push("-c:a", codec);
        if (job.audio?.bitrate) args.push("-b:a", normaliseBitrate(job.audio.bitrate));
        if (job.audio?.sampleRate) args.push("-ar", String(job.audio.sampleRate));
        if (job.audio?.channels) args.push("-ac", String(job.audio.channels));
        if (soundFromZero(job)) args.push("-af", soundTrim(job));
    }

    // -- Mode-specific output shaping ----------------------------------------

    let outputTarget = outputPath;

    if (mode === formats.MODE.FRAMES) {
        // Every frame, written into a directory. -fps_mode passthrough keeps
        // the source cadence instead of resampling it.
        args.push("-fps_mode", "passthrough");
        outputTarget = path.join(outputPath, `${FRAME_PATTERN}.${target.ext}`);
    } else if (mode === formats.MODE.THUMBNAIL) {
        args.push("-frames:v", "1", "-update", "1");
    }

    if (target.ext === "mp4" || target.ext === "mov") {
        // Move the index to the front so the file is streamable / seekable
        // before it has fully downloaded.
        args.push("-movflags", "+faststart");
    }

    if (progress) {
        args.push("-progress", "pipe:1", "-nostats");
    }

    args.push(outputTarget);
    return args;
}

// -- Joining -----------------------------------------------------------------
//
// Two routes, and which one runs is a fact about the clips rather than a
// setting. Where every clip already agrees on container, codecs, size, frame
// rate and time base, the concat *demuxer* stitches them with -c copy: no
// re-encode, no quality loss, near-instant. Where they do not, the concat
// *filter* re-encodes, and every stream has to be normalised on the way in or
// the seams tear.

/**
 * The concat demuxer's playlist file.
 *
 * Kept separate from the argv because the demuxer needs this on disk before
 * ffmpeg starts, and this module does not touch the filesystem — the runner
 * writes what this returns and passes back the path it wrote it to.
 *
 * Whole clips only. Copying can't cut on every frame, so a join with a
 * trimmed clip is re-encoded instead (display.js, describeJoinPlan()).
 */
function buildConcatList(clips) {
    return (clips ?? []).map((clip) => {
        // ffmpeg's own escaping for this file: single quotes around the path,
        // and a quoted apostrophe closes, escapes and reopens.
        return `file '${String(clip.inputPath).replace(/'/g, "'\\''")}'`;
    }).join("\n") + "\n";
}

/**
 * @param {object} spec  { strategy, clips[], output: { ext, video, audio } }
 * @param {object} opts  { outputPath, listPath, progress, overwrite }
 * @returns {string[]}
 */
function buildJoinArgs(spec, opts = {}) {
    const { outputPath, listPath, progress = true, overwrite = true } = opts;
    if (!outputPath) throw new Error("buildJoinArgs requires an outputPath.");

    const target = formats.getFormat(spec.output?.ext);
    if (!target) throw new Error(`Unknown target format: ${spec.output?.ext}`);

    const clips = spec.clips ?? [];
    if (clips.length < 2) throw new Error("A join needs at least two clips.");

    const args = ["-hide_banner", "-nostdin"];
    args.push(overwrite ? "-y" : "-n");

    const wantsVideo = clips.some(c => c.hasVideo !== false);
    const wantsAudio = clips.some(c => c.hasAudio !== false);

    if (spec.strategy === "demuxer") {
        if (!listPath) throw new Error("A demuxer join requires a listPath.");
        // -safe 0 because the playlist holds absolute Windows paths, which the
        // demuxer refuses by default.
        args.push("-f", "concat", "-safe", "0", "-i", listPath, "-c", "copy");
    } else {
        for (const clip of clips) {
            const { start, end } = clip.trim ?? {};
            // -t before -i limits what is read from *this* input. The graph's
            // own trim then ends the picture on the exact frame.
            const read = (lead) => args.push(...readInput(clip.inputPath, (start ?? 0) - lead,
                end != null && end > (start ?? 0) ? end - (start ?? 0) + lead : null));
            if (!soundApart(clip)) { read(0); continue; }
            args.push("-an");
            read(clip.trim.kept.lead ?? 0);
            args.push(...soundInput(clip));
        }

        args.push("-filter_complex", buildConcatChain(clips, spec, { wantsVideo, wantsAudio }));
        if (wantsVideo) args.push("-map", "[outv]");
        if (wantsAudio) args.push("-map", "[outa]");

        if (wantsVideo) {
            const codec = spec.output?.video?.codec ?? target.defaultVideoCodec;
            if (codec) args.push("-c:v", codec);
            pushVideoQuality(args, { video: spec.output?.video ?? {} }, codec);
            if (codec && PRESET_CODECS.has(codec) && spec.output?.video?.preset) {
                args.push("-preset", spec.output.video.preset);
            }
            args.push(...(SPEED[codec] ?? []));
            if (codec && NEEDS_YUV420P.has(codec)) args.push("-pix_fmt", "yuv420p");
            if (target.ext === "flv") args.push("-bsf:v", `setts=pts=PTS:dts=${FLV_DTS}`);
        }
        if (wantsAudio) {
            const codec = spec.output?.audio?.codec ?? target.defaultAudioCodec;
            if (codec) args.push("-c:a", codec);
            if (spec.output?.audio?.bitrate) args.push("-b:a", normaliseBitrate(spec.output.audio.bitrate));
        }
    }

    if (target.ext === "mp4" || target.ext === "mov") args.push("-movflags", "+faststart");
    if (progress) args.push("-progress", "pipe:1", "-nostats");

    args.push(outputPath);
    return args;
}

/**
 * The concat filter graph.
 *
 * One concat instance taking interleaved [v0][a0][v1][a1]… pairs, not one per
 * stream type — the two-instance v=1:a=0 / v=0:a=1 form belongs to a graph
 * compiler wiring arbitrary nodes together, and using it here would need an
 * extra pass to re-interleave what it split. Where a set is audio-only there is
 * only an audio chain, and that is the one case that reads v=0:a=1.
 *
 * The per-clip normalisation is what makes the re-encode path work at all: a
 * concat filter demands identical width, height, pixel format and sample rate
 * on every input, and simply produces a torn output if it does not get them.
 */
function buildConcatChain(clips, spec, { wantsVideo, wantsAudio }) {
    const width = spec.output?.video?.width ?? largest(clips, c => c.width);
    const height = spec.output?.video?.height ?? largest(clips, c => c.height);
    const fps = spec.output?.video?.fps
        ?? largest([...clips.map(c => c.fps), ...clips.map(steadyClipRate)], fps => fps)
        ?? DEFAULT_ASSEMBLE_FPS;
    const rate = spec.output?.audio?.sampleRate ?? largest(clips, c => c.sampleRate) ?? 48000;

    const chains = [];
    const inputs = [];

    let input = 0;
    clips.forEach((clip, i) => {
        const picture = input++;
        const sound = soundApart(clip) ? input++ : picture;
        if (wantsVideo) {
            const steps = [];
            const { start, end, kept } = clip.trim ?? {};
            if (readsFromZero(clip.inputPath, (start ?? 0) - (kept?.lead ?? 0))) steps.push(FROM_ZERO);
            if (end != null && end > (start ?? 0)) steps.push(trimFilter(end - (start ?? 0), kept?.lead ?? 0));
            if (width && height) {
                // Fit inside the frame and pad, rather than stretching a clip
                // that does not share the others' shape.
                steps.push(`scale=${width}:${height}:force_original_aspect_ratio=decrease`);
                steps.push(`pad=${width}:${height}:-1:-1:color=black`);
            }
            steps.push("setsar=1");
            steps.push(...evenOut(fps, clip.trim));
            steps.push("format=yuv420p");
            chains.push(`[${picture}:v]${steps.join(",")}[v${i}]`);
            inputs.push(`[v${i}]`);
        }
        if (wantsAudio) {
            chains.push(`[${sound}:a]${soundFromZero(clip) ? `${soundTrim(clip)},` : ""}aresample=${rate},aformat=sample_fmts=fltp:channel_layouts=stereo[a${i}]`);
            inputs.push(`[a${i}]`);
        }
    });

    const n = clips.length;
    const v = wantsVideo ? 1 : 0;
    const a = wantsAudio ? 1 : 0;
    const outputs = `${wantsVideo ? "[outv]" : ""}${wantsAudio ? "[outa]" : ""}`;
    chains.push(`${inputs.join("")}concat=n=${n}:v=${v}:a=${a}${outputs}`);

    return chains.join(";");
}

/** The steady rate a clip in a join needs, where its average would leave frames out. Null where that will do. */
function steadyClipRate(clip) {
    if (clip.rate > 0) return clip.rate;
    const quick = clip.trim?.kept?.quick ?? clip.quick ?? 0;
    return unevenlyTimed(clip) || quick > 0 ? steadyFor(clip.tickRate, quick) : null;
}

function largest(clips, pick) {
    const values = (clips ?? []).map(pick).filter(v => Number.isFinite(v) && v > 0);
    return values.length > 0 ? Math.max(...values) : null;
}

/**
 * Keep the frames before `span`, counted from the start. One held over it is kept
 * even if ffmpeg rounds the end down to it, on a clock of a few ticks a second.
 */
function trimFilter(span, lead = 0) {
    return `trim=end=${formatSeconds(span + lead)}${lead > 0 ? ":end_frame=1" : ""}`;
}

/** Is a trim that starts here read from the file's beginning (SEEKS_PAST_START)? */
function readsFromZero(inputPath, seconds) {
    return seconds > 0 && seconds < NEAR_START && SEEKS_PAST_START.has(path.extname(String(inputPath)).toLowerCase());
}

/**
 * The input to read `length` seconds from `seconds` in, or on to the end. Read
 * from the beginning, what comes first has times below zero, for FROM_ZERO to drop.
 */
function readInput(inputPath, seconds, length = null) {
    const zero = readsFromZero(inputPath, seconds);
    const limit = length != null ? ["-t", formatSeconds(length + (zero ? seconds : 0))] : [];
    if (zero) return [...limit, "-itsoffset", `-${formatSeconds(seconds)}`, "-i", inputPath];
    return [...(seconds > 0 ? ["-ss", formatSeconds(seconds)] : []), ...limit, "-i", inputPath];
}

/** Where a single frame is taken from: the time chosen, or the middle. */
function frameTime(job) {
    const { start } = job.trim ?? {};
    // Frame zero is a fade-in or a black slate often enough that it is the wrong
    // default for something whose entire purpose is to represent the video.
    return start == null && job.inputMeta?.duration > 0 ? job.inputMeta.duration / 2 : start;
}

/**
 * Does a trim, of a job or a clip in a join, start before the source's first
 * picture? ffmpeg can't seek there: it goes by the picture, whether that's
 * wanted or not, and takes the sound from the first one on.
 */
function beforePicture({ trim, inputMeta }) {
    const first = inputMeta?.video?.start - trim?.start;
    return trim?.start > 0 && (first > LATE_PICTURE || (!(trim.kept?.lead > 0) && trim.kept?.first > LATE_PICTURE));
}

/** Must a trim's sound be read apart from its picture? */
function soundApart(source) {
    return beforePicture(source) || (source.trim?.start > 0 && source.trim.kept?.lead > 0);
}

/** Is a trim's sound read from the file's beginning, with what falls before the start dropped later? */
function soundFromZero(source) {
    return beforePicture(source) || readsFromZero(source.inputPath, source.trim?.start);
}

function soundTrim({ trim: { start, end } }) {
    return `a${FROM_ZERO}${end != null && end > start ? `:end=${formatSeconds(end - start)}` : ""}`;
}

/** A trim's sound, as an input of its own. */
function soundInput(source) {
    const { start, end } = source.trim;
    const until = end != null && end > start;
    if (soundFromZero(source)) {
        return ["-vn", "-sn", ...(until ? ["-t", formatSeconds(end)] : []), "-itsoffset", `-${formatSeconds(start)}`, "-i", source.inputPath];
    }
    return ["-vn", "-ss", formatSeconds(start), ...(until ? ["-t", formatSeconds(end - start)] : []), "-i", source.inputPath];
}

/** The rate the source's clock ticks at, or the average where that's far finer than any frame. */
function sourceRate(job) {
    const { fps, tickRate } = job.inputMeta?.video ?? {};
    return Math.min(tickRate || Infinity, Math.max(fps || 0, DEFAULT_ASSEMBLE_FPS));
}

/**
 * The rate a constant-rate output is written at, or a little under. The clock's
 * rate, not the average, which a still screen can bring under one a second; but
 * a clock can also be far finer than any frame, and then the average is nearer.
 */
function outputRate(job) {
    return steadyRate(job) || sourceRate(job);
}

/**
 * Does the source state a rate so far above its average that ffmpeg would write
 * it at the average (av_guess_frame_rate())? That leaves out frames that come
 * sooner than the average. Windows' screen recordings are like this.
 */
function unevenlyTimed(video) {
    return video?.tickRate > 210 && video.fps < 70;
}

/**
 * Would this conversion leave frames out, if ffmpeg chose its rate? It also does
 * where a source states less than it runs at, which its frames show.
 */
function losesFrames(job) {
    return (unevenlyTimed(job.inputMeta?.video) || quickRate(job) > 0) && ratesItself(job);
}

/**
 * The rate the source's frames were found to come at, where that's faster than it
 * states: around the end of a trim, or across a whole file (frames.js). 0 if not.
 */
function quickRate(job) {
    return job.trim?.kept?.quick ?? job.inputMeta?.video?.quick ?? 0;
}

/** Does this conversion write a moving picture at no rate in particular? */
function ratesItself(job) {
    return !job.video?.fps && job.mode === formats.MODE.TRANSCODE
        && (job.video?.mode ?? STREAM_MODE.ENCODE) === STREAM_MODE.ENCODE
        && formats.getFormat(job.output?.ext)?.kind !== formats.KIND.AUDIO;
}

/**
 * Is each frame given its own time? So that none is left out, and so that one
 * held over the start of a trim can be cut short: at a steady rate it's repeated.
 */
function keepsTimes(job) {
    const target = formats.getFormat(job.output?.ext);
    return (losesFrames(job) || (job.trim?.kept?.lead > 0 && ratesItself(job))) && TIMED_CODECS.has(job.video?.codec ?? target.defaultVideoCodec)
        && !STEADY_CONTAINERS.has(target.ext);
}

/**
 * The steady rate for a source whose own would leave frames out. `quick`, the pace
 * its frames come at, was read in places, where a short burst can pass for it: only
 * a source that states over 60 goes by it.
 */
function steadyFor(tickRate, quick) {
    return tickRate > STEADY_FPS ? Math.max(STEADY_FPS, quick) : STEADY_FPS;
}

/** The steady rate the picture is put on: the one chosen, or one that's needed. */
function steadyRate(job) {
    const target = formats.getFormat(job.output?.ext);
    const most = target?.ext === "gif" ? STEADY_IMAGE_FPS : Infinity;
    if (job.video?.fps) return Math.min(job.video.fps, most);
    if (!ratesItself(job) || keepsTimes(job)) return null;
    if (losesFrames(job)) {
        if (target.kind === formats.KIND.IMAGE) return STEADY_IMAGE_FPS;
        return steadyFor(job.inputMeta?.video?.tickRate, quickRate(job));
    }
    const { fps, tickRate } = job.inputMeta?.video ?? {};
    if (Math.max(fps || 0, tickRate || 0) > most) return most;
    if (!(job.trim?.kept?.lead > 0)) return null;
    // Every tick of the source's clock, and enough between them to change the
    // held picture on time.
    const rate = tickRate > 0 && tickRate <= 210 ? tickRate : Math.max(fps || 0, DEFAULT_ASSEMBLE_FPS);
    return rate * Math.ceil(20 / rate - 0.01);
}

/** The rate packets are timed by where frames keep their own times. */
function packetClock(job) {
    if (keepsTimes(job)) return FINE_CLOCK;
    return job.inputMeta?.video?.tickRate || outputRate(job);
}

/** Does this conversion write a picture that was trimmed? Copying one keeps whole stretches, whatever the trim. */
function trimsPicture(job) {
    const target = formats.getFormat(job.output?.ext);
    return (job.trim?.start > 0 || job.trim?.end != null)
        && (job.mode === formats.MODE.TRANSCODE || job.mode === formats.MODE.FRAMES)
        && (job.video?.mode ?? STREAM_MODE.ENCODE) === STREAM_MODE.ENCODE
        && target?.kind !== formats.KIND.AUDIO
        && job.inputMeta?.hasVideo !== false && !job.inputMeta?.isStill;
}

/** Does this conversion write one frame of a moving picture? */
function picksFrame(job) {
    return job.mode === formats.MODE.THUMBNAIL && frameTime(job) > 0 && job.inputMeta?.duration > 0
        && job.inputMeta.hasVideo !== false && !job.inputMeta.isStill;
}

/**
 * Does this conversion write a whole moving picture at the rate it states, which
 * has to be checked against its frames? One timed unevenly needs no check.
 */
function checksRate(job) {
    const { video, hasVideo, isStill } = job.inputMeta ?? {};
    return ratesItself(job) && !trimsPicture(job) && hasVideo !== false && !isStill && video?.tickRate > 0 && !unevenlyTimed(video);
}

/** The same for a clip in a join, which is read once it's known that its average is what it states. */
function checksClipRate(clip) {
    return !(clip.trim?.start > 0) && clip.trim?.end == null && clip.tickRate > 0;
}

/** Does a clip average less than it states? It has pauses, or states a rate that isn't real. */
function averagesLess({ fps, tickRate }) {
    return fps > 0 && fps < tickRate * 0.995;
}

/** Does it take reading the source's frames first (frames.js, readKeptEnds())? */
function readsFrames(job) {
    return trimsPicture(job) || picksFrame(job) || checksRate(job);
}

/** Does it also put that picture on another frame rate? */
function evensOut(job) {
    return Boolean(steadyRate(job)) && trimsPicture(job);
}

/**
 * Put frames on an even clock of `fps` a second.
 *
 * ffmpeg's fps filter shows, for each tick, the last frame to round to it. Of
 * frames closer together than that, or timed unevenly, it can drop the first or
 * the last, which on a trimmed clip are the two frames someone chose. So those
 * two are put on ticks of their own, which nothing else may take, and the clip
 * is held open until the last one's tick and closed right after it. Held open
 * for a minute, not for good: with an untrimmed clip after it in a join, ffmpeg
 * would go on padding and never reach the next.
 *
 * `trim.kept` is the times of the two and of the end, counted from the trim's
 * start, as read from the source (frames.js, readKeptEnds()). Without them only
 * the first can be placed. The frames arrive later than that by `kept.lead`.
 */
function evenOut(fps, trim) {
    const { start, end, kept } = trim ?? {};
    if (!(start > 0) && end == null) return [`fps=${fps}`];
    if (!kept) return [`setpts='max(PTS,gt(N,0)*(round(STARTPTS*TB*${fps})+0.51)/(${fps}*TB))'`, `fps=${fps}`];

    const first = Math.round(kept.first * fps);
    // One past the last tick: as many as the frames kept last for, held ones too.
    const several = kept.last > kept.first;
    const stop = first + Math.max(several ? 2 : 1, Math.round((kept.until - kept.first) * fps));
    const last = several ? Math.max(first + 1, Math.min(stop - 1, Math.round(kept.last * fps))) : first;
    const at = (tick) => ((tick / fps).toFixed(6));
    // A cut can fall while a picture is held. The first frame after it is shown
    // from the start, or the clip would open late or lose that much.
    const opens = start > 0 ? 0 : first;
    const now = kept.lead > 0 ? `(T-${formatSeconds(kept.lead)})` : "T";
    const between = `clip(${now},${at(first + 0.51)},${at(last + 0.4)})`;
    // A millisecond's grace, since a container may keep times no finer.
    const ending = `${at(last)}+max(0,${now}-${kept.last.toFixed(6)})`;
    const later = several ? `if(gte(${now},${(kept.last - 0.001).toFixed(6)}),${ending},${between})` : ending;
    // Padded before the times are changed: from ffmpeg 7, which Linux has, a
    // stream has no frame rate after that, and padding without one adds nothing.
    return ["settb=AVTB", `tpad=stop_duration=${at(stop - last + 60 * fps)}:stop_mode=clone`,
        `setpts='if(eq(N,0),${at(opens)},${later})/TB'`, `fps=${fps}`, `trim=end=${at(stop)}`];
}

/** The video filter chain, in application order. */
function buildVideoFilters(job, mode) {
    const filters = [];

    const scale = buildScaleFilter(job);
    if (scale) filters.push(scale);

    // fps is an input flag for assembly, so only apply it as a filter elsewhere.
    // One frame has no rate, and changing it would only pick another frame.
    const fps = steadyRate(job);
    if (fps && mode !== formats.MODE.ASSEMBLE && mode !== formats.MODE.THUMBNAIL) {
        filters.push(...evenOut(fps, job.trim));
    }

    if (Array.isArray(job.filters)) {
        for (const f of job.filters) {
            if (typeof f === "string" && f.trim()) filters.push(f.trim());
        }
    }

    return filters;
}

function buildScaleFilter(job) {
    const width = job.video?.width ?? null;
    const height = job.video?.height ?? null;
    const scale = job.image?.scale ?? null;

    if (scale && !width && !height) {
        // Proportional resize. -2 keeps the result divisible by two, which
        // most codecs require.
        return `scale=iw*${scale}:-2`;
    }
    if (!width && !height) return null;

    // -2 rather than -1 on the free axis, for the same divisibility reason.
    if (width && !height) return `scale=${width}:-2`;
    if (!width && height) return `scale=-2:${height}`;

    switch (job.video?.fitMode) {
        case "stretch":
            return `scale=${width}:${height}`;
        case "cover":
            return `scale=${width}:${height}:force_original_aspect_ratio=increase,crop=${width}:${height}`;
        case "contain":
        default:
            return `scale=${width}:${height}:force_original_aspect_ratio=decrease`;
    }
}

/**
 * GIF output split into a palette pass and an application pass. With no
 * preceding filters the chain still needs an explicit [0:v] label.
 */
/*
 * Note for anyone adding GIF as a join target: this chain and the concat chain
 * both occupy -filter_complex, and the two cannot simply be stacked — the
 * palette pass would have to consume the concat's output label instead of
 * [0:v], which is a second graph shape to build, test and explain. GIF is left
 * out of joinTargets rather than half-supported.
 */
function buildPaletteChain(videoFilters) {
    const pre = videoFilters.length > 0 ? `${videoFilters.join(",")},` : "";
    return `[0:v] ${pre}split[pal_a][pal_b];[pal_a]palettegen[pal];[pal_b][pal]paletteuse`;
}

function pushVideoQuality(args, job, codec) {
    const crf = job.video?.crf;
    const bitrate = job.video?.bitrate;

    if (crf != null && codec && CRF_CODECS.has(codec)) {
        args.push("-crf", String(crf));
        // VP9 treats -crf as a cap unless the target bitrate is released.
        if (codec === "libvpx-vp9" || codec === "libvpx") args.push("-b:v", "0");
        return;
    }
    if (bitrate) {
        args.push("-b:v", normaliseBitrate(bitrate));
        return;
    }
    if (crf != null) {
        // Codecs without -crf still take the inverted -q:v scale.
        args.push("-q:v", String(crf));
    }
}

function pushImageQuality(args, job, target) {
    const quality = job.image?.quality;
    if (quality == null || !target.quality) return;
    const { flag, min, max } = target.quality;
    args.push(flag, String(clamp(quality, min, max)));
}

/** Accepts 320, "320", "320k" or "320000" and returns an ffmpeg bitrate string. */
function normaliseBitrate(value) {
    if (typeof value === "string" && /[km]$/i.test(value.trim())) return value.trim().toLowerCase();
    const n = Number(value);
    if (!Number.isFinite(n)) return String(value);
    // Anything this large was given in bits per second already.
    if (n >= 10000) return `${Math.round(n / 1000)}k`;
    return `${Math.round(n)}k`;
}

/** Seconds as a plain decimal; ffmpeg accepts this everywhere it accepts a time. */
function formatSeconds(seconds) {
    const n = Number(seconds);
    if (!Number.isFinite(n)) return "0";
    return String(Math.round(n * 1000) / 1000);
}

function durationOrDefault(job, fallback) {
    const { start, end } = job.trim ?? {};
    if (start != null && end != null && end > start) return end - start;
    if (end != null) return end;
    return fallback;
}

function clamp(value, min, max) {
    return Math.min(max, Math.max(min, Number(value)));
}

/** ffprobe argv for a single file. Kept here so both binaries are described together. */
function buildProbeArgs(inputPath) {
    return [
        "-v", "quiet",
        "-print_format", "json",
        "-show_format",
        "-show_streams",
        inputPath,
    ];
}

/**
 * A second probe for a moving picture whose container gives no duration (an
 * animated GIF, with the bundled ffprobe): its first video stream's packets,
 * counted without decoding, and its frame rate. Each GIF packet is a frame.
 */
function buildFrameCountArgs(inputPath) {
    return [
        "-v", "quiet",
        "-print_format", "json",
        "-count_packets",
        "-select_streams", "v:0",
        "-show_entries", "stream=nb_read_packets,avg_frame_rate,r_frame_rate",
        inputPath,
    ];
}

module.exports = {
    trimsPicture,
    picksFrame,
    checksRate,
    checksClipRate,
    averagesLess,
    STEADY_FPS,
    readsFrames,
    frameTime,
    readInput,
    readsFromZero,
    FROM_ZERO,
    buildArgs,
    buildJoinArgs,
    buildFrameCountArgs,
    buildConcatList,
    buildProbeArgs,
    buildVideoFilters,
    buildScaleFilter,
    normaliseBitrate,
    FRAME_PATTERN,
};
