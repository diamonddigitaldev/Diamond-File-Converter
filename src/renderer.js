// Renderer — job card grid.
//
// Runs with contextIsolation on and no Node access. Everything reaches the main
// process through window.electronAPI, exposed by preload.js, except the
// settings, which go through the kit's window.kitAPI. The frame, the nav rail,
// the Settings view and the theme are the kit's (kit.ui.mountShell() below).
//
// The v1 UI was a single-column list with one shared target format per media
// kind and a strictly sequential convert loop. This is a grid of independently
// configurable job cards that run through the runner's concurrency pool.

const api = window.electronAPI;
const kitApi = window.kitAPI;
const p = window.pathAPI;

// -- State -------------------------------------------------------------------

/** @type {Array<{id,filePath,ext,kind,targetExt,meta,status,progress,error,outputPath,isDirectory,fileCount}>} */
let jobs = [];
let selection = new Set();
let selectionAnchor = null;
// Is a run of the bar's own Convert under way? Its button is Cancel meanwhile.
let converting = false;
// Jobs handed to main and not yet back, from the bar's Convert or a card's own.
// Their format and settings were sent when it was pressed, so nothing edited on
// them now would take effect.
let inFlight = new Set();
// The run: the jobs sent since nothing was converting, kept after they're back,
// so the bar's progress and count describe them and not cards left alone. The
// jobs themselves, not their ids: removing a card doesn't stop its conversion,
// and the bar still counts it. Forgotten once cards are added, removed or
// sent back to Ready, or when the run ends if cards came or went during it.
let lastRun = [];
// The cards listed as the run began, to tell whether any have come or gone.
let runListed = "";

/** Are this card's format and options fixed: in the run, or converted until Convert Again? */
function isLocked(job) {
    return display.isLocked(job, inFlight);
}

// Loaded as a plain script by index.html — the renderer has no Node access,
// and functions cannot cross the IPC bridge, so it cannot be required.
const display = window.display;

// Populated from main at startup so the format graph has one source of truth.
let FORMATS = null;
let TARGETS = null;
let DESCRIPTORS = null;

const el = {};

function $(id) {
    if (!el[id]) el[id] = document.getElementById(id);
    return el[id];
}

function generateId() {
    return `c${Math.random().toString(36).slice(2, 9)}`;
}

// -- Ingest ------------------------------------------------------------------

/**
 * @returns {{added: number, rejected: object[], duplicates: number}} — the same
 * { path, reason } shape the scanner uses, so a caller can merge the two lists
 * and report them as the one thing a user sees.
 */
/**
 * Two spellings of one Windows path are the same file: the separators can go
 * either way and the case is not significant. The scanner has always keyed its
 * own dedupe that way; this compared the raw strings, so a file already queued
 * from a folder walk could be queued a second time by being added directly.
 */
const samePath = (a, b) => a.replace(/\//g, "\\").toLowerCase() === b.replace(/\//g, "\\").toLowerCase();

function addFiles(filePaths, mirrorRoot = null) {
    let added = 0;
    let duplicates = 0;
    const rejected = [];

    for (const filePath of filePaths) {
        const raw = p.extname(filePath).slice(1).toLowerCase();
        const ext = FORMATS.aliases[raw] ?? raw;
        const entry = FORMATS.conversionMap[ext];

        if (!entry) { rejected.push({ path: filePath, reason: "unsupported" }); continue; }
        if (jobs.some(j => samePath(j.filePath, filePath))) { duplicates++; continue; }

        // Removed while it converted, and still converting: its card comes back
        // as it was. A new one could be converted onto the same output meanwhile.
        const underWay = lastRun.find(j => inFlight.has(j.id) && samePath(j.filePath, filePath));
        if (underWay) { jobs.push(underWay); added++; continue; }

        jobs.push({
            id: generateId(),
            filePath,
            ext,
            kind: entry.type,
            // Which folder this card was ingested from, for mirrored output.
            // It belongs to the card rather than to settings, because settings
            // are written across a whole modal selection in one go while the
            // root is a property of the ingest that produced each card.
            mirrorRoot,
            targetExt: null,
            settings: {},
            meta: null,
            status: "pending",
            progress: 0,
            error: null,
            outputPath: null,
            isDirectory: false,
            fileCount: 0,
        });
        added++;
    }

    if (added > 0) {
        if (inFlight.size === 0) lastRun = [];
        render();
        probeNewJobs();
    }

    // Reporting belongs to whoever called this. There used to be a toast here
    // as well as one in ingestPaths, so a folder holding one unreadable file
    // could produce two different sentences about the same thing.
    return { added, rejected, duplicates };
}

const SKIP_REASONS = {
    "unsupported":  "not a supported format",
    "not-included": "turned off in folder options",
    "excluded":     "turned off in folder options",
    "unfinished":   "a temporary file",
};

/** The rows behind "Show Them": each file's name, and why it was skipped. The kit shows the first 50. */
function skippedRows(skipped) {
    return skipped.map((item) => ({ name: p.basename(item.path), note: SKIP_REASONS[item.reason] ?? item.reason }));
}

/**
 * The output settings for one card, with its mirror root attached.
 *
 * MIRROR routing has been in the dropdown since alpha.2 and has never once
 * worked: paths.js needs output.mirrorRoot to rebuild the tree, nothing ever
 * set it, and validateJob rejects the job without it — so choosing it left
 * Apply disabled and an error where the command preview should be. The root is
 * known at ingest; this is the only thing that was missing.
 */
function withMirrorRoot(job, output) {
    return { ...(output ?? job.settings?.output ?? {}), mirrorRoot: job.mirrorRoot ?? null };
}

const ALL_KINDS = ["audio", "video", "image"];

/** What the folder-options popover currently says. Seeded on startup. */
let scanPrefs = { recursive: true, kinds: [...ALL_KINDS], followSymlinks: false };

/**
 * The popover's three checkboxes translated into what the scanner takes.
 *
 * These apply to every ingest route, not only the Add Folder button. A plain
 * drop can contain folders too, and having the settings cover one folder route
 * but not the other would be baffling. It does mean a dropped .jpg is skipped
 * while Images is unticked — which is only acceptable because the toast now
 * names that as the reason rather than dropping it in silence.
 */
function buildScanOptions() {
    const kinds = scanPrefs.kinds ?? ALL_KINDS;
    const everything = ALL_KINDS.every(k => kinds.includes(k));
    return {
        recursive: scanPrefs.recursive !== false,
        followSymlinks: scanPrefs.followSymlinks === true,
        // No filter at all is cheaper than a filter that admits everything, and
        // it keeps "not-included" out of the skip reasons when nothing is off.
        include: everything ? null : Object.entries(DESCRIPTORS)
            .filter(([, d]) => kinds.includes(d.kind))
            .map(([ext]) => ext),
    };
}

/** Expand folders in the main process, then queue whatever came back. */
async function ingestPaths(inputPaths) {
    if (!inputPaths || inputPaths.length === 0) return;
    try {
        const result = await api.scanPaths(inputPaths, buildScanOptions());
        const { added, rejected, duplicates } = addFiles(result.files, result.root ?? null);

        // The scanner's rejections and the format map's are one thing as far as
        // anyone reading this is concerned, so they are reported as one thing.
        const skipped = [...(result.skipped ?? []), ...rejected];
        reportIngest({ added, skipped, duplicates, truncated: result.truncated, found: result.files.length });

        for (const err of result.errors ?? []) {
            kit.ui.toast(`Couldn't read ${p.basename(err.path)}: ${err.error}`, { type: "danger" });
        }
    } catch (_) {
        // The scan itself failed, so folders cannot be expanded. Queue whatever
        // was handed over as plain files and report on that alone.
        const fallback = addFiles(inputPaths);
        reportIngest({
            added: fallback.added,
            skipped: fallback.rejected,
            duplicates: fallback.duplicates,
            truncated: false,
            found: inputPaths.length,
        });
    }
}

/**
 * One sentence for one ingest, assembled from clauses rather than chosen from a
 * chain of branches. The chain used to lose the skipped count whenever a scan
 * also truncated, and said nothing at all when everything found was already in
 * the list — which reads exactly like a drop that did not register.
 */
function reportIngest({ added, skipped, duplicates, truncated, found }) {
    const clauses = [];
    if (added > 0) clauses.push(`Added ${kit.format.countOf(added, "file")}`);
    if (skipped.length > 0) clauses.push(`skipped ${skipped.length}`);
    if (duplicates > 0) clauses.push(`${duplicates} already in the list`);
    if (truncated) clauses.push(`stopped at ${kit.format.countOf(found, "file")} because the folder is very large`);

    if (clauses.length === 0) return;

    let type = "info";
    if (added === 0) type = skipped.length > 0 || truncated ? "warning" : "info";
    else if (truncated) type = "warning";

    let message;
    if (added === 0 && skipped.length === 0 && duplicates > 0) {
        message = duplicates === 1
            ? "That file is already in the list."
            : "Those files are already in the list.";
    } else if (added === 0 && skipped.length > 0 && duplicates === 0) {
        message = "No supported media found there.";
    } else {
        const sentence = `${clauses.join(", ")}.`;
        message = sentence[0].toUpperCase() + sentence.slice(1);
    }

    kit.ui.toast(message, {
        type,
        ...(skipped.length > 0 ? { action: { label: "Show Them", items: () => skippedRows(skipped) } } : {}),
    });
}

/**
 * Probe anything that has not been probed yet. Cards are already on screen by
 * this point — metadata only enriches them, so a slow or failing probe never
 * blocks the UI.
 */
async function probeNewJobs() {
    const pending = jobs.filter(j => j.meta === null);
    for (const job of pending) {
        job.meta = { pending: true };
        // Kept even if the card has been removed: it can come back while its
        // file converts (addFiles), and would read "Reading…" for good.
        api.probeFile(job.filePath).catch(() => ({ ok: false })).then((meta) => {
            job.meta = meta;
            updateCard(job);
        });
    }
}

// -- Selection ---------------------------------------------------------------

function orderedIds() {
    return jobs.map(j => j.id);
}

function handleCardClick(jobId, event) {
    const { selection: next, anchor } = display.resolveSelection(
        orderedIds(), selection, jobId,
        { ctrl: event.ctrlKey || event.metaKey, shift: event.shiftKey },
        selectionAnchor
    );
    selection = next;
    selectionAnchor = anchor;
    renderSelection();
}

function selectAll() {
    selection = new Set(orderedIds());
    selectionAnchor = jobs.length > 0 ? jobs[0].id : null;
    renderSelection();
}

function clearSelection() {
    selection = new Set();
    selectionAnchor = null;
    renderSelection();
}

function selectedJobs() {
    return jobs.filter(j => selection.has(j.id));
}

// -- Mutation ----------------------------------------------------------------

function removeJobs(ids) {
    const set = new Set(ids);
    jobs = jobs.filter(j => !set.has(j.id));
    selection = display.pruneSelection(selection, orderedIds());
    if (inFlight.size === 0) lastRun = [];
    render();
}

/**
 * Send a card back to Ready. It leaves the run, which it's no part of until
 * it's sent again: counted there, it held the bar short of full.
 */
function reopenJob(job) {
    display.reopen(job);
    lastRun = inFlight.size > 0 ? lastRun.filter(j => j !== job) : [];
}

/** A job by its id, among the cards or in the run, whose cards may have been removed. */
const findJob = (id) => jobs.find(j => j.id === id) ?? lastRun.find(j => j.id === id);

// Enough images that writing them without asking would be a nasty surprise.
const FRAME_CONFIRM_THRESHOLD = 1000;

/** "About 18,000 Images", for a card whose conversion writes a pile of them. */
function describeJobOutput(job) {
    if (!job.targetExt) return null;
    const mode = display.effectiveMode(job, TARGETS, DESCRIPTORS);
    return display.describeOutput(mode, job.settings?.trim ?? null, job.meta);
}

/** How many images a job will write, or 0 when it writes none. */
function frameCountOf(job) {
    if (!job.targetExt) return 0;
    const mode = display.effectiveMode(job, TARGETS, DESCRIPTORS);
    return display.estimateFrames(mode, job.settings?.trim ?? null, job.meta) ?? 0;
}

/** The kind of output a format produces, or null when there is none chosen. */
function kindOfTarget(ext) {
    return ext && DESCRIPTORS && DESCRIPTORS[ext] ? DESCRIPTORS[ext].kind : null;
}

/** Can this source actually produce that format? */
function canTarget(job, targetExt) {
    return display.commonTargets([job.ext], TARGETS).some(t => t.ext === targetExt);
}

/**
 * Set — or clear — the target format on a set of jobs.
 *
 * `targetExt` may be null or "", which is the "Choose format…" placeholder and
 * means "no format chosen". Clearing is always allowed and must skip the
 * validity guard below, which only applies to real formats.
 */
function setTarget(ids, targetExt) {
    const set = new Set(ids);
    const next = targetExt || null;

    for (const job of jobs) {
        if (!set.has(job.id)) continue;
        // The per-card select is disabled on a locked card, but the bulk bar
        // can still reach one in the batch or one that has converted.
        if (isLocked(job)) continue;
        // Guard against a stale bulk option: never assign a format the source
        // cannot produce. Does not apply when clearing.
        if (next !== null && !canTarget(job, next)) continue;
        if (job.targetExt === next) continue;

        // Codecs, quality and stream modes were chosen for the old target and
        // mean nothing against a different kind of output. Carrying them across
        // is what makes retargeting a configured MP4 card to PNG fail with
        // "PNG does not support the video codec libx264" — a setting the user
        // never asked to apply to a picture.
        if (kindOfTarget(job.targetExt) !== kindOfTarget(next)) job.settings = {};

        job.targetExt = next;

        // A job that failed or was cancelled becomes runnable again under a
        // new target, so send it back to pending rather than leaving an old
        // error sitting on the card. (A finished one is locked, above.)
        if (job.status !== "pending") reopenJob(job);

        updateCard(job);
    }
    renderActionBar();
}

// -- Rendering ---------------------------------------------------------------

/** Convert's drop zone (kit.ui.dropZone()), made as the page starts. */
let convertZone = null;

/** Show the grid or its drop zone, and the bar while there's anything for it to say. */
function renderFrame() {
    const hasJobs = jobs.length > 0;

    convertZone.hidden = hasJobs;
    // With every card removed, files still converting keep the bar, and its Cancel.
    $("action-bar").classList.toggle("d-none", !hasJobs && inFlight.size === 0);
}

function render() {
    renderFrame();

    const grid = $("job-grid");
    grid.innerHTML = "";
    for (const job of jobs) grid.appendChild(buildCard(job));

    renderSelection();
    renderActionBar();
}

/** Each card's progress bar (kit.ui.progress()). */
const cardProgress = new WeakMap();

function buildCard(job) {
    const card = document.createElement("div");
    card.className = "job-card";
    card.dataset.id = job.id;

    // -- head
    const head = document.createElement("div");
    head.className = "card-head";

    // Explicit selection affordance. The whole card is still clickable, but a
    // checkbox makes multi-select discoverable without knowing about ctrl+click.
    const tick = document.createElement("input");
    tick.type = "checkbox";
    tick.className = "form-check-input card-select";
    tick.title = "Select";
    tick.addEventListener("click", (e) => {
        e.stopPropagation();
        // A checkbox always toggles just this card, whatever else is selected.
        handleCardClick(job.id, { ctrlKey: true, shiftKey: false });
    });

    const icon = document.createElement("span");
    icon.className = "material-icons-round kind-icon";
    icon.setAttribute("aria-hidden", "true");
    icon.textContent = display.iconForKind(job.kind);

    const name = document.createElement("span");
    name.className = "card-name kit-beside-icon";
    name.textContent = p.basename(job.filePath);
    name.title = job.filePath;

    const configure = document.createElement("button");
    configure.className = "card-configure";
    configure.title = "Advanced Options";
    configure.setAttribute("aria-label", "Advanced Options");
    const configureIcon = document.createElement("span");
    configureIcon.className = "material-icons-round";
    configureIcon.setAttribute("aria-hidden", "true");
    configureIcon.textContent = "tune";
    configure.appendChild(configureIcon);
    configure.addEventListener("click", (e) => {
        e.stopPropagation();
        openJobModal([job.id]);
    });

    const remove = document.createElement("button");
    remove.className = "card-remove";
    remove.title = "Remove";
    remove.setAttribute("aria-label", `Remove ${p.basename(job.filePath)}`);
    const removeIcon = document.createElement("span");
    removeIcon.className = "material-icons-round";
    removeIcon.setAttribute("aria-hidden", "true");
    removeIcon.textContent = "close";
    remove.appendChild(removeIcon);
    remove.addEventListener("click", (e) => {
        e.stopPropagation();
        removeJobs([job.id]);
    });

    head.append(tick, icon, name, configure, remove);

    // -- meta
    const meta = document.createElement("div");
    meta.className = "card-meta";

    const outputLine = document.createElement("button");
    outputLine.type = "button";
    outputLine.className = "card-output d-none";
    // Clickable, because the answer to "that is far too many images" is the
    // span control, and this is the only thing pointing at it.
    outputLine.addEventListener("click", (e) => {
        e.stopPropagation();
        openJobModal([job.id]);
    });

    const settingsLine = document.createElement("div");
    settingsLine.className = "card-settings d-none";

    // -- convert row
    const convert = document.createElement("div");
    convert.className = "card-convert";

    const from = document.createElement("span");
    from.className = "card-from kit-beside-icon";
    from.textContent = job.ext.toUpperCase();

    const arrow = document.createElement("span");
    arrow.className = "material-icons-round card-arrow";
    arrow.setAttribute("aria-hidden", "true");
    arrow.textContent = "arrow_forward";

    const select = document.createElement("select");
    select.className = "form-select form-select-sm card-target";
    // Its name: axe found the card's format select had none (the arrow beside it is a glyph).
    select.setAttribute("aria-label", `Convert ${p.basename(job.filePath)} to`);
    fillTargetSelect(select, display.commonTargets([job.ext], TARGETS), job.targetExt);
    select.addEventListener("click", (e) => e.stopPropagation());
    select.addEventListener("change", () => setTarget([job.id], select.value || null));

    convert.append(from, arrow, select);

    // -- status
    const status = document.createElement("div");
    status.className = "card-status";
    const dot = document.createElement("span");
    dot.className = "status-dot";
    const statusText = document.createElement("span");
    statusText.className = "status-text kit-beside-icon";
    status.append(dot, statusText);

    // -- progress: the kit's thin bar, named for the file. A percent of null is
    // an unknown duration, which slides rather than sitting at a frozen 0%.
    const progress = kit.ui.progress({ label: `Converting ${p.basename(job.filePath)}`, thin: true });
    progress.element.classList.add("card-progress", "d-none");
    cardProgress.set(card, progress);

    // -- actions
    const actions = document.createElement("div");
    actions.className = "card-actions";

    card.append(head, meta, outputLine, settingsLine, convert, status, progress.element, actions);
    card.addEventListener("click", (e) => handleCardClick(job.id, e));

    paintCard(card, job);
    return card;
}

function fillTargetSelect(select, targets, current) {
    select.innerHTML = "";

    const placeholder = document.createElement("option");
    placeholder.value = "";
    placeholder.textContent = "Choose format…";
    select.appendChild(placeholder);

    for (const { group, items } of display.groupTargets(targets)) {
        const optgroup = document.createElement("optgroup");
        optgroup.label = group;
        for (const t of items) {
            const option = document.createElement("option");
            option.value = t.ext;
            option.textContent = t.label;
            optgroup.appendChild(option);
        }
        select.appendChild(optgroup);
    }

    select.value = current ?? "";
}

/** Update one card in place, without rebuilding the grid. */
function updateCard(job) {
    const card = $("job-grid").querySelector(`[data-id="${job.id}"]`);
    if (card) paintCard(card, job);
    renderActionBar();
}

function paintCard(card, job) {
    const meta = card.querySelector(".card-meta");
    const described = display.describeMeta(job.meta, job.ext);
    meta.textContent = described ?? "Reading…";
    meta.classList.toggle("pending", described === null);
    if (described) meta.title = described;

    // Show what has been configured, so a customised job is visibly different.
    const settingsLine = card.querySelector(".card-settings");
    const output = describeJobOutput(job);
    const outputLine = card.querySelector(".card-output");
    outputLine.classList.toggle("d-none", !output);
    if (output) outputLine.textContent = output;

    const summary = display.summariseSettings(job.settings);
    settingsLine.classList.toggle("d-none", !summary);
    if (summary) {
        settingsLine.textContent = summary;
        settingsLine.title = summary;
    }

    const { text, tone } = display.describeStatus(job, inFlight);
    const status = card.querySelector(".card-status");
    status.className = `card-status tone-${tone}`;
    const statusText = status.querySelector(".status-text");
    statusText.textContent = text;
    statusText.title = text;

    const running = job.status === "running";
    const progress = cardProgress.get(card);
    progress.element.classList.toggle("d-none", !running);
    if (running) progress.set(typeof job.progress === "number" ? job.progress : null);

    // The format and the options lock while the job is in flight, queued as
    // well as running (both were sent to main when Convert was pressed), and
    // once it has converted, until Convert Again (display.isLocked).
    const locked = isLocked(job);
    const select = card.querySelector(".card-target");
    select.disabled = locked;
    card.querySelector(".card-configure").disabled = locked;
    outputLine.disabled = locked;
    if (select.value !== (job.targetExt ?? "")) select.value = job.targetExt ?? "";

    renderCardActions(card, job);
}

function renderCardActions(card, job) {
    const actions = card.querySelector(".card-actions");
    const wanted = display.cardActions(job, inFlight);

    // Repainted on every progress tick, so the buttons are only rebuilt when
    // what they are changes. Rebuilding them each time swapped the Cancel
    // button out from under the pointer, and its hover flickered as it ran.
    const key = JSON.stringify([wanted, job.outputPath ?? "", job.isDirectory === true]);
    if (actions.dataset.key === key) return;
    actions.dataset.key = key;
    const hadFocus = actions.contains(document.activeElement);

    const handlers = {
        convert: () => convertJobs([job]),
        cancel: () => api.cancelJob(job.id),
        reveal: () => (job.isDirectory ? api.openPath(job.outputPath) : api.showInFolder(job.outputPath)),
        retry: () => {
            reopenJob(job);
            updateCard(job);
        },
        // Unlocks the card at Ready, with the format and options it converted
        // with, for Convert to run again. Its button goes with the Converted,
        // so the keyboard carries on from the format.
        convertAgain: () => {
            reopenJob(job);
            updateCard(job);
            card.querySelector(".card-target").focus();
        },
    };
    actions.replaceChildren(...wanted.map(({ id, label, variant, disabled }) => makeAction(label, variant, disabled, handlers[id])));
    // The focus moves with the action, as on the kit's bar, so the keyboard isn't sent back to the top of the page.
    if (hadFocus) actions.querySelector("button:not(:disabled)")?.focus();
}

function makeAction(label, variant, disabled, onClick) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = `btn btn-sm ${variant}`;
    btn.textContent = label;
    btn.disabled = disabled;
    btn.addEventListener("click", (e) => {
        e.stopPropagation();
        onClick();
    });
    return btn;
}

/** The jobs a bulk action applies to: the selection, or everything if none. */
function bulkScope() {
    return selection.size > 0 ? selectedJobs() : jobs;
}

function renderSelection() {
    for (const card of $("job-grid").children) {
        const isSelected = selection.has(card.dataset.id);
        card.classList.toggle("selected", isSelected);
        const tick = card.querySelector(".card-select");
        if (tick) tick.checked = isSelected;
    }

    // The bar's run button counts what's selected, so it follows every change.
    renderActionBar();

    const count = selection.size;
    const bar = $("bulk-bar");

    // The bar is present whenever there are cards, not only when something is
    // selected. With no selection it addresses every file, which keeps the old
    // "drop a folder, pick one format, convert" flow to two clicks — selecting
    // first would have made the common case strictly worse.
    bar.classList.toggle("d-none", jobs.length === 0);
    if (jobs.length === 0) return;

    const scope = bulkScope();
    const everything = count === 0;

    $("bulk-count").textContent = everything ? "Select all" : `${count} selected`;
    $("bulk-target-label").textContent = everything ? "Convert all to" : "Convert selected to";

    const selectAllBox = $("bulk-select-all");
    selectAllBox.checked = count > 0 && count === jobs.length;
    selectAllBox.indeterminate = count > 0 && count < jobs.length;

    // With nothing selected the bar exists to say "all N files" and offer one
    // format — that is the two-click flow and it must stay. The actions that
    // operate on a selection only appear once there is one.
    $("bulk-remove").classList.toggle("d-none", everything);
    $("bulk-deselect").classList.toggle("d-none", everything);
    $("bulk-edit").classList.toggle("d-none", everything);

    // Offer only formats every source in scope can actually produce, so a bulk
    // change can never create an invalid job.
    const targets = display.commonTargets(scope.map(j => j.ext), TARGETS);
    const select = $("bulk-target");
    const shared = [...new Set(scope.map(j => j.targetExt))];
    fillTargetSelect(select, targets, shared.length === 1 ? shared[0] : null);

    lockBulkControls();
    $("bulk-target-note").textContent = targets.length === 0
        ? `No format works for every ${everything ? "queued" : "selected"} file`
        : "";
}

/**
 * The bulk bar's format and Bulk Edit are off during the bar's own run, and while
 * every card they'd apply to is locked: setTarget and the dialog pass a locked
 * card by, so a scope of converted cards would take a pick and change nothing.
 * Called with the bar and with every card's repaint, as a card's lock changes.
 */
function lockBulkControls() {
    const scope = bulkScope();
    const open = scope.some(j => !isLocked(j));
    const targets = display.commonTargets(scope.map(j => j.ext), TARGETS);
    $("bulk-target").disabled = targets.length === 0 || converting || !open;
    $("bulk-edit").disabled = converting || !open;
}

/** The bar under the grid (kit.ui.actionBar()): made once, in DOMContentLoaded. */
let actionBar = null;

function renderActionBar() {
    if (!actionBar) return;
    const total = jobs.length;
    const ready = jobs.filter(j => j.targetExt).length;
    const withoutTarget = total - ready;
    const running = lastRun.filter(j => j.status === "running").length;
    const settled = jobs.filter(j => j.status !== "pending" && j.status !== "running").length;

    // Once anything has finished, the outcome is what matters. This used to be
    // tied to a run being under way, so the moment a run ended the bar snapped back to
    // "1 file queued" — describing files that had just been converted as still
    // waiting. And while a run was under way with nothing finished yet, the
    // summary read "Nothing converted", which is true but reads like a failure.
    const active = inFlight.size > 0;
    const summary = display.barSummary(jobs, lastRun, active);

    let detail;
    if (active) detail = `${running} running`;
    else if (withoutTarget > 0) detail = `${kit.format.countOf(withoutTarget, "file")} still ${kit.format.plural(withoutTarget, "needs", "need")} a format`;
    // After a finished run "Ready to convert" would be misleading, so the
    // outcome in the summary is left to speak for itself.
    else detail = settled > 0 ? "" : "Ready to convert";

    // House pattern: the primary action and its abort share one slot rather
    // than sitting side by side, so only one is ever visible (the kit's bar).
    // Convert is enabled only while there is something left to run. `ready`
    // counts cards that *could* run, including ones already converted, and is
    // what the "still need a format" copy is derived from — so the button
    // needs its own count, or it sits enabled doing nothing once a batch has
    // finished. Its label and what it runs come from the same runScope, so
    // "Convert 2 Selected" runs exactly those two.
    //
    // A card's own Convert leaves the bar's as it is, so the rest can still be
    // run beside it; that card has its own Cancel. Once a converting file has
    // no card, the bar's Cancel is the only one left to stop it.
    const listed = new Set(jobs);
    const cardless = lastRun.some(j => inFlight.has(j.id) && !listed.has(j));
    actionBar.update({
        summary,
        detail,
        // A run of the selection is measured on its own cards: across every
        // card, the ones it left alone held the bar short of 100%.
        percent: display.overallProgress(lastRun.length > 0 ? lastRun : jobs),
        running: converting || cardless,
        canRun: display.runScope(jobs, selection, inFlight).length > 0,
        canClear: !active && jobs.length > 0,
        runLabel: display.runLabel(jobs, selection, inFlight),
    });
    lockBulkControls();
}

// -- New Job dialog ----------------------------------------------------------
//
// Every control is built from the target format's own capabilities, so a
// container is never offered a codec it cannot carry. The dialog edits a
// partial spec: anything left blank is omitted, and createJob fills it from the
// format's defaults rather than the dialog freezing today's defaults in.
//
// It is deliberately not the only way to set a format — the per-card dropdown
// and the bulk bar still work, so the plain "drop a folder, pick a format, go"
// path stays two clicks.

let jobModal = null;
let modalScope = [];        // ids the dialog is editing
let modalChosenMode = null; // frames vs a single frame, when that is a choice
let modalFramesMode = false; // whether this conversion picks frames at all
let previewTimer = null;

const ENCODER_PRESETS = ["ultrafast", "superfast", "veryfast", "faster", "fast",
    "medium", "slow", "slower", "veryslow"];

// -- Trim slider -------------------------------------------------------------
//
// A two-point slider, because the useful thing about a trim is where the kept
// span sits relative to the whole clip, which a pair of numbers does not show.
// A box over each end takes an exact time for anything a drag cannot reach.
//
// Both handles move in whole seconds. Held Shift steps one frame at a time for
// anything that moves and a tenth of a second for anything that does not —
// while dragging and on the arrow keys alike — so a command only ever carries a
// fraction when someone deliberately asked for one.

// `placed` is whether the start was put where it is, and `middle` whether it is
// a single frame's own default: the middle, until it's moved. `rangeEnd` is
// where the end was put, kept while Single Frame has none; null for the file's own.
const trimState = { duration: 0, start: 0, end: 0, rangeEnd: null, available: false, placed: false, middle: false };

// What is wrong with each typed box, if anything. Held apart from trimState:
// a bad entry is never applied, so the slider keeps describing the last good
// span while the box says why the new one was refused.
const trimEntryErrors = { start: null, end: null };

const TRIM_FINE_PX = 4;       // pixels of Shift-drag per fine step

const paintModalFrames = framePreviewer();

/**
 * Drag and arrow-key handling for a pair of trim handles, shared by Advanced
 * Options and Join so the two move alike.
 *
 * `span()` is the live { duration, start, end }, or null while there is
 * nothing to trim. `step(fine)` is one step, coarse or fine, and
 * `move(handle, seconds, fine)` places a handle and repaints.
 */
function wireTrimHandles(slider, thumbs, { span, step, move }) {
    for (const [handle, thumb] of Object.entries(thumbs)) {
        thumb.addEventListener("pointerdown", (e) => {
            const at = span();
            if (!at) return;
            e.preventDefault();
            thumb.focus({ focusVisible: false });
            thumb.setPointerCapture(e.pointerId);
            // Tracked unsnapped and moved by each pointer event's own
            // distance, not the distance from where the drag began. Shift can
            // go down or up mid-drag, and measuring from the origin at the new
            // rate would throw the handle to somewhere else entirely.
            let lastX = e.clientX;
            let raw = at[handle];

            const onMove = (ev) => {
                const { duration } = span() ?? at;
                const width = slider.getBoundingClientRect().width || 1;
                const perPixel = duration / width;
                // Shift slows the drag to a few pixels per frame, however long
                // the clip, so single frames can actually be reached by hand.
                const rate = ev.shiftKey
                    ? Math.min(perPixel, step(true) / TRIM_FINE_PX)
                    : perPixel;
                slider.classList.toggle("fine", ev.shiftKey);
                raw = Math.max(0, Math.min(duration, raw + (ev.clientX - lastX) * rate));
                lastX = ev.clientX;
                move(handle, raw, ev.shiftKey);
            };
            const onUp = (ev) => {
                thumb.releasePointerCapture(ev.pointerId);
                thumb.removeEventListener("pointermove", onMove);
                thumb.removeEventListener("pointerup", onUp);
                slider.classList.remove("fine");
            };
            thumb.addEventListener("pointermove", onMove);
            thumb.addEventListener("pointerup", onUp);
        });

        thumb.addEventListener("keydown", (e) => {
            const at = span();
            if (!at) return;
            const fine = e.shiftKey;
            const current = at[handle];
            if (e.key === "ArrowLeft") { e.preventDefault(); move(handle, current - step(fine), fine); }
            else if (e.key === "ArrowRight") { e.preventDefault(); move(handle, current + step(fine), fine); }
            else if (e.key === "Home") { e.preventDefault(); move(handle, 0); }
            else if (e.key === "End") { e.preventDefault(); move(handle, at.duration); }
        });
    }
}

/**
 * The file the trim shows: the longest in the dialog, which is the one the
 * slider runs the length of. A shorter one's frames would stop part-way.
 */
function trimSample() {
    const scoped = jobs.filter(j => modalScope.includes(j.id));
    return scoped.find(j => j.meta?.ok && j.meta.duration === trimState.duration) ?? modalSample();
}

/**
 * Does the span being chosen have pictures to show? Audio has none, and nor
 * does a song whose only "video" is its cover art.
 */
function trimHasPictures() {
    const meta = trimSample()?.meta;
    return !!(meta && meta.ok && meta.hasVideo && !meta.isStill);
}

// Advanced Options' trim, as the pictures and the enlarged view use it (frame-view.js).
const modalTrim = {
    source: () => trimSample() ?? {},
    single: () => isSingleFrame(),
    span: () => (trimState.available ? trimState : null),
    // An untouched single frame is each file's own middle one, which the
    // conversion works out for itself; the picture has to be told.
    spec: () => {
        const { start, end } = readTrim() ?? { start: null, end: null };
        return { start: trimState.middle ? trimState.start : start, end };
    },
    move: (end, seconds, fine) => moveTrimHandle(end, seconds, fine),
    set: (end, seconds) => setTrimPoint(end, seconds),
};

let singleFrames = null;    // { filePath, start, reply }: the single frame and its neighbours

/** Show the frames at either end of the span. */
function requestFramePreviews() {
    const visible = !$("jm-frame-previews").classList.contains("d-none");
    if (!visible || !trimSample() || !trimState.available) return;

    if (!isSingleFrame()) {
        paintModalFrames(modalTrim, [[$("jm-frame-start"), "start"], [$("jm-frame-end"), "end"]]);
        return;
    }
    const { start } = trimState, { filePath } = trimSample();
    paintModalFrames(modalTrim, [[$("jm-frame-start"), "start"]], {
        around: 1,
        onRead: (_end, reply) => {
            singleFrames = { filePath, start, reply };
            renderSingleSteps();
            if (reply && reply.index === -1) settleOnLastPicture(start);
        },
    });
}

/**
 * A single frame put after the last picture, where the sound runs on without
 * one, would export nothing. It goes back to the last frame there is.
 */
async function settleOnLastPicture(start) {
    const { filePath } = trimSample();
    const reply = await readFrames(modalTrim, "end", { start: null, end: null });
    const last = reply?.frames[reply.index];
    if (!last || !isSingleFrame() || trimState.start !== start || trimSample()?.filePath !== filePath) return;
    setTrimPoint("start", Math.floor(last.time * 1000 + 1e-3) / 1000);
}

/** The frames either side of the single one, where they've been read. */
function singleNeighbour(by) {
    return singleFrames?.start === trimState.start && singleFrames.filePath === trimSample()?.filePath
        ? neighbourPoint(singleFrames.reply, modalTrim, "start", by) : undefined;
}

function stepSingleFrame(by) {
    const to = singleNeighbour(by);
    if (to === null) return;
    if (to !== undefined) setTrimPoint("start", to);
    else moveTrimHandle("start", trimState.start + by * currentTrimStep(true), true);
}

function renderSingleSteps() {
    const [back, next] = document.querySelectorAll("#jm-trim-start-field .frame-step");
    back.disabled = trimState.start <= 0 || singleNeighbour(-1) === null;
    next.disabled = singleNeighbour(1) === null;
    // A button that has just run out can't keep the keyboard.
    if ([back, next].some(b => b.disabled && b === document.activeElement)) $("jm-trim-thumb-start").focus({ focusVisible: false });
}

/**
 * Is the dialog choosing frames out of a moving source, rather than trimming?
 *
 * Held as state rather than read back off a CSS class: the slider paints before
 * the frames choice does, so on the first open the class still described the
 * previous conversion and the readout said "keeping" until something moved.
 */
function framesMode() {
    return modalFramesMode;
}

/**
 * Is the dialog currently set to pull out one frame rather than a span?
 *
 * Gated on there being frames to choose at all. The choice is deliberately kept
 * when the target changes, so switching away and back remembers it — but a
 * video target is a trim, and reading the stale choice there blanked the
 * readout and silently dropped the trim's end.
 */
function isSingleFrame() {
    return framesMode() && modalChosenMode === "thumbnail";
}

/**
 * Paint the "how many frames" choice and adapt the span control to it.
 *
 * There is no mode dropdown anywhere: a range means every frame in it, a single
 * point means one frame, and that is the whole of the mode decision the user
 * ever has to make. Everything else has only one sensible answer.
 */
function renderFramesChoice(sections) {
    const on = !!sections.frames;
    const single = on && isSingleFrame();

    $("jm-trim-title").textContent = on ? "Frames" : "Trim";
    $("jm-frames-choice").classList.toggle("d-none", !on);
    // A trim of anything that moves gets the same two frames as a frame range:
    // where a clip starts and ends is far easier to judge by picture than by
    // clock. Audio keeps the slider alone.
    $("jm-frame-previews").classList.toggle("d-none", !(on || trimHasPictures()) || !trimState.available);

    for (const button of document.querySelectorAll("#jm-frames-choice [data-frame-mode]")) {
        const active = button.dataset.frameMode === (modalChosenMode ?? "frames");
        button.classList.toggle("selected", active);
        button.setAttribute("aria-pressed", String(active));
    }

    // One handle for one frame: the second would have nothing to mean. Where it
    // was left is no limit on the one there is (setupTrim()).
    $("jm-trim-thumb-end").classList.toggle("d-none", single);
    $("jm-trim-slider").classList.toggle("single", single);
    $("jm-trim-end-field").classList.toggle("d-none", single);
    $("jm-frame-end-wrap").classList.toggle("d-none", single);
    $("jm-trim-range").classList.toggle("d-none", single);
    $("jm-trim-start-name").textContent = single ? "Frame at" : "Start";
    $("jm-frame-start").closest("button").setAttribute("aria-label", single ? "Enlarge the frame" : "Enlarge the first frame");
    $("jm-trim-thumb-start").setAttribute("aria-label", single ? "Frame" : "Trim start");
    for (const button of document.querySelectorAll("#jm-trim-start-field .frame-step")) button.classList.toggle("d-none", !single);
    layOutTrim(on, single);
    $("jm-trim-help").textContent = single
        ? "Drag to choose the frame, or type an exact time. Hold Shift to move one frame at a time."
        : trimHasPictures()
            ? "Drag either end, or type an exact time. It moves in whole seconds; hold Shift to move one frame at a time."
            : "Drag either end, or type an exact time. It moves in whole seconds; hold Shift to move a tenth of a second at a time.";

    // Cut on a keyframe, not on the frame shown.
    $("jm-trim-copy-note").classList.toggle("d-none", on || !sections.video || $("jm-vmode").value !== "copy");

    renderKept();
    requestFramePreviews();
}

/**
 * Put the trim's parts in order. A span has its times over the slider and its
 * two pictures under it; one frame has one large picture over both. The parts
 * themselves move, not only their looks, so Tab follows what's seen.
 */
function layOutTrim(frames, single) {
    const wrap = $("jm-trim-wrap");
    wrap.classList.toggle("frames", frames);
    if (wrap.classList.contains("single-frame") === single) return;
    wrap.classList.toggle("single-frame", single);
    const fields = [wrap.querySelector(".trim-fields"), $("jm-trim-error")];
    const pictures = $("jm-frame-previews");
    wrap.prepend(...(single ? [pictures, $("jm-trim-slider"), ...fields] : [...fields, $("jm-trim-slider"), pictures]));
}

/** What the span covers and how many images that is about to write, live as it changes. */
function renderKept() {
    const kept = $("jm-trim-kept"), ruler = $("jm-trim-kept-ruler");
    const line = (seconds, tail, trim) => {
        const time = `${display.formatTimecode(seconds) ?? "0:00"}${tail}`;
        if (!framesMode()) return `Keeping ${time}`;
        return [`Covering ${time}`, display.describeOutput("frames", trim, trimSample()?.meta)].filter(Boolean).join(" · ");
    };
    const single = isSingleFrame();
    kept.textContent = single ? "" : line(trimState.end - trimState.start, "", readTrim());
    // The longest text this file can give settles where it goes, so it never
    // moves during a drag.
    ruler.textContent = single ? "" : line(Math.floor(trimState.duration), ".000", null);
    fitKept(kept.parentElement, ruler);
}

/** A trim's text goes under its two boxes only when it, measured by its ruler, doesn't fit between them with its gaps. */
function fitKept(row, ruler) {
    if (!row.clientWidth) return;
    const boxes = [...row.querySelectorAll(".trim-field")].reduce((sum, field) => sum + field.offsetWidth, 0);
    const room = row.clientWidth - boxes - 2 * parseFloat(getComputedStyle(row).columnGap);
    row.classList.toggle("kept-under", ruler.textContent !== "" && ruler.offsetWidth > room);
}

function setFrameMode(next) {
    if (modalChosenMode === next) return;
    modalChosenMode = next;
    syncModalControls();
}

function initFramesChoice() {
    for (const button of document.querySelectorAll("#jm-frames-choice [data-frame-mode]")) {
        button.addEventListener("click", () => setFrameMode(button.dataset.frameMode));
    }
}

/** Longest duration in scope — a selection may hold clips of different lengths. */
function trimScopeDuration() {
    const scoped = jobs.filter(j => modalScope.includes(j.id));
    const durations = scoped
        .map(j => (j.meta && j.meta.ok ? j.meta.duration : null))
        .filter(d => typeof d === "number" && d > 0);
    return durations.length > 0 ? Math.max(...durations) : 0;
}

function setupTrim() {
    const duration = trimScopeDuration();
    trimState.duration = duration;
    trimState.available = duration > 0;

    // A refusal belongs to the box it was typed in, not to the next file.
    setTrimEntryError("start", null);
    setTrimEntryError("end", null);
    $("jm-trim-wrap").classList.toggle("d-none", !trimState.available);
    $("jm-trim-unavailable").classList.toggle("d-none", trimState.available);
    if (!trimState.available) return;

    trimState.start = Math.min(trimState.start ?? 0, duration);
    // One frame starts from the middle, which is what the conversion takes when
    // no position is asked for: the first is a fade-in or a black slate often enough.
    if (isSingleFrame()) {
        if (trimState.start === 0 && !trimState.placed) trimState.middle = true;
        if (trimState.middle) trimState.start = Math.round(((trimSample()?.meta?.duration || duration) / 2) * 1000) / 1000;
    } else if (trimState.middle) {
        trimState.middle = false;
        trimState.start = 0;
    }
    // The single frame can have been moved past it, which leaves no range.
    if (!isSingleFrame() && trimState.start >= trimState.rangeEnd) trimState.rangeEnd = null;
    trimState.end = isSingleFrame() ? duration : Math.min(trimState.rangeEnd ?? duration, duration);
    renderTrim();
}

function renderTrim() {
    const { duration, start, end } = trimState;
    if (!duration) return;
    const pct = (v) => `${(v / duration) * 100}%`;

    $("jm-trim-thumb-start").style.left = pct(start);
    $("jm-trim-thumb-end").style.left = pct(end);
    $("jm-trim-range").style.left = pct(start);
    $("jm-trim-range").style.width = pct(end - start);

    // The boxes follow the handles. Whatever was typed and refused is replaced
    // by the span actually in force, which is also what the slider shows.
    $("jm-trim-start-input").value = display.formatTimecode(start) ?? "0:00";
    $("jm-trim-end-input").value = display.formatTimecode(end) ?? "";
    setTrimEntryError("start", null);
    setTrimEntryError("end", null);
    // The same span means different things: a trim keeps a stretch of the
    // result, a frame range covers a stretch of the source.
    renderKept();
    renderSingleSteps();
    describeThumb($("jm-trim-thumb-start"), start, duration);
    describeThumb($("jm-trim-thumb-end"), end, duration);
    redrawFrameView();
}

/** Say where a handle is, as exactly as its box does. */
function describeThumb(thumb, seconds, duration) {
    thumb.setAttribute("aria-valuemin", "0");
    thumb.setAttribute("aria-valuemax", String(duration));
    thumb.setAttribute("aria-valuenow", String(seconds));
    thumb.setAttribute("aria-valuetext", display.formatTimecode(seconds) ?? "");
}

/** Read the slider back as a spec, omitting bounds that were never moved. */
function readTrim() {
    if (!trimState.available) return null;
    const { duration, start, end } = trimState;
    // Handles already sit on a step, so this only trims float noise. To the
    // millisecond, not the hundredth: a frame at 29.97fps is 33.4ms long.
    const round = (v) => Math.round(v * 1000) / 1000;
    return {
        // A single frame says so even at 0:00: with no start, it's the middle one.
        start: isSingleFrame() ? (trimState.middle ? null : round(start)) : start > 0 ? round(start) : null,
        // One frame is a position, not a span, so it carries no end. Leaving one
        // on would put a pointless -t beside the -frames:v 1 that already says
        // how much is wanted.
        end: isSingleFrame() || end >= duration ? null : round(end),
    };
}

function setTrimEntryError(which, message) {
    trimEntryErrors[which] = message;
    $(`jm-trim-${which}-input`).classList.toggle("is-invalid", !!message);
    const shown = [trimEntryErrors.start, trimEntryErrors.end].filter(Boolean);
    $("jm-trim-error").textContent = shown.join(" ");
    $("jm-trim-error").classList.toggle("d-none", shown.length === 0);
}

/** Is a typed trim point being refused? Apply waits until it is fixed. */
function trimHasErrors() {
    return !$("jm-trim-section").classList.contains("d-none")
        && !!(trimEntryErrors.start || trimEntryErrors.end);
}

/**
 * Take a typed time. It lands exactly as typed, not on the slider's grid —
 * being able to say 1:23.04 and mean it is the whole reason the box exists.
 */
function commitTrimEntry(which) {
    if (!trimState.available) return;
    const result = display.checkTrimEntry(which, $(`jm-trim-${which}-input`).value, trimState);
    if (result.error) {
        setTrimEntryError(which, result.error);
        schedulePreview();
        return;
    }
    setTrimPoint(which, result.value);
}

/** Put one end of the trim exactly there, and show it everywhere. */
function setTrimPoint(which, seconds) {
    trimState[which] = seconds;
    if (which === "end") trimState.rangeEnd = seconds;
    if (which === "start") Object.assign(trimState, { placed: true, middle: false });
    renderTrim();
    requestFramePreviews();
    schedulePreview();
}

/** One step of the trim control for the file on show, coarse or fine. */
function currentTrimStep(fine) {
    return display.trimStep(trimSample()?.meta, fine);
}

function moveTrimHandle(handle, seconds, fine = false) {
    const step = currentTrimStep(fine);
    setTrimPoint(handle, display.placeTrimHandle(handle, seconds, { ...trimState, step }));
}

function initTrimSlider() {
    const pictures = ["start", "end"].map((which) => {
        const { figure, img } = frameFigure(which);
        figure.id = `jm-frame-${which}-wrap`;
        img.id = `jm-frame-${which}`;
        return figure;
    });
    $("jm-frame-previews").append(...pictures);
    $("jm-trim-start-input").before(frameStepButton(-1, () => stepSingleFrame(-1)));
    $("jm-trim-start-input").after(frameStepButton(1, () => stepSingleFrame(1)));
    const keptRow = $("jm-trim-kept").parentElement;
    new ResizeObserver(() => fitKept(keptRow, $("jm-trim-kept-ruler"))).observe(keptRow);

    for (const which of ["start", "end"]) {
        const input = $(`jm-trim-${which}-input`);
        // Checked when the box is left or Enter is pressed, not on every
        // keystroke — "1:" on the way to "1:23" is not a mistake yet.
        input.addEventListener("change", () => commitTrimEntry(which));
        input.addEventListener("keydown", (e) => {
            if (e.key === "Enter") { e.preventDefault(); commitTrimEntry(which); }
        });
    }

    wireTrimPanel($("jm-trim-wrap"), $("jm-trim-slider"),
        { start: $("jm-trim-thumb-start"), end: $("jm-trim-thumb-end") }, modalTrim);
}

function fillSelect(select, options, current, placeholder) {
    select.innerHTML = "";
    if (placeholder !== undefined) {
        const opt = document.createElement("option");
        opt.value = "";
        opt.textContent = placeholder;
        select.appendChild(opt);
    }
    for (const o of options) {
        const opt = document.createElement("option");
        opt.value = o.value;
        opt.textContent = o.label;
        select.appendChild(opt);
    }
    select.value = current ?? "";
    // Assigning a value no option carries leaves selectedIndex at -1, which
    // renders as a blank control and reads back as "". Fall back to the first
    // entry so a select without a placeholder always shows a real choice.
    if (select.selectedIndex === -1 && select.options.length > 0) {
        select.selectedIndex = 0;
    }
}

/** Open the dialog for a set of job ids. */
function openJobModal(ids) {
    modalScope = ids.filter(id => jobs.some(j => j.id === id && !isLocked(j)));
    if (modalScope.length === 0) return;

    const scoped = jobs.filter(j => modalScope.includes(j.id));
    const single = scoped.length === 1;

    $("jm-title").textContent = single ? "Advanced Options" : "Bulk Edit";
    $("jm-scope").textContent = single
        ? p.basename(scoped[0].filePath)
        : `Applies to ${kit.format.countOf(scoped.length, "file")}`;

    // Target options are the intersection, exactly as the bulk bar computes it.
    const targets = display.commonTargets(scoped.map(j => j.ext), TARGETS);
    const sharedTarget = [...new Set(scoped.map(j => j.targetExt))];
    fillTargetSelect($("jm-target"), targets, sharedTarget.length === 1 ? sharedTarget[0] : null);
    $("jm-target-note").textContent = targets.length === 0
        ? "These files have no format in common."
        : "";

    // Seed from existing settings so reopening shows what is set. Across a
    // selection this only happens when every file already agrees — otherwise
    // one file's values would be presented as if they applied to all.
    const chosen = [...new Set(scoped.map(j => j.settings?.mode ?? null))];
    modalChosenMode = chosen.length === 1 ? chosen[0] : null;

    const encoded = scoped.map(j => JSON.stringify(j.settings ?? {}));
    const uniform = encoded.every(x => x === encoded[0]);
    loadSettingsIntoForm(uniform ? (scoped[0].settings ?? {}) : {});

    $("jm-scope").textContent += uniform ? "" : " · these files are currently configured differently";

    syncModalControls();

    if (!jobModal) jobModal = new bootstrap.Modal($("job-modal"));
    jobModal.show();
}

function loadSettingsIntoForm(settings) {
    const s = settings ?? {};
    const v = s.video ?? {}, a = s.audio ?? {}, o = s.output ?? {}, t = s.trim ?? {}, i = s.image ?? {};

    $("jm-routing").value = o.routing ?? "alongside";
    $("jm-outdir").value = o.dir ?? "";
    $("jm-name").value = o.nameTemplate ?? "";
    $("jm-conflict").value = o.onConflict ?? "ask";

    $("jm-vmode").value = v.mode ?? "encode";
    $("jm-crf").value = v.crf ?? "";
    $("jm-vbitrate").value = v.bitrate ?? "";
    $("jm-quality-mode").value = v.bitrate != null && v.crf == null ? "bitrate" : "crf";
    $("jm-width").value = v.width ?? "";
    $("jm-height").value = v.height ?? "";
    $("jm-fit").value = v.fitMode ?? "contain";
    $("jm-fps").value = v.fps ?? "";

    $("jm-amode").value = a.mode ?? "encode";
    $("jm-abitrate").value = a.bitrate ?? "";
    $("jm-arate").value = a.sampleRate ?? "";
    $("jm-achannels").value = a.channels ?? "";

    Object.assign(trimState, { start: t.start ?? 0, placed: t.start != null, middle: false });
    trimState.rangeEnd = t.end ?? null;

    // Codec and quality selects depend on the target, so they are populated by
    // syncModalControls; stash the wanted values for it to apply.
    $("jm-vcodec").dataset.wanted = v.codec ?? "";
    $("jm-acodec").dataset.wanted = a.codec ?? "";
    $("jm-encpreset").dataset.wanted = v.preset ?? "";
    $("jm-iquality").dataset.wanted = i.quality ?? "";
}

/**
 * The card the dialog describes when it has to speak about one file. Sections
 * and modes depend on where a conversion is coming from, not only where it is
 * going, and across a mixed selection the first is as good an answer as exists.
 */
function modalSample() {
    return jobs.find(j => modalScope.includes(j.id)) ?? null;
}

/** The mode the dialog is currently configuring, for a candidate target. */
function modalMode(target) {
    const sample = modalSample();
    if (!sample || !target) return null;
    return display.effectiveMode(
        { ...sample, targetExt: target, settings: { mode: modalChosenMode } }, TARGETS, DESCRIPTORS);
}

/** Rebuild every capability-dependent control for the chosen target. */
function syncModalControls() {
    const target = $("jm-target").value || null;
    const sample = modalSample();
    const mode = modalMode(target);
    const sections = display.applicableSections(sample?.ext, target, DESCRIPTORS, mode);
    // Set before anything paints: renderTrim reads it, and runs first.
    modalFramesMode = !!sections.frames;

    // Which sections apply depends on the pair and the mode, not the target
    // alone — frames out of a video are a span, not a trim.
    $("jm-video-section").classList.toggle("d-none", !sections.video);
    $("jm-audio-section").classList.toggle("d-none", !sections.audio);
    $("jm-image-section").classList.toggle("d-none", !sections.image);
    $("jm-trim-section").classList.toggle("d-none", !sections.trim && !sections.frames);

    // Stream modes: copy is only offered where the container supports remuxing
    // and, when extracting, where the source stream already fits it.
    const canCopy = display.canStreamCopy(target, DESCRIPTORS, mode, sample?.meta);
    const modeOptions = (other) => [
        { value: "encode", label: "Re-encode" },
        ...(canCopy ? [{ value: "copy", label: "Copy without re-encoding" }] : []),
        { value: "drop", label: other },
    ];
    fillSelect($("jm-vmode"), modeOptions("Remove video"), $("jm-vmode").value);
    fillSelect($("jm-amode"), modeOptions("Remove audio"), $("jm-amode").value);

    fillSelect($("jm-vcodec"), display.codecOptions(target, DESCRIPTORS, "video"),
        $("jm-vcodec").dataset.wanted || undefined, "Format default");
    fillSelect($("jm-acodec"), display.codecOptions(target, DESCRIPTORS, "audio"),
        $("jm-acodec").dataset.wanted || undefined, "Format default");

    // "Format default" in the codec select means the container's own default,
    // not "no codec" — resolve it, or CRF gets disabled and silently dropped
    // for every job left on the default.
    const codec = effectiveVideoCodec();
    const supportsPreset = ["libx264", "libx265"].includes(codec);
    fillSelect($("jm-encpreset"), ENCODER_PRESETS.map(x => ({ value: x, label: x })),
        $("jm-encpreset").dataset.wanted || undefined, "Encoder default");
    $("jm-encpreset").disabled = !supportsPreset;
    $("jm-encpreset").parentElement.classList.toggle("d-none", !supportsPreset);

    const usesCrf = ["libx264", "libx265", "libaom-av1", "libvpx-vp9", "libvpx"].includes(codec);
    $("jm-crf-note").textContent = usesCrf
        ? "Lower is better quality and a bigger file. 18–28 is the usual range."
        : (codec ? "This codec uses a target bitrate rather than constant quality." : "");
    // Switching to a codec with no constant-quality mode forces bitrate. Coming
    // back to one that has it must restore constant quality — otherwise the
    // control stays stuck on bitrate and the CRF the user typed is discarded
    // on apply. Test the disabled flag before overwriting it.
    if (!usesCrf) {
        $("jm-quality-mode").value = "bitrate";
    } else if ($("jm-quality-mode").disabled) {
        $("jm-quality-mode").value = "crf";
    }
    $("jm-quality-mode").disabled = !usesCrf;

    const byBitrate = $("jm-quality-mode").value === "bitrate";
    $("jm-crf").classList.toggle("d-none", byBitrate);
    $("jm-vbitrate").classList.toggle("d-none", !byBitrate);
    $("jm-vbitrate-unit").classList.toggle("d-none", !byBitrate);

    // Encode-only controls hide when the stream is copied or dropped.
    const vEncoding = $("jm-vmode").value === "encode";
    for (const el of document.querySelectorAll(".jm-vencode")) el.classList.toggle("d-none", !vEncoding);
    // Codec, bitrate, preset and the stream mode itself mean nothing when the
    // output is a picture — an export to PNG was offering an encoder preset and
    // a target bitrate above the controls that actually decide anything.
    for (const el of document.querySelectorAll(".jm-vcodec-only")) {
        el.classList.toggle("d-none", !sections.videoEncode || (!vEncoding && el.classList.contains("jm-vencode")));
    }
    $("jm-video-title").textContent = sections.videoEncode ? "Video" : "Picture";
    const aEncoding = $("jm-amode").value === "encode";
    for (const el of document.querySelectorAll(".jm-aencode")) el.classList.toggle("d-none", !aEncoding);

    // Image quality range comes from the format's own descriptor.
    const q = display.qualityDescriptor(target, DESCRIPTORS);
    if (q) {
        const slider = $("jm-iquality");
        slider.min = q.min;
        slider.max = q.max;
        slider.step = 1;
        const wanted = slider.dataset.wanted;
        slider.value = wanted !== "" && wanted !== undefined ? wanted : q.default;
        $("jm-iquality-value").textContent = slider.value;
        // Room for the longest number this format has, so the slider keeps its
        // length as it's dragged.
        $("jm-iquality-value").style.setProperty("--digits", String(q.max).length);
        $("jm-iquality-note").textContent = q.inverted
            ? `${q.min} is best quality, ${q.max} is smallest file.`
            : `${q.max} is best quality, ${q.min} is smallest file.`;
    }

    // Frames and trim are the same span control, and a frames conversion sets
    // sections.trim false — without this the slider is never wired up at all.
    // The frames choice is painted after it, not before: the previews and the
    // count describe the span, so they need one to exist first.
    if (sections.trim || sections.frames) setupTrim();
    renderFramesChoice(sections);

    // The output folder only matters when a folder was chosen.
    const needsDir = $("jm-routing").value !== "alongside";
    $("jm-outdir").parentElement.parentElement.classList.toggle("d-none", !needsDir);

    // There is nothing to mirror where the cards did not come from a folder, or
    // came from folders on different drives. Offering it and then failing
    // validation is how it behaved for three releases; better not to offer it.
    const mirror = $("jm-routing").querySelector('option[value="mirror"]');
    const canMirror = modalScope.length > 0
        && jobs.filter(j => modalScope.includes(j.id)).every(j => j.mirrorRoot);
    mirror.disabled = !canMirror;
    mirror.textContent = canMirror
        ? "Mirror the source folders"
        : "Mirror the source folders (Add a folder to use this)";
    if (!canMirror && $("jm-routing").value === "mirror") $("jm-routing").value = "alongside";

    schedulePreview();
}

/**
 * The codec that will actually be used: whatever is chosen, or the target
 * format's own default when the select is left on "Format default".
 */
function effectiveVideoCodec() {
    const chosen = $("jm-vcodec").value;
    if (chosen) return chosen;
    const target = $("jm-target").value;
    return (DESCRIPTORS && DESCRIPTORS[target] && DESCRIPTORS[target].defaultVideoCodec) || null;
}

/** Read the form back into a partial job spec. */
function readSettingsFromForm() {
    const target = $("jm-target").value || null;
    const sections = display.applicableSections(modalSample()?.ext, target, DESCRIPTORS, modalMode(target));
    const num = (id) => { const v = $(id).value; return v === "" ? null : Number(v); };
    // Match syncModalControls: quality mode is only meaningful once the
    // effective codec is known.
    const usesCrf = ["libx264", "libx265", "libaom-av1", "libvpx-vp9", "libvpx"]
        .includes(effectiveVideoCodec());
    const byBitrate = !usesCrf || $("jm-quality-mode").value === "bitrate";

    const settings = {
        output: {
            routing: $("jm-routing").value,
            dir: $("jm-outdir").value || null,
            nameTemplate: $("jm-name").value || null,
            onConflict: $("jm-conflict").value,
        },
        video: sections.video ? {
            mode: $("jm-vmode").value,
            codec: $("jm-vcodec").value || null,
            crf: byBitrate ? null : num("jm-crf"),
            bitrate: byBitrate ? num("jm-vbitrate") : null,
            preset: $("jm-encpreset").disabled ? null : ($("jm-encpreset").value || null),
            width: num("jm-width"),
            height: num("jm-height"),
            fitMode: $("jm-fit").value,
            fps: num("jm-fps"),
        } : null,
        audio: sections.audio ? {
            mode: $("jm-amode").value,
            codec: $("jm-acodec").value || null,
            bitrate: num("jm-abitrate"),
            sampleRate: num("jm-arate"),
            channels: num("jm-achannels"),
        } : null,
        image: sections.image ? { quality: num("jm-iquality") } : null,
        trim: sections.trim || sections.frames ? readTrim() : null,
        // Only ever set where there is genuinely a choice; everywhere else the
        // pair has exactly one sensible mode and the job model picks it.
        mode: sections.frames ? (modalChosenMode ?? "frames") : null,
    };

    // Defaults that were never touched are dropped, so the format keeps
    // control of anything the user did not explicitly choose.
    //
    // onConflict is deliberately NOT dropped, unlike routing. Dropping a value
    // only works where something downstream will reinstate the same one, and
    // main layers the app-wide setting underneath whatever arrives here. Both
    // are "ask" today so the two behave alike, but the moment a global conflict
    // preference exists, stripping "ask" would mean a card explicitly set back
    // to Ask me silently inherits a global Overwrite instead.
    if (settings.output.routing === "alongside") settings.output.routing = null;
    if (settings.video && settings.video.mode === "encode") settings.video.mode = null;
    if (settings.video && settings.video.fitMode === "contain") settings.video.fitMode = null;
    if (settings.audio && settings.audio.mode === "encode") settings.audio.mode = null;

    return display.compactSettings(settings);
}

/** Debounced live preview, built by the real argument builder in main. */
function schedulePreview() {
    clearTimeout(previewTimer);
    const mine = previewTimer = setTimeout(async () => {
        const target = $("jm-target").value;
        const sample = jobs.find(j => modalScope.includes(j.id));
        if (!target || !sample) {
            $("jm-preview").textContent = "Choose a format to see the command.";
            $("jm-preview-note").textContent = "";
            $("jm-errors").textContent = "";
            return;
        }
        // The preview needs the mirror root as much as the run does. Without it
        // choosing "Mirror the source folders" fails validation, the preview
        // comes back not-ok, and Apply stays disabled with no way forward.
        const settings = readSettingsFromForm();
        const result = await api.previewJob(
            { inputPath: sample.filePath, targetExt: target, ...settings,
              output: withMirrorRoot(sample, settings.output) });
        // Another change was made while this one was worked out.
        if (mine !== previewTimer) return;
        $("jm-preview").textContent = `ffmpeg ${result.args.join(" ")}`;

        // One command can only describe one file, and a bulk edit is usually
        // several. Saying whose it is beats silently showing the first card's
        // and letting it be read as the whole batch — every other file differs
        // only in the paths, which are exactly the part that is not shared.
        const others = modalScope.length - 1;
        $("jm-preview-note").textContent =
            others <= 0 ? ""
            : others === 1 ? `Showing ${p.basename(sample.filePath)}. One other file uses these settings with its own paths.`
            : `Showing ${p.basename(sample.filePath)}. ${others} other files use these settings with their own paths.`;

        $("jm-errors").textContent = result.ok ? "" : result.errors.join(" ");
        $("jm-apply").disabled = !result.ok || trimHasErrors();
    }, 180);
}

function applyJobModal() {
    const target = $("jm-target").value || null;
    const settings = readSettingsFromForm();

    // The format is set FIRST, and the order is load-bearing. setTarget clears
    // job.settings whenever the output kind changes, and a card that has no
    // format yet counts as a change from every kind — so applying settings
    // before it threw away everything the user had just chosen, on every first
    // Apply. It read as intermittent because a card already sitting on the
    // chosen format takes setTarget's early return and kept its settings.
    if (target) setTarget(modalScope, target);

    let n = 0;
    for (const job of jobs) {
        if (!modalScope.includes(job.id)) continue;
        // Opening it on a job in flight is refused, but one can start
        // converting while the dialog is open.
        if (isLocked(job)) continue;

        // Each card gets its own copy. One shared object across a bulk edit
        // works only for as long as nothing ever edits a single card's settings
        // in place, which is not a property worth relying on.
        job.settings = structuredClone(settings);
        updateCard(job);
        n++;
    }

    jobModal.hide();
    if (n === 0) return;
    kit.ui.toast(`Settings applied to ${kit.format.countOf(n, "file")}.`, { type: "success" });
}

// -- Conversion --------------------------------------------------------------

/** The bar's Convert. */
function startConversion() {
    // Already-converted cards are left alone. This used to take every card
    // with a format, so fixing one failed file and pressing Convert again
    // resubmitted the whole finished batch — and every one of those outputs
    // then collided with the file the previous run had just written.
    // Re-running a finished card is what its own Convert Again button is for:
    // it sends that card back to Ready, and only that card runs again.
    // With cards selected, only those run, as the button's label says.
    return convertJobs(display.runScope(jobs, selection, inFlight), { fromBar: true });
}

/**
 * Convert these cards: all the bar's Convert runs, or the one whose own
 * Convert was pressed. Runs overlap, in the runner's one pool, and the bar
 * describes them together.
 */
async function convertJobs(wanted, { fromBar = false } = {}) {
    if (wanted.length === 0) return;

    // Frame extraction can write thousands of files from one click, and the
    // only hint beforehand is a line on the card. Ask once, with the number.
    const frames = wanted.reduce((total, job) => total + frameCountOf(job), 0);
    if (frames >= FRAME_CONFIRM_THRESHOLD) {
        const ok = await kit.ui.confirm({
            title: "Large Frame Export",
            body: `This writes about ${kit.format.countOf(frames, "image")}.`,
            detail: "Narrow the range in Advanced Options if that is more than you meant.",
            confirmLabel: "Write Them",
            variant: "warning",
            icon: "burst_mode",
        });
        if (!ok) return;
    }

    // Checked as they're sent, so no file is ever converted twice at once.
    const runnable = wanted.filter(j => !inFlight.has(j.id));
    if (runnable.length === 0) return;

    if (inFlight.size === 0) {
        lastRun = [];
        runListed = orderedIds().join();
    }
    if (fromBar) converting = true;
    lastRun = [...new Set([...lastRun, ...runnable])];
    for (const job of runnable) inFlight.add(job.id);
    for (const job of runnable) {
        job.status = "pending";
        job.progress = 0;
        job.error = null;
        updateCard(job);
    }

    // Every job is submitted at once; the runner's pool decides how many
    // actually run in parallel. v1 awaited them one at a time.
    // However it ends: a batch that threw would otherwise leave Restart Now
    // asking about a conversion that isn't running.
    const batch = generateId();
    const run = { cancel: null };
    underWay.add(run);
    let results;
    try {
        results = await Promise.all(runnable.map(async (job) => {
            // One that couldn't be sent has failed, and the rest carry on.
            const result = await api.runJob(
                { id: job.id, batch, inputPath: job.filePath, targetExt: job.targetExt, ...(job.settings ?? {}),
                  output: withMirrorRoot(job) }).catch(() => ({ status: "error", error: "The conversion stopped." }));
            applyResult(job, result);
            return result;
        }));
    } finally {
        if (fromBar) converting = false;
        underWay.delete(run);
        // Cards came or went while it ran: the run no longer describes the list.
        if (inFlight.size === 0 && orderedIds().join() !== runListed) lastRun = [];
        // Not render(): rebuilding the grid would take the focus from another card.
        renderFrame();
        renderActionBar();
    }
    announce(results, run.cancel);
}

// The runs that haven't ended: { cancel }, the press of the bar's Cancel that reached it, if one did.
const underWay = new Set();

/** The bar's Cancel. However many runs it stops, it's said once. */
function cancelConversions() {
    const press = { said: false };
    for (const run of underWay) run.cancel ??= press;
    api.cancelConversions();
}

function applyResult(job, result) {
    inFlight.delete(job.id);
    job.status = result.status;
    job.error = result.error ?? null;
    job.outputPath = result.outputPath ?? null;
    job.isDirectory = result.isDirectory === true;
    job.fileCount = result.fileCount ?? 0;
    if (result.status === "done") job.progress = 100;
    updateCard(job);
}

function announce(results, cancel = null) {
    const failed = results.filter(r => r.status === "error");
    const done = results.filter(r => r.status === "done").length;
    const skipped = results.filter(r => r.status === "skipped").length;
    const cancelled = results.filter(r => r.status === "cancelled").length;

    if (failed.length > 0) {
        // One toast, not one blocking dialog per failure. The per-card status
        // carries each individual reason.
        const detail = failed.length === 1 ? `: ${failed[0].error ?? "Unknown error"}` : "";
        kit.ui.toast(`${kit.format.countOf(failed.length, "file")} failed to convert${detail}`, { type: "danger", timeout: 0 });
    }
    // Skipped files were left out by choice ("File Already Exists"), so they're said as skipped, not cancelled.
    if (done > 0) {
        const also = skipped > 0 ? `, ${kit.format.groupDigits(skipped)} skipped` : "";
        kit.ui.toast(`${kit.format.countOf(done, "file")} converted${also}.`, { type: "success" });
    } else if (failed.length === 0 && cancelled > 0) {
        if (!cancel?.said) kit.ui.toast("Conversion cancelled.");
        if (cancel) cancel.said = true;
    } else if (failed.length === 0 && skipped > 0) {
        kit.ui.toast(`${kit.format.countOf(skipped, "file")} skipped.`);
    }
}

// -- Wiring ------------------------------------------------------------------


// -- Views ---------------------------------------------------------------------
//
// Convert and Join. Everything the file grid owns keeps its own d-none state
// while hidden, so arriving back restores the grid exactly as it was rather
// than rebuilding it.

let currentView = "convert";

/** The kit's shell, once mounted: showView() is the single route between views. */
let shell = null;

/** What arriving at a view does: the kit shows it, and this brings it up to date. */
function onViewChange(name) {
    currentView = name;
    // The first view is shown as the shell is mounted, before the formats have arrived.
    if (!FORMATS) return;
    if (name === "convert") render();
    else if (name === "join") renderJoin();
}

// -- Join --------------------------------------------------------------------
//
// An ordered list of clips that becomes one file. The order is the entire
// model, which is why this is a list and not a canvas.

let joinClips = [];          // { id, filePath, meta, trim: { start, end } }
let joinRunning = null;      // the id of the job in flight
let joinTrimOpen = null;     // the id of the clip whose trim is open, if any

/**
 * Join's counterpart to ingestPaths: expand folders in the main process, then
 * list whatever came back. The header's Add Folder and a dropped directory both
 * land here, and both follow the folder options — the scanner is the one place
 * that knows what a folder contains, and it walks a directory in name order,
 * which for a set of numbered clips is the order they want joining in.
 */
async function addJoinPaths(inputPaths) {
    if (!inputPaths || inputPaths.length === 0) return;
    // The list is what's being joined, so it holds still until the join ends.
    if (joinRunning) {
        kit.ui.toast("Wait for the join to finish before adding more files.", { type: "warning" });
        return;
    }
    try {
        const result = await api.scanPaths(inputPaths, buildScanOptions());
        const added = await addJoinClips(result.files);
        reportIngest({
            added,
            skipped: result.skipped ?? [],
            duplicates: 0,
            truncated: result.truncated,
            found: result.files.length,
        });
        for (const err of result.errors ?? []) {
            kit.ui.toast(`Couldn't read ${p.basename(err.path)}: ${err.error}`, { type: "danger" });
        }
    } catch (_) {
        // The scan itself failed, so folders cannot be expanded. List whatever
        // was handed over as plain files.
        const added = await addJoinClips(inputPaths);
        if (added === 0) kit.ui.toast("None of those are files this can join.", { type: "warning" });
    }
}

/** List the clips and probe them. Returns how many were listed. */
async function addJoinClips(filePaths) {
    const added = [];
    for (const filePath of filePaths ?? []) {
        const raw = p.extname(filePath).slice(1).toLowerCase();
        const ext = FORMATS.aliases[raw] ?? raw;
        if (!FORMATS.conversionMap[ext]) continue;
        // Unlike the queue, the same file twice is legitimate here — repeating
        // a clip is a real thing to want from a join.
        const clip = { id: generateId(), filePath, meta: null, trim: { start: null, end: null } };
        joinClips.push(clip);
        added.push(clip);
    }
    if (added.length === 0) return 0;
    renderJoin();

    // Every clip has to be probed before the copy-or-re-encode question can be
    // answered, so unlike the grid — where metadata only enriches a card that
    // is already useful — Join genuinely waits on it.
    await Promise.all(added.map(async (clip) => {
        ({ stamp: clip.stamp, ...clip.meta } = await api.probeFile(clip.filePath));
    }));
    renderJoin();
    return added.length;
}

function removeJoinClip(id) {
    joinClips = joinClips.filter(c => c.id !== id);
    renderJoin();
}

function moveJoinClip(id, delta) {
    const i = joinClips.findIndex(c => c.id === id);
    const j = i + delta;
    if (i === -1 || j < 0 || j >= joinClips.length) return;
    [joinClips[i], joinClips[j]] = [joinClips[j], joinClips[i]];
    renderJoin();
}

/** What each clip contributes once its trim is applied. */
function joinClipSpan(clip) {
    const total = clip.meta?.ok ? clip.meta.duration : null;
    const start = clip.trim.start ?? 0;
    const end = clip.trim.end ?? total;
    if (!Number.isFinite(end)) return null;
    return end > start ? end - start : null;
}

function renderJoin() {
    const hasClips = joinClips.length > 0;
    joinZone.hidden = hasClips;
    $("join-clips").classList.toggle("d-none", !hasClips);
    $("join-side").classList.toggle("d-none", !hasClips);
    if (!hasClips) {
        $("join-plan").className = "join-plan";
        $("join-plan").textContent = "";
        return;
    }

    const list = $("join-list");
    list.innerHTML = "";
    joinClips.forEach((clip, i) => list.appendChild(buildJoinRow(clip, i)));

    renderJoinFormats();
    renderJoinPlan();
    renderJoinActions();
}

/** The line under a clip's name: its length, its size, and what it keeps. */
function joinClipMetaText(clip) {
    if (!clip.meta) return "Reading…";
    if (!clip.meta.ok) return "unreadable";
    const span = joinClipSpan(clip);
    const bits = [kit.format.formatDuration(clip.meta.duration)];
    if (clip.meta.video) bits.push(`${clip.meta.video.width}×${clip.meta.video.height}`);
    if (span != null && Math.abs(span - clip.meta.duration) > 0.05) {
        bits.push(`Keeping ${display.formatTimecode(span)}`);
    }
    // A length that can't be known leaves no empty part before the first dot.
    return bits.filter(Boolean).join(" · ");
}

/** A clip's length, when it is known well enough to trim against. */
function joinClipDuration(clip) {
    const d = clip.meta?.ok ? clip.meta.duration : null;
    return typeof d === "number" && d > 0 ? d : 0;
}

function buildJoinRow(clip, index) {
    const item = document.createElement("li");
    item.className = "join-clip";
    const row = document.createElement("div");
    row.className = "join-clip-row";

    const badge = document.createElement("span");
    badge.className = "join-index";
    badge.textContent = String(index + 1);

    const main = document.createElement("div");
    main.className = "join-clip-main";
    const name = document.createElement("span");
    name.className = "join-clip-name";
    name.textContent = p.basename(clip.filePath);
    name.title = clip.filePath;
    const meta = document.createElement("span");
    meta.className = "join-clip-meta";
    meta.textContent = joinClipMetaText(clip);
    meta.classList.toggle("is-bad", !!clip.meta && !clip.meta.ok);
    main.append(name, meta);

    // Trimming opens under the row rather than living in it: the slider and
    // its two frames need the row's whole width, and one clip at a time is all
    // anyone trims.
    const open = joinTrimOpen === clip.id;
    const canTrim = joinClipDuration(clip) > 0;
    const trimmed = isJoinClipTrimmed(clip);
    const toggle = document.createElement("button");
    toggle.type = "button";
    toggle.className = `btn btn-sm join-trim-toggle d-inline-flex align-items-center gap-1 ${open ? "btn-secondary" : "btn-outline-secondary"}`;
    toggle.disabled = !canTrim;
    toggle.title = canTrim ? "" : "Duration isn't known for this file, so it can't be trimmed";
    toggle.setAttribute("aria-expanded", String(open));
    toggle.append(
        Object.assign(document.createElement("span"), {
            className: "material-icons-round", textContent: "content_cut",
        }),
        Object.assign(document.createElement("span"), { textContent: trimmed ? "Trimmed" : "Trim" }),
    );
    toggle.firstChild.setAttribute("aria-hidden", "true");
    toggle.addEventListener("click", () => {
        joinTrimOpen = open ? null : clip.id;
        renderJoin();
    });

    const move = document.createElement("div");
    move.className = "join-move";
    move.append(
        iconButton("keyboard_arrow_up", "Move up", () => moveJoinClip(clip.id, -1), index === 0),
        iconButton("keyboard_arrow_down", "Move down", () => moveJoinClip(clip.id, 1), index === joinClips.length - 1),
    );

    const remove = iconButton("close", "Remove", () => removeJoinClip(clip.id));
    remove.className = "join-remove";

    row.append(badge, main, toggle, move, remove);
    item.appendChild(row);
    if (open && canTrim) item.appendChild(buildJoinTrim(clip, meta, toggle));
    return item;
}

/**
 * One clip's trim: the Advanced Options span control, its exact-time boxes and
 * its two frames, for this clip alone.
 *
 * Painted in place as it moves rather than through renderJoin, which rebuilds
 * the list and would take the handle out from under a drag.
 */
function buildJoinTrim(clip, metaLine, toggle) {
    const duration = joinClipDuration(clip);
    const span = { duration, start: clip.trim.start ?? 0, end: clip.trim.end ?? duration };
    const pictures = !!(clip.meta.hasVideo && !clip.meta.isStill);
    const uid = `join-trim-${clip.id}`;
    const el = (tag, className, props = {}) =>
        Object.assign(document.createElement(tag), className ? { className } : {}, props);

    const panel = el("div", "join-clip-trim");

    const field = (which, label) => {
        const wrap = el("div", `trim-field${which === "end" ? " trim-field-end" : ""}`);
        const input = el("input", "form-control form-control-sm trim-input", {
            id: `${uid}-${which}`, type: "text", inputMode: "decimal", spellcheck: false, autocomplete: "off",
        });
        input.setAttribute("aria-describedby", `${uid}-error`);
        wrap.dataset.handle = which;
        wrap.append(el("label", "form-label", { htmlFor: input.id, textContent: label }), input);
        return { wrap, input };
    };
    const startField = field("start", "Start");
    const endField = field("end", "End");
    const kept = el("span", "trim-kept text-body-secondary");
    const fields = el("div", "trim-fields");
    // As in Advanced Options, the longest text this clip can give settles where
    // it goes, so it never moves during a drag.
    const ruler = el("span", "trim-kept kept-ruler", {
        textContent: `Keeping ${display.formatTimecode(Math.floor(duration)) ?? "0:00"}.000`,
    });
    ruler.setAttribute("aria-hidden", "true");
    fields.append(startField.wrap, kept, ruler, endField.wrap);
    new ResizeObserver(() => fitKept(fields, ruler)).observe(fields);

    const error = el("div", "form-text text-danger d-none", { id: `${uid}-error`, role: "alert" });

    const slider = el("div", "trim-slider");
    const range = el("div", "trim-range");
    const thumb = (handle, label) => {
        const t = el("div", "trim-thumb", { tabIndex: 0 });
        t.dataset.handle = handle;
        t.setAttribute("role", "slider");
        t.setAttribute("aria-label", label);
        return t;
    };
    const thumbs = { start: thumb("start", "Trim start"), end: thumb("end", "Trim end") };
    slider.append(el("div", "trim-track"), range, thumbs.start, thumbs.end);

    const first = frameFigure("start");
    const last = frameFigure("end");
    const previews = el("div", "frame-previews");
    previews.append(first.figure, last.figure);

    const help = el("div", "form-text", {
        textContent: pictures
            ? "Drag either end, or type an exact time. It moves in whole seconds; hold Shift to move one frame at a time."
            : "Drag either end, or type an exact time. It moves in whole seconds; hold Shift to move a tenth of a second at a time.",
    });

    panel.append(fields, error, slider);
    if (pictures) panel.appendChild(previews);
    panel.appendChild(help);

    const paintFrames = framePreviewer();
    const errors = { start: null, end: null };
    const setError = (which, message) => {
        errors[which] = message;
        (which === "start" ? startField : endField).input.classList.toggle("is-invalid", !!message);
        const shown = [errors.start, errors.end].filter(Boolean);
        error.textContent = shown.join(" ");
        error.classList.toggle("d-none", shown.length === 0);
    };

    const paint = () => {
        const pct = (v) => `${(v / duration) * 100}%`;
        thumbs.start.style.left = pct(span.start);
        thumbs.end.style.left = pct(span.end);
        range.style.left = pct(span.start);
        range.style.width = pct(span.end - span.start);
        startField.input.value = display.formatTimecode(span.start) ?? "0:00";
        endField.input.value = display.formatTimecode(span.end) ?? "";
        setError("start", null);
        setError("end", null);
        kept.textContent = `Keeping ${display.formatTimecode(span.end - span.start) ?? "0:00"}`;
        for (const handle of ["start", "end"]) describeThumb(thumbs[handle], span[handle], duration);
        if (pictures) paintFrames(trim, [[first.img, "start"], [last.img, "end"]]);
        redrawFrameView();
    };

    // The clip keeps only the ends that were moved, exactly as Advanced
    // Options reads its slider back, so an untouched clip runs whole.
    const commit = () => {
        const round = (v) => Math.round(v * 1000) / 1000;
        clip.trim.start = span.start > 0 ? round(span.start) : null;
        clip.trim.end = span.end >= duration ? null : round(span.end);
        paint();
        metaLine.textContent = joinClipMetaText(clip);
        toggle.lastChild.textContent = isJoinClipTrimmed(clip) ? "Trimmed" : "Trim";
        // A trimmed clip is what decides between copying and re-encoding.
        renderJoinPlan();
        renderJoinActions();
    };

    // A file added just before the enlarged frame opens can rebuild the list
    // under it. The panel there now is the one that answers.
    const replacement = () => (joinTrims.get(clip) === trim ? null : joinTrims.get(clip));
    const trim = {
        source: () => clip,
        single: () => false,
        span: () => replacement()?.span() ?? span,
        spec: () => clip.trim,
        move: (handle, seconds, fine = false) => {
            trim.set(handle, display.placeTrimHandle(handle, seconds, { ...trim.span(), step: display.trimStep(clip.meta, fine) }));
        },
        set: (handle, seconds) => {
            if (replacement()) return replacement().set(handle, seconds);
            span[handle] = seconds;
            commit();
        },
    };
    joinTrims.set(clip, trim);
    wireTrimPanel(panel, slider, thumbs, trim);

    for (const [which, { input }] of [["start", startField], ["end", endField]]) {
        // Checked when the box is left or Enter is pressed, not on every
        // keystroke — "1:" on the way to "1:23" is not a mistake yet.
        const take = () => {
            const result = display.checkTrimEntry(which, input.value, span);
            if (result.error) { setError(which, result.error); return; }
            trim.set(which, result.value);
        };
        input.addEventListener("change", take);
        input.addEventListener("keydown", (e) => {
            if (e.key === "Enter") { e.preventDefault(); take(); }
        });
    }

    paint();
    return panel;
}

function iconButton(icon, title, onClick, disabled = false) {
    const button = document.createElement("button");
    button.type = "button";
    button.title = title;
    button.setAttribute("aria-label", title);
    button.disabled = disabled;
    const glyph = document.createElement("span");
    glyph.className = "material-icons-round";
    glyph.setAttribute("aria-hidden", "true");
    glyph.textContent = icon;
    button.appendChild(glyph);
    button.addEventListener("click", onClick);
    return button;
}

function isJoinClipTrimmed(clip) {
    return clip.trim.start != null || clip.trim.end != null;
}

const joinTrims = new WeakMap();   // the open trim of each clip, as frame-view.js uses it

/** How the clips as they stand would be joined. */
function joinPlan(metas) {
    return display.describeJoinPlan(display.compareClips(metas),
        { targetExt: $("join-format").value || null, metas, trimmed: joinClips.some(isJoinClipTrimmed) });
}

function joinMetas() {
    return joinClips.map(c => c.meta).filter(Boolean);
}

function renderJoinFormats() {
    const select = $("join-format");
    const metas = joinMetas();
    if (metas.length < joinClips.length) return;   // still probing

    const targets = display.joinTargets(metas, DESCRIPTORS);
    const chosen = select.value;
    select.innerHTML = "";
    for (const ext of targets) {
        const option = document.createElement("option");
        option.value = ext;
        option.textContent = DESCRIPTORS[ext]?.label ?? ext.toUpperCase();
        select.appendChild(option);
    }
    if (targets.includes(chosen)) select.value = chosen;
}

/** The plan, stated rather than implied. */
function renderJoinPlan() {
    const box = $("join-plan");
    const metas = joinMetas();

    if (metas.length < joinClips.length) {
        box.className = "join-plan";
        box.textContent = "Reading the files…";
        return;
    }
    if (joinClips.length < 2) {
        box.className = "join-plan";
        box.textContent = "Add another file. A join needs at least two.";
        return;
    }

    const plan = joinPlan(metas);
    box.className = `join-plan is-${plan.strategy === "demuxer" ? "copy" : plan.strategy === "filter" ? "encode" : "blocked"}`;
    box.textContent = "";
    box.appendChild(Object.assign(document.createElement("div"), { textContent: plan.headline }));
    if (plan.reasons.length > 0) {
        box.appendChild(Object.assign(document.createElement("p"), {
            className: "join-plan-why",
            textContent: `They differ in: ${plan.reasons.join(", ")}.`,
        }));
    }
}

function joinStrategy() {
    const metas = joinMetas();
    if (metas.length < joinClips.length || joinClips.length < 2) return null;
    // The plan's own strategy: matching clips are copied only whole, and only into their own container.
    const plan = joinPlan(metas);
    return plan.strategy === "blocked" ? null : plan.strategy;
}

function renderJoinActions() {
    const errors = [];
    const strategy = joinStrategy();

    if (joinClips.length >= 2 && strategy === null && joinMetas().length === joinClips.length) {
        errors.push("");   // the plan box already says why
    }
    if (!$("join-name").value.trim()) errors.push("Give the joined file a name.");
    if (!$("join-dir").value) errors.push("Choose where to save it.");
    for (const clip of joinClips) {
        if (clip.trim.start != null && clip.trim.end != null && clip.trim.end <= clip.trim.start) {
            errors.push(`${p.basename(clip.filePath)} ends before it starts.`);
            break;
        }
    }

    $("join-errors").textContent = errors.filter(Boolean).join(" ");
    $("btn-join-run").disabled = Boolean(joinRunning) || strategy === null || errors.length > 0;
    $("btn-join-run").classList.toggle("d-none", Boolean(joinRunning));
    $("btn-join-cancel").classList.toggle("d-none", !joinRunning);
    $("btn-join-clear").disabled = Boolean(joinRunning);
    renderJoinLock();
    $("join-progress").classList.toggle("d-none", !joinRunning);
}

/**
 * While a join runs, everything that configures it is greyed out and locked:
 * the clip list (order, trims, removing, Add More) and the side's fields. The
 * list is made inert rather than each control disabled, so the rows keep their
 * own disabled states (the first row's Move Up) for when it unlocks. The
 * box around it stays live: an inert scroller takes its scrollbar and wheel
 * with it, and a long list needs to be looked through while it joins.
 */
function renderJoinLock() {
    const locked = Boolean(joinRunning);
    $("join-clips").inert = locked;
    for (const id of ["join-format", "join-name", "btn-join-browse"]) $(id).disabled = locked;
}

/** Join's progress: the bar, then "Joining 42%" under it, left-aligned. */
function setJoinProgress(percent) {
    joinProgress.set(percent);
    $("join-progress-text").textContent = typeof percent === "number"
        ? `Joining ${Math.round(Math.min(100, Math.max(0, percent)))}%`
        : "Joining…";
}

async function runJoin() {
    const strategy = joinStrategy();
    if (!strategy || joinRunning) return;

    const spec = {
        strategy,
        clips: joinClips.map(clip => ({
            inputPath: clip.filePath,
            trim: clip.trim,
            duration: clip.meta?.duration ?? null,
            hasVideo: clip.meta?.hasVideo ?? false,
            hasAudio: clip.meta?.hasAudio ?? false,
            width: clip.meta?.video?.width ?? null,
            height: clip.meta?.video?.height ?? null,
            fps: clip.meta?.video?.fps ?? null,
            tickRate: clip.meta?.video?.tickRate ?? null,
            sampleRate: clip.meta?.audio?.sampleRate ?? null,
            stamp: clip.stamp,
        })),
        targetExt: $("join-format").value,
        output: { dir: $("join-dir").value, nameTemplate: $("join-name").value.trim() },
    };

    joinRunning = generateId();
    spec.id = joinRunning;
    setJoinProgress(0);
    renderJoinActions();

    // However it ends, as a conversion's.
    let result;
    try {
        result = await api.runJoin(spec);
    } finally {
        joinRunning = null;
        renderJoinActions();
    }

    if (result.status === "done") {
        kit.ui.toast(`Joined ${kit.format.countOf(joinClips.length, "file")} into ${p.basename(result.outputPath)}.`, { type: "success" });
    } else if (result.status === "cancelled") {
        kit.ui.toast("Join cancelled.");
    } else if (result.status === "skipped") {
        kit.ui.toast("That file already exists, so the join was skipped.", { type: "warning" });
    } else {
        kit.ui.toast(result.error || "The join failed.", { type: "danger" });
    }
}

/** Join's progress bar (kit.ui.progress()), made in setupJoin. */
let joinProgress = null;
/** Join's drop zone (kit.ui.dropZone()), made in setupJoin. */
let joinZone = null;

function setupJoin() {
    joinProgress = kit.ui.progress({ label: "Joining" });
    $("join-progress").prepend(joinProgress.element);

    // The same drop zone as Convert's, from the kit, so the two sections read
    // as one app: only the icon and the label change. Files dropped anywhere
    // in Join, or picked with its button, join the list.
    joinZone = kit.ui.dropZone($("join-view"), {
        onPaths: addJoinPaths,
        icon: "merge_type",
        label: "Drag & Drop Files to Join Here",
        onBrowse: browseJoinFiles,
    }).zone;
    $("join-box").prepend(joinZone);

    $("btn-join-add-more").addEventListener("click", browseJoinFiles);
    $("btn-join-clear").addEventListener("click", () => { joinClips = []; renderJoin(); });
    $("btn-join-run").addEventListener("click", runJoin);
    $("btn-join-cancel").addEventListener("click", () => { if (joinRunning) api.cancelJob(joinRunning); });
    $("btn-join-browse").addEventListener("click", async () => {
        const dir = await api.chooseOutput();
        if (dir) { $("join-dir").value = dir; renderJoinActions(); }
    });
    $("join-name").addEventListener("input", renderJoinActions);
    // The plan says whether this format copies or re-encodes, so it's said again for each.
    $("join-format").addEventListener("change", () => {
        renderJoinPlan();
        renderJoinActions();
    });

    async function browseJoinFiles() {
        const filePaths = await api.browseFiles();
        if (filePaths) addJoinPaths(filePaths);
    }
}

// -- Folder Options ----------------------------------------------------------

/**
 * Three checkboxes, saved as they are changed. No save button, and no dialog:
 * these are preferences about the next ingest, so they sit on the control that
 * starts one. The scanner also supports a depth limit and a file cap, which are
 * deliberately not offered — they are safety rails, and the toast that fires
 * when one bites explains itself better than a number in a popover would.
 */
function setupScanOptions() {
    const popover = $("scan-popover");
    const toggle = $("btn-scan-options");
    const kindBoxes = [...popover.querySelectorAll("[data-kind]")];

    function load() {
        $("scan-recursive").checked = scanPrefs.recursive !== false;
        $("scan-symlinks").checked = scanPrefs.followSymlinks === true;
        const kinds = scanPrefs.kinds ?? ALL_KINDS;
        for (const box of kindBoxes) box.checked = kinds.includes(box.dataset.kind);
    }

    async function save() {
        const kinds = kindBoxes.filter(b => b.checked).map(b => b.dataset.kind);
        scanPrefs = {
            recursive: $("scan-recursive").checked,
            followSymlinks: $("scan-symlinks").checked,
            kinds,
        };
        await kitApi.setSettings({ scan: scanPrefs });
    }

    function setOpen(open) {
        popover.classList.toggle("d-none", !open);
        toggle.setAttribute("aria-expanded", String(open));
    }
    const isOpen = () => !popover.classList.contains("d-none");

    toggle.addEventListener("click", (e) => {
        e.stopPropagation();
        setOpen(!isOpen());
    });
    popover.addEventListener("click", (e) => e.stopPropagation());
    document.addEventListener("click", () => { if (isOpen()) setOpen(false); });
    // Empty, the drop zone fills the view and browses wherever it's clicked, so
    // a click there to close the popover only closes it.
    document.addEventListener("click", (e) => {
        if (!isOpen() || !e.target.closest(".kit-drop-zone") || e.target.closest("button")) return;
        setOpen(false);
        e.stopPropagation();
    }, true);
    document.addEventListener("keydown", (e) => {
        if (e.key === "Escape" && isOpen()) { setOpen(false); e.stopPropagation(); }
    }, true);

    for (const box of kindBoxes) {
        box.addEventListener("change", () => {
            // Turning everything off would skip every file in the folder and
            // then explain why, which is technically honest and useless. The
            // last one on stays on.
            if (!kindBoxes.some(b => b.checked)) {
                box.checked = true;
                return;
            }
            save();
        });
    }
    $("scan-recursive").addEventListener("change", save);
    $("scan-symlinks").addEventListener("change", save);

    load();
}

document.addEventListener("DOMContentLoaded", async () => {
    // The frame around the two sections. The kit adds Settings (with its
    // Update and Credits tabs) and Collapse to the rail, and remembers
    // Collapse, because a narrow window is exactly where someone collapses it
    // and exactly where it would be most annoying to have to do so again.
    // Mounted first, so the page is never seen without its frame.
    shell = kit.ui.mountShell({
        title: "Diamond File Converter",
        sections: [
            { view: "convert", label: "Convert", icon: "swap_horiz", element: $("convert-view") },
            { view: "join", label: "Join", icon: "merge_type", element: $("join-view") },
        ],
        toolbar: $("toolbar"),
        credits: { logo: "assets/diamondfileconverter.png" },
        onViewChange,
        // Restart Now asks first while a conversion or a join runs: the restart would stop it.
        busy: () => (inFlight.size > 0 ? "A conversion is running." : joinRunning ? "A join is running." : null),
    });

    // The formats come last: with them a change of view draws its section
    // (onViewChange), and the drop zones it needs are made below without a wait.
    const settings = await kitApi.getSettings();
    FORMATS = await api.getFormats();
    TARGETS = FORMATS.targetsByExt;
    DESCRIPTORS = FORMATS.descriptors;

    if (settings?.scan) scanPrefs = { ...scanPrefs, ...settings.scan };
    setupScanOptions();
    setupJoin();

    // Files dropped anywhere in Convert, and the empty grid's drop zone, from
    // the kit: it counts drags in and out across children (v1's highlight
    // flickered), takes each File's path one at a time, and guards the page
    // against a stray drop navigating the window to the file. Join takes its
    // own (setupJoin). While files are over Convert, it's lit (.drag-over), so
    // a grid with cards is the target too.
    convertZone = kit.ui.dropZone($("convert-view"), {
        onPaths: (paths) => ingestFromAnywhere(paths),
        icon: "swap_horiz",
        label: "Drag & Drop Files or Folders Here",
        onBrowse: () => browseFiles(),
    }).zone;
    $("convert-box").prepend(convertZone);

    // The header's Add Files and Add Folder serve both sections, so they take
    // the same reading as a drop: whichever section is showing gets the files.
    // Settings isn't one, so files arriving there go to Convert, shown.
    function takePaths(paths) {
        if (currentView === "join") addJoinPaths(paths);
        else ingestFromAnywhere(paths);
    }
    async function browseFiles() {
        const filePaths = await api.browseFiles();
        if (filePaths) takePaths(filePaths);
    }
    async function browseFolder() {
        const folders = await api.browseFolder();
        if (folders) takePaths(folders);
    }

    $("btn-add-files").addEventListener("click", browseFiles);
    $("btn-add-folder").addEventListener("click", browseFolder);

    actionBar = kit.ui.actionBar({
        run: { label: "Convert", onClick: startConversion },
        abort: { onClick: cancelConversions },
        clear: {
            onClick: () => {
                jobs = [];
                lastRun = [];
                clearSelection();
                render();
            },
        },
        progressLabel: "Converting",
    });
    $("action-bar").append(actionBar.element);

    // An empty value is the placeholder, which clears the target across the
    // selection — pass it through rather than ignoring it.
    $("bulk-target").addEventListener("change", (e) => {
        setTarget(bulkScope().map(j => j.id), e.target.value);
    });
    $("bulk-remove").addEventListener("click", () => removeJobs([...selection]));
    $("bulk-deselect").addEventListener("click", clearSelection);
    // Bulk Edit lives in the selection bar and follows the same scope rule as
    // the format dropdown beside it: the selection, or everything when nothing
    // is selected.
    $("bulk-edit").addEventListener("click", () => {
        openJobModal(bulkScope().map(j => j.id));
    });

    $("jm-target").addEventListener("change", syncModalControls);

    // syncModalControls rebuilds these selects from dataset.wanted, which was
    // only ever written when the dialog opened. Picking a codec therefore
    // survived only until the next rebuild — which the pick itself triggers —
    // so the control snapped back to "Format default" and the codec was
    // dropped on Apply. Worse, the effective codec then fell back to the
    // container's own default (mpeg4 for AVI), which has no constant-quality
    // mode, so Quality looked permanently stuck on "Target bitrate".
    // Registered before the sync listener so the pick is recorded first.
    for (const id of ["jm-vcodec", "jm-acodec", "jm-encpreset"]) {
        $(id).addEventListener("change", (e) => { e.target.dataset.wanted = e.target.value; });
    }

    for (const id of ["jm-vmode", "jm-amode", "jm-vcodec", "jm-acodec", "jm-quality-mode", "jm-routing"]) {
        $(id).addEventListener("change", syncModalControls);
    }
    initTrimSlider();
    initFramesChoice();
    for (const id of ["jm-crf", "jm-vbitrate", "jm-width", "jm-height", "jm-fit", "jm-fps",
                      "jm-abitrate", "jm-arate", "jm-achannels", "jm-encpreset",
                      "jm-name", "jm-conflict"]) {
        $(id).addEventListener("input", schedulePreview);
        $(id).addEventListener("change", schedulePreview);
    }
    $("jm-iquality").addEventListener("input", (e) => {
        $("jm-iquality-value").textContent = e.target.value;
        schedulePreview();
    });
    $("jm-outdir-browse").addEventListener("click", async () => {
        const dir = await api.chooseOutput();
        if (dir) { $("jm-outdir").value = dir; schedulePreview(); }
    });
    $("jm-apply").addEventListener("click", applyJobModal);

    $("bulk-select-all").addEventListener("change", (e) => {
        if (e.target.checked) selectAll();
        else clearSelection();
    });

    // Clicking the grid background clears the selection.
    $("convert-box").addEventListener("click", (e) => {
        if (e.target === $("convert-box") || e.target === $("job-grid")) clearSelection();
    });

    // The grid's own keys, through the kit's guard: never while someone types
    // in a field (a select or a checkbox isn't one: a select keeps the focus
    // after a choice, and used to eat the next Escape, Delete or Ctrl+A), never
    // while a prompt or the settings dialog owns the keyboard (or Delete would
    // remove the very cards being edited behind it), and only while Convert,
    // the grid's section, shows.
    kit.keys.onKey((e) => {
        if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "a") {
            e.preventDefault();
            selectAll();
        } else if (e.key === "Delete" && selection.size > 0 && !converting && !selectedJobs().some(j => inFlight.has(j.id))) {
            e.preventDefault();
            removeJobs([...selection]);
        } else if (e.key === "Escape") {
            clearSelection();
        }
    }, { view: "convert" });

    render();
});

// Progress carries a jobId, so it lands on the right card. v1 pushed a bare
// integer with no way to tell which file it belonged to.
api.onJobProgress(({ jobId, percent }) => {
    // A join is a job too, and it is the only one with no card to land on.
    if (jobId === joinRunning) {
        // null when the length isn't known: the bar slides instead of reading "null%".
        if (joinProgress) setJoinProgress(typeof percent === "number" ? percent : null);
        return;
    }
    const job = findJob(jobId);
    if (!job) return;
    job.progress = percent;
    updateCard(job);
});

api.onJobStatus(({ jobId, status }) => {
    const job = findJob(jobId);
    if (!job || status === undefined) return;
    if (status === "running") {
        job.status = "running";
        updateCard(job);
    }
});

/** Files for Convert, from wherever they came: shown on Convert if Settings is showing. */
function ingestFromAnywhere(paths) {
    if (currentView === "settings") shell?.showView("convert");
    ingestPaths(paths);
}

// "Open with", a second launch, and the menu's Open Files and Open Folder:
// the kit gathers them and pushes them here (files:opened).
kitApi.onFilesOpened((filePaths) => {
    ingestFromAnywhere(Array.isArray(filePaths) ? filePaths : [filePaths]);
});

// "File Already Exists", asked by main mid-batch: a prompt in the page, from
// the kit (kit.ui.confirm()'s batch form), one at a time. Escape, the backdrop
// and the close button mean Cancel All, as v1's box did; Save as New is the
// safe answer, and takes the focus.
api.onConflictAsk(async ({ id, name, isDirectory, source }) => {
    const answer = await kit.ui.confirm({
        title: "File Already Exists",
        body: `${name} already exists.`,
        // Overwrite replaces a folder with everything in it.
        detail: (isDirectory ? "It's a folder. " : "") + (source ? `You're converting ${source}.` : "You're joining clips."),
        icon: "file_copy",
        choices: [
            { value: "cancelAll", label: "Cancel All" },
            { value: "skip", label: "Skip This File" },
            { value: "overwrite", label: "Overwrite" },
            { value: "unique", label: "Save as New" },
        ],
        cancel: "cancelAll",
        defaultChoice: "unique",
        applyToAll: true,
    });
    api.answerConflict(id, answer);
});
