// Display formatting and selection logic.
//
// Dual-loaded on purpose: required by tests in Node, and loaded as a plain
// <script> by the renderer. That rules out require() and any import of the
// other core modules — the renderer runs sandboxed with no Node access, and
// functions cannot cross the IPC bridge. Everything it needs is either inlined
// or passed in as an argument. test/display.test.js enforces this.
//
// The house's wording for counts, sizes and times (plural, countOf,
// formatDuration, formatBytes, formatEta) is the house kit's kit.format: in the
// page, from kit.js (loaded before this file); under Node, from the kit's
// format export, which runs the same code. This file holds the converter's own.

(function (root, factory) {
    if (typeof module === "object" && module.exports) module.exports = factory(require("@diamonddigitaldev/electron-kit/format"));
    else root.display = factory(root.kit.format);
})(typeof self !== "undefined" ? self : this, function (format) {
    "use strict";

    const { countOf, formatDuration, formatBytes } = format;

    // Mirrors STATUS in core/job.js. Inlined because this file cannot require
    // it; display.test.js asserts the two stay in step.
    const STATUS = {
        PENDING: "pending",
        RUNNING: "running",
        DONE: "done",
        ERROR: "error",
        CANCELLED: "cancelled",
        SKIPPED: "skipped",
    };

    /**
     * Seconds to a clock that keeps any fraction: 1:05, 1:05.40, 1:02:03.037.
     * A fraction has at least two places, so times line up as they change.
     * formatDuration rounds to the second, which is right for a card and wrong
     * for a trim point someone placed a frame at a time.
     */
    function formatTimecode(seconds) {
        if (seconds == null || !Number.isFinite(seconds) || seconds < 0) return null;
        const ms = Math.round(seconds * 1000);
        const whole = Math.floor(ms / 1000);
        const fraction = ms % 1000;
        const clock = formatDuration(whole);
        return fraction === 0 ? clock : `${clock}.${String(fraction).padStart(3, "0").replace(/0$/, "")}`;
    }

    /**
     * Read a typed time back: "83", "83.5", "1:23", "1:23.04" or "1:02:03.5".
     * Null for blank, which means "no limit at this end"; NaN for anything that
     * is not a time, so a caller can tell a mistake from an empty box.
     *
     * Only the last part may carry a fraction, and every part after the first
     * must be under 60 — "1:75" is far more likely a typo than 2:15.
     */
    function parseTimecode(text) {
        const value = String(text ?? "").trim();
        if (!value) return null;
        const parts = value.split(":");
        if (parts.length > 3) return NaN;
        const last = parts.length - 1;
        let total = 0;
        for (let i = 0; i < parts.length; i++) {
            const pattern = i === last ? /^\d+(\.\d+)?$|^\.\d+$/ : /^\d+$/;
            if (!pattern.test(parts[i])) return NaN;
            const n = Number(parts[i]);
            if (i > 0 && n >= 60) return NaN;
            total = total * 60 + n;
        }
        // 60 + 23.04 is 83.03999999999999 in floating point.
        return Math.round(total * 1e6) / 1e6;
    }

    /**
     * How far one step of the trim control moves. A whole second by default;
     * held Shift is one frame of anything that moves, and a tenth of a second
     * of anything that does not.
     */
    function trimStep(meta, fine) {
        if (!fine) return 1;
        const moving = meta && meta.hasVideo && !meta.isStill && meta.video;
        if (!moving) return 0.1;
        // The exact rate where it's known: 29.97 is really 30000/1001, and an
        // hour in, the difference is enough to land on the next frame.
        const exact = meta.video.fpsExact;
        if (exact && exact.num > 0) return exact.den / exact.num;
        return meta.video.fps > 0 ? 1 / meta.video.fps : 0.1;
    }

    /**
     * Put a trim point on the step's grid: "round" to the nearest step, "floor"
     * or "ceil" to the one below or above.
     *
     * The result is floored to the millisecond rather than rounded. A frame
     * step is rarely a whole number of milliseconds, and ffmpeg keeps frames
     * from the first one at or after -ss — rounding a frame's time up past its
     * own timestamp would quietly drop the frame the handle was put on.
     */
    function snapToStep(seconds, step, how = "round") {
        const EPSILON = 1e-6;   // 3 / (1/25) is 75.00000000000001, not 75
        const n = how === "floor" ? Math.floor(seconds / step + EPSILON)
            : how === "ceil" ? Math.ceil(seconds / step - EPSILON)
            : Math.round(seconds / step);
        return Math.floor(n * step * 1000 + EPSILON) / 1000;
    }

    /**
     * Where a trim handle lands when moved toward `seconds`: on the grid, inside
     * the clip, and at least one step clear of the other handle.
     *
     * The end is the one exception to the grid. A clip is rarely a whole number
     * of seconds long, and snapping its last stretch to the second below would
     * trim off a fraction nobody asked to lose — so near enough the end is the
     * end.
     */
    function placeTrimHandle(handle, seconds, { start, end, duration, step }) {
        if (handle === "start") {
            const latest = snapToStep(Math.max(0, end - step), step, "floor");
            return Math.max(0, Math.min(snapToStep(seconds, step), latest));
        }
        if (seconds >= duration - step / 2) return duration;
        const earliest = Math.min(duration, snapToStep(start + step, step, "ceil"));
        return Math.min(duration, Math.max(snapToStep(seconds, step), earliest));
    }

    /**
     * Check a trim point typed into one of the boxes against the clip and the
     * other end: { value } when it can be used exactly as typed, { error } when
     * it cannot. A blank box means the very start or the very end.
     *
     * The clip's own length is accepted however it was typed. A duration of
     * 9.743673s shows as 0:09.744, and typing back what the box showed must not
     * be refused for being a third of a millisecond too long.
     */
    function checkTrimEntry(which, text, { start, end, duration }) {
        const parsed = parseTimecode(text);
        if (Number.isNaN(parsed)) return { error: "Use a time like 1:23 or 1:23.5." };
        const clip = formatTimecode(duration);
        const exact = (v) => Math.min(duration, Math.round(v * 1000) / 1000);

        if (which === "start") {
            const value = exact(parsed ?? 0);
            if (value >= duration) return { error: `The start must be inside the clip, which is ${clip} long.` };
            if (value >= end) return { error: `The start must be before the end, at ${formatTimecode(end)}.` };
            return { value };
        }
        if (parsed != null && parsed > duration + 0.0005) {
            return { error: `The end cannot be past the end of the clip, at ${clip}.` };
        }
        const value = parsed == null ? duration : exact(parsed);
        if (value <= start) return { error: `The end must be after the start, at ${formatTimecode(start)}.` };
        return { value };
    }

    /**
     * The one-line metadata summary under a card's filename.
     * Null until the probe lands, so the card can show a placeholder.
     */
    function describeMeta(meta, sourceExt) {
        // null means "still reading", and the card renders it as such. A probe
        // that came back and failed is a *terminal* state, so it must not
        // return null too — an unreadable file used to sit on "Reading…"
        // forever, even after a conversion had already failed against it.
        if (!meta || meta.pending) return null;
        if (!meta.ok) {
            return sourceExt ? `${sourceExt.toUpperCase()} · unreadable` : "Unreadable file";
        }

        const parts = [];
        if (meta.hasVideo && meta.video && meta.video.width && meta.video.height) {
            parts.push(`${meta.video.width}×${meta.video.height}`);
        }
        const duration = formatDuration(meta.duration);
        if (duration) parts.push(duration);

        const codec = meta.hasVideo ? meta.video && meta.video.codec : meta.audio && meta.audio.codec;
        if (codec) parts.push(codec);

        const size = formatBytes(meta.size);
        if (size) parts.push(size);

        if (parts.length === 0) return sourceExt ? sourceExt.toUpperCase() : null;
        return parts.join(" · ");
    }

    /** Is this card sent to main and waiting its turn? */
    const isQueued = (job, inFlight) => job.status === STATUS.PENDING && inFlight.has(job.id);

    /**
     * Short status line for a card, plus the semantic tone to colour it with.
     * The words are Dropgate's upload cards', with "convert" for "upload".
     */
    function describeStatus(job, inFlight = new Set()) {
        if (isQueued(job, inFlight)) return { text: "Queued.", tone: "muted" };
        switch (job.status) {
            case STATUS.RUNNING:
                // No percent when the length isn't known, as for a picture.
                return {
                    text: typeof job.progress === "number" ? `Converting ${Math.floor(job.progress)}%` : "Converting…",
                    tone: "running",
                };
            case STATUS.DONE:
                return {
                    text: job.isDirectory ? `Converted · ${countOf(job.fileCount, "Frame")}` : "Converted",
                    tone: "success",
                };
            case STATUS.ERROR: {
                const reason = job.error || "The conversion stopped.";
                return { text: `Failed: ${reason[0].toUpperCase()}${reason.slice(1)}`, tone: "danger" };
            }
            case STATUS.CANCELLED:
                return { text: "Cancelled", tone: "muted" };
            case STATUS.SKIPPED:
                return { text: "Skipped", tone: "muted" };
            default:
                if (!job.targetExt) return { text: "Choose a format", tone: "warning" };
                return { text: "Ready", tone: "ready" };
        }
    }

    /**
     * Whether a card's format and options are fixed. A card in the conversion
     * that is running is, queued as well as converting: both were sent to main
     * when Convert was pressed. So is a card that has converted: it keeps the
     * format and options that made its file, as Dropgate's finished upload
     * cards do, until Convert Again reopens it. Left unlocked, its options
     * could be changed under a "Done" that no longer described them, and
     * nothing would ever run them.
     */
    function isLocked(job, inFlight) {
        return inFlight.has(job.id) || job.status === STATUS.DONE;
    }

    /**
     * Send a card back to Ready, keeping its format and options. What it
     * wrote before is left on disk: a run onto the same name meets the
     * "File Already Exists" prompt like any other.
     */
    function reopen(job) {
        job.status = STATUS.PENDING;
        job.error = null;
        job.progress = 0;
        job.outputPath = null;
        job.isDirectory = false;
        job.fileCount = 0;
        return job;
    }

    /**
     * The buttons under a card, in order: an id the renderer wires, the label,
     * and whether it's off. As on Dropgate's upload cards: Convert while it
     * waits (greyed out until it has a format, which its status asks for),
     * Cancel from then until it ends, and Retry, back to Ready, if it didn't
     * convert.
     */
    function cardActions(job, inFlight = new Set()) {
        const button = (id, label, variant = "btn-outline-secondary", disabled = false) => ({ id, label, variant, disabled });
        const cancel = button("cancel", "Cancel", "btn-outline-danger");
        if (isQueued(job, inFlight)) return [cancel];
        switch (job.status) {
            case STATUS.RUNNING:
                return [cancel];
            case STATUS.DONE:
                return [
                    ...(job.outputPath ? [button("reveal", job.isDirectory ? "Open Folder" : "Show in Folder")] : []),
                    button("convertAgain", "Convert Again"),
                ];
            case STATUS.ERROR:
            case STATUS.CANCELLED:
            case STATUS.SKIPPED:
                return [button("retry", "Retry")];
            default:
                return [button("convert", "Convert", "btn-primary", !job.targetExt)];
        }
    }

    /**
     * The cards Convert runs: those selected, or every card when none is,
     * that have a format and haven't converted. Convert used to run every
     * card whatever was selected, while the bulk bar beside it already said
     * "Convert selected to"; a selection now means the same to both. One
     * already under way, from its own Convert, isn't sent again.
     */
    function runScope(jobs, selection, inFlight = new Set()) {
        const scope = selection.size > 0 ? jobs.filter(j => selection.has(j.id)) : jobs;
        return scope.filter(j => j.targetExt && j.status !== STATUS.DONE && !inFlight.has(j.id));
    }

    /**
     * The bar's run button: "Convert" with nothing selected, "Convert 3
     * Selected" with a selection, counting only the cards it will run (Will,
     * 2026-12-04), so it never promises more than it does. A selection with
     * none to run reads "Convert Selected", and the button is off.
     */
    function runLabel(jobs, selection, inFlight = new Set()) {
        if (selection.size === 0) return "Convert";
        const count = runScope(jobs, selection, inFlight).length;
        return count > 0 ? `Convert ${count} Selected` : "Convert Selected";
    }

    /** "3 Files Converted · 1 Failed · 2 Skipped", the post-run summary, in the kit's words. Skipped is told from cancelled. */
    function summarise(jobs) {
        const tally = (status) => jobs.filter(j => j.status === status).length;
        return format.summarise({
            done: tally(STATUS.DONE),
            failed: tally(STATUS.ERROR),
            skipped: tally(STATUS.SKIPPED),
            cancelled: tally(STATUS.CANCELLED),
        }, { one: "file", done: "converted" });
    }

    /**
     * The action bar's first line. While converting it describes the run (the
     * cards sent since nothing was converting): cards an earlier run finished
     * aren't part of it, and counting them opened a second run with the first
     * one's outcome. At rest it describes every card.
     */
    function barSummary(jobs, run, converting) {
        const shown = converting ? run : jobs;
        const settled = shown.some(j => j.status !== STATUS.PENDING && j.status !== STATUS.RUNNING);
        if (settled) return summarise(shown);
        return converting
            ? `Converting ${format.countOf(run.length, "file")}…`
            : `${format.countOf(jobs.length, "file")} queued`;
    }

    /**
     * Aggregate percent across a set of jobs, for the overall progress bar.
     * Null, which slides the bar, while nothing has moved and a running job
     * can't say how far along it is: 0% until it's done reads as a hang.
     */
    function overallProgress(jobs) {
        if (jobs.length === 0) return 0;
        const finished = [STATUS.DONE, STATUS.ERROR, STATUS.CANCELLED, STATUS.SKIPPED];
        const unknown = jobs.some(j => j.status === STATUS.RUNNING && j.progress === null);
        const moved = jobs.some(j => finished.indexOf(j.status) !== -1 || j.progress > 0);
        if (unknown && !moved) return null;
        const total = jobs.reduce((sum, j) => {
            if (finished.indexOf(j.status) !== -1) return sum + 100;
            return sum + (typeof j.progress === "number" ? j.progress : 0);
        }, 0);
        return Math.round(total / jobs.length);
    }

    const KIND_ICONS = { audio: "audio_file", video: "video_file", image: "image" };

    function iconForKind(kind) {
        return KIND_ICONS[kind] || "insert_drive_file";
    }

    // -- New Job dialog ------------------------------------------------------
    //
    // Which controls a target format actually supports. The dialog is driven
    // entirely from these, so a container is never offered a codec it cannot
    // carry — invalid combinations are unreachable rather than merely rejected.

    /**
     * The mode a card will actually run in: whatever was chosen for it, or the
     * default for its pair.
     *
     * Mirrors defaultModeFor() in core/job.js, which the renderer cannot
     * require. display.test.js asserts the two agree across every pair, the
     * same way STATUS is policed.
     */
    function effectiveMode(job, targetsByExt, descriptors) {
        if (!job || !job.targetExt) return null;
        if (job.settings && job.settings.mode) return job.settings.mode;

        const list = (targetsByExt && targetsByExt[job.ext]) || [];
        const target = list.filter(t => t.ext === job.targetExt)[0];
        const modes = target && target.modes ? target.modes : [];
        if (modes.length === 0) return null;

        const source = descriptors ? descriptors[job.ext] : null;
        const meta = job.meta;
        const isStill = !!source && source.kind === "image"
            && !!meta && meta.ok === true && meta.isStill === true;
        if (!isStill) return modes[0];

        const targetDesc = descriptors ? descriptors[job.targetExt] : null;
        const preferred = targetDesc && targetDesc.kind === "video"
            ? ["assemble", "transcode"]
            : ["transcode", "thumbnail"];
        for (const candidate of preferred) {
            if (modes.indexOf(candidate) !== -1) return candidate;
        }
        return modes[0];
    }

    const NONE = { video: false, videoEncode: false, audio: false, image: false, trim: false, frames: false, resize: false };

    /**
     * Which sections of the dialog apply.
     *
     * This takes the source and the mode as well as the target, because the
     * same target means different things depending on where it came from. A PNG
     * from another image is one picture and has nothing to trim; a PNG from a
     * video is a choice of *which* frames, which is the same span control under
     * a different name.
     */
    function applicableSections(sourceExt, targetExt, descriptors, mode) {
        const target = descriptors ? descriptors[targetExt] : null;
        const source = descriptors ? descriptors[sourceExt] : null;
        if (!target) return { ...NONE };

        const isImage = target.kind === "image";
        const isAudio = target.kind === "audio";
        const fromImage = source ? source.kind === "image" : false;

        // Picking frames out of something that moves. The span is the whole
        // point of the conversion, so it is offered even for a still target,
        // where a plain trim would make no sense.
        const frames = isImage && (mode === "frames" || mode === "thumbnail");

        return {
            // An audio container has no video stream to configure.
            video: !isAudio,
            // ...and a picture has no video *codec* to choose: the container
            // dictates one, there is no bitrate, preset or stream mode, and it
            // is always encoded. Resizing and sampling still apply, which is
            // why this is narrower than `video`.
            videoEncode: !isAudio && !isImage,
            // An image has no audio stream, and neither has an image source.
            audio: !isImage && !fromImage,
            // Only image targets expose a quality knob of their own.
            image: isImage && !!target.quality,
            // Trimming one still makes no sense; choosing frames from a moving
            // source is not trimming, and gets its own section.
            trim: !isImage || (!!target.animated && !frames),
            frames,
            resize: !isAudio,
        };
    }

    /** Codec choices for a target, as {value,label} options. Empty if none. */
    function codecOptions(targetExt, descriptors, stream) {
        const target = descriptors ? descriptors[targetExt] : null;
        if (!target) return [];
        const list = stream === "audio" ? target.audioCodecs : target.videoCodecs;
        if (!Array.isArray(list)) return [];
        return list.map(c => ({ value: c, label: CODEC_LABELS[c] || c }));
    }

    const CODEC_LABELS = {
        libx264: "H.264", libx265: "H.265 / HEVC", "libaom-av1": "AV1",
        "libvpx-vp9": "VP9", libvpx: "VP8", mpeg4: "MPEG-4", mjpeg: "MJPEG",
        prores_ks: "ProRes", wmv2: "WMV", msmpeg4v3: "MS MPEG-4", flv: "Sorenson",
        gif: "GIF", png: "PNG", bmp: "BMP", tiff: "TIFF", libwebp: "WebP",
        aac: "AAC", libmp3lame: "MP3", libopus: "Opus", libvorbis: "Vorbis",
        flac: "FLAC", alac: "ALAC", ac3: "AC-3", wmav2: "WMA",
        pcm_s16le: "PCM 16-bit", pcm_s24le: "PCM 24-bit", pcm_f32le: "PCM 32-bit float",
    };

    /* Terser than the select in the dialog, because a summary line is a list of
       fragments rather than a sentence — "Skip the file" reads oddly with a
       codec either side of it, "skip existing" does not. "ask" has no entry: it
       is the default and never reaches here. */
    const CONFLICT_LABELS = {
        overwrite: "Overwrite",
        unique: "Save as New",
        skip: "Skip Existing",
    };

    /** Whether a target can stream-copy, i.e. remux without re-encoding. */
    /**
     * Whether "copy without re-encoding" is worth offering.
     *
     * The container supporting a copy is necessary but not sufficient: pulling
     * the audio out of a video only copies if the stream already sitting in
     * that video is one the target can carry. Every audio container claims
     * stream-copy support, so without the codec check an MP4 holding AAC offers
     * a copy into MP3, passes validation, and fails inside ffmpeg.
     */
    function canStreamCopy(targetExt, descriptors, mode, inputMeta) {
        const target = descriptors ? descriptors[targetExt] : null;
        if (!target || !target.supportsStreamCopy) return false;

        if (mode === "extract") {
            const codec = inputMeta && inputMeta.ok && inputMeta.audio ? inputMeta.audio.codec : null;
            // Unprobed: say no rather than offer something that may not work.
            if (!codec) return false;
            if (!Array.isArray(target.audioCodecs)) return false;
            return target.audioCodecs.some(enc => encoderCodec(enc) === codec);
        }
        return true;
    }

    // The format table names *encoders*; a probe reports the *codec* in the
    // stream. For most they are the same string, but ffmpeg's own -encoders
    // listing spells out the three that differ: "libmp3lame ... (codec mp3)".
    // Comparing them raw would refuse a copy that would have worked perfectly.
    const ENCODER_CODECS = {
        libmp3lame: "mp3",
        libopus: "opus",
        libvorbis: "vorbis",
        libfdk_aac: "aac",
    };

    function encoderCodec(encoder) {
        return ENCODER_CODECS[encoder] ?? encoder;
    }

    /**
     * Roughly how many images a frame-producing conversion will write, or null
     * when that is not what this conversion does or the probe has not landed.
     *
     * Rough is the point: the honest number depends on the source's real frame
     * timing, and the estimate exists so nobody is surprised by a directory
     * holding eighteen thousand files.
     */
    function estimateFrames(mode, trim, inputMeta) {
        if (mode === "thumbnail") return 1;
        if (mode !== "frames") return null;
        if (!inputMeta || !inputMeta.ok) return null;

        const fps = inputMeta.video ? inputMeta.video.fps : null;
        const duration = inputMeta.duration;
        if (!(fps > 0) || !(duration > 0)) return null;

        const start = trim && trim.start != null ? trim.start : 0;
        const end = trim && trim.end != null ? Math.min(trim.end, duration) : duration;
        const span = Math.max(0, end - start);

        return Math.max(1, Math.round(span * fps));
    }

    /** For a card: "About 18,000 Images" / "1 Image", or null when nothing is worth saying. */
    function describeOutput(mode, trim, inputMeta) {
        const frames = estimateFrames(mode, trim, inputMeta);
        if (frames === null) return null;
        if (frames === 1) return "1 Image";
        return `About ${countOf(frames, "Image")}`;
    }

    /** The image quality knob for a target, or null. */
    function qualityDescriptor(targetExt, descriptors) {
        const target = descriptors ? descriptors[targetExt] : null;
        return target && target.quality ? target.quality : null;
    }

    /**
     * A one-line summary of whatever has been changed from the defaults, shown
     * on the card so a configured job is visibly different from a bare one.
     * Returns null when nothing has been customised.
     */
    function summariseSettings(settings) {
        if (!settings) return null;
        const parts = [];

        if (settings.video) {
            const v = settings.video;
            if (v.mode === "copy") parts.push("Copy Video");
            else if (v.mode === "drop") parts.push("No Video");
            else {
                if (v.codec) parts.push(CODEC_LABELS[v.codec] || v.codec);
                if (v.crf != null) parts.push(`CRF ${v.crf}`);
                else if (v.bitrate) parts.push(`${v.bitrate}k`);
                if (v.preset) parts.push(v.preset[0].toUpperCase() + v.preset.slice(1));
            }
            if (v.width || v.height) parts.push(`${v.width || "auto"}×${v.height || "auto"}`);
            if (v.fps) parts.push(`${v.fps} fps`);
        }

        if (settings.audio) {
            const a = settings.audio;
            if (a.mode === "copy") parts.push("Copy Audio");
            else if (a.mode === "drop") parts.push("No Audio");
            else {
                if (a.codec) parts.push(CODEC_LABELS[a.codec] || a.codec);
                if (a.bitrate) parts.push(`${a.bitrate}k`);
                if (a.channels) parts.push(a.channels === 1 ? "Mono" : `${a.channels}ch`);
            }
        }

        if (settings.image && settings.image.quality != null) {
            parts.push(`Q${settings.image.quality}`);
        }

        const trim = settings.trim;
        if (trim && (trim.start != null || trim.end != null)) {
            parts.push(`Trim ${formatTimecode(trim.start || 0)}–${formatTimecode(trim.end) || "End"}`);
        }

        if (settings.output) {
            const o = settings.output;
            if (o.routing && o.routing !== "alongside") parts.push(o.routing === "mirror" ? "Mirrored" : "Custom Folder");
            if (o.nameTemplate && o.nameTemplate !== "{name}") parts.push("Renamed");
            // "ask" is the default and stays silent, the same way "alongside"
            // and "{name}" do above. Without this a card whose only change was
            // the conflict policy showed no summary line at all, so a setting
            // that had genuinely been applied looked like it had not stuck.
            if (o.onConflict && o.onConflict !== "ask") parts.push(CONFLICT_LABELS[o.onConflict] || o.onConflict);
        }

        return parts.length > 0 ? parts.join(" · ") : null;
    }

    /**
     * Strip empty sections and null fields so a spec carries only what was
     * actually set. Anything left out falls back to the format's own defaults
     * in createJob, which keeps the dialog from freezing today's defaults in.
     */
    function compactSettings(settings) {
        const out = {};
        for (const [section, values] of Object.entries(settings || {})) {
            if (values === null || values === undefined || values === "") continue;
            // A scalar is a setting in its own right rather than a group of
            // fields to prune — `mode` is one, and dropping it silently threw
            // away the choice between every frame and a single one.
            if (typeof values !== "object") { out[section] = values; continue; }
            const kept = {};
            for (const [key, value] of Object.entries(values)) {
                if (value === null || value === undefined || value === "") continue;
                kept[key] = value;
            }
            if (Object.keys(kept).length > 0) out[section] = kept;
        }
        return out;
    }

    // -- Selection -----------------------------------------------------------

    /**
     * Resolve a click into a new selection set.
     *
     * @param {string[]} ids        every id in display order
     * @param {Set<string>} current
     * @param {string} clickedId
     * @param {{ctrl?: boolean, shift?: boolean}} modifiers
     * @param {string|null} anchorId  the last plainly-clicked id, for ranges
     * @returns {{selection: Set<string>, anchor: string|null}}
     */
    function resolveSelection(ids, current, clickedId, modifiers, anchorId) {
        modifiers = modifiers || {};
        const ctrl = modifiers.ctrl === true;
        const shift = modifiers.shift === true;
        anchorId = anchorId || null;

        if (shift && anchorId && ids.indexOf(anchorId) !== -1) {
            const from = ids.indexOf(anchorId);
            const to = ids.indexOf(clickedId);
            if (to !== -1) {
                const lo = from <= to ? from : to;
                const hi = from <= to ? to : from;
                const range = ids.slice(lo, hi + 1);
                // Ctrl+Shift extends the existing selection instead of replacing it.
                const next = ctrl ? new Set(current) : new Set();
                for (const id of range) next.add(id);
                return { selection: next, anchor: anchorId };
            }
        }

        if (ctrl) {
            const next = new Set(current);
            if (next.has(clickedId)) next.delete(clickedId);
            else next.add(clickedId);
            return { selection: next, anchor: clickedId };
        }

        // A plain click inside an existing multi-selection keeps it, so acting
        // on a group does not collapse it to one card first.
        if (current.size > 1 && current.has(clickedId)) {
            return { selection: new Set(current), anchor: clickedId };
        }

        return { selection: new Set([clickedId]), anchor: clickedId };
    }

    /** Drop ids that no longer exist, so removals cannot strand a selection. */
    function pruneSelection(selection, ids) {
        const valid = new Set(ids);
        const next = new Set();
        for (const id of selection) if (valid.has(id)) next.add(id);
        return next;
    }

    /**
     * The formats every one of these sources can produce — the intersection, so
     * a bulk change can never create an invalid job.
     *
     * @param {string[]} sourceExts
     * @param {Object<string, Array>} targetsByExt  from the main process
     */
    function commonTargets(sourceExts, targetsByExt) {
        if (!targetsByExt) return [];
        const unique = [];
        for (const ext of sourceExts) {
            if (ext && unique.indexOf(ext) === -1) unique.push(ext);
        }
        if (unique.length === 0) return [];

        let shared = null;
        for (const ext of unique) {
            const list = targetsByExt[ext] || [];
            const map = new Map(list.map(t => [t.ext, t]));
            if (shared === null) {
                shared = map;
                continue;
            }
            for (const key of Array.from(shared.keys())) {
                if (!map.has(key)) shared.delete(key);
            }
        }

        return shared ? Array.from(shared.values()) : [];
    }

    /** Group targets by kind, same-kind groups first. */
    function groupTargets(targets) {
        const groups = new Map();
        for (const t of targets) {
            if (!groups.has(t.group)) groups.set(t.group, []);
            groups.get(t.group).push(t);
        }
        return Array.from(groups.entries())
            .map(([group, items]) => ({
                group,
                items,
                sameKind: items.some(i => i.sameKind),
            }))
            .sort((a, b) => Number(b.sameKind) - Number(a.sameKind));
    }

    // -- Joining -------------------------------------------------------------
    //
    // Whether a set of clips can be stitched together without re-encoding.
    // Lives here rather than in a module of its own because the Join view has
    // to say which of the two routes it is about to take *and why*, and the
    // renderer cannot require() anything.

    /**
     * ffprobe reports a container as a comma-joined list of everything the
     * demuxer handles — an .mp4 and a .mov both say
     * "mov,mp4,m4a,3gp,3g2,mj2". Comparing those with === would call two files
     * different that concatenate together perfectly, so the test is whether the
     * lists overlap at all.
     */
    function sameContainer(a, b) {
        if (!a || !b) return false;
        const left = new Set(String(a).split(","));
        return String(b).split(",").some(name => left.has(name));
    }

    /**
     * Cross-multiplied rather than compared field by field, so 60/2 and 30/1
     * are recognised as one rate. probe reduces what it parses, but this must
     * not depend on having been handed reduced values to be right.
     */
    function sameRational(a, b) {
        if (!a || !b) return false;
        return a.num * b.den === b.num * a.den;
    }

    /** The fields that must match for a stream copy, in the order to report. */
    const CLIP_FIELDS = [
        { key: "container", label: "container",     of: m => m.formatName,        eq: sameContainer },
        { key: "vcodec",    label: "video codec",   of: m => m.video?.codec },
        { key: "width",     label: "width",         of: m => m.video?.width },
        { key: "height",    label: "height",        of: m => m.video?.height },
        { key: "fps",       label: "frame rate",    of: m => m.video?.fpsExact,   eq: sameRational },
        { key: "timeBase",  label: "time base",     of: m => m.video?.timeBase },
        { key: "sar",       label: "pixel shape",   of: m => m.video?.sar },
        { key: "pixfmt",    label: "pixel format",  of: m => m.video?.pixelFormat },
        { key: "acodec",    label: "audio codec",   of: m => m.audio?.codec },
        { key: "rate",      label: "sample rate",   of: m => m.audio?.sampleRate },
        { key: "channels",  label: "channels",      of: m => m.audio?.channels },
        { key: "sampfmt",   label: "sample format", of: m => m.audio?.sampleFormat },
    ];

    /**
     * Compare probed clips. `blocked` means the set cannot be joined at all;
     * `compatible` means it can be joined without re-encoding.
     *
     * @param {object[]} metas normalised probe output, in clip order
     */
    function compareClips(metas) {
        const clips = metas ?? [];
        if (clips.length < 2) {
            return { compatible: true, blocked: null, differences: [] };
        }

        // A clip ffmpeg could not measure is refused outright rather than being
        // compared against — probe returns ok:false with no `video` at all, so
        // every field below would read as undefined and match every other
        // unreadable clip.
        const unreadable = clips.findIndex(m => !m || m.ok === false);
        if (unreadable !== -1) {
            return { compatible: false, blocked: "unreadable", blockedIndex: unreadable, differences: [] };
        }

        // Concatenating a silent video onto one with sound, or a bare audio
        // file onto a video, means synthesising the missing stream for the
        // length of the clip. That is a different feature.
        const withVideo = clips.filter(m => m.hasVideo).length;
        if (withVideo !== 0 && withVideo !== clips.length) {
            return { compatible: false, blocked: "mixed-kinds", differences: [] };
        }
        const withAudio = clips.filter(m => m.hasAudio).length;
        if (withAudio !== 0 && withAudio !== clips.length) {
            return { compatible: false, blocked: "mixed-audio", differences: [] };
        }

        const differences = [];
        for (const field of CLIP_FIELDS) {
            const values = clips.map(field.of);
            if (values.every(v => v == null)) continue;
            const same = field.eq
                ? values.every(v => field.eq(v, values[0]))
                : values.every(v => v === values[0]);
            if (!same) differences.push({ field: field.key, label: field.label, values });
        }

        return { compatible: differences.length === 0, blocked: null, differences };
    }

    const JOIN_BLOCKED = {
        "unreadable":  "One of these files cannot be read, so it cannot be joined.",
        "mixed-kinds": "These are a mix of video and audio-only files. Join files of one kind at a time.",
        "mixed-audio": "Some of these have sound and some do not, which cannot be joined as they are.",
    };

    /**
     * Whether matching clips can be joined by copying their streams into this
     * target: only into their own container, which every clip's probe names
     * (an .mp4's is "mov,mp4,m4a,3gp,3g2,mj2", a WAV's "wav"). Into anything
     * else the streams may not fit, so they are re-encoded.
     */
    function joinCopiesInto(metas, targetExt) {
        return (metas ?? []).length > 0 && metas.every(m => sameContainer(m && m.formatName, targetExt));
    }

    /**
     * What is about to happen, in the app's own words. The whole point of
     * showing this is that "instant and lossless" and "re-encodes everything"
     * are wildly different things to press the same button for.
     */
    function describeJoinPlan(comparison, { targetExt = null, metas = [], trimmed = false } = {}) {
        if (comparison.blocked) {
            return { strategy: "blocked", headline: JOIN_BLOCKED[comparison.blocked], reasons: [] };
        }
        if (comparison.compatible && trimmed) {
            // A copy can only cut where the file has a keyframe, so the clip
            // would not start or end on the frame it was trimmed to.
            return {
                strategy: "filter",
                headline: "A clip is trimmed, so these will be re-encoded to cut on the exact frame. It takes longer and the result is not identical to the sources.",
                reasons: [],
            };
        }
        if (comparison.compatible && (targetExt === null || joinCopiesInto(metas, targetExt))) {
            return {
                strategy: "demuxer",
                headline: "These match, so they'll be joined without re-encoding. No quality is lost.",
                reasons: [],
            };
        }
        if (comparison.compatible) {
            // Matching clips are only copied into their own container: two WAVs
            // copied into an MP3 is PCM in a file that can't hold it, which
            // ffmpeg refuses ("Could not write header"). Found by the M3 agent pass.
            return {
                strategy: "filter",
                headline: `These match, but they are joined into ${String(targetExt).toUpperCase()}, not their own format, so they will be re-encoded. It takes longer and the result is not identical to the sources.`,
                reasons: [],
            };
        }
        return {
            strategy: "filter",
            headline: "These do not match, so they will be re-encoded to fit together. It takes longer and the result is not identical to the sources.",
            reasons: comparison.differences.map(d => d.label),
        };
    }

    /**
     * Containers a set of clips can be joined into. GIF is deliberately absent:
     * its palette pass and the join both want -filter_complex and the two
     * cannot simply be stacked, so it is refused rather than half-supported.
     */
    function joinTargets(metas, descriptors) {
        const clips = metas ?? [];
        const wantsVideo = clips.length === 0 || clips.some(m => m?.hasVideo);
        return Object.values(descriptors ?? {})
            .filter(d => d.ext !== "gif")
            .filter(d => (wantsVideo ? d.kind === "video" : d.kind === "audio"))
            .map(d => d.ext);
    }

    return {
        STATUS,
        sameContainer,
        compareClips,
        describeJoinPlan,
        joinCopiesInto,
        joinTargets,
        applicableSections,
        effectiveMode,
        estimateFrames,
        describeOutput,
        codecOptions,
        canStreamCopy,
        qualityDescriptor,
        summariseSettings,
        compactSettings,
        CODEC_LABELS,
        formatTimecode,
        parseTimecode,
        trimStep,
        snapToStep,
        placeTrimHandle,
        checkTrimEntry,
        describeMeta,
        describeStatus,
        isLocked,
        reopen,
        cardActions,
        runScope,
        runLabel,
        summarise,
        barSummary,
        overallProgress,
        iconForKind,
        resolveSelection,
        pruneSelection,
        commonTargets,
        groupTargets,
    };
});
