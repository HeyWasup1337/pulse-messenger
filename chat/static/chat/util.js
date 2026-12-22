// Small shared helpers: DOM, HTTP, formatting, icons.

import { LANG, tr, trn } from "./i18n.js";

export const $ = (id) => document.getElementById(id);

export function h(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (v == null || v === false) continue;
    if (k === "class") node.className = v;
    else if (k === "dataset") Object.assign(node.dataset, v);
    else if (k === "style") node.style.cssText = v;
    else if (k.startsWith("on")) node.addEventListener(k.slice(2), v);
    else if (k in node && typeof v !== "string") node[k] = v;
    else node.setAttribute(k, v === true ? "" : v);
  }
  for (const c of children.flat()) if (c != null && c !== false) node.append(c);
  return node;
}

export function csrf() {
  const m = document.cookie.match(/(?:^|; )csrftoken=([^;]+)/);
  return m ? decodeURIComponent(m[1]) : "";
}

export async function api(path, { method = "GET", body, form } = {}) {
  const headers = {};
  if (method !== "GET") headers["X-CSRFToken"] = csrf();
  if (body) headers["Content-Type"] = "application/json";
  const res = await fetch(path, {
    method, credentials: "same-origin", headers,
    body: form || (body ? JSON.stringify(body) : undefined),
  });
  if (res.status === 401) { location.href = "/login/"; throw new Error("auth"); }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(data.message || data.error || res.statusText), { data, status: res.status });
  return data;
}

// Upload with progress (fetch can't report upload progress yet).
export function upload(path, form, onProgress) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open("POST", path);
    xhr.setRequestHeader("X-CSRFToken", csrf());
    xhr.responseType = "json";
    xhr.upload.onprogress = (e) => e.lengthComputable && onProgress?.(e.loaded / e.total);
    xhr.onload = () => {
      if (xhr.status === 401) { location.href = "/login/"; return; }
      if (xhr.status >= 200 && xhr.status < 300) resolve(xhr.response);
      else reject(new Error(xhr.response?.message || tr("Couldn’t send the file")));
    };
    xhr.onerror = () => reject(new Error(tr("No connection")));
    xhr.send(form);
  });
}

export const uuid = () => (crypto.randomUUID ? crypto.randomUUID() :
  "10000000-1000-4000-8000-100000000000".replace(/[018]/g, (c) =>
    (c ^ (crypto.getRandomValues(new Uint8Array(1))[0] & (15 >> (c / 4)))).toString(16)));

// Everyone gets one flat colour (background, text on it), used for the avatar, the name and quotes.
const TINTS = [
  ["#2743b8", "#fff"], ["#f2b134", "#14203f"], ["#1c7a73", "#fff"], ["#b8562a", "#fff"],
  ["#9cc4e4", "#14203f"], ["#5b6b2f", "#fff"], ["#d59ad0", "#14203f"], ["#4a5268", "#fff"],
];
export function tint(id) {
  const [bg, fg] = TINTS[(Number(id) || 0) % TINTS.length];
  return `--tint:${bg};--on-tint:${fg}`;
}

export function initials(name) {
  const parts = String(name || "?").trim().split(/\s+/);
  return ((parts[0]?.[0] || "?") + (parts[1]?.[0] || "")).toUpperCase();
}

export function paintAvatar(node, who, { online = false, group = false } = {}) {
  const img = who?.avatar;
  node.classList.toggle("has-img", !!img);
  node.style.backgroundImage = img ? `url("${img}")` : "";
  node.textContent = img ? "" : group ? "" : initials(who?.name);
  if (group && !img) node.replaceChildren(svg(ICON.group));
  for (const pair of tint(who?.id).split(";")) node.style.setProperty(...pair.split(":"));
  node.classList.toggle("group", !!group);
  node.classList.toggle("online", !!online);
  return node;
}

export const avatar = (who, opts = {}) => paintAvatar(h("span", { class: `avatar ${opts.size || ""}` }), who, opts);

const LOCALE = LANG === "ru" ? "ru-RU" : "en-GB"; // 24-hour time in both: it has to fit the axis
export const fmtTime = new Intl.DateTimeFormat(LOCALE, { hour: "2-digit", minute: "2-digit" });
const fmtDay = new Intl.DateTimeFormat(LOCALE, { day: "numeric", month: "long" });
const fmtDayYear = new Intl.DateTimeFormat(LOCALE, { day: "numeric", month: "long", year: "numeric" });
const fmtShort = new Intl.DateTimeFormat(LOCALE, { day: "numeric", month: "short" });
export const dayKey = (d) => `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`;
export const sameDay = (a, b) => dayKey(a) === dayKey(b);

export function dayLabel(d) {
  const today = new Date();
  const yesterday = new Date(today); yesterday.setDate(today.getDate() - 1);
  if (sameDay(d, today)) return tr("Today");
  if (sameDay(d, yesterday)) return tr("Yesterday");
  return (d.getFullYear() === today.getFullYear() ? fmtDay : fmtDayYear).format(d);
}

export function listTime(iso) {
  const d = new Date(iso);
  return sameDay(d, new Date()) ? fmtTime.format(d) : fmtShort.format(d);
}

// "last seen 5 minutes ago", "last seen yesterday at 21:40" ...
export function lastSeenText(iso) {
  if (!iso) return tr("offline");
  const d = new Date(iso);
  const mins = Math.floor((Date.now() - d) / 60000);
  if (mins < 1) return tr("last seen just now");
  if (mins < 60) return trn(mins, "last seen {n} minute ago", "last seen {n} minutes ago");
  const today = new Date();
  const yesterday = new Date(today); yesterday.setDate(today.getDate() - 1);
  if (sameDay(d, today)) return tr("last seen today at {time}", { time: fmtTime.format(d) });
  if (sameDay(d, yesterday)) return tr("last seen yesterday at {time}", { time: fmtTime.format(d) });
  return tr("last seen {date}", { date: fmtShort.format(d) });
}

export function fmtBytes(n) {
  if (n < 1024) return tr("{n} B", { n });
  if (n < 1024 ** 2) return tr("{n} KB", { n: (n / 1024).toFixed(n < 10240 ? 1 : 0) });
  if (n < 1024 ** 3) return tr("{n} MB", { n: (n / 1024 ** 2).toFixed(1) });
  return tr("{n} GB", { n: (n / 1024 ** 3).toFixed(1) });
}

export function fmtDuration(sec) {
  sec = Math.max(0, Math.round(sec || 0));
  return `${Math.floor(sec / 60)}:${String(sec % 60).padStart(2, "0")}`;
}

// Length of a pause in minutes: "40 min", "3 h", "2 h 15 min".
export function fmtPause(mins) {
  const hours = Math.floor(mins / 60), rest = Math.floor(mins % 60);
  if (!hours) return tr("{m} min", { m: rest });
  return hours >= 6 || !rest ? tr("{h} h", { h: hours }) : tr("{h} h {m} min", { h: hours, m: rest });
}

const URL_RE = /\bhttps?:\/\/[^\s<>"']+[^\s<>"'.,;:!?)\]]|(?<![\w@])@[A-Za-z0-9_.+-]{2,150}/g;
export const EMOJI_ONLY_RE = /^(?:\p{Extended_Pictographic}(?:️|‍\p{Extended_Pictographic}|\p{Emoji_Modifier})*\s*){1,3}$/u;

// Text nodes plus <a> elements; user text never goes through innerHTML.
export function richText(target, text) {
  let last = 0;
  for (const m of text.matchAll(URL_RE)) {
    if (m.index > last) target.append(text.slice(last, m.index));
    if (m[0][0] === "@") target.append(h("span", { class: "mention" }, m[0]));
    else target.append(h("a", { href: m[0], target: "_blank", rel: "noopener noreferrer" }, m[0]));
    last = m.index + m[0].length;
  }
  if (last < text.length) target.append(text.slice(last));
  return target;
}

export function svg(path, cls = "") {
  const s = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  s.setAttribute("viewBox", "0 0 24 24");
  s.setAttribute("aria-hidden", "true");
  if (cls) s.setAttribute("class", cls);
  s.innerHTML = path; // static markup from ICON only
  return s;
}

export const ICON = {
  sent: '<path d="M5 12.5l4.5 4.5L19 7.5"/>',
  read: '<path d="M2.5 12.5L7 17l9.5-9.5M12 15.5l1.5 1.5L23 7.5"/>',
  clock: '<circle cx="12" cy="12" r="8"/><path d="M12 8v4l2.5 2"/>',
  error: '<circle cx="12" cy="12" r="9"/><path d="M12 7.5v5.5M12 16.5v.01"/>',
  reply: '<path d="M9 14L4 9l5-5"/><path d="M4 9h10a6 6 0 0 1 6 6v5"/>',
  edit: '<path d="M4 20h4L19 9l-4-4L4 16z"/><path d="M13.5 6.5l4 4"/>',
  copy: '<rect x="9" y="9" width="11" height="11" rx="2"/><path d="M5 15V6a2 2 0 0 1 2-2h8"/>',
  trash: '<path d="M4 7h16M10 11v6M14 11v6M6 7l1 12a2 2 0 0 0 2 2h6a2 2 0 0 0 2-2l1-12M9 7V4h6v3"/>',
  close: '<path d="M6 6l12 12M18 6L6 18"/>',
  file: '<path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z"/><path d="M14 3v5h5"/>',
  download: '<path d="M12 4v11M7 10l5 5 5-5M5 20h14"/>',
  play: '<path d="M8 5.5v13l11-6.5z" fill="currentColor"/>',
  pause: '<path d="M8 5v14M16 5v14" stroke-width="3.2"/>',
  mic: '<rect x="9" y="3" width="6" height="12" rx="3"/><path d="M5 11a7 7 0 0 0 14 0M12 18v3"/>',
  clip: '<path d="M20 11.5l-8.3 8.3a5 5 0 0 1-7.1-7.1l8.7-8.7a3.4 3.4 0 0 1 4.8 4.8l-8.6 8.6a1.7 1.7 0 0 1-2.4-2.4l7.9-7.9"/>',
  group: '<circle cx="9" cy="8" r="3.2"/><path d="M3 20a6 6 0 0 1 12 0"/><circle cx="17" cy="9" r="2.6"/><path d="M15.5 14.2A5 5 0 0 1 21 19"/>',
  groupAdd: '<circle cx="9" cy="8" r="3.2"/><path d="M3 20a6 6 0 0 1 12 0M18 8v6M15 11h6"/>',
  check: '<path d="M5 12.5l4.5 4.5L19 7.5"/>',
  leave: '<path d="M15 4h3a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2h-3M10 17l-5-5 5-5M5 12h11"/>',
  bell: '<path d="M6 16V11a6 6 0 0 1 12 0v5l2 2H4z"/><path d="M10 21h4"/>',
  camera: '<path d="M4 8h3l2-3h6l2 3h3v11H4z"/><circle cx="12" cy="13" r="3.5"/>',
  send: '<path d="M4 12l16-8-6 16-2.5-6.5z"/>',
  pin: '<path d="M14 3l7 7-3 1-4 4 1 5-2 1-4-4-5 5M9 11L4 13l7 7"/>',
  forward: '<path d="M15 5l6 6-6 6"/><path d="M21 11H10a6 6 0 0 0-6 6v2"/>',
  smile: '<circle cx="12" cy="12" r="9"/><path d="M8.5 14.5a4.5 4.5 0 0 0 7 0M9 9.5v.01M15 9.5v.01"/>',
  mute: '<path d="M6 16V11a6 6 0 0 1 9.5-4.9M18 11v5l2 2H8"/><path d="M10 21h4M3 3l18 18"/>',
  archive: '<rect x="3" y="4" width="18" height="5" rx="1"/><path d="M5 9v10a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1V9M10 13h4"/>',
  up: '<path d="M6 15l6-6 6 6"/>',
  down: '<path d="M6 9l6 6 6-6"/>',
  phone: '<path d="M5 4h4l2 5-2.5 1.5a11 11 0 0 0 5 5L15 13l5 2v4a2 2 0 0 1-2 2A16 16 0 0 1 3 6a2 2 0 0 1 2-2"/>',
  video: '<rect x="3" y="6" width="13" height="12" rx="2"/><path d="M16 10l5-3v10l-5-3"/>',
  search: '<circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/>',
  lock: '<rect x="5" y="11" width="14" height="10" rx="2"/><path d="M8 11V8a4 4 0 0 1 8 0v3"/>',
  megaphone: '<path d="M3 10v4h3l8 5V5L6 10zM17.5 9a4 4 0 0 1 0 6M6 14l1.5 5h2.5l-1-5"/>',
  timer: '<circle cx="12" cy="13" r="8"/><path d="M12 9v4l2 2M9 3h6"/>',
  link: '<path d="M10 14a4 4 0 0 0 5.7 0l3-3a4 4 0 0 0-5.7-5.7l-1 1M14 10a4 4 0 0 0-5.7 0l-3 3a4 4 0 0 0 5.7 5.7l1-1"/>',
  hangup: '<path d="M3 15.5c5-5 13-5 18 0l-2.5 2.5-3.5-1.5v-3a10 10 0 0 0-6 0v3L5.5 18z"/>',
  micOff: '<path d="M15 10V6a3 3 0 0 0-5.6-1.5M9 9v2a3 3 0 0 0 4.7 2.5M5 11a7 7 0 0 0 11.4 5.4M19 11a7 7 0 0 1-.5 2.6M12 18v3M3 3l18 18"/>',
  videoOff: '<path d="M16 10l5-3v10l-5-3M7 6h7a2 2 0 0 1 2 2v7M16 18H5a2 2 0 0 1-2-2V8M3 3l18 18"/>',
  screen: '<rect x="3" y="4" width="18" height="12" rx="2"/><path d="M8 20h8M12 16v4M12 13V7M9 10l3-3 3 3"/>',
  flip: '<path d="M4 8h3l2-3h6l2 3h3v11H4z"/><path d="M9 13a3 3 0 0 1 5.2-2M15 13a3 3 0 0 1-5.2 2M14 9v2h-2M10 17v-2h2"/>',
  minimize: '<path d="M9 4v5H4M15 4v5h5M9 20v-5H4M15 20v-5h5"/>',
  callIn: '<path d="M5 4h4l2 5-2.5 1.5a11 11 0 0 0 5 5L15 13l5 2v4a2 2 0 0 1-2 2A16 16 0 0 1 3 6a2 2 0 0 1 2-2M21 3l-6 6M15 4v5h5"/>',
  callOut: '<path d="M5 4h4l2 5-2.5 1.5a11 11 0 0 0 5 5L15 13l5 2v4a2 2 0 0 1-2 2A16 16 0 0 1 3 6a2 2 0 0 1 2-2M15 9l6-6M16 3h5v5"/>',
};
