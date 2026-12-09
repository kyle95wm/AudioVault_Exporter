// AudioVault Exporter: browser port of adv_export.sh
// https://github.com/kyle95wm/audiovault_tools/blob/main/adv_export.sh
//
// Everything runs locally through ffmpeg.wasm. Input files are mounted read-only
// (WORKERFS), so large videos are read in pieces rather than copied into memory.

import { FFmpeg } from "./vendor/ffmpeg/index.js";

const CORE_URL = new URL("./vendor/core/ffmpeg-core.js", import.meta.url).href;
const WASM_URL = new URL("./vendor/core/ffmpeg-core.wasm", import.meta.url).href;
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
ffmpeg.on("log", ({ message }) => logListener?.(message));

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
      const t = /time=(\d+):(\d+):(\d+(?:\.\d+)?)/.exec(m);
      if (t && item.probe.duration) {
        const secs = +t[1] * 3600 + +t[2] * 60 + +t[3];
        onProgress(Math.min(1, secs / item.probe.duration));
      }
    };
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
    }
  });
}

// ---------------------------------------------------------------------------
// UI

const $ = (id) => document.getElementById(id);
const els = {
  drop: $("drop"),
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

function setStatus(text, isError = false) {
  els.status.textContent = text;
  els.status.classList.toggle("error", isError);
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
  const parts = [`${i}) ${s.codec}, ${s.channels ?? "?"} ch`];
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
  let cls, badge;
  const body = [];

  if (item.status === "probing") {
    cls = "";
    badge = "Reading";
    body.push(el("p", {}, "Reading file details…"));
  } else if (item.status === "error") {
    cls = "skip";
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
      row(many ? el("label", { for: selectId }, "Audio track") : "Audio track", streamValue),
    ];

    if (plan.skip) {
      cls = "skip";
      badge = "Skip";
      rows.push(row("Reason", plan.skip));
    } else {
      cls = { done: "done", failed: "failed" }[item.status] ?? "ok";
      badge = { done: "Done", failed: "Failed", converting: "Converting", queued: "Queued" }[item.status] ?? "OK";
      rows.push(
        row("Channels", `${plan.ch} ch, layout ${plan.layout || "unknown"}`),
        row("Bitrate", `source ${plan.srcKbps ?? "unknown"} kbps → MP3 CBR ${plan.bitrate}`),
        row("Output", plan.out),
      );
      if (plan.downmix) rows.push(row("Downmix", plan.downmix));
    }
    body.push(el("dl", {}, rows));

    if (item.status === "converting" || item.status === "queued") {
      body.push(
        el("progress", {
          max: 1,
          value: item.status === "converting" ? (item.progress ?? 0) : false,
          "aria-label": `Converting ${name}`,
        }),
      );
    }
    if (item.status === "done") {
      body.push(
        el("p", { class: "result" },
          el("a", { href: item.url, download: plan.out }, `Download ${plan.out}`),
          ` ${(item.size / 1048576).toFixed(1)} MB`,
        ),
      );
    }
    if (item.status === "failed") body.push(el("p", { class: "error-text" }, item.error));
  }

  return el(
    "li",
    { class: `file ${cls}`, "data-id": item.id },
    el("h3", {}, el("span", { class: "badge" }, badge), name),
    body,
  );
}

function update(item) {
  const old = els.list.querySelector(`li[data-id="${item.id}"]`);
  const focusedSelect = old?.contains(document.activeElement) && document.activeElement.tagName === "SELECT";
  const fresh = renderItem(item);
  if (old) old.replaceWith(fresh);
  else els.list.append(fresh);
  if (focusedSelect) fresh.querySelector("select")?.focus();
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
  const parts = [`Ready to convert: ${ready} file${ready === 1 ? "" : "s"}`];
  if (skipping) parts.push(`will skip: ${skipping}`);
  if (reading) parts.push(`still reading: ${reading}`);
  els.summary.textContent = parts.join(" · ");
  els.convert.textContent = ready > 1 ? `Convert ${ready} files` : "Convert";
  els.convert.disabled = busy || ready === 0;
  els.clear.disabled = busy;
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

  try {
    await loadEngine();
  } catch {
    added.forEach((item) => Object.assign(item, { status: "error", error: "the converter didn't load" }));
    renderAll();
    return;
  }

  for (const item of added) {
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
      });
  }
}

async function convertAll() {
  const todo = convertible();
  if (!todo.length) return;
  busy = true;
  todo.forEach((i) => (i.status = "queued"));
  renderAll();

  for (const item of todo) {
    const plan = planFor(item, opts());
    item.status = "converting";
    item.progress = 0;
    update(item);
    const bar = () => els.list.querySelector(`li[data-id="${item.id}"] progress`);
    try {
      const blob = await serial(() =>
        convert(item, plan, (p) => {
          item.progress = p;
          const b = bar();
          if (b) b.value = p;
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
  setStatus(`Finished: ${done} of ${todo.length} converted.`);
}

// Wiring
els.drop.addEventListener("click", () => els.input.click());
els.drop.addEventListener("keydown", (e) => {
  if (e.key === "Enter" || e.key === " ") {
    e.preventDefault();
    els.input.click();
  }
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
  items.forEach((i) => i.url && URL.revokeObjectURL(i.url));
  items = [];
  els.list.replaceChildren();
  setStatus("");
  updateSummary();
});
