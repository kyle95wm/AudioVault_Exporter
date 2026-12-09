// AudioVault Exporter: browser port of adv_export.sh
// https://github.com/kyle95wm/audiovault_tools/blob/main/adv_export.sh
//
// Everything runs locally through ffmpeg.wasm. Input files are mounted read-only
// (WORKERFS), so large videos are read in pieces rather than copied into memory.

import { FFmpeg } from "./vendor/ffmpeg/index.js";

const CORE_URL = new URL("./vendor/core/ffmpeg-core.js", import.meta.url).href;
const WASM_URL = new URL("./vendor/core/ffmpeg-core.wasm", import.meta.url).href;
// Everything the converter loads, for saving it ahead of time (see the end of this file).
const VENDOR_FILES = Object.fromEntries(
  ["ffmpeg/index.js", "ffmpeg/classes.js", "ffmpeg/const.js", "ffmpeg/errors.js", "ffmpeg/types.js",
    "ffmpeg/utils.js", "ffmpeg/worker.js", "core/ffmpeg-core.js", "core/ffmpeg-core.wasm"]
    .map((f) => [f, new URL(`./vendor/${f}`, import.meta.url).href]),
);
const MOUNT = "/input";

// ---------------------------------------------------------------------------
// Rules carried over from adv_export.sh

/** choose_mp3_bitrate */
export function chooseMp3Bitrate(srcKbps) {
  if (!Number.isInteger(srcKbps)) return "128k";
  if (srcKbps >= 192) return "192k";
  if (srcKbps >= 152) return "160k";
  if (srcKbps >= 120) return "128k";
  if (srcKbps >= 88) return "96k";
  if (srcKbps >= 56) return "64k";
  return "32k";
}

/** build_pan_filter_5_1 */
export function panFilter51(withLfe) {
  return withLfe
    ? "pan=stereo|FL=0.707*FL+0.707*FC+0.5*BL+0.5*SL+0.35*LFE|FR=0.707*FR+0.707*FC+0.5*BR+0.5*SR+0.35*LFE"
    : "pan=stereo|FL=0.707*FL+0.707*FC+0.5*BL+0.5*SL|FR=0.707*FR+0.707*FC+0.5*BR+0.5*SR";
}

/** Output name: drop the extension and a trailing _stereo, add .mp3 */
export function outputName(fileName) {
  const dot = fileName.lastIndexOf(".");
  const base = dot > 0 ? fileName.slice(0, dot) : fileName;
  return base.replace(/_stereo$/i, "") + ".mp3";
}

/** pick_two_ch_or_zero (the script's --auto) */
function defaultStream(streams) {
  const i = streams.findIndex((s) => s.channels === 2);
  return i >= 0 ? i : 0;
}

/** Everything the script's overview shows for one file. */
function planFor(item, opts) {
  const s = item.probe.streams[item.streamIdx];
  if (!s) return { skip: "no audio streams found" };

  const ch = s.channels;
  if (!Number.isInteger(ch)) return { skip: "could not read channel count" };

  const layout = s.layout;
  const srcKbps = s.kbps ?? item.probe.formatKbps; // stream bitrate, else container bitrate
  const plan = {
    ch,
    layout,
    srcKbps,
    bitrate: chooseMp3Bitrate(srcKbps),
    out: outputName(item.file.name),
    pan: "",
    downmix: "",
  };

  if (ch > 2) {
    if (!opts.force) return { ...plan, skip: `${ch} channels; turn on downmix to convert` };
    if (layout.includes("5.1") || ch === 6) {
      plan.pan = panFilter51(opts.lfe);
      plan.downmix = `5.1 to stereo with the pan matrix${opts.lfe ? ", LFE included" : ""}`;
    } else {
      plan.downmix = `${ch} channels to stereo with FFmpeg's default downmix`;
    }
  }
  return plan;
}

// ---------------------------------------------------------------------------
// ffmpeg.wasm

const ffmpeg = new FFmpeg();
let loading = null;
let logListener = null;
let progressListener = null;
ffmpeg.on("log", ({ message }) => logListener?.(message));
// Progress comes from this event, not from parsing "time=" log lines: the probe
// runs with -v error and ffmpeg.wasm keeps that log level for later commands,
// so the stats lines are never printed. `time` is in microseconds.
ffmpeg.on("progress", ({ time }) => progressListener?.(time / 1e6));

function loadEngine() {
  loading ??= (async () => {
    setStatus("Loading the converter (about 30 MB, first time only)…");
    await ffmpeg.load({ coreURL: CORE_URL, wasmURL: WASM_URL });
    await ffmpeg.createDir(MOUNT);
    setStatus("");
  })().catch((err) => {
    loading = null;
    setStatus(`Couldn't load the converter: ${err.message ?? err}`, true);
    throw err;
  });
  return loading;
}

// One ffmpeg job at a time.
let queue = Promise.resolve();
function serial(job) {
  const run = queue.then(job, job);
  queue = run.catch(() => {});
  return run;
}

async function withMounted(file, fn) {
  await ffmpeg.mount("WORKERFS", { files: [file] }, MOUNT);
  try {
    return await fn(`${MOUNT}/${file.name}`);
  } finally {
    await ffmpeg.unmount(MOUNT);
  }
}

const toInt = (v) => (v != null && /^\d+$/.test(String(v)) ? Number(v) : null);

async function probe(file) {
  return withMounted(file, async (path) => {
    const out = "/probe.json";
    const errors = [];
    logListener = (m) => errors.push(m);
    try {
      await ffmpeg.ffprobe([
        "-v", "error",
        "-select_streams", "a",
        "-show_entries",
        "stream=codec_name,channels,channel_layout,bit_rate:stream_tags=language,title:format=bit_rate,duration",
        "-of", "json",
        path, "-o", out,
      ]);
      const json = JSON.parse(await ffmpeg.readFile(out, "utf8"));
      await ffmpeg.deleteFile(out);
      const streams = (json.streams ?? []).map((s) => {
        const bps = toInt(s.bit_rate);
        return {
          codec: s.codec_name ?? "unknown",
          channels: toInt(s.channels),
          layout: s.channel_layout ?? "",
          kbps: bps == null ? null : Math.floor(bps / 1000),
          language: s.tags?.language ?? "",
          title: s.tags?.title ?? "",
        };
      });
      const fbps = toInt(json.format?.bit_rate);
      return {
        streams,
        formatKbps: fbps == null ? null : Math.floor(fbps / 1000),
        duration: Number(json.format?.duration) || 0,
      };
    } catch (err) {
      throw new Error(errors.filter(Boolean).pop() || "this file couldn't be read");
    } finally {
      logListener = null;
    }
  });
}

async function convert(item, plan, onProgress) {
  return withMounted(item.file, async (path) => {
    const out = "/output.mp3";
    const log = [];
    logListener = (m) => {
      log.push(m);
      if (log.length > 40) log.shift();
    };
    if (item.probe.duration) {
      progressListener = (secs) => {
        if (secs > 0) onProgress(Math.min(1, secs / item.probe.duration));
      };
    }
    try {
      const args = ["-y", "-i", path, "-map", `0:a:${item.streamIdx}`];
      if (plan.pan) args.push("-af", plan.pan);
      args.push("-c:a", "libmp3lame", "-b:a", plan.bitrate, "-joint_stereo", "0", out);

      const code = await ffmpeg.exec(args);
      if (code !== 0) {
        const msg = log.filter((l) => /error|invalid|failed|not /i.test(l)).pop();
        throw new Error(msg || `ffmpeg exited with code ${code}`);
      }
      const data = await ffmpeg.readFile(out);
      await ffmpeg.deleteFile(out);
      return new Blob([data.buffer], { type: "audio/mpeg" });
    } finally {
      logListener = null;
      progressListener = null;
    }
  });
}

// ---------------------------------------------------------------------------
// UI

const $ = (id) => document.getElementById(id);
const els = {
  install: $("btn-install"),
  drop: $("drop"),
  choose: $("choose"),
  heading: $("overview-heading"),
  input: $("file-input"),
  surround: $("surround-options"),
  force: $("opt-force"),
  lfe: $("opt-lfe"),
  status: $("engine-status"),
  overview: $("overview"),
  list: $("file-list"),
  summary: $("summary"),
  convert: $("convert"),
  clear: $("clear"),
};

/** @type {Array<any>} */
let items = [];
let nextId = 1;
let busy = false;

const opts = () => ({ force: els.force.checked, lfe: els.lfe.checked });

// The status line is visible and is also a polite live region, so screen
// readers hear each message. Clearing it first makes a repeated message
// announce again.
function setStatus(text, isError = false) {
  els.status.classList.toggle("error", isError);
  els.status.textContent = "";
  if (text) setTimeout(() => (els.status.textContent = text), 50);
}

const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;
const channels = (n) => (n == null ? "unknown channels" : plural(n, "channel"));

// For buttons that must keep focus while unavailable: aria-disabled instead of disabled.
function setAvailable(button, available) {
  button.setAttribute("aria-disabled", String(!available));
}

function el(tag, attrs = {}, ...children) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === "class") node.className = v;
    else if (k.startsWith("on")) node.addEventListener(k.slice(2), v);
    else if (v !== false && v != null) node.setAttribute(k, v === true ? "" : v);
  }
  node.append(...children.flat(Infinity).filter((c) => c != null && c !== false));
  return node;
}

function streamLabel(s, i) {
  const parts = [`Track ${i + 1}: ${s.codec}, ${channels(s.channels)}`];
  if (s.layout) parts.push(`, ${s.layout}`);
  if (s.kbps != null) parts.push(` @ ${s.kbps} kbps`);
  if (s.language) parts.push(` [${s.language}]`);
  if (s.title) parts.push(` - ${s.title}`);
  return parts.join("");
}

function row(label, ...value) {
  return [el("dt", {}, label), el("dd", {}, ...value)];
}

function renderItem(item) {
  const name = item.file.name;
  let badge;
  const body = [];

  if (item.status === "probing") {
    badge = "Reading";
    body.push(el("p", {}, "Reading file details…"));
  } else if (item.status === "error") {
    badge = "Skip";
    body.push(el("dl", {}, row("Reason", item.error)));
  } else {
    const plan = planFor(item, opts());
    item.plan = plan;
    const many = item.probe.streams.length > 1;
    const selectId = `stream-${item.id}`;

    const streamValue = many
      ? el(
          "select",
          {
            id: selectId,
            "data-id": item.id,
            disabled: busy || item.status === "done",
            onchange: (e) => {
              item.streamIdx = Number(e.target.value);
              update(item);
              updateSummary();
            },
          },
          item.probe.streams.map((s, i) =>
            el("option", { value: i, selected: i === item.streamIdx }, streamLabel(s, i)),
          ),
        )
      : item.probe.streams[0]
        ? streamLabel(item.probe.streams[0], 0)
        : "none";

    const rows = [
      row(
        many ? el("label", { for: selectId }, "Audio track", el("span", { class: "sr-only" }, ` for ${name}`)) : "Audio track",
        streamValue,
      ),
    ];

    if (plan.skip) {
      badge = "Skip";
      rows.push(row("Reason", plan.skip));
    } else {
      badge = { done: "Done", failed: "Failed", converting: "Converting", queued: "Queued" }[item.status] ?? "OK";
      rows.push(
        row("Channels", `${channels(plan.ch)}, layout ${plan.layout || "unknown"}`),
        row(
          "Bitrate",
          `source ${plan.srcKbps ?? "unknown"} kbps `,
          el("span", { "aria-hidden": "true" }, "→"),
          el("span", { class: "sr-only" }, "becomes"),
          ` MP3 CBR ${plan.bitrate}`,
        ),
        row("Output", plan.out),
      );
      if (plan.downmix) rows.push(row("Downmix", plan.downmix));
    }
    body.push(el("dl", {}, rows));

    if (item.status === "converting" || item.status === "queued") {
      body.push(
        el("progress", {
          max: 1,
          // No value = indeterminate: used while queued, or when the length is unknown.
          value: item.status === "converting" && item.probe.duration ? (item.progress ?? 0) : false,
          "aria-label": item.status === "converting" ? `Converting ${name}` : `${name} is waiting`,
        }),
      );
    }
    if (item.status === "done") {
      body.push(
        el("p", { class: "result" },
          el("a", { href: item.url, download: plan.out },
            `Download ${plan.out} (${(item.size / 1048576).toFixed(1)} MB)`),
        ),
      );
    }
    if (item.status === "failed") body.push(el("p", { class: "error-text" }, `Error: ${item.error}`));
  }

  return [
    el("h3", {},
      el("span", {}, name),
      el("span", { class: "badge" }, el("span", { class: "sr-only" }, ", "), badge),
    ),
    body,
  ];
}

// The <li> stays in place and only its contents change, so a screen reader's
// reading position in the list isn't lost when an item updates.
function update(item) {
  let li = els.list.querySelector(`li[data-id="${item.id}"]`);
  if (!li) {
    li = el("li", { "data-id": item.id });
    els.list.append(li);
  }
  const focusedSelect = li.contains(document.activeElement) && document.activeElement.tagName === "SELECT";
  const content = renderItem(item);
  li.replaceChildren(...content.flat(Infinity));
  li.className = `file ${statusClass(item)}`;
  if (focusedSelect) li.querySelector("select")?.focus();
}

function statusClass(item) {
  if (item.status === "probing") return "";
  if (item.status === "error") return "skip";
  if (planFor(item, opts()).skip) return "skip";
  return { done: "done", failed: "failed" }[item.status] ?? "ok";
}

function convertible() {
  return items.filter((i) => i.status === "ready" && !planFor(i, opts()).skip);
}

function updateSummary() {
  els.overview.hidden = items.length === 0;
  // Only offer the downmix options once a file with a >2-channel track is selected.
  els.surround.hidden = !items.some(
    (i) => i.probe && i.status !== "error" && i.probe.streams[i.streamIdx]?.channels > 2,
  );
  const ready = convertible().length;
  const skipping = items.filter(
    (i) => i.status === "error" || (i.status === "ready" && planFor(i, opts()).skip),
  ).length;
  const reading = items.filter((i) => i.status === "probing").length;
  const parts = [`Ready to convert: ${plural(ready, "file")}`];
  if (skipping) parts.push(`will skip: ${skipping}`);
  if (reading) parts.push(`still reading: ${reading}`);
  els.summary.textContent = parts.join(", ") + ".";
  els.convert.textContent = busy ? "Converting…" : ready > 1 ? `Convert ${ready} files` : "Convert";
  setAvailable(els.convert, !busy && ready > 0);
  setAvailable(els.clear, !busy);
  els.list.setAttribute("aria-busy", String(reading > 0));
}

/** A short spoken summary once every file has been read. */
function readSummary(surroundWasHidden) {
  const ready = convertible().length;
  const skipping = items.filter(
    (i) => i.status === "error" || (i.status === "ready" && planFor(i, opts()).skip),
  ).length;
  let msg = `${plural(ready, "file")} ready to convert`;
  if (skipping) msg += `, ${skipping} will be skipped`;
  msg += ".";
  if (surroundWasHidden && !els.surround.hidden) {
    msg += " A surround track was found: the downmix option is now shown under Your files.";
  }
  setStatus(msg);
}

function renderAll() {
  items.forEach(update);
  updateSummary();
}

async function addFiles(fileList) {
  const files = [...fileList];
  if (!files.length) return;
  const added = files.map((file) => ({ id: nextId++, file, status: "probing" }));
  items.push(...added);
  added.forEach(update);
  updateSummary();
  setStatus(`Reading ${plural(added.length, "file")}…`);
  const surroundWasHidden = els.surround.hidden;

  try {
    await loadEngine();
  } catch {
    added.forEach((item) => Object.assign(item, { status: "error", error: "the converter didn't load" }));
    renderAll();
    return;
  }

  const reads = added.map((item) =>
    serial(() => probe(item.file))
      .then((p) => {
        item.probe = p;
        item.streamIdx = defaultStream(p.streams);
        item.status = "ready";
      })
      .catch((err) => {
        item.status = "error";
        item.error = err.message;
      })
      .finally(() => {
        update(item);
        updateSummary();
      }),
  );
  await Promise.all(reads);
  if (!items.some((i) => i.status === "probing")) readSummary(surroundWasHidden);
}

async function convertAll() {
  if (busy) return;
  const todo = convertible();
  if (!todo.length) {
    setStatus("There's nothing to convert yet.");
    return;
  }
  busy = true;
  todo.forEach((i) => (i.status = "queued"));
  renderAll();

  for (const [n, item] of todo.entries()) {
    const plan = planFor(item, opts());
    item.status = "converting";
    item.progress = 0;
    update(item);
    const of = todo.length > 1 ? ` (${n + 1} of ${todo.length})` : "";
    setStatus(`Converting ${item.file.name}${of}…`);
    let spoken = 0; // announce every 25% so long files don't go quiet
    const bar = () => els.list.querySelector(`li[data-id="${item.id}"] progress`);
    try {
      const blob = await serial(() =>
        convert(item, plan, (p) => {
          item.progress = p;
          const b = bar();
          if (b) b.value = p;
          const quarter = Math.floor(p * 4) * 25;
          if (quarter > spoken && quarter < 100) {
            spoken = quarter;
            setStatus(`${item.file.name}: ${quarter}% converted.`);
          }
        }),
      );
      item.url = URL.createObjectURL(blob);
      item.size = blob.size;
      item.status = "done";
    } catch (err) {
      item.status = "failed";
      item.error = err.message ?? String(err);
    }
    update(item);
  }

  busy = false;
  renderAll();
  const done = todo.filter((i) => i.status === "done").length;
  const failed = todo.length - done;
  let msg = `Finished: ${done} of ${todo.length} converted.`;
  if (done) msg += ` Download ${done === 1 ? "link is" : "links are"} in the list under Your files.`;
  if (failed) msg += ` ${plural(failed, "file")} failed; the error is shown with each one.`;
  setStatus(msg, failed > 0 && done === 0);
}

// Wiring
els.choose.addEventListener("click", () => els.input.click());
// Mouse users can also click anywhere in the drop area.
els.drop.addEventListener("click", (e) => {
  if (e.target !== els.choose) els.input.click();
});
els.input.addEventListener("change", () => {
  addFiles(els.input.files);
  els.input.value = "";
});
["dragenter", "dragover"].forEach((t) =>
  els.drop.addEventListener(t, (e) => {
    e.preventDefault();
    els.drop.classList.add("dragging");
  }),
);
["dragleave", "drop"].forEach((t) =>
  els.drop.addEventListener(t, () => els.drop.classList.remove("dragging")),
);
els.drop.addEventListener("drop", (e) => {
  e.preventDefault();
  addFiles(e.dataTransfer.files);
});

els.force.addEventListener("change", () => {
  els.lfe.disabled = !els.force.checked;
  if (!els.force.checked) els.lfe.checked = false;
  renderAll();
});
els.lfe.addEventListener("change", renderAll);
els.convert.addEventListener("click", convertAll);
els.clear.addEventListener("click", () => {
  if (busy) return;
  items.forEach((i) => i.url && URL.revokeObjectURL(i.url));
  items = [];
  els.list.replaceChildren();
  updateSummary();
  // The list (and this button) just disappeared, so put focus somewhere useful.
  els.choose.focus();
  setStatus("List cleared.");
});

// ---------------------------------------------------------------------------
// Installing as an app, opening files from the computer, and offline use

// Chrome and Edge fire beforeinstallprompt only when the page can be installed
// and isn't already, so the button stays hidden everywhere else (Safari,
// Firefox, and the installed app itself).
let installPrompt = null;
const standalone = window.matchMedia("(display-mode: standalone)").matches;

window.addEventListener("beforeinstallprompt", (e) => {
  e.preventDefault(); // show our own button instead of the browser's mini bar
  installPrompt = e;
  if (!standalone) els.install.hidden = false;
});

window.addEventListener("appinstalled", () => {
  installPrompt = null;
  // Don't leave focus on a button that's about to disappear.
  if (document.activeElement === els.install) els.choose.focus();
  els.install.hidden = true;
  setStatus("AudioVault Exporter is installed. You can open it from your apps, and use Open With on audio and video files.");
  saveConverterForOffline();
});

els.install.addEventListener("click", async () => {
  if (!installPrompt) {
    setStatus("Your browser isn't offering to install right now. Reload the page to try again, or look for Install in the browser's address bar or menu.");
    return;
  }
  const prompt = installPrompt;
  installPrompt = null; // each prompt can only be shown once
  try {
    await prompt.prompt();
    const { outcome } = await prompt.userChoice;
    if (outcome === "dismissed") setStatus("Install cancelled.");
    // Accepted: appinstalled hides the button and announces.
  } catch (err) {
    console.warn("[AudioVault Exporter] Install prompt failed:", err);
    setStatus("Couldn't start installing the app.");
  }
});

// Files opened with the installed app from Finder, Explorer or the desktop
// ("Open with", double-click, or dragging onto the app's icon). With
// launch_handler focus-existing, files opened while the app is already open
// arrive here too, and are added to the list.
if ("launchQueue" in window) {
  window.launchQueue.setConsumer(async (params) => {
    if (!params.files?.length) return;
    try {
      addFiles(await Promise.all(params.files.map((handle) => handle.getFile())));
    } catch (err) {
      console.error(err);
      setStatus("Couldn't open the files from your computer.", true);
    }
  });
}

// The service worker saves the page's files on the first visit and the
// converter the first time it loads (see sw.js). The installed app also
// fetches the converter in the background, so it works offline even before
// the first conversion.
function saveConverterForOffline() {
  navigator.serviceWorker?.ready
    .then(() => Promise.all(
      [...Object.values(VENDOR_FILES)].map((url) => fetch(url).then((r) => r.ok && r.arrayBuffer())),
    ))
    .catch((err) => console.warn("[AudioVault Exporter] Couldn't save the converter for offline use:", err));
}

if ("serviceWorker" in navigator && location.protocol !== "file:") {
  navigator.serviceWorker.register(new URL("./sw.js", import.meta.url))
    .then(() => standalone && saveConverterForOffline())
    .catch((err) => console.warn("[AudioVault Exporter] Offline support unavailable:", err));
}
