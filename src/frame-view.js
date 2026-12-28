// The frames a trim keeps, as pictures: the small ones under a trim's slider,
// and the enlarged view one opens into. Advanced Options and Join share both.
//
// A classic script, loaded before renderer.js: api and wireTrimHandles() are
// that file's, and are there by the time anything here runs.
//
// Each trim is handed over as an object the two views read and change:
//
//     source()                  its file: { filePath, meta }
//     single()                  is it one frame rather than a span?
//     span()                    { start, end, duration } now, or null
//     spec()                    { start, end } as the conversion will be given them
//     move(end, seconds, fine)  put an end on the slider's grid, whole seconds or frames
//     set(end, seconds)         put an end exactly there
//
// where an end is "start" or "end".

const FRAME_PREVIEW_DEBOUNCE = 220;   // ms after the slider settles
const FRAME_WAIT_MS = 150;            // a picture quicker than this shows no spinner
const FRAMES_AROUND = 7;              // neighbours fetched with an enlarged frame
const FRAMES_LEFT = 2;                // fetch more once this few are left on one side

const frameEl = (tag, className = "", props = {}, children = []) => {
    const node = Object.assign(document.createElement(tag), { className }, props);
    node.append(...children);
    return node;
};

function frameGlyph(name) {
    const glyph = frameEl("span", "material-icons-round", { textContent: name });
    glyph.setAttribute("aria-hidden", "true");
    return glyph;
}

const frameSpinner = () => frameEl("span", "frame-wait", {}, [
    frameEl("span", "", {}, [frameEl("span", "spinner-border spinner-border-sm")]),
]);

/** A Previous frame or Next frame button. */
function frameStepButton(by, onClick) {
    const title = by < 0 ? "Previous frame" : "Next frame";
    const button = frameEl("button", "btn btn-sm btn-secondary frame-step", { type: "button", title },
        [frameGlyph(by < 0 ? "chevron_left" : "chevron_right")]);
    button.setAttribute("aria-label", title);
    button.addEventListener("click", onClick);
    return button;
}

/** One small picture with its caption. It's a button: pressing it enlarges the frame. */
function frameFigure(end) {
    const img = frameEl("img", "", { alt: "" });
    const button = frameEl("button", "frame-open", { type: "button", title: "Enlarge" },
        [img, frameSpinner(), frameEl("span", "frame-open-icon", {}, [frameGlyph("zoom_in")])]);
    button.dataset.handle = end;
    button.setAttribute("aria-label", end === "end" ? "Enlarge the last frame" : "Enlarge the first frame");
    const caption = frameEl("figcaption", "", { textContent: end === "end" ? "Last frame" : "First frame" });
    return { figure: frameEl("figure", "frame-preview", {}, [button, caption]), button, img };
}

/** Ask for the frame at one end of a trim. Null if the source will not give one up. */
async function readFrames(trim, end, extra = {}) {
    const { filePath, meta } = trim.source();
    try {
        return await api.previewFrame({
            inputPath: filePath, which: end, ...trim.spec(),
            duration: meta?.duration, fps: meta?.video?.fps ?? null, ...extra,
        });
    } catch (_) {
        return null;
    }
}

/**
 * What to set an end to, to move it one frame. Null when there's no frame to
 * move to, undefined when the frames read so far don't say.
 */
function neighbourPoint(reply, trim, end, by) {
    if (!reply || reply.index < 0) return undefined;
    const { start, end: stop, duration } = trim.span();
    const now = end === "start" ? start : stop;
    for (let i = reply.index + by; i >= 0 && i < reply.frames.length; i += by) {
        const point = reply.frames[i].point ?? duration;
        // Two frames inside one millisecond share a point; go on to one that moves.
        if (by > 0 ? point <= now : point >= now) continue;
        const fits = end === "start"
            ? point < (trim.single() ? duration : stop)
            : reply.frames[i].time >= start;
        return fits ? point : null;
    }
    return (by < 0 ? reply.opens : reply.closes) ? null : undefined;
}

/** Do these frames come at the source's stated rate? A null reply has none to say otherwise. */
function evenlySpaced(reply, step) {
    const times = reply?.frames.map(f => f.time) ?? [];
    return times.every((time, i) => i === 0 || Math.abs(time - times[i - 1] - step) < 0.002);
}

/**
 * A painter for one set of small pictures: Advanced Options has one, and so
 * does each clip opened for trimming in Join.
 *
 * Debounced and token-guarded: dragging a handle asks for a great many frames
 * in quick succession, and a slow decode that lands after the user has moved on
 * must not paint a frame they are no longer looking at. Until the next picture
 * is ready the last one stays, blurred under a spinner.
 */
function framePreviewer() {
    let timer = null;
    let token = 0;
    const late = new Map();
    const settled = (img) => {
        clearTimeout(late.get(img));
        late.delete(img);
        img.closest(".frame-preview").classList.remove("waiting");
    };
    return (trim, wanted, { around = 0, onRead = () => {} } = {}) => {
        clearTimeout(timer);
        const mine = ++token;
        const { filePath } = trim.source();
        const { start, end } = trim.spec();
        const due = [];
        for (const [img, which] of wanted) {
            const at = JSON.stringify([filePath, which, which === "start" ? start : end]);
            const key = JSON.stringify([at, start, around]);
            if (img.dataset.key === key) { settled(img); continue; }
            // Another file's picture is no stand-in for this one's.
            if (img.dataset.file !== filePath) img.removeAttribute("src");
            img.dataset.file = filePath;
            due.push([img, which, at, key]);
            // Moving the start can only change the last frame by a rounding, so
            // that is checked without a word.
            if (img.dataset.at === at) settled(img);
            else if (!late.has(img)) late.set(img, setTimeout(() => img.closest(".frame-preview").classList.add("waiting"), FRAME_WAIT_MS));
        }
        if (due.length === 0) return;
        timer = setTimeout(() => {
            for (const [img, which, at, key] of due) {
                readFrames(trim, which, { around }).then((reply) => {
                    if (mine !== token) return;
                    const frame = reply?.frames[reply.index];
                    if (frame) img.src = frame.data;
                    else img.removeAttribute("src");
                    Object.assign(img.dataset, { at, key });
                    settled(img);
                    onRead(which, reply);
                });
            }
        }, FRAME_PREVIEW_DEBOUNCE);
    };
}

/**
 * The parts of a trim that work alike wherever it is: its handles, the end
 * being worked on standing out from the other, and the pictures, which open
 * enlarged and take the arrow keys for their own end.
 */
function wireTrimPanel(panel, slider, thumbs, trim) {
    const step = (fine) => display.trimStep(trim.source().meta, fine);
    wireTrimHandles(slider, thumbs, { span: trim.span, step, move: trim.move });

    const select = (end) => {
        for (const [handle, thumb] of Object.entries(thumbs)) thumb.classList.toggle("other", !!end && handle !== end);
    };
    const endOf = (node) => node.closest("[data-handle]")?.dataset.handle ?? null;
    panel.addEventListener("focusin", (e) => select(endOf(e.target)));
    panel.addEventListener("focusout", (e) => {
        // The enlarged view is over the trim it belongs to, which keeps its selection.
        if (!panel.contains(e.relatedTarget) && !e.relatedTarget?.closest(".frame-dialog")) select(null);
    });
    for (const button of panel.querySelectorAll(".frame-open")) {
        button.addEventListener("click", () => openFrameView(trim, trim.single() ? "start" : endOf(button), button.querySelector("img")));
        button.addEventListener("keydown", (e) => {
            const at = trim.span();
            if (!at || !/^Arrow(Left|Right)$/.test(e.key)) return;
            e.preventDefault();
            const end = trim.single() ? "start" : endOf(button);
            trim.move(end, at[end] + (e.key === "ArrowRight" ? 1 : -1) * step(e.shiftKey), e.shiftKey);
        });
    }
}

// -- The enlarged view -------------------------------------------------------

let frameView = null;   // the one that's open: { redraw, close }

/** Show a trim's change in the enlarged view, if one is open. */
function redrawFrameView() {
    frameView?.redraw();
}

const FRAME_VIEW_HINT = "Use the arrow keys to move one frame at a time; hold Shift to move in whole seconds.";

/**
 * Enlarge the frame at one end of a trim, to choose it by eye. Both ends can be
 * reached without closing it, and a change applies to the trim straight away.
 *
 * Decoding a frame of a large file takes longer than stepping past it. The
 * frames either side are fetched with each one, so most steps are instant;
 * otherwise the last picture stays until the right one lands. One request runs
 * at a time, and an answer to a question that has moved on is dropped.
 */
function openFrameView(trim, firstEnd, small) {
    if (frameView || !trim.span()) return;
    const single = trim.single();
    const { meta } = trim.source();
    let end = firstEnd;
    let closed = false, reading = false, waitTimer = null;
    const read = { start: null, end: null };   // the frames last read at each end
    let typing = false;   // is the time box ahead of the trim?
    let owed = 0;   // frames still to step, once those they pass have been read
    const name = () => (single ? "Frame" : end === "start" ? "First frame" : "Last frame");

    const img = frameEl("img", "", { alt: "" });
    const stage = frameEl("div", "frame-stage", {},
        [img, frameSpinner(), frameEl("div", "frame-failed", { textContent: "This frame can't be shown." })]);

    const range = frameEl("div", "trim-range");
    const thumbs = {};
    for (const [handle, label] of [["start", single ? "Frame" : "Trim start"], ["end", "Trim end"]]) {
        const thumb = frameEl("div", "trim-thumb", { tabIndex: 0 });
        thumb.dataset.handle = handle;
        thumb.setAttribute("role", "slider");
        thumb.setAttribute("aria-label", label);
        // Taking hold of the other end shows its frame.
        thumb.addEventListener("pointerdown", () => show(handle), true);
        thumb.addEventListener("focus", () => show(handle));
        thumbs[handle] = thumb;
    }
    const slider = frameEl("div", "trim-slider", {}, [frameEl("div", "trim-track"), range, thumbs.start, thumbs.end]);
    slider.classList.toggle("single", single);

    const picks = {};
    for (const [handle, label] of [["start", "First Frame"], ["end", "Last Frame"]]) {
        picks[handle] = frameEl("button", "frame-choice-btn", { type: "button", textContent: label });
        picks[handle].addEventListener("click", () => show(handle));
    }
    const choice = frameEl("div", "frame-choice", {}, [picks.start, picks.end]);
    choice.setAttribute("role", "group");
    choice.setAttribute("aria-label", "Which frame");

    const input = frameEl("input", "form-control form-control-sm trim-input",
        { id: "frame-view-time", type: "text", inputMode: "decimal", spellcheck: false, autocomplete: "off" });
    input.setAttribute("aria-describedby", "frame-view-hint");
    const label = frameEl("label", "", { htmlFor: input.id });
    const back = frameStepButton(-1, () => step(-1));
    const next = frameStepButton(1, () => step(1));
    const controls = frameEl("div", "frame-controls", {}, [choice, frameEl("div", "frame-time", {}, [label, back, input, next])]);
    controls.classList.toggle("alone", single);
    for (const part of [choice, range, thumbs.end]) part.classList.toggle("d-none", single);

    const hint = frameEl("div", "form-text", { id: "frame-view-hint" });
    hint.setAttribute("role", "status");

    const dialog = kit.ui.dialog({
        title: single ? "Frame" : "Trim",
        icon: single ? "image" : "content_cut",
        body: [stage, slider, controls],
        actions: [{ label: "Done", value: true, variant: "primary" }],
    });
    // kit-gap: kit.ui.dialog() has no wide size, no choice of what the focus
    // starts on, no text beside its buttons, and its text can be selected.
    // .frame-dialog in styles.css, this and the focus() at the end stand in.
    dialog.element.classList.add("frame-dialog");
    dialog.element.querySelector(".kit-dialog-footer").prepend(hint);

    const wide = small.naturalWidth || meta?.video?.width || 16;
    const tall = small.naturalHeight || meta?.video?.height || 9;
    dialog.element.style.setProperty("--ar", String(wide / tall));

    /** The frames read around this end as it is now, or null if they don't reach it. */
    function known() {
        const { start, end: stop, duration } = trim.span();
        const at = read[end];
        if (!at) return null;
        const spec = JSON.stringify(trim.spec());
        if (at.spec === spec) return at.reply;
        if (!at.reply || (end === "end" && at.start !== start)) return null;
        const now = end === "start" ? start : stop;
        const index = at.reply.frames.findIndex(f => (f.point ?? duration) === now);
        return index === -1 ? null : { ...at.reply, index };
    }

    async function readMore() {
        if (reading) return;
        reading = true;
        while (!closed) {
            const which = end, spec = JSON.stringify(trim.spec()), { start } = trim.span();
            const reply = await readFrames(trim, which, { around: FRAMES_AROUND, large: true });
            if (closed) break;
            read[which] = { spec, start, reply };
            // Moved on while that was being read? Then it's a late one: draw()
            // shows it only if it still holds the frame wanted now.
            if (which === end && spec === JSON.stringify(trim.spec())) break;
            if (known()) break;
        }
        reading = false;
        if (closed) return;
        draw();
        payOwed();
    }

    function payOwed() {
        while (owed !== 0) {
            const by = Math.sign(owed);
            const to = neighbourPoint(known(), trim, end, by);
            if (to === undefined && reading) return;
            if (to == null) { owed = 0; return; }
            owed -= by;
            trim.set(end, to);
        }
    }

    function paint() {
        const reply = known();
        if (!reply && read[end]?.spec !== JSON.stringify(trim.spec())) {
            waitTimer ??= setTimeout(() => stage.classList.add("waiting"), FRAME_WAIT_MS);
            readMore();
            return;
        }
        clearTimeout(waitTimer);
        waitTimer = null;
        stage.classList.remove("waiting");
        const frame = reply?.frames[reply.index];
        stage.classList.toggle("failed", !frame);
        if (!frame) return;
        stage.classList.remove("rough");
        if (img.src !== frame.data) img.src = frame.data;
        const short = (reply.index < FRAMES_LEFT && !reply.opens)
            || (reply.frames.length - 1 - reply.index < FRAMES_LEFT && !reply.closes);
        if (short && read[end].spec !== JSON.stringify(trim.spec())) readMore();
    }

    function draw() {
        const at = trim.span();
        if (!at) return;
        const percent = (seconds) => `${(seconds / at.duration) * 100}%`;
        for (const handle of ["start", "end"]) {
            thumbs[handle].style.left = percent(at[handle]);
            thumbs[handle].classList.toggle("other", handle !== end);
            describeThumb(thumbs[handle], at[handle], at.duration);
            picks[handle].classList.toggle("selected", handle === end);
            picks[handle].setAttribute("aria-pressed", String(handle === end));
        }
        range.style.left = percent(at.start);
        range.style.width = percent(at.end - at.start);
        label.textContent = single ? "Frame at" : end === "start" ? "Start" : "End";
        const time = display.formatTimecode(at[end]) ?? "";
        // A picture landing mustn't take away a time being typed, or what's wrong with it.
        if (!typing) {
            input.value = time;
            setHint(null);
        }
        img.alt = `${name()} at ${time}`;

        paint();
        const reply = known();
        back.disabled = neighbourPoint(reply, trim, end, -1) === null || (end === "start" && at.start <= 0);
        next.disabled = neighbourPoint(reply, trim, end, 1) === null || (end === "end" && at.end >= at.duration);
        // A button that has just run out can't keep the keyboard.
        if ([back, next].some(b => b.disabled && b === document.activeElement)) thumbs[end].focus({ focusVisible: false });
    }

    function setHint(error) {
        input.classList.toggle("is-invalid", !!error);
        hint.classList.toggle("text-danger", !!error);
        const text = error ?? FRAME_VIEW_HINT;
        if (hint.textContent !== text) hint.textContent = text;
    }

    function show(handle) {
        if (handle === end) return;
        // A time still in the box was typed for the end being left.
        takeTyped();
        typing = false;
        owed = 0;
        end = handle;
        draw();
    }

    /**
     * One frame along. Past the frames read so far, a source with an even rate
     * says where the next one is. An uneven one doesn't, so the step waits for
     * them; a held key adds no more while one waits, or it would run on after
     * it's let go.
     */
    function step(by, held = false) {
        typing = false;
        const to = neighbourPoint(known(), trim, end, by);
        const frame = display.trimStep(meta, true);
        if (owed === 0 && to === null) return;
        if (owed === 0 && to !== undefined) trim.set(end, to);
        else if (!reading || evenlySpaced(read[end]?.reply, frame)) move(end, trim.span()[end] + by * frame, true);
        else if (!held || owed === 0) owed += by;
    }

    function move(handle, seconds, fine) {
        owed = 0;
        typing = false;
        trim.move(handle, seconds, fine);
    }

    function takeTyped() {
        if (!typing) return;
        owed = 0;
        const result = display.checkTrimEntry(end, input.value, trim.span());
        if (result.error) return setHint(result.error);
        typing = false;
        trim.set(end, result.value);
    }

    wireTrimHandles(slider, thumbs, {
        span: trim.span, step: (fine) => display.trimStep(meta, fine), move,
    });
    input.addEventListener("input", () => { typing = true; });
    input.addEventListener("change", takeTyped);
    input.addEventListener("keydown", (e) => {
        if (e.key === "Enter") { e.preventDefault(); e.stopPropagation(); takeTyped(); }
    });
    // Anywhere but the time box, which keeps the arrows for its own text. The
    // other way round from the slider under it: here a frame is what's looked at.
    dialog.element.addEventListener("keydown", (e) => {
        if (e.target === input || !/^Arrow(Left|Right)$/.test(e.key)) return;
        e.preventDefault();
        e.stopPropagation();
        const by = e.key === "ArrowRight" ? 1 : -1;
        if (e.shiftKey) move(end, trim.span()[end] + by, false);
        else step(by, e.repeat);
    }, true);

    // Open at once on the small picture, sharpened when the full one lands.
    if (small.naturalWidth) {
        img.src = small.src;
        stage.classList.add("rough");
    }
    frameView = { redraw: draw };
    draw();
    // The kit starts the focus on the first field; the arrows should work straight away.
    requestAnimationFrame(() => setTimeout(() => { if (!closed) thumbs[end].focus({ focusVisible: false }); }));
    dialog.closed.then(() => {
        closed = true;
        clearTimeout(waitTimer);
        frameView = null;
    });
}
