// Emoji picker: system emoji only (no image sprites), recent ones remembered locally.
// In the composer it also has Stickers (the app's own pack) and GIF (Tenor search, when enabled).
import { tr } from "./i18n.js";
import { h, api } from "./util.js";

export const QUICK_REACTIONS = ["👍", "❤️", "😂", "😮", "😢", "🔥", "🎉", "🙏"];

const CATEGORIES = [
  ["🕘", tr("Recent"), null],
  ["😀", tr("Smileys"), "😀 😃 😄 😁 😆 😅 🤣 😂 🙂 🙃 😉 😊 😇 🥰 😍 🤩 😘 😗 😚 😙 🥲 😋 😛 😜 🤪 😝 🤑 🤗 🤭 🤫 🤔 🤐 🤨 😐 😑 😶 😏 😒 🙄 😬 😮‍💨 🤥 😌 😔 😪 🤤 😴 😷 🤒 🤕 🤢 🤮 🥵 🥶 🥴 😵 🤯 🤠 🥳 🥸 😎 🤓 🧐 😕 😟 🙁 😮 😯 😲 😳 🥺 😦 😧 😨 😰 😥 😢 😭 😱 😖 😣 😞 😓 😩 😫 🥱 😤 😡 😠 🤬 😈 👿 💀 💩 🤡 👻 👽 🤖 😺 😸 😹 😻 😼 😽 🙀 😿 😾"],
  ["👋", tr("People and gestures"), "👋 🤚 🖐️ ✋ 🖖 👌 🤌 🤏 ✌️ 🤞 🤟 🤘 🤙 👈 👉 👆 👇 ☝️ 👍 👎 ✊ 👊 🤛 🤜 👏 🙌 👐 🤲 🤝 🙏 ✍️ 💅 🤳 💪 🦾 🧠 👀 👁️ 👅 👄 👶 🧒 👦 👧 🧑 👱 👨 🧔 👩 🧓 👴 👵 🙍 🙎 🙅 🙆 💁 🙋 🧏 🙇 🤦 🤷 👨‍💻 👩‍💻 👨‍🎓 👩‍🎓 👨‍🏫 👩‍🏫 🧑‍🚀 🕺 💃 👯 🧘 🏃 🚶"],
  ["❤️", tr("Hearts and symbols"), "❤️ 🧡 💛 💚 💙 💜 🖤 🤍 🤎 💔 ❣️ 💕 💞 💓 💗 💖 💘 💝 💯 💢 💥 💫 💦 💨 🕳️ 💬 💭 💤 ✅ ☑️ ✔️ ❌ ❎ ➕ ➖ ❓ ❗ ‼️ ⁉️ ⚠️ 🚫 ⭐ 🌟 ✨ ⚡ 🔥 🎵 🎶 ➡️ ⬅️ ⬆️ ⬇️ 🔄 🆗 🆕 🆒 🔴 🟠 🟡 🟢 🔵 🟣 ⚫ ⚪"],
  ["🐶", tr("Animals and nature"), "🐶 🐱 🐭 🐹 🐰 🦊 🐻 🐼 🐨 🐯 🦁 🐮 🐷 🐸 🐵 🙈 🙉 🙊 🐔 🐧 🐦 🐤 🦆 🦅 🦉 🦇 🐺 🐗 🐴 🦄 🐝 🐛 🦋 🐌 🐞 🐢 🐍 🦖 🐙 🦑 🦀 🐠 🐟 🐬 🐳 🦈 🐊 🐅 🐆 🦓 🐘 🦒 🐪 🐄 🐎 🐖 🐑 🐐 🐕 🐈 🌵 🎄 🌲 🌳 🌴 🌱 🌿 🍀 🍁 🍂 🌷 🌹 🌺 🌸 🌼 🌻 🌞 🌝 🌚 🌙 🌍 🪐 ⭐ ☀️ ⛅ 🌧️ ⛈️ ❄️ ☃️ 🌈 🌊"],
  ["🍕", tr("Food"), "🍏 🍎 🍐 🍊 🍋 🍌 🍉 🍇 🍓 🫐 🍒 🍑 🥭 🍍 🥥 🥝 🍅 🥑 🥦 🥒 🌶️ 🌽 🥕 🥔 🥐 🍞 🥖 🧀 🥚 🍳 🥞 🥓 🍗 🍖 🌭 🍔 🍟 🍕 🥪 🌮 🌯 🥗 🍝 🍜 🍲 🍛 🍣 🍱 🥟 🍤 🍙 🍚 🍰 🎂 🧁 🍩 🍪 🍫 🍬 🍭 🍯 🥛 ☕ 🍵 🧃 🥤 🍺 🍻 🥂 🍷 🍸 🍹 🧉"],
  ["⚽", tr("Activities"), "⚽ 🏀 🏈 ⚾ 🎾 🏐 🏉 🎱 🏓 🏸 🥅 🏒 🏑 🏏 ⛳ 🏹 🎣 🥊 🥋 🎽 🛹 ⛸️ 🎿 🏂 🏋️ 🤸 ⛹️ 🤺 🏊 🚴 🏆 🥇 🥈 🥉 🏅 🎖️ 🎗️ 🎫 🎟️ 🎪 🎭 🎨 🎬 🎤 🎧 🎼 🎹 🥁 🎷 🎺 🎸 🎻 🎲 ♟️ 🎯 🎳 🎮 🕹️ 🧩"],
  ["🚗", tr("Travel"), "🚗 🚕 🚙 🚌 🚎 🏎️ 🚓 🚑 🚒 🚐 🛻 🚚 🚜 🛵 🏍️ 🚲 🛴 🚨 🚔 🚍 🚘 🚖 ✈️ 🛫 🛬 🚀 🛸 🚁 ⛵ 🚤 🛳️ 🚢 ⚓ 🚧 ⛽ 🚦 🗺️ 🗽 🗼 🏰 🏯 🏟️ 🎡 🎢 🎠 ⛲ 🏖️ 🏝️ 🏜️ 🌋 ⛰️ 🏔️ 🏕️ 🏠 🏡 🏢 🏬 🏥 🏦 🏨 🏫 🕌 ⛪ 🌃 🌆 🌇 🌉"],
  ["💡", tr("Objects"), "⌚ 📱 💻 ⌨️ 🖥️ 🖨️ 🖱️ 💾 💿 📷 📸 📹 🎥 📞 ☎️ 📺 📻 ⏰ ⏳ 🔋 🔌 💡 🔦 🕯️ 💸 💵 💰 💳 💎 ⚖️ 🔧 🔨 🛠️ ⚙️ 🧲 🔫 💣 🔪 🛡️ 🔮 🧿 💊 💉 🧬 🔬 🔭 🧹 🧺 🧻 🚿 🛁 🔑 🗝️ 🚪 🛋️ 🛏️ 🧸 🎁 🎈 🎉 🎊 ✉️ 📩 📦 📝 📁 📅 📌 📍 ✂️ 🔒 🔓 📚 📖 🔗"],
];

const RECENT_KEY = "pulse-recent-emoji";
function recent() {
  try { return JSON.parse(localStorage.getItem(RECENT_KEY)) || []; } catch { return []; }
}
export function rememberEmoji(e) {
  const list = [e, ...recent().filter((x) => x !== e)].slice(0, 32);
  localStorage.setItem(RECENT_KEY, JSON.stringify(list));
}

let picker = null, onPick = null, extras = null;
let stickerPacks = null, gifsEnabled = false, gifTimer = null, gifSeq = 0;
const stickerUrl = (name) => `/static/chat/stickers/${name}.svg`;
export { stickerUrl };

function build() {
  const grid = h("div", { class: "emoji-grid" });
  const tabs = h("div", { class: "emoji-tabs", role: "tablist" });
  const modes = h("div", { class: "picker-modes", role: "tablist" },
    [["emoji", tr("Emoji")], ["stickers", tr("Stickers")], ["gifs", "GIF"]].map(([m, label]) =>
      h("button", { type: "button", role: "tab", dataset: { mode: m }, onclick: () => setMode(m) }, label)));
  const stickers = h("div", { class: "sticker-grid", hidden: true });
  const gifInput = h("input", { type: "search", class: "gif-search", placeholder: tr("Search GIFs"), "aria-label": tr("Search GIFs"), autocomplete: "off" });
  const gifGrid = h("div", { class: "gif-grid" });
  const gifs = h("div", { class: "gif-pane", hidden: true }, gifInput, gifGrid);
  stickers.addEventListener("click", (e) => {
    const b = e.target.closest("button[data-sticker]");
    if (b) { extras?.onSticker?.(b.dataset.sticker); closeEmojiPicker(); }
  });
  gifGrid.addEventListener("click", (e) => {
    const b = e.target.closest("button[data-gif]");
    if (b) { extras?.onGif?.(JSON.parse(b.dataset.gif)); closeEmojiPicker(); }
  });
  gifInput.addEventListener("input", () => { clearTimeout(gifTimer); gifTimer = setTimeout(() => loadGifs(gifInput.value), 300); });
  CATEGORIES.forEach(([icon, title], i) => tabs.append(h("button", {
    type: "button", title, "aria-label": title, dataset: { i },
    onclick: () => grid.querySelector(`[data-cat="${i}"]`)?.scrollIntoView({ block: "start" }),
  }, icon)));
  picker = h("div", { class: "emoji-picker", role: "dialog", "aria-label": tr("Emoji"), hidden: true }, modes, tabs, grid, stickers, gifs);
  grid.addEventListener("click", (e) => {
    const b = e.target.closest("button[data-e]");
    if (!b) return;
    rememberEmoji(b.dataset.e);
    onPick?.(b.dataset.e);
  });
  document.addEventListener("pointerdown", (e) => {
    if (!picker.hidden && !picker.contains(e.target) && !e.target.closest(".emoji-toggle")) closeEmojiPicker();
  });
  document.addEventListener("keydown", (e) => { if (e.key === "Escape") closeEmojiPicker(); });
  document.body.append(picker);
}

function fill() {
  const grid = picker.querySelector(".emoji-grid");
  // Built lazily on first open: hundreds of buttons nobody needs until then.
  grid.replaceChildren(...CATEGORIES.flatMap(([, title, list], i) => {
    const items = i === 0 ? recent() : list.split(" ");
    if (!items.length) return [];
    return [
      h("div", { class: "emoji-cat", dataset: { cat: i } }, title),
      h("div", { class: "emoji-row" }, items.map((e) => h("button", { type: "button", dataset: { e } }, e))),
    ];
  }));
}

function setMode(mode) {
  picker.dataset.mode = mode;
  for (const b of picker.querySelectorAll(".picker-modes button")) b.setAttribute("aria-selected", b.dataset.mode === mode);
  picker.querySelector(".emoji-tabs").hidden = picker.querySelector(".emoji-grid").hidden = mode !== "emoji";
  picker.querySelector(".sticker-grid").hidden = mode !== "stickers";
  picker.querySelector(".gif-pane").hidden = mode !== "gifs";
  if (mode === "stickers") loadStickers();
  if (mode === "gifs") loadGifs(picker.querySelector(".gif-search").value);
  try { localStorage.setItem("pulse-picker-mode", mode); } catch { /* private mode */ }
}

async function loadStickers() {
  const grid = picker.querySelector(".sticker-grid");
  if (!stickerPacks) {
    try { ({ packs: stickerPacks, gifs: gifsEnabled } = await api("/api/stickers")); } catch { return; }
  }
  if (grid.childElementCount) return;
  grid.replaceChildren(...stickerPacks.flatMap((pack) => [
    h("div", { class: "emoji-cat" }, tr(pack.title)),
    ...pack.stickers.map((st) => h("button", { type: "button", dataset: { sticker: st.name }, title: tr(st.label), "aria-label": tr("Sticker “{name}”", { name: tr(st.label) }) },
      h("img", { src: stickerUrl(st.name), alt: "", loading: "lazy", width: 72, height: 72 }))),
  ]));
}

async function loadGifs(q) {
  const grid = picker.querySelector(".gif-grid");
  const seq = ++gifSeq;
  try {
    const { results } = await api(`/api/gifs?q=${encodeURIComponent(q.trim())}`);
    if (seq !== gifSeq) return;
    grid.replaceChildren(...(results.length ? results.map((g) => h("button", { type: "button", dataset: { gif: JSON.stringify(g) }, title: g.title },
      h("img", { src: g.preview, alt: g.title, loading: "lazy", width: g.width, height: g.height, referrerpolicy: "no-referrer" })))
      : [h("p", { class: "muted gif-note" }, tr("Nothing found"))]));
  } catch (e) {
    if (seq === gifSeq) grid.replaceChildren(h("p", { class: "muted gif-note" }, e.message || tr("GIFs are unavailable")));
  }
}

export function openEmojiPicker(anchor, pick, extra = null) {
  if (!picker) build();
  if (!picker.hidden) { closeEmojiPicker(); return; }
  onPick = pick;
  extras = extra;
  fill();
  picker.classList.toggle("with-modes", !!extra);
  const modes = picker.querySelector(".picker-modes");
  modes.hidden = !extra;
  modes.querySelector('[data-mode="gifs"]').hidden = !extra?.onGif;
  let mode = "emoji";
  try { mode = (extra && localStorage.getItem("pulse-picker-mode")) || "emoji"; } catch { /* */ }
  if (mode === "gifs" && !extra?.onGif) mode = "emoji";
  setMode(extra ? mode : "emoji");
  picker.hidden = false;
  const r = anchor.getBoundingClientRect();
  const w = picker.offsetWidth, ht = picker.offsetHeight;
  picker.style.left = `${Math.max(8, Math.min(r.left, innerWidth - w - 8))}px`;
  picker.style.top = `${Math.max(8, r.top - ht - 8)}px`;
}

export function closeEmojiPicker() {
  if (picker) picker.hidden = true;
}
