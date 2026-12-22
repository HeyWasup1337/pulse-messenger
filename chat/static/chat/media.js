// Voice recording/playback and the photo viewer.
import { tr } from "./i18n.js";
import { h, svg, ICON, fmtDuration } from "./util.js";

export const WAVE_BARS = 40;

// ---------------------------------------------------------------- recording
export function canRecord() {
  return !!(navigator.mediaDevices?.getUserMedia && window.MediaRecorder && window.isSecureContext);
}

function pickMime() {
  const options = ["audio/webm;codecs=opus", "audio/mp4", "audio/ogg;codecs=opus", "audio/webm"];
  return options.find((m) => MediaRecorder.isTypeSupported?.(m)) || "";
}

export function downsample(levels, bars = WAVE_BARS) {
  if (!levels.length) return Array(bars).fill(2);
  const out = [];
  const step = levels.length / bars;
  for (let i = 0; i < bars; i++) {
    const slice = levels.slice(Math.floor(i * step), Math.max(Math.floor((i + 1) * step), Math.floor(i * step) + 1));
    out.push(slice.reduce((a, b) => Math.max(a, b), 0));
  }
  const peak = Math.max(...out, 0.02);
  return out.map((v) => Math.max(2, Math.round((v / peak) * 31)));
}

// Starts recording right away. Returns { stop() -> Promise<{blob, mime, duration, waveform}>, cancel() }.
export async function startRecording({ onTick } = {}) {
  const stream = await navigator.mediaDevices.getUserMedia({
    audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
  });
  const mime = pickMime();
  const rec = new MediaRecorder(stream, mime ? { mimeType: mime, audioBitsPerSecond: 32000 } : undefined);
  const chunks = [];
  rec.ondataavailable = (e) => e.data.size && chunks.push(e.data);

  const ctx = new (window.AudioContext || window.webkitAudioContext)();
  const analyser = ctx.createAnalyser();
  analyser.fftSize = 512;
  ctx.createMediaStreamSource(stream).connect(analyser);
  const buf = new Uint8Array(analyser.fftSize);
  const levels = [];
  const started = performance.now();

  // setInterval (not rAF) keeps sampling even if the tab goes to the background.
  const sampler = setInterval(() => {
    analyser.getByteTimeDomainData(buf);
    let sum = 0;
    for (const v of buf) { const x = (v - 128) / 128; sum += x * x; }
    const level = Math.sqrt(sum / buf.length);
    levels.push(level);
    onTick?.((performance.now() - started) / 1000, level);
  }, 60);

  rec.start(250);

  function cleanup() {
    clearInterval(sampler);
    stream.getTracks().forEach((t) => t.stop());
    ctx.close().catch(() => {});
  }

  return {
    stop: () => new Promise((resolve) => {
      rec.onstop = () => {
        cleanup();
        const type = (rec.mimeType || mime || "audio/webm").split(";")[0];
        resolve({
          blob: new Blob(chunks, { type }),
          mime: type,
          duration: (performance.now() - started) / 1000,
          waveform: downsample(levels),
        });
      };
      rec.stop();
    }),
    cancel() { rec.onstop = cleanup; try { rec.stop(); } catch { cleanup(); } },
  };
}

// ---------------------------------------------------------------- playback (one shared <audio>)
const audio = new Audio();
audio.preload = "none";
let current = null; // the .voice node that is playing
let raf = 0;

function paint() {
  if (!current) return;
  const dur = audio.duration && isFinite(audio.duration) ? audio.duration : Number(current.dataset.dur) || 0;
  const p = dur ? Math.min(1, audio.currentTime / dur) : 0;
  current.style.setProperty("--p", `${(p * 100).toFixed(2)}%`);
  current.querySelector(".vtime").textContent = fmtDuration(audio.paused && !p ? dur : audio.currentTime);
  if (!audio.paused) raf = requestAnimationFrame(paint);
}

function setIcon(node, playing) {
  const btn = node.querySelector(".vplay");
  btn.replaceChildren(svg(playing ? ICON.pause : ICON.play));
  btn.setAttribute("aria-label", playing ? tr("Pause") : tr("Play"));
  node.classList.toggle("playing", playing);
}

audio.addEventListener("play", () => { if (current) { setIcon(current, true); paint(); } });
audio.addEventListener("pause", () => { cancelAnimationFrame(raf); if (current) setIcon(current, false); });
audio.addEventListener("ended", () => {
  if (!current) return;
  const node = current;
  node.style.setProperty("--p", "0%");
  node.querySelector(".vtime").textContent = fmtDuration(Number(node.dataset.dur));
  node.classList.add("heard");
  current = null;
});

export function toggleVoice(node, seekRatio = null) {
  if (current !== node) {
    if (current) { audio.pause(); current.style.setProperty("--p", "0%"); current.querySelector(".vtime").textContent = fmtDuration(Number(current.dataset.dur)); }
    current = node;
    audio.src = node.dataset.url;
    audio.currentTime = 0;
  }
  if (seekRatio != null) {
    const dur = isFinite(audio.duration) && audio.duration ? audio.duration : Number(node.dataset.dur);
    const seek = () => { audio.currentTime = seekRatio * dur; paint(); };
    if (audio.readyState >= 1) seek(); else audio.addEventListener("loadedmetadata", seek, { once: true });
    if (audio.paused) audio.play().catch(() => {});
    return;
  }
  if (audio.paused) audio.play().catch(() => {}); else audio.pause();
}

export function voiceNode(att, mine) {
  const bars = (att.waveform?.length ? att.waveform : Array(WAVE_BARS).fill(4))
    .map((v) => h("i", { style: `height:${Math.max(12, (v / 31) * 100)}%` }));
  const node = h("div", { class: "voice", dataset: { url: att.url, dur: att.duration || 0 } },
    h("button", { class: "vplay", type: "button", "aria-label": tr("Play") }, svg(ICON.play)),
    h("div", { class: "vbody" },
      h("div", { class: "vwave" },
        h("div", { class: "vbars" }, bars),
        h("div", { class: "vbars fill" }, bars.map((b) => b.cloneNode()))),
      h("span", { class: "vtime" }, fmtDuration(att.duration))));
  if (mine) node.classList.add("heard");
  return node;
}

// ---------------------------------------------------------------- photo viewer
let viewer = null;
export function openViewer({ src, full, name }) {
  if (!viewer) {
    viewer = h("div", { class: "viewer", role: "dialog", "aria-modal": "true", "aria-label": tr("Photo viewer") },
      h("div", { class: "viewer-bar" },
        h("span", { class: "viewer-name" }),
        h("a", { class: "icon-btn", download: "", "aria-label": tr("Download") }, svg(ICON.download)),
        h("button", { class: "icon-btn", type: "button", "aria-label": tr("Close"), onclick: closeViewer }, svg(ICON.close))),
      h("img", { alt: "" }));
    viewer.addEventListener("click", (e) => { if (e.target === viewer || e.target.tagName === "IMG") closeViewer(); });
    document.addEventListener("keydown", (e) => { if (e.key === "Escape" && !viewer.hidden) closeViewer(); });
    viewer.hidden = true;
    document.body.append(viewer);
  }
  const img = viewer.querySelector("img");
  img.src = src;                       // the cached preview shows instantly...
  if (full && full !== src) {          // ...then swaps to the original once it's loaded
    const hi = new Image();
    hi.onload = () => { if (img.src.endsWith(src)) img.src = full; };
    hi.src = full;
  }
  viewer.querySelector(".viewer-name").textContent = name || "";
  viewer.querySelector("a").href = full || src;
  viewer.hidden = false;
  viewer.classList.remove("closing");
}

function closeViewer() {
  viewer.classList.add("closing");
  setTimeout(() => { viewer.hidden = true; viewer.classList.remove("closing"); }, 160);
}
