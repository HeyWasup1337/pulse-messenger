// Pulse — client. No framework, no build step.
// One WebSocket per tab; the DOM is patched incrementally (the message list is never fully re-rendered on new events).
import { tr, trn, fill } from "./i18n.js";
import {
  $, h, api, upload, uuid, tint, paintAvatar, avatar, fmtTime, sameDay, dayLabel, listTime,
  fmtBytes, fmtDuration, fmtPause, richText, svg, ICON, EMOJI_ONLY_RE, lastSeenText,
} from "./util.js";
import { QUICK_REACTIONS, openEmojiPicker, rememberEmoji, stickerUrl } from "./emoji.js";
import { createSocket } from "./socket.js";
import { canRecord, startRecording, toggleVoice, voiceNode, openViewer, WAVE_BARS } from "./media.js";
import { openModal, confirmModal, peoplePicker } from "./modal.js";
import { initProfile } from "./profile.js";
import { initCalls } from "./calls.js";
import * as e2e from "./e2e.js";

const el = {
  app: $("app"), search: $("search"), people: $("people"), searchResults: $("search-results"),
  convs: $("conversations"), chatsLabel: $("chats-label"), sideEmpty: $("side-empty"), meAvatar: $("me-avatar"),
  meBtn: $("me-btn"), newGroup: $("new-group"),
  empty: $("chat-empty"), head: $("chat-head"), back: $("back"), info: $("chat-info"), peerAvatar: $("peer-avatar"),
  peerName: $("peer-name"), peerStatus: $("peer-status"), scroller: $("scroller"), sentinel: $("sentinel"),
  list: $("messages"), now: $("now"), jump: $("jump"), jumpCount: $("jump-count"),
  composerWrap: $("composer-wrap"), composer: $("composer"), input: $("input"), send: $("send"), mic: $("mic"),
  attach: $("attach"), fileInput: $("file-input"), tray: $("tray"),
  ctxBar: $("ctx-bar"), ctxIcon: $("ctx-icon"), ctxTitle: $("ctx-title"), ctxSnippet: $("ctx-snippet"), ctxCancel: $("ctx-cancel"),
  recording: $("recording"), recTime: $("rec-time"), recWave: $("rec-wave"), recCancel: $("rec-cancel"),
  dropzone: $("dropzone"), menu: $("menu"), conn: $("conn"), connText: $("conn-text"),
  callAudio: $("call-audio-btn"), callVideo: $("call-video-btn"),
  chatSearchBtn: $("chat-search-btn"), chatSearch: $("chat-search"), chatSearchInput: $("chat-search-input"),
  chatSearchCount: $("chat-search-count"), chatSearchUp: $("chat-search-up"), chatSearchDown: $("chat-search-down"),
  chatSearchClose: $("chat-search-close"), pinnedBar: $("pinned-bar"), pinnedOpen: $("pinned-open"),
  pinnedClose: $("pinned-close"), pinnedSnippet: $("pinned-snippet"), sentinelBottom: $("sentinel-bottom"),
  emojiBtn: $("emoji-btn"), found: $("found"), foundLabel: $("found-label"), peopleLabel: $("people-label"),
  channelsFound: $("channels-found"), channelsLabel: $("channels-label"), composerNote: $("composer-note"),
  archiveRow: $("archive-row"), archivePreview: $("archive-preview"), archiveUnread: $("archive-unread"),
};

// ---------------------------------------------------------------- state
const state = {
  me: null,
  convs: new Map(),     // id -> conversation
  users: new Map(),     // id -> user (shared objects, so presence updates reach every reference)
  history: new Map(),   // conversation id -> { msgs: [], hasMore, loaded }
  outbox: new Map(),    // client_id -> pending message (text via socket, files via HTTP)
  typing: new Map(),    // conversation id -> Map(user id -> timeout)
  drafts: new Map(),    // conversation id -> text
  active: null,
  unseenBelow: 0,
  mode: null,           // { kind: "reply" | "edit", msg }
  tray: [],             // files waiting to be sent: { file, url, kind }
  showArchive: false,
};

const TYPING_SEND_EVERY = 2500;
const TYPING_SHOW_FOR = 4000;
const GROUP_GAP_MS = 5 * 60 * 1000;
const NEAR_BOTTOM_PX = 120;
const MAX_UPLOAD = 25 * 1024 * 1024;
const IMAGE_TYPES = ["image/jpeg", "image/png", "image/webp", "image/gif"];
const isDesktop = () => matchMedia("(pointer: fine)").matches;

let sidebarQueued = false;
function renderSidebarSoon() {
  if (sidebarQueued) return;
  sidebarQueued = true;
  requestAnimationFrame(() => { sidebarQueued = false; renderSidebar(); });
}

// ---------------------------------------------------------------- toast & connection banner
let connTimer = null, toastTimer = null;
// The banner is a popover so it stays visible above open dialogs (top layer).
function showConn(text, isToast) {
  el.connText.textContent = text;
  el.conn.classList.toggle("toast", isToast);
  el.conn.hidden = false;
  if (el.conn.showPopover) {
    try { if (el.conn.matches(":popover-open")) el.conn.hidePopover(); el.conn.showPopover(); } catch { /* not supported */ }
  }
}
function hideConn() {
  el.conn.hidden = true;
  try { if (el.conn.matches?.(":popover-open")) el.conn.hidePopover(); } catch { /* not supported */ }
}
function setConn(text) {
  clearTimeout(connTimer);
  if (!text) { if (!toastTimer) hideConn(); return; }
  // Don't flash the banner for blips shorter than 800 ms.
  connTimer = setTimeout(() => showConn(text, false), 800);
}
function toast(text) {
  clearTimeout(toastTimer);
  showConn(text, true);
  toastTimer = setTimeout(() => { toastTimer = null; hideConn(); }, 2800);
}

// ---------------------------------------------------------------- socket
const socket = createSocket({ onOpen: resync, onEvent: handleEvent, onStatus: setConn });
const calls = initCalls({ socket, toast, getMe: () => state.me });
let connectedBefore = false;
let meResolve;
const meReady = new Promise((r) => { meResolve = r; });
e2e.init().catch((e) => console.warn("e2e init", e));
document.addEventListener("visibilitychange", () => { if (document.visibilityState === "visible") maybeMarkRead(); });

// After (re)connecting: refresh the list, pull missed messages, resend the text outbox.
async function resync() {
  if (connectedBefore) calls.onReconnect();
  connectedBefore = true;
  try {
    const { conversations } = await api("/api/conversations");
    const ids = new Set(conversations.map((c) => c.id));
    for (const id of [...state.convs.keys()]) if (!ids.has(id)) removeConv(id);
    for (const c of conversations) upsertConv(c);
    renderSidebarSoon();
    if (state.active && state.convs.has(state.active)) {
      await catchUp(state.active);
      renderHeader();
    }
  } catch (e) { console.warn("resync failed", e); }
  for (const p of state.outbox.values()) if (!p.file && !p.failed) sendText(p);
}

async function catchUp(convId) {
  const hist = state.history.get(convId);
  if (!hist?.loaded) return;
  const { messages, has_more } = await fetchPage(`/api/conversations/${convId}/messages?after=${lastConfirmedId(hist)}&limit=100`, convId);
  // A long gap: reloading the newest page is cheaper than replaying everything.
  if (has_more) return openConversation(convId, { force: true });
  for (const m of messages) addMessage(m, { animate: false });
  maybeMarkRead();
}

function lastConfirmedId(hist) {
  for (let i = hist.msgs.length - 1; i >= 0; i--) if (hist.msgs[i].id) return hist.msgs[i].id;
  return 0;
}

// ---------------------------------------------------------------- server events
function handleEvent(ev) {
  switch (ev.type) {
    case "hello": setMe(ev.user); break;
    // Queued so secret-chat decryption (async) never reorders messages.
    case "message.new": queue(async () => onMessage(await revealIncoming(ev.message))); break;
    case "message.update": queue(async () => onMessageUpdate(await revealIncoming(ev.message))); break;
    case "message.reactions": onReactions(ev); break;
    case "typing": onTyping(ev.conversation, ev.user); break;
    case "read": onRead(ev); break;
    case "presence": onPresence(ev.user, ev.online, ev.last_seen); break;
    case "conversation.update": refreshConv(ev.conversation); break;
    case "conversation.removed": removeConv(ev.conversation); break;
    case "user.update": onUserUpdate(ev.user); break;
    case "error": calls.handle(ev); onError(ev); break;
    default: if (ev.type.startsWith("call.")) calls.handle(ev);
  }
}

let eventChain = Promise.resolve();
const queue = (fn) => { eventChain = eventChain.then(fn).catch((e) => console.warn("event", e)); };

function setMe(user) {
  state.me = Object.assign(state.me || {}, user);
  meResolve(state.me);
  state.users.set(user.id, state.me);
  paintAvatar(el.meAvatar, state.me);
  el.meBtn.title = state.me.name;
}

async function onMessage(m) {
  const fresh = !state.convs.has(m.conversation);
  if (fresh) {
    // First message in a chat someone just opened with us.
    try { upsertConv(await api(`/api/conversations/${m.conversation}`)); } catch { return; }
  }
  const c = state.convs.get(m.conversation);
  const mine = m.sender === state.me?.id;
  if (mine) state.outbox.delete(m.client_id);
  const isNew = addMessage(m, { animate: !mine });
  if (!c.last_message || m.id >= c.last_message.id) {
    c.last_message = m;
    c.updated_at = m.created_at;
  }
  if (mine) {
    c.my_read = Math.max(c.my_read, m.id);
  } else if (isNew) {
    stopTyping(m.conversation, m.sender);
    if (state.active === m.conversation && isReading()) maybeMarkRead();
    else if (!fresh && m.id > c.my_read) c.unread++; // a freshly fetched chat already counts it
    if (m.kind !== "system" && m.call?.status !== "ended") window.dispatchEvent(new CustomEvent("pulse:incoming", { detail: { message: m, conversation: c } }));
  }
  renderSidebarSoon();
}

function onMessageUpdate(m) {
  const c = state.convs.get(m.conversation);
  if (!c) return;
  if (c.last_message?.id === m.id) { c.last_message = m; renderSidebarSoon(); }
  const hist = state.history.get(m.conversation);
  const i = hist ? hist.msgs.findIndex((x) => x.id === m.id) : -1;
  if (i === -1) return;
  hist.msgs[i] = m;
  if (state.active !== m.conversation) return;
  const old = findNode(m);
  if (old) old.replaceWith(messageNode(m, c, hist.msgs[i - 1], hist.msgs[i + 1]));
  // Quotes of this message elsewhere in the chat.
  for (const q of el.list.querySelectorAll(`.quote[data-jump="${m.id}"] .q-text`)) q.textContent = previewText(m);
  if (state.mode?.msg.id === m.id && m.deleted) setMode(null);
}

function onTyping(convId, userId) {
  if (userId === state.me?.id || !state.convs.has(convId)) return;
  let who = state.typing.get(convId);
  if (!who) state.typing.set(convId, (who = new Map()));
  clearTimeout(who.get(userId));
  who.set(userId, setTimeout(() => stopTyping(convId, userId), TYPING_SHOW_FOR));
  renderSidebarSoon();
  if (state.active === convId) renderHeader();
}
function stopTyping(convId, userId) {
  const who = state.typing.get(convId);
  if (!who?.has(userId)) return;
  clearTimeout(who.get(userId));
  who.delete(userId);
  if (!who.size) state.typing.delete(convId);
  renderSidebarSoon();
  if (state.active === convId) renderHeader();
}
const firstName = (u) => (u?.name || tr("Someone")).split(/\s+/)[0];
function typingText(c) {
  const who = state.typing.get(c.id);
  if (!who?.size) return null;
  if (c.kind !== "group") return tr("typing");
  const names = [...who.keys()].map((id) => firstName(state.users.get(id)));
  if (names.length === 1) return tr("{name} is typing", { name: names[0] });
  if (names.length === 2) return tr("{a} and {b} are typing", { a: names[0], b: names[1] });
  return trn(names.length, "{n} person is typing", "{n} people are typing");
}

function onRead({ conversation, user, message_id }) {
  const c = state.convs.get(conversation);
  if (!c) return;
  if (user === state.me?.id) {
    // Read in another tab of ours.
    c.my_read = Math.max(c.my_read, message_id);
    c.unread = 0;
    renderSidebarSoon();
    return;
  }
  const member = c.members.find((x) => x.id === user);
  if (member) member.last_read = message_id;
  // Double tick once every other member has read it.
  const others = c.members.filter((x) => x.id !== state.me?.id);
  const minRead = c.kind === "group" ? Math.min(...others.map((x) => x.last_read ?? c.peer_read)) : message_id;
  if (minRead <= c.peer_read) return;
  c.peer_read = minRead;
  renderSidebarSoon();
  if (state.active === conversation) {
    for (const node of el.list.querySelectorAll(".msg.out.sent")) {
      if (Number(node.dataset.id) <= minRead) setTick(node, "read");
    }
  }
}

function onPresence(userId, online, lastSeen) {
  const u = state.users.get(userId);
  if (u) { u.online = online; if (lastSeen) u.last_seen = lastSeen; }
  renderSidebarSoon();
  const c = state.convs.get(state.active);
  if (c && c.members.some((m) => m.id === userId)) renderHeader();
}

function onUserUpdate(user) {
  if (user.id === state.me?.id) setMe(user);
  else mergeUser(user);
  for (const c of state.convs.values()) if (c.peer?.id === user.id) c.title = user.name;
  renderSidebarSoon();
  renderHeader();
  // Names and avatars inside the open chat.
  const hist = state.history.get(state.active);
  if (hist?.loaded) rebuildList(hist, { keepScroll: true });
}

function onError(ev) {
  const p = ev.client_id && state.outbox.get(ev.client_id);
  if (p) markFailed(p, ev.message);
  else if (ev.message) toast(ev.message);
}

// ---------------------------------------------------------------- conversations
function mergeUser(u) {
  const known = state.users.get(u.id);
  if (known) { Object.assign(known, u); return known; }
  state.users.set(u.id, u);
  return u;
}

function upsertConv(c) {
  c.members = (c.members || []).map((m) => {
    const { role, last_read, ...user } = m;
    // Per-chat fields on top of the shared user object (prototype), so presence/avatar updates show through.
    return Object.assign(Object.create(mergeUser(user)), { role, last_read });
  });
  if (c.peer) c.peer = mergeUser(c.peer);
  if (state.active === c.id && isReading()) c.unread = 0;
  state.convs.set(c.id, c);
  if (c.kind === "secret") revealConv(c);
}

// ---------------------------------------------------------------- secret chats: decrypt on the way in
// Message bodies in secret chats arrive as ciphertext; they are decrypted once, in place, before
// anything renders them (m.decrypted: true / false). Plaintext never goes back to the server.
async function reveal(m, conv) {
  if (!m || m.decrypted !== undefined) return m;
  const c = conv || state.convs.get(m.conversation);
  if (!m.encrypted && !m.reply_to?.encrypted) return m;
  const me = (await meReady).id;
  await e2e.init().catch(() => {});
  if (m.reply_to?.encrypted && !m.reply_to.deleted && m.reply_to.decrypted === undefined) {
    const t = c ? await e2e.decrypt(c, me, m.reply_to.body) : null;
    m.reply_to.decrypted = t !== null;
    const meta = parseFileMeta(t);
    m.reply_to.body = meta ? meta.caption || FILE_LABEL[meta.file.kind] || tr("File") : t?.startsWith(STICKER_MARK) ? tr("Sticker") : t ?? tr("🔒 Message");
  }
  if (m.encrypted && !m.deleted) {
    const t = c ? await e2e.decrypt(c, me, m.body) : null;
    m.decrypted = t !== null;
    const meta = parseFileMeta(t);
    m.body = meta ? meta.caption || "" : t ?? "";
    if (t?.startsWith(STICKER_MARK)) { m.kind = "sticker"; m.body = t.slice(STICKER_MARK.length); }
    if (meta && m.attachment) {
      // Real name/type/size come from the encrypted body; the stored blob is opaque.
      const f = meta.file;
      m.kind = ["image", "voice"].includes(f.kind) ? f.kind : "file";
      m.attachment = { ...m.attachment, name: f.name, mime: f.mime, size: f.size, width: f.width, height: f.height,
        duration: f.duration, waveform: f.waveform, iv: f.iv, encrypted: true, cipherUrl: m.attachment.url, url: null, preview_url: null };
      // Photos and voice are decrypted up front (they render inline); other files on click.
      if (m.kind !== "file") await secretBlobUrl(m.attachment, c).catch(() => {});
    }
  }
  return m;
}

const FILE_MARK = "\u0001pulse-file:";
const STICKER_MARK = "\u0001pulse-sticker:";
const FILE_LABEL = { image: tr("📷 Photo"), voice: tr("🎤 Voice message"), file: tr("📎 File") };
function parseFileMeta(text) {
  if (!text || !text.startsWith(FILE_MARK)) return null;
  try { return JSON.parse(text.slice(FILE_MARK.length)); } catch { return null; }
}

const secretBlobs = new Map(); // attachment id -> Promise<object URL>
function secretBlobUrl(att, c) {
  let p = secretBlobs.get(att.id);
  if (!p) {
    p = (async () => {
      const res = await fetch(att.cipherUrl, { credentials: "same-origin" });
      if (!res.ok) throw new Error(tr("This file is unavailable"));
      const plain = await e2e.decryptBytes(c, (await meReady).id, att.iv, await res.arrayBuffer());
      return URL.createObjectURL(new Blob([plain], { type: att.mime || "application/octet-stream" }));
    })();
    secretBlobs.set(att.id, p);
    p.catch(() => secretBlobs.delete(att.id));
  }
  return p.then((url) => { att.url = url; if (att.width) att.preview_url = url; return url; });
}

async function downloadAttachment(m) {
  const att = m.attachment;
  if (!att) return;
  try {
    const url = att.encrypted ? await secretBlobUrl(att, state.convs.get(m.conversation)) : att.url;
    h("a", { href: url, download: att.name || "file" }).click();
  } catch (e) { toast(e.message); }
}

async function revealIncoming(m) {
  if ((m.encrypted || m.reply_to?.encrypted) && !state.convs.has(m.conversation)) {
    try { upsertConv(await api(`/api/conversations/${m.conversation}`)); } catch { /* onMessage retries */ }
  }
  return reveal(m);
}

async function revealConv(c) {
  await reveal(c.last_message, c);
  const pin = c.pinned_message;
  if (pin?.encrypted && pin.decrypted === undefined) await reveal(pin, c);
  renderSidebarSoon();
  if (state.active === c.id) renderHeader();
}

async function fetchPage(url, convId) {
  const page = await api(url);
  const c = state.convs.get(convId);
  if (c?.kind === "secret") await Promise.all(page.messages.map((m) => reveal(m, c)));
  return page;
}

const isSecret = (c = state.convs.get(state.active)) => c?.kind === "secret";
const canPost = (c) => c?.kind !== "channel" || c.my_role === "owner" || c.my_role === "admin";

async function refreshConv(id) {
  try {
    upsertConv(await api(`/api/conversations/${id}`));
    renderSidebarSoon();
    if (state.active === id) renderHeader();
    window.dispatchEvent(new CustomEvent("pulse:conv", { detail: id }));
  } catch (e) {
    if (e.status === 404) removeConv(id);
  }
}

function removeConv(id) {
  state.convs.delete(id);
  state.history.delete(id);
  convNodes.get(id)?.remove();
  convNodes.delete(id);
  if (state.active === id) navigate(null);
  renderSidebarSoon();
}

function sortedConvs() {
  // Pinned chats first (most recently pinned on top), then by last activity.
  const key = (c) => c.last_message?.created_at || c.updated_at;
  return [...state.convs.values()].sort((a, b) =>
    (b.pinned ? 1 : 0) - (a.pinned ? 1 : 0) ||
    (a.pinned ? (b.pinned_at || "").localeCompare(a.pinned_at || "") : 0) ||
    key(b).localeCompare(key(a)));
}

function previewText(m) {
  if (!m) return "";
  if (m.deleted || (m.expires_at && Date.parse(m.expires_at) <= Date.now())) return tr("Message deleted");
  if (m.encrypted && !m.decrypted) return tr("🔒 Encrypted message");
  const a = m.attachment || m.localAttachment;
  if (m.kind === "call") return (m.call?.video ? "📹 " : "📞 ") + callLabel(m);
  if (m.kind === "sticker") return tr("Sticker");
  if (m.kind === "system") return eventText(m);
  const label = m.kind === "image" ? (a?.mime === "image/gif" || m.gif ? "GIF" : tr("📷 Photo")) : m.kind === "voice" ? tr("🎤 Voice") + (a ? ` ${fmtDuration(a.duration)}` : "") :
    m.kind === "file" ? `📎 ${a?.name || tr("File")}` : "";
  const body = (m.body || "").replace(/\s+/g, " ");
  return label && body ? `${label.split(" ")[0]} ${body}` : label || body;
}

// One line for a quoted or pinned message, which arrives without its attachment.
function snippet(m) {
  if (m.text) return m.text; // our own reply that the server hasn't confirmed yet
  return (m.encrypted && m.decrypted && !m.deleted ? m.body : previewText(m)) || tr("Attachment");
}

// Service lines ("Mark created the group"): the server sends what happened, the reader's language words it.
const EVENTS = {
  group_created: () => tr("{by} created the group “{title}”"),
  group_renamed: () => tr("{by} renamed the group to “{title}”"),
  channel_created: () => tr("Channel “{title}” created"),
  channel_renamed: () => tr("{by} renamed the channel to “{title}”"),
  members_added: () => tr("{by} added {names}"),
  member_left: () => tr("{by} left the group"),
  pinned: (e) => (e.text ? tr("{by} pinned “{text}”") : tr("{by} pinned a message")),
  unpinned: () => tr("{by} unpinned a message"),
  secret_created: () => tr("Secret chat created. Only these two devices can read it"),
  ttl_on: () => tr("{by} turned on auto-delete: {period}"),
  ttl_off: () => tr("{by} turned off auto-delete"),
};
function eventText(m) {
  const e = m.event, wording = e && EVENTS[e.code];
  if (!wording) return m.body; // written before events were structured
  return fill(wording(e), { ...e, period: TTL_OPTIONS.find(([v]) => v === e.ttl)?.[1] });
}

const convNodes = new Map();
function convNode(id) {
  let li = convNodes.get(id);
  if (li) return li;
  li = h("li", { class: "item", dataset: { id } },
    h("span", { class: "avatar" }),
    h("div", { class: "item-main" },
      h("div", { class: "item-top" },
        h("span", { class: "item-name" }), h("span", { class: "item-flags" }), h("span", { class: "item-time" })),
      h("div", { class: "item-bottom" }, h("span", { class: "item-preview" }), h("span", { class: "unread", hidden: true }))),
    h("span"));
  convNodes.set(id, li);
  return li;
}

// The chat list is a timeline too: it is split by how long ago each chat was last alive.
function sectionOf(c) {
  if (c.pinned) return tr("Pinned");
  const at = new Date(c.last_message?.created_at || c.updated_at), now = new Date();
  if (sameDay(at, now)) return tr("Today");
  return now - at < 7 * 24 * 3600 * 1000 ? tr("This week") : tr("Earlier");
}
const sectionNodes = new Map();
function sectionNode(label) {
  if (!sectionNodes.has(label)) sectionNodes.set(label, h("li", { class: "side-label", role: "presentation" }, label));
  return sectionNodes.get(label);
}

function setText(node, text) { if (node.textContent !== text) node.textContent = text; }

function renderSidebar() {
  const filter = el.search.value.trim().toLowerCase();
  const all = sortedConvs();
  const archived = all.filter((c) => c.archived);
  const convs = all.filter((c) => (filter ? c.title.toLowerCase().includes(filter) : c.archived === state.showArchive));
  let totalUnread = 0;
  for (const c of all) if (!c.muted && c.unread && !(state.active === c.id && isReading())) totalUnread += c.unread;

  // "Archive" row (or "Back" while the archive is open).
  el.archiveRow.hidden = !!filter || (!archived.length && !state.showArchive);
  el.archiveRow.classList.toggle("open", state.showArchive);
  el.archiveRow.querySelector(".item-name").textContent = state.showArchive ? tr("← Back to chats") : tr("Archive");
  setText(el.archivePreview, state.showArchive ? "" : archived.map((c) => c.title).join(", ").slice(0, 80));
  const archUnread = archived.reduce((n, c) => n + (c.unread || 0), 0);
  el.archiveUnread.hidden = state.showArchive || !archUnread;
  el.archiveUnread.textContent = archUnread;

  const rows = []; // section labels and chats, in display order
  for (const c of convs) {
    const section = filter || state.showArchive ? "" : sectionOf(c);
    if (section && section !== rows.section) { rows.section = section; rows.push(sectionNode(section)); }
    const li = convNode(c.id);
    rows.push(li);
    const [av, main] = li.children;
    paintAvatar(av, c.peer || { id: c.id, name: c.title }, { online: c.peer?.online, group: c.kind === "group" });
    const nameNode = main.querySelector(".item-name");
    setText(nameNode, c.title);
    nameNode.className = "item-name" + (c.kind === "secret" ? " secret" : c.kind === "channel" ? " channel" : "");
    setText(main.querySelector(".item-time"), c.last_message ? listTime(c.last_message.created_at) : "");
    const flags = main.querySelector(".item-flags");
    const flagKey = `${c.muted ? "m" : ""}${c.pinned ? "p" : ""}`;
    if (flags.dataset.k !== flagKey) {
      flags.dataset.k = flagKey;
      flags.replaceChildren(...(c.muted ? [svg(ICON.mute)] : []), ...(c.pinned ? [svg(ICON.pin)] : []));
    }
    li.classList.toggle("muted", !!c.muted);

    const preview = main.querySelector(".item-preview");
    const typing = typingText(c);
    if (typing) {
      setText(preview, typing + "…");
      preview.classList.add("typing");
    } else {
      const m = c.last_message;
      let text = tr("No messages yet");
      if (m) {
        const prefix = m.kind === "system" ? "" : m.sender === state.me?.id ? tr("You: ") :
          c.kind === "group" ? `${firstName(state.users.get(m.sender))}: ` : "";
        text = prefix + previewText(m);
      }
      setText(preview, text.slice(0, 120));
      preview.classList.remove("typing");
    }
    const badge = main.querySelector(".unread");
    const unread = state.active === c.id && isReading() ? 0 : c.unread;
    badge.hidden = !unread;
    setText(badge, unread > 99 ? "99+" : String(unread));
    li.classList.toggle("active", state.active === c.id);

  }
  // Only move nodes whose position actually changed.
  rows.forEach((node, i) => {
    if (el.convs.children[i] !== node) el.convs.insertBefore(node, el.convs.children[i] || null);
  });
  while (el.convs.children.length > rows.length) el.convs.lastElementChild.remove();

  el.sideEmpty.hidden = state.convs.size > 0 || !!filter || state.showArchive;
  el.chatsLabel.hidden = !filter || !convs.length;
  document.title = totalUnread ? `(${totalUnread}) Pulse` : "Pulse";
  if (navigator.setAppBadge) navigator.setAppBadge(totalUnread).catch(() => {});
}

el.convs.addEventListener("click", (e) => {
  const li = e.target.closest(".item");
  if (li) navigate(Number(li.dataset.id));
});
el.archiveRow.addEventListener("click", () => { state.showArchive = !state.showArchive; renderSidebar(); });

// Chat list context menu: pin, mute, archive.
async function setPrefs(c, prefs) {
  try {
    upsertConv(await api(`/api/conversations/${c.id}/prefs`, { method: "POST", body: prefs }));
    renderSidebarSoon();
    if (state.active === c.id) renderHeader();
  }
  catch (e) { toast(e.message); }
}
function convMenu(li, x, y) {
  const c = state.convs.get(Number(li.dataset.id));
  if (!c) return;
  showMenu([
    !c.archived && ["pin", c.pinned ? tr("Unpin") : tr("Pin"), () => setPrefs(c, { pinned: !c.pinned })],
    [c.muted ? "bell" : "mute", c.muted ? tr("Unmute") : tr("Mute"), () => setPrefs(c, { muted: !c.muted })],
    ["archive", c.archived ? tr("Unarchive") : tr("Archive chat"), () => setPrefs(c, { archived: !c.archived })],
  ].filter(Boolean), x, y, li);
}
el.convs.addEventListener("contextmenu", (e) => {
  const li = e.target.closest(".item");
  if (!li) return;
  e.preventDefault();
  convMenu(li, e.clientX, e.clientY);
});
onLongPress(el.convs, ".item", (li, x, y) => convMenu(li, x, y));

// ---------------------------------------------------------------- search
let searchTimer = null, searchSeq = 0;
el.search.addEventListener("input", () => {
  renderSidebarSoon();
  clearTimeout(searchTimer);
  const q = el.search.value.trim();
  if (!q) { el.searchResults.hidden = true; return; }
  searchTimer = setTimeout(async () => {
    const seq = ++searchSeq;
    try {
      const [{ users, channels }, { messages }] = await Promise.all([
        api(`/api/users?q=${encodeURIComponent(q)}`),
        q.length >= 2 ? api(`/api/search?q=${encodeURIComponent(q)}`) : Promise.resolve({ messages: [] }),
      ]);
      if (seq !== searchSeq) return; // a newer query already went out
      renderPeople(users);
      renderChannels(channels || []);
      renderFound(messages, q);
    } catch { /* ignore */ }
  }, 220);
});
el.search.addEventListener("keydown", (e) => {
  if (e.key === "Escape") { el.search.value = ""; el.searchResults.hidden = true; renderSidebarSoon(); }
});

// ---------------------------------------------------------------- search inside the open chat
const chatSearch = { results: [], index: -1, timer: null, seq: 0 };
function openChatSearch() {
  el.chatSearch.hidden = false;
  el.chatSearchInput.focus();
  el.chatSearchInput.select();
}
function closeChatSearch() {
  el.chatSearch.hidden = true;
  el.chatSearchInput.value = "";
  el.chatSearchCount.textContent = "";
  chatSearch.results = [];
}
function showChatResult(i) {
  const n = chatSearch.results.length;
  if (!n) return;
  chatSearch.index = (i + n) % n;
  el.chatSearchCount.textContent = tr("{i} of {n}", { i: chatSearch.index + 1, n });
  jumpTo(chatSearch.results[chatSearch.index].id);
}
el.callAudio.addEventListener("click", () => calls.start(state.active, false));
el.callVideo.addEventListener("click", () => calls.start(state.active, true));
el.chatSearchBtn.addEventListener("click", () => (el.chatSearch.hidden ? openChatSearch() : closeChatSearch()));
el.chatSearchClose.addEventListener("click", closeChatSearch);
el.chatSearchInput.addEventListener("input", () => {
  clearTimeout(chatSearch.timer);
  const q = el.chatSearchInput.value.trim();
  if (q.length < 2) { el.chatSearchCount.textContent = ""; chatSearch.results = []; return; }
  chatSearch.timer = setTimeout(async () => {
    const seq = ++chatSearch.seq;
    const { messages } = await api(`/api/search?q=${encodeURIComponent(q)}&conversation=${state.active}`);
    if (seq !== chatSearch.seq) return;
    chatSearch.results = messages; // newest first
    if (!messages.length) { el.chatSearchCount.textContent = tr("No results"); return; }
    showChatResult(0);
  }, 250);
});
el.chatSearchInput.addEventListener("keydown", (e) => {
  if (e.key === "Enter") { e.preventDefault(); showChatResult(chatSearch.index + (e.shiftKey ? -1 : 1)); }
  if (e.key === "Escape") closeChatSearch();
});
// Up = older (further in the newest-first list), down = newer.
el.chatSearchUp.addEventListener("click", () => showChatResult(chatSearch.index + 1));
el.chatSearchDown.addEventListener("click", () => showChatResult(chatSearch.index - 1));
document.addEventListener("keydown", (e) => {
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "f" && state.active) { e.preventDefault(); openChatSearch(); }
});

// ---------------------------------------------------------------- emoji in the composer
el.emojiBtn.addEventListener("click", () => openEmojiPicker(el.emojiBtn, (emoji) => {
  const { selectionStart: a, selectionEnd: b, value } = el.input;
  el.input.value = value.slice(0, a) + emoji + value.slice(b);
  el.input.setSelectionRange(a + emoji.length, a + emoji.length);
  autosize();
  if (isDesktop()) el.input.focus();
}, {
  onSticker: sendSticker,
  // GIFs come from a third-party CDN, so secret chats don't offer them.
  onGif: isSecret() ? null : sendGif,
}));

async function sendSticker(name) {
  const conv = state.active;
  if (!conv) return;
  if (!atLiveEnd()) await openConversation(conv, { force: true });
  const reply = state.mode?.kind === "reply" ? state.mode.msg : null;
  const p = makePending(conv, name, reply, { kind: "sticker" });
  state.outbox.set(p.client_id, p);
  addMessage(p, { animate: true });
  sendText(p);
  setMode(null);
}

async function sendGif(gif) {
  const conv = state.active;
  if (!conv) return;
  if (!atLiveEnd()) await openConversation(conv, { force: true });
  const reply = state.mode?.kind === "reply" ? state.mode.msg : null;
  // Shows Tenor's small preview right away; the server stores its own copy of the full GIF.
  const p = makePending(conv, "", reply, { kind: "image", localAttachment: { name: "GIF", url: gif.preview, width: gif.width, height: gif.height }, gif: true });
  state.outbox.set(p.client_id, p);
  addMessage(p, { animate: true });
  setMode(null);
  try {
    const { message } = await api(`/api/conversations/${conv}/gif`, { method: "POST", body: { id: gif.id, client_id: p.client_id, reply_to: reply?.id } });
    queue(async () => onMessage(await reveal(message)));
  } catch (e) { markFailed(p, e.message); }
}

// Highlights the query inside a snippet without innerHTML.
function highlight(text, q) {
  const i = text.toLowerCase().indexOf(q.toLowerCase());
  if (i === -1) return [text];
  const from = Math.max(0, i - 24);
  return [(from ? "…" : "") + text.slice(from, i), h("mark", {}, text.slice(i, i + q.length)), text.slice(i + q.length)];
}

function renderFound(messages, q) {
  el.found.replaceChildren(...messages.map((m) => {
    const c = state.convs.get(m.conversation);
    const who = m.sender === state.me?.id ? tr("You") : m.sender_info?.name || "";
    return h("li", { class: "item", dataset: { conv: m.conversation, msg: m.id } },
      paintAvatar(h("span", { class: "avatar" }), c?.peer || { id: m.conversation, name: c?.title || who }, { group: c?.kind === "group" }),
      h("div", { class: "item-main" },
        h("div", { class: "item-top" }, h("span", { class: "item-name" }, c?.title || who), h("span", { class: "item-time" }, listTime(m.created_at))),
        h("div", { class: "item-preview" }, c?.kind === "group" ? `${who}: ` : "", ...highlight(m.body.replace(/\s+/g, " "), q))),
      h("span"));
  }));
  el.foundLabel.hidden = !messages.length;
}

el.found.addEventListener("click", async (e) => {
  const li = e.target.closest("[data-msg]");
  if (!li) return;
  const conv = Number(li.dataset.conv), msg = Number(li.dataset.msg);
  if (state.active !== conv) { navigate(conv); await waitForOpen(conv); }
  jumpTo(msg);
});

function waitForOpen(conv) {
  return new Promise((resolve) => {
    const tick = () => (state.active === conv && state.history.get(conv)?.loaded ? resolve() : setTimeout(tick, 30));
    tick();
  });
}

function renderPeople(users) {
  el.people.replaceChildren(...users.map((u) =>
    h("li", { class: "item", dataset: { user: u.id } },
      avatar(u, { online: u.online }),
      h("div", { class: "item-main" }, h("div", { class: "item-name" }, u.name), h("div", { class: "item-preview" }, "@" + u.username)),
      h("span"))));
  el.peopleLabel.hidden = !users.length;
  el.searchResults.hidden = false;
}

el.people.addEventListener("click", async (e) => {
  const li = e.target.closest("[data-user]");
  if (!li) return;
  try {
    const conv = await api("/api/conversations/direct", { method: "POST", body: { user_id: Number(li.dataset.user) } });
    upsertConv(conv);
    el.search.value = "";
    el.searchResults.hidden = true;
    renderSidebarSoon();
    navigate(conv.id);
  } catch (err) { toast(err.message); }
});

// ---------------------------------------------------------------- groups
el.newGroup.addEventListener("click", () => {
  const r = el.newGroup.getBoundingClientRect();
  showMenu([
    ["group", tr("New group"), openNewGroup],
    ["megaphone", tr("New channel"), openNewChannel],
    ["lock", tr("Secret chat"), openNewSecret],
  ], r.left, r.bottom + 6, null);
});

function openNewGroup() {
  let ids = [];
  let createBtn;
  const title = h("input", { class: "text-input", placeholder: tr("Group name"), maxlength: 80, "aria-label": tr("Group name") });
  const updateBtn = () => { if (createBtn) createBtn.disabled = !title.value.trim() || !ids.length; };
  const picker = peoplePicker({ exclude: new Set([state.me.id]), onChange: (v) => { ids = v; updateBtn(); } });
  title.addEventListener("input", updateBtn);
  openModal({
    title: tr("New group"),
    body: h("div", { class: "stack" }, title, h("div", { class: "side-label" }, tr("Members")), picker.node),
    actions: [
      { label: tr("Cancel") },
      {
        label: tr("Create"), kind: "btn-primary", ref: (b) => { createBtn = b; updateBtn(); },
        onClick: async () => {
          try {
            const conv = await api("/api/conversations/group", { method: "POST", body: { title: title.value, user_ids: ids } });
            upsertConv(conv);
            renderSidebarSoon();
            navigate(conv.id);
          } catch (e) { toast(e.message); return false; }
        },
      },
    ],
  });
  setTimeout(() => title.focus(), 50);
}

el.info.addEventListener("click", () => {
  const c = state.convs.get(state.active);
  if (!c) return;
  if (c.kind === "group") openGroupInfo(c.id);
  else if (c.kind === "channel") openChannelInfo(c.id);
  else if (c.kind === "secret") openSecretInfo(c.id);
  else openUserInfo(c.peer, c);
});

function memberRow(u, extra) {
  return h("li", { class: "item static" },
    avatar(u, { online: u.online }),
    h("div", { class: "item-main" },
      h("div", { class: "item-name" }, u.id === state.me?.id ? tr("{name} (you)", { name: u.name }) : u.name),
      h("div", { class: `item-preview${u.online ? " on" : ""}` }, u.online ? tr("online") : "@" + u.username)),
    extra || h("span"));
}

function openUserInfo(u, conv = null) {
  if (!u) return;
  const modal = openModal({
    title: tr("Profile"),
    body: h("div", { class: "profile-card" },
      avatar(u, { size: "xl", online: u.online }),
      h("h3", {}, u.name),
      h("p", { class: "muted" }, "@" + u.username),
      h("p", { class: u.online ? "status on" : "status" }, u.online ? tr("online") : lastSeenText(u.last_seen)),
      u.bio ? h("p", { class: "bio" }, u.bio) : "",
      conv ? h("div", { class: "stack ttl-row" }, h("div", { class: "side-label" }, tr("Auto-delete messages")), ttlSelect(conv)) : "",
      u.id !== state.me?.id && e2e.supported ? h("button", { class: "btn btn-ghost", type: "button", onclick: () => { modal.close(); startSecret(u.id); } },
        svg(ICON.lock), tr("Start a secret chat")) : ""),
  });
}

function openGroupInfo(id) {
  const body = h("div", { class: "stack" });
  const rerender = (e) => { if (e.detail === id) render(); };
  const modal = openModal({ title: tr("Group"), body, onClose: () => window.removeEventListener("pulse:conv", rerender) });
  window.addEventListener("pulse:conv", rerender);

  function render() {
    const c = state.convs.get(id);
    if (!c) { modal.close(); return; }
    const title = h("input", { class: "text-input", value: c.title, maxlength: 80, "aria-label": tr("Group name") });
    const save = h("button", { class: "btn btn-primary", type: "button", hidden: true }, tr("Save"));
    title.addEventListener("input", () => { save.hidden = !title.value.trim() || title.value.trim() === c.title; });
    save.addEventListener("click", async () => {
      try {
        upsertConv(await api(`/api/conversations/${id}/rename`, { method: "POST", body: { title: title.value } }));
        renderSidebarSoon(); renderHeader(); render();
      } catch (e) { toast(e.message); }
    });
    const online = c.members.filter((m) => m.online).length;
    body.replaceChildren(
      h("div", { class: "group-head" },
        paintAvatar(h("span", { class: "avatar xl" }), { id: c.id, name: c.title }, { group: true }),
        h("div", { class: "group-title" }, title, save)),
      h("div", { class: "side-label" }, `${trn(c.members.length, "{n} member", "{n} members")}, ${tr("{n} online", { n: online })}`),
      h("button", { class: "item action", type: "button", onclick: () => addMembers(c) },
        h("span", { class: "avatar ghost" }, svg(ICON.groupAdd)),
        h("div", { class: "item-main" }, h("div", { class: "item-name" }, tr("Add members"))), h("span")),
      h("ul", { class: "list" }, c.members.map((m) => memberRow(m, m.role === "owner" ? h("span", { class: "tag" }, tr("creator")) : null))),
      h("div", { class: "side-label" }, tr("Auto-delete messages")), ttlSelect(c),
      h("button", {
        class: "btn btn-danger-ghost", type: "button",
        onclick: async () => {
          const ok = await confirmModal({ title: tr("Leave the group?"), text: tr("You’ll stop getting messages from “{title}”.", { title: c.title }), confirm: tr("Leave"), danger: true });
          if (!ok) return;
          try { await api(`/api/conversations/${id}/leave`, { method: "POST", body: {} }); modal.close(); removeConv(id); }
          catch (e) { toast(e.message); }
        },
      }, svg(ICON.leave), tr("Leave group")));
  }
  render();
}

function addMembers(c) {
  let ids = [];
  let btn;
  const picker = peoplePicker({ exclude: new Set(c.members.map((m) => m.id)), onChange: (v) => { ids = v; if (btn) btn.disabled = !ids.length; } });
  openModal({
    title: tr("Add members"),
    body: picker.node,
    actions: [
      { label: tr("Cancel") },
      {
        label: tr("Add"), kind: "btn-primary", ref: (b) => { btn = b; b.disabled = true; },
        onClick: async () => {
          try {
            upsertConv(await api(`/api/conversations/${c.id}/members`, { method: "POST", body: { user_ids: ids } }));
            renderHeader();
            window.dispatchEvent(new CustomEvent("pulse:conv", { detail: c.id }));
          } catch (e) { toast(e.message); return false; }
        },
      },
    ],
  });
  setTimeout(() => picker.input.focus(), 50);
}

// ---------------------------------------------------------------- routing (hash keeps the back button working on phones)
function navigate(id) {
  const target = id ? `#/c/${id}` : "#/";
  if (location.hash !== target) location.hash = target; else route();
}
function route() {
  const join = location.hash.match(/^#\/join\/@?([\w]+)/);
  if (join) { history.replaceState(null, "", "#/"); closeConversation(); openJoin(join[1]); return; }
  const m = location.hash.match(/^#\/c\/(\d+)/);
  if (m) openConversation(Number(m[1]));
  else closeConversation();
}
window.addEventListener("hashchange", route);
el.back.addEventListener("click", () => navigate(null));

function closeConversation() {
  closeChatSearch();
  saveDraft();
  setMode(null);
  if (recorder) { recorder.cancel(); endRecordingUi(); }
  state.active = null;
  el.app.dataset.view = "list";
  el.empty.hidden = false;
  el.head.hidden = el.scroller.hidden = el.composerWrap.hidden = el.jump.hidden = true;
  renderSidebarSoon();
}

// ---------------------------------------------------------------- opening a chat
let openSeq = 0;
async function openConversation(id, { force = false } = {}) {
  if (!state.convs.has(id)) {
    try { upsertConv(await api(`/api/conversations/${id}`)); } catch { navigate(null); return; }
  }
  const switching = state.active !== id;
  if (switching) {
    closeChatSearch(); saveDraft(); setMode(null); clearTray();
    if (recorder) { recorder.cancel(); endRecordingUi(); }
  }
  state.active = id;
  el.app.dataset.view = "chat";
  el.empty.hidden = true;
  el.head.hidden = el.scroller.hidden = el.composerWrap.hidden = false;
  for (const kind of ["group", "channel"]) el.app.classList.toggle(`is-${kind}`, state.convs.get(id).kind === kind);
  renderHeader();
  renderSidebarSoon();
  if (switching) { state.unseenBelow = 0; updateJump(); restoreDraft(id); }

  let hist = state.history.get(id);
  if (!hist || force) state.history.set(id, (hist = { msgs: [], hasMore: true, loaded: false }));
  if (switching || force) el.list.replaceChildren();
  const seq = ++openSeq;

  if (!hist.loaded) {
    el.sentinel.classList.add("loading");
    try {
      const page = await fetchPage(`/api/conversations/${id}/messages`, id);
      if (seq !== openSeq) return;
      hist.msgs = page.messages;
      hist.hasMore = page.has_more;
      hist.loaded = true;
      // Pending messages typed while offline stay visible at the bottom.
      for (const p of state.outbox.values()) if (p.conversation === id) hist.msgs.push(p);
    } catch { if (seq === openSeq) el.sentinel.classList.remove("loading"); return; }
  }
  if (seq !== openSeq) return;
  el.sentinel.classList.toggle("loading", hist.hasMore);
  el.sentinelBottom.classList.toggle("loading", !!hist.hasNewer);
  if (switching || force) {
    el.list.append(buildNodes(hist.msgs, null));
    scrollToBottom();
  }
  maybeMarkRead();
  if (isDesktop()) el.input.focus({ preventScroll: true });
}

function applyComposerMode(c) {
  const secret = c.kind === "secret";
  const usable = !secret || e2e.usableHere(c, state.me?.id);
  const posting = canPost(c) && usable;
  el.app.classList.toggle("is-secret", secret);
  el.composer.hidden = !posting;
  el.composerNote.hidden = posting;
  if (!posting) {
    el.composerNote.replaceChildren(...(!usable
      ? [svg(ICON.lock), tr("This secret chat belongs to another device. Its messages can’t be read here.")]
      : [h("button", { class: "btn btn-ghost", type: "button", onclick: () => setPrefs(c, { muted: !c.muted }) },
          svg(c.muted ? ICON.bell : ICON.mute), c.muted ? tr("Turn on notifications") : tr("Mute"))]));
  }
  updateSendButton();
}

function renderHeader() {
  const c = state.convs.get(state.active);
  if (!c) return;
  const group = c.kind === "group";
  paintAvatar(el.peerAvatar, c.peer || { id: c.id, name: c.title }, { online: c.peer?.online, group });
  setText(el.peerName, c.title);
  el.peerName.className = c.kind === "secret" ? "secret" : c.kind === "channel" ? "channel" : "";
  const s = el.peerStatus;
  const typing = typingText(c);
  if (typing) {
    s.className = "status typing";
    s.replaceChildren(typing, h("span", { class: "typing-dots" }, h("i"), h("i"), h("i")));
  } else if (c.kind === "channel") {
    s.className = "status";
    const n = c.subscribers || 0;
    s.textContent = trn(n, "{n} subscriber", "{n} subscribers");
  } else if (group) {
    const online = c.members.filter((m) => m.online && m.id !== state.me?.id).length;
    s.className = "status";
    s.textContent = trn(c.members.length, "{n} member", "{n} members") + (online ? `, ${tr("{n} online", { n: online })}` : "");
  } else {
    s.className = "status" + (c.peer?.online ? " on" : "");
    s.textContent = c.peer?.online ? tr("online") : lastSeenText(c.peer?.last_seen);
  }
  // The end of the time axis: a live trace while someone types, a beating dot while someone is there.
  const someoneHere = c.kind !== "channel" && c.members.some((m) => m.online && m.id !== state.me?.id);
  el.now.className = "now" + (typing ? " typing" : someoneHere ? " live" : "");
  el.callAudio.hidden = el.callVideo.hidden = !(c.kind === "direct" || c.kind === "secret");
  if (c.ttl && !typing) {
    const label = TTL_OPTIONS.find(([v]) => v === c.ttl)?.[1] || "";
    s.append(h("span", { class: "ttl-badge", title: tr("Auto-delete messages") }, svg(ICON.timer), label));
  }
  const pin = c.pinned_message;
  el.pinnedBar.hidden = !pin;
  if (pin) setText(el.pinnedSnippet, snippet(pin));
  applyComposerMode(c);
}
setInterval(() => { if (state.active) renderHeader(); }, 60000); // keeps "last seen 5 minutes ago" fresh

// ---------------------------------------------------------------- message list
// Adds one message to history (deduplicating by id and client_id). Returns true if it was new.
function addMessage(m, { animate }) {
  const hist = state.history.get(m.conversation);
  if (!hist?.loaded) return true; // not open yet: will load from the server
  if (m.id && hist.msgs.some((x) => x.id === m.id)) return false;

  // Our own pending bubble becomes confirmed in place.
  const pendingIdx = hist.msgs.findIndex((x) => !x.id && x.client_id === m.client_id);
  if (pendingIdx !== -1) {
    const local = hist.msgs[pendingIdx];
    hist.msgs[pendingIdx] = m;
    if (state.active === m.conversation) {
      const node = el.list.querySelector(`[data-cid="${m.client_id}"]`);
      if (node) {
        node.dataset.id = m.id;
        node.classList.remove("pending", "failed", "uploading");
        node.title = "";
        node.querySelector(".progress")?.remove();
        const photo = node.querySelector(".photo");
        if (photo && m.attachment) photo.dataset.full = m.attachment.url;
        const file = node.querySelector("a.file");
        if (file && m.attachment) file.href = m.attachment.url;
        const c = state.convs.get(m.conversation);
        setTick(node, m.id <= c.peer_read ? "read" : "sent");
      }
    }
    // The local blob keeps showing the photo/voice we already have in memory; free it later.
    if (local.localUrl) setTimeout(() => URL.revokeObjectURL(local.localUrl), 5 * 60 * 1000);
    return false;
  }

  if (hist.hasNewer && m.id) {
    // We're looking at an older window (search result); the newest page loads on "jump down".
    if (state.active === m.conversation && m.sender !== state.me?.id) { state.unseenBelow++; updateJump(); }
    return true;
  }
  // Keep confirmed messages in id order; pending ones stay last.
  let idx = hist.msgs.length;
  if (m.id) while (idx > 0 && (!hist.msgs[idx - 1].id || hist.msgs[idx - 1].id > m.id)) idx--;
  hist.msgs.splice(idx, 0, m);
  if (state.active === m.conversation) insertNode(hist, idx, animate);
  return true;
}

function insertNode(hist, idx, animate) {
  const m = hist.msgs[idx];
  const stick = isNearBottom();
  if (idx !== hist.msgs.length - 1) {
    rebuildList(hist, { keepScroll: true }); // rare out-of-order arrival
  } else {
    const prev = hist.msgs[idx - 1] || null;
    const frag = buildNodes([m], prev);
    if (animate) frag.lastElementChild.classList.add("enter");
    el.list.append(frag);
    if (prev) refreshGrouping(prev, hist.msgs[idx - 2] || null, m, findNode(prev));
  }
  if (m.sender === state.me?.id || stick) scrollToBottom(animate);
  else { state.unseenBelow++; updateJump(); }
}

function rebuildList(hist, { keepScroll }) {
  const top = el.scroller.scrollTop;
  el.list.replaceChildren(buildNodes(hist.msgs, null));
  if (keepScroll) el.scroller.scrollTop = top;
}

function findNode(m) {
  return m.id ? el.list.querySelector(`[data-id="${m.id}"]`) : el.list.querySelector(`[data-cid="${m.client_id}"]`);
}

function continues(a, b) {
  // b directly follows a from the same sender within a few minutes on the same day.
  if (!a || !b || a.sender !== b.sender || a.kind === "system" || b.kind === "system") return false;
  const ta = new Date(a.created_at), tb = new Date(b.created_at);
  return tb - ta < GROUP_GAP_MS && sameDay(ta, tb);
}

// Silence is drawn to scale: the longer nobody wrote, the longer the empty stretch of the time axis
// (logarithmic, so a night doesn't push the chat off the screen). Pauses of an hour or more are labelled.
function paintPause(node, prev, m) {
  const ta = prev && new Date(prev.created_at), tb = new Date(m.created_at);
  const mins = prev && sameDay(ta, tb) ? Math.max(0, (tb - ta) / 60000) : 0;
  if (!mins || continues(prev, m)) { node.style.removeProperty("--pause"); delete node.dataset.pause; return; }
  node.style.setProperty("--pause", `${Math.round(Math.min(112, 14 * Math.log2(1 + mins / 5)))}px`);
  if (mins >= 60) node.dataset.pause = tr("{pause} of silence", { pause: fmtPause(mins) });
  else delete node.dataset.pause;
}

function refreshGrouping(m, prev, next, node) {
  if (!node || m.kind === "system") return;
  paintPause(node, prev, m);
  const start = !continues(prev, m), end = !continues(m, next);
  if (node.classList.contains("grp-start") === start && node.classList.contains("grp-end") === end) return;
  const c = state.convs.get(m.conversation);
  // In groups the sender's name/avatar sit at the group edges, so the node is rebuilt.
  if (c?.kind === "group" && m.sender !== state.me?.id) { node.replaceWith(messageNode(m, c, prev, next)); return; }
  node.classList.toggle("grp-start", start);
  node.classList.toggle("grp-end", end);
}

// Builds message nodes (plus day separators) for a contiguous run of messages.
function buildNodes(msgs, prevBefore, nextAfter = null) {
  const frag = document.createDocumentFragment();
  const c = state.convs.get(msgs[0]?.conversation);
  let prev = prevBefore;
  msgs.forEach((m, i) => {
    const d = new Date(m.created_at);
    if (!prev || !sameDay(new Date(prev.created_at), d)) frag.append(h("div", { class: "day" }, h("span", {}, dayLabel(d))));
    const next = msgs[i + 1] || nextAfter;
    frag.append(messageNode(m, c, prev, next));
    prev = m;
  });
  return frag;
}

function messageNode(m, c, prev, next) {
  const contPrev = continues(prev, m), contNext = continues(m, next);
  if (m.kind === "system") {
    const node = h("div", { class: "sys", dataset: { cid: m.client_id } }, h("span", {}, eventText(m)));
    if (m.id) node.dataset.id = m.id;
    return node;
  }
  // Channel posts are signed by the channel, so they always sit on the left.
  const mine = m.sender === state.me?.id && c?.kind !== "channel";
  const group = c?.kind === "group";
  const sender = state.users.get(m.sender) || (m.sender_info && mergeUser({ ...m.sender_info, online: false }));
  const att = m.deleted ? null : (m.localAttachment || m.attachment);
  const node = h("div", { class: `msg ${mine ? "out" : "in"}`, dataset: { cid: m.client_id } });
  if (m.id) node.dataset.id = m.id;
  paintPause(node, prev, m);
  if (!contPrev) node.classList.add("grp-start");
  if (!contNext) node.classList.add("grp-end");
  if (m.deleted) node.classList.add("deleted");
  if (!att && !m.reply_to && m.body && EMOJI_ONLY_RE.test(m.body.trim())) node.classList.add("emoji");
  if (att && m.kind === "image" && !m.body && !m.reply_to && !m.forwarded_from && !(group && !mine && !contPrev)) node.classList.add("media-only");

  const bubble = h("div", { class: "bubble" });
  if (group && !mine && !contPrev) {
    bubble.append(h("div", { class: "sender", style: tint(m.sender) }, sender?.name || tr("Member")));
  }
  if (m.forwarded_from) {
    bubble.append(h("div", { class: "fwd" }, svg(ICON.forward), tr("Forwarded from "), h("b", {}, m.forwarded_from.name || "")));
  }
  if (m.reply_to) {
    const r = m.reply_to;
    const who = r.sender === state.me?.id ? tr("You") : state.users.get(r.sender)?.name || tr("Message");
    bubble.append(h("button", { class: "quote", type: "button", dataset: { jump: r.id }, style: tint(r.sender) },
      h("b", {}, who), h("span", { class: "q-text" }, snippet(r))));
  }
  if (att) bubble.append(attachmentNode(m, att, mine));
  if (m.kind === "call" && !m.deleted) { bubble.append(callNode(m)); node.classList.add("call-msg"); }
  if (c?.kind === "channel") node.classList.add("post");
  if (m.kind === "sticker" && !m.deleted) {
    node.classList.add("sticker");
    bubble.append(h("img", { class: "sticker-img", src: stickerUrl(m.body), alt: tr("Sticker"), width: 160, height: 160, draggable: false }));
  } else if (m.deleted) bubble.append(h("span", { class: "text" }, tr("Message deleted")));
  else if (m.encrypted && !m.decrypted) bubble.append(h("span", { class: "text e2e-fail" }, svg(ICON.lock), tr("Can’t be decrypted on this device")));
  else if (m.body && m.kind !== "sticker") bubble.append(richText(h("span", { class: "text" }), m.body));

  const meta = h("span", { class: "meta" });
  if (m.expires_at && !m.deleted) meta.append(svg(ICON.timer, "ttl"));
  if (m.edited_at && !m.deleted) meta.append(h("span", { class: "edited" }, tr("edited")));
  meta.append(h("time", { datetime: m.created_at }, fmtTime.format(new Date(m.created_at))));
  bubble.append(meta);
  const reactions = !m.deleted && reactionsNode(m);
  if (reactions) bubble.append(reactions);

  if (group && !mine) node.append(!contPrev ? avatar(sender || { id: m.sender, name: "?" }, { size: "sm" }) : h("span", { class: "avatar-gap" }));
  node.append(bubble);

  if (mine && !m.deleted) {
    if (!m.id) {
      node.classList.add("pending");
      if (m.failed) node.classList.add("failed");
      if (m.file && !m.failed) { node.classList.add("uploading"); bubble.append(progressRing(m.progress || 0)); }
      setTick(node, m.failed ? "error" : "clock");
    } else setTick(node, m.id <= (c?.peer_read || 0) ? "read" : "sent");
  }
  return node;
}

// Call log entry, worded from the viewer's side.
function callLabel(m) {
  const out = m.sender === state.me?.id, st = m.call?.status, v = m.call?.video;
  if (st === "ended") return out ? (v ? tr("Outgoing video call") : tr("Outgoing call")) : (v ? tr("Incoming video call") : tr("Incoming call"));
  if (out && st === "busy") return tr("They were on another call");
  if (out && st === "missed") return v ? tr("Unanswered video call") : tr("Unanswered call");
  if (st === "declined") return v ? tr("Declined video call") : tr("Declined call");
  if (out) return v ? tr("Cancelled video call") : tr("Cancelled call");
  return v ? tr("Missed video call") : tr("Missed call");
}

function callNode(m) {
  const out = m.sender === state.me?.id, st = m.call?.status;
  const missed = !out && st !== "ended";
  const d = m.call?.duration || 0;
  return h("button", { class: "call-log" + (missed ? " missed" : ""), type: "button", title: tr("Call back"), dataset: { callback: m.call?.video ? "video" : "audio" } },
    h("span", { class: "call-log-icon" }, svg(ICON[m.call?.video ? "video" : out ? "callOut" : "callIn"])),
    h("span", { class: "call-log-text" }, h("b", {}, callLabel(m)),
      h("small", {}, d ? fmtDuration(d) : st === "ended" ? "" : tr("Tap to call back"))));
}

function attachmentNode(m, att, mine) {
  if (m.kind === "image") {
    const w = att.width || 320, ht = att.height || 240;
    // Explicit size reserves space before the image loads, so the list never jumps.
    const scale = Math.min(1, 330 / w, 360 / ht);
    const img = h("img", {
      src: att.preview_url || att.url, alt: att.name || tr("Photo"), loading: "lazy", decoding: "async",
      width: Math.round(w * scale), height: Math.round(ht * scale),
    });
    img.addEventListener("load", () => img.classList.add("loaded"), { once: true });
    return h("button", {
      class: "photo", type: "button", dataset: { full: m.attachment?.url || att.url, name: att.name || "" },
      style: `aspect-ratio:${w}/${ht};width:${Math.round(w * scale)}px`,
    }, img);
  }
  if (m.kind === "voice") return voiceNode(att, mine);
  return h("a", { class: "file", href: att.url || "#", download: att.name, rel: "noopener", dataset: att.encrypted ? { secret: m.id } : {} },
    h("span", { class: "file-icon" }, svg(ICON.file)),
    h("span", { class: "file-info" }, h("b", {}, att.name), h("small", {}, fmtBytes(att.size))));
}

const progressRing = (p) => h("span", { class: "progress", style: `--p:${Math.round(p * 100)}` });

function setTick(node, kind) {
  const meta = node.querySelector(".meta");
  if (!meta) return;
  meta.querySelector(".tick")?.remove();
  meta.append(svg(ICON[kind], "tick"));
  node.classList.toggle("sent", kind === "sent");
}

// Clicks inside the list: photos, voice, quotes, failed retries.
el.list.addEventListener("click", (e) => {
  const failed = e.target.closest(".msg.failed");
  if (failed) { retry(failed.dataset.cid); return; }
  const secretFile = e.target.closest(".file[data-secret]");
  if (secretFile) { e.preventDefault(); const m = msgFromNode(secretFile.closest(".msg")); if (m) downloadAttachment(m); return; }
  const callback = e.target.closest(".call-log");
  if (callback) { calls.start(state.active, callback.dataset.callback === "video"); return; }
  const photo = e.target.closest(".photo");
  if (photo) { openViewer({ src: photo.querySelector("img").currentSrc, full: photo.dataset.full, name: photo.dataset.name }); return; }
  const play = e.target.closest(".vplay");
  if (play) { toggleVoice(play.closest(".voice")); return; }
  const wave = e.target.closest(".vwave");
  if (wave) {
    const r = wave.getBoundingClientRect();
    toggleVoice(wave.closest(".voice"), Math.min(1, Math.max(0, (e.clientX - r.left) / r.width)));
    return;
  }
  const quote = e.target.closest(".quote");
  if (quote) jumpTo(Number(quote.dataset.jump));
});

async function jumpTo(id) {
  const convId = state.active;
  let node = el.list.querySelector(`.msg[data-id="${id}"]`);
  if (!node) {
    // Not loaded: fetch a window of history around it (we may then be "in the past").
    try {
      const page = await fetchPage(`/api/conversations/${convId}/messages?around=${id}`, convId);
      if (state.active !== convId) return;
      const hist = { msgs: page.messages, hasMore: page.has_more, hasNewer: page.has_newer, loaded: true };
      if (!hist.hasNewer) for (const p of state.outbox.values()) if (p.conversation === convId) hist.msgs.push(p);
      state.history.set(convId, hist);
      el.list.replaceChildren(buildNodes(hist.msgs, null));
      el.sentinel.classList.toggle("loading", hist.hasMore);
      el.sentinelBottom.classList.toggle("loading", !!hist.hasNewer);
      node = el.list.querySelector(`.msg[data-id="${id}"]`);
    } catch { /* falls through to the toast */ }
  }
  if (!node) { toast(tr("Message not found")); return; }
  node.scrollIntoView({ block: "center", behavior: "instant" });
  node.classList.remove("flash");
  void node.offsetWidth; // restart the animation
  node.classList.add("flash");
  updateJump();
}

// Scrolling down inside an older window loads newer pages until we're back at the live end.
const bottomObserver = new IntersectionObserver((entries) => {
  if (entries.some((e) => e.isIntersecting)) loadNewer();
}, { root: el.scroller, rootMargin: "0px 0px 400px 0px" });
bottomObserver.observe(el.sentinelBottom);

let loadingNewer = null;
function loadNewer() {
  if (!loadingNewer) loadingNewer = doLoadNewer().finally(() => { loadingNewer = null; });
  return loadingNewer;
}
async function doLoadNewer() {
  const id = state.active;
  const hist = state.history.get(id);
  if (!hist?.loaded || !hist.hasNewer) return;
  try {
    const page = await fetchPage(`/api/conversations/${id}/messages?after=${lastConfirmedId(hist)}&limit=40`, id);
    if (state.active !== id || !page.messages.length && page.has_more) return;
    const prev = hist.msgs[hist.msgs.length - 1] || null;
    el.list.append(buildNodes(page.messages, prev));
    if (prev && page.messages[0]) refreshGrouping(prev, hist.msgs[hist.msgs.length - 2] || null, page.messages[0], findNode(prev));
    hist.msgs.push(...page.messages);
    hist.hasNewer = page.has_more;
    if (!hist.hasNewer) {
      for (const p of state.outbox.values()) if (p.conversation === id) { hist.msgs.push(p); el.list.append(buildNodes([p], hist.msgs[hist.msgs.length - 2])); }
    }
    el.sentinelBottom.classList.toggle("loading", !!hist.hasNewer);
    updateJump();
  } catch { /* retried on next intersection */ }
}

const atLiveEnd = () => !state.history.get(state.active)?.hasNewer;

// ---------------------------------------------------------------- context menus (right click / long press)
let menuTarget = null;
function showMenu(items, x, y, target, header = null) {
  el.menu.replaceChildren(...(header ? [header] : []), ...items.map(([icon, label, fn, cls]) =>
    h("button", { class: `menu-item ${cls || ""}`, type: "button", role: "menuitem", onclick: () => { closeMenu(); fn(); } }, svg(ICON[icon]), label)));
  el.menu.hidden = false;
  const r = el.menu.getBoundingClientRect();
  el.menu.style.left = `${Math.max(8, Math.min(x, innerWidth - r.width - 8))}px`;
  el.menu.style.top = `${Math.max(8, Math.min(y, innerHeight - r.height - 8))}px`;
  menuTarget = target;
  target?.classList.add("selected");
  el.menu.querySelector(".menu-item")?.focus({ preventScroll: true });
}
function closeMenu() {
  if (el.menu.hidden) return;
  el.menu.hidden = true;
  menuTarget?.classList.remove("selected");
  menuTarget = null;
}

// iOS Safari fires no contextmenu on long press, so it is emulated for touch.
function onLongPress(container, selector, fn) {
  let timer = null, start = null;
  container.addEventListener("pointerdown", (e) => {
    if (e.pointerType !== "touch") return;
    const node = e.target.closest(selector);
    if (!node) return;
    start = { x: e.clientX, y: e.clientY };
    timer = setTimeout(() => { navigator.vibrate?.(10); fn(node, start.x, start.y); }, 480);
  });
  container.addEventListener("pointermove", (e) => {
    if (start && Math.hypot(e.clientX - start.x, e.clientY - start.y) > 8) clearTimeout(timer);
  }, { passive: true });
  for (const ev of ["pointerup", "pointercancel"]) container.addEventListener(ev, () => clearTimeout(timer));
}

function msgFromNode(node) {
  return state.history.get(state.active)?.msgs.find((v) => v.id === Number(node.dataset.id));
}

function openMessageMenu(node, x, y) {
  const m = msgFromNode(node);
  if (!m || m.deleted || m.kind === "system") return;
  const c = state.convs.get(state.active);
  const mine = m.sender === state.me?.id;
  const myReaction = Object.entries(m.reactions || {}).find(([, ids]) => ids.includes(state.me?.id))?.[0];
  const quick = h("div", { class: "quick-reactions" }, QUICK_REACTIONS.map((e) =>
    h("button", { type: "button", class: e === myReaction ? "on" : "", "aria-label": tr("React with {emoji}", { emoji: e }), onclick: () => { closeMenu(); react(m, e); } }, e)),
  h("button", { type: "button", class: "more", "aria-label": tr("More reactions"), onclick: () => { closeMenu(); openEmojiPicker(node, (e) => react(m, e)); } }, "+"));
  const pinned = c?.pinned_message?.id === m.id;
  if (m.kind === "call") {
    showMenu([
      ["phone", tr("Call back"), () => calls.start(state.active, false)],
      ["video", tr("Video call"), () => calls.start(state.active, true)],
    ], x, y, node, quick);
    return;
  }
  const writer = canPost(c) && !(m.encrypted && !m.decrypted);
  showMenu([
    writer && ["reply", tr("Reply"), () => setMode({ kind: "reply", msg: m })],
    m.body && m.kind !== "sticker" && !(m.encrypted && !m.decrypted) && ["copy", tr("Copy text"), () => navigator.clipboard?.writeText(m.body).then(() => toast(tr("Copied")))],
    !m.encrypted && ["forward", tr("Forward"), () => openForward([m])],
    writer && ["pin", pinned ? tr("Unpin") : tr("Pin"), () => pinMessage(pinned ? null : m.id)],
    m.attachment && m.kind !== "voice" && ["download", tr("Download"), () => downloadAttachment(m)],
    mine && writer && m.kind !== "sticker" && ["edit", m.body ? tr("Edit") : tr("Add a caption"), () => setMode({ kind: "edit", msg: m })],
    mine && writer && ["trash", tr("Delete"), () => deleteMessage(m), "danger"],
  ].filter(Boolean), x, y, node, quick);
}
el.list.addEventListener("contextmenu", (e) => {
  const node = e.target.closest(".msg");
  if (!node || e.target.closest("a")) return;
  e.preventDefault();
  openMessageMenu(node, e.clientX, e.clientY);
});
onLongPress(el.list, ".msg", openMessageMenu);
el.list.addEventListener("dblclick", (e) => {
  const node = e.target.closest(".msg");
  if (!node || !isDesktop() || e.target.closest(".text, a, .voice, .photo, .reactions")) return;
  const m = msgFromNode(node);
  if (m && !m.deleted) setMode({ kind: "reply", msg: m });
});
document.addEventListener("pointerdown", (e) => { if (!el.menu.contains(e.target)) closeMenu(); });
document.addEventListener("keydown", (e) => { if (e.key === "Escape") closeMenu(); });
el.scroller.addEventListener("scroll", closeMenu, { passive: true });

// ---------------------------------------------------------------- reactions
function react(m, emoji) {
  rememberEmoji(emoji);
  if (!socket.send({ type: "react", id: m.id, emoji })) toast(tr("No connection"));
}

function onReactions({ id, conversation, reactions }) {
  const hist = state.history.get(conversation);
  const m = hist?.msgs.find((x) => x.id === id);
  if (!m) return;
  m.reactions = reactions;
  if (state.active !== conversation) return;
  const node = el.list.querySelector(`.msg[data-id="${id}"]`);
  if (!node) return;
  const stick = isNearBottom();
  const old = node.querySelector(".reactions");
  const fresh = reactionsNode(m);
  if (old && fresh) old.replaceWith(fresh);
  else if (old) old.remove();
  else if (fresh) node.querySelector(".bubble").append(fresh);
  if (stick) scrollToBottom();
}

function reactionsNode(m) {
  const entries = Object.entries(m.reactions || {}).filter(([, ids]) => ids.length);
  if (!entries.length) return null;
  return h("div", { class: "reactions" }, entries.map(([emoji, ids]) => {
    const names = ids.map((id) => (id === state.me?.id ? tr("You") : state.users.get(id)?.name || "")).filter(Boolean).join(", ");
    return h("button", {
      type: "button", class: `reaction${ids.includes(state.me?.id) ? " mine" : ""}`, title: names, dataset: { emoji },
    }, h("span", { class: "r-emoji" }, emoji), ids.length > 1 ? h("span", { class: "r-count" }, String(ids.length)) :
      avatar(state.users.get(ids[0]) || { id: ids[0], name: "?" }, { size: "xs" }));
  }));
}

el.list.addEventListener("click", (e) => {
  const chip = e.target.closest(".reaction");
  if (!chip) return;
  e.stopPropagation();
  const m = msgFromNode(chip.closest(".msg"));
  if (m) react(m, chip.dataset.emoji);
}, true);

// ---------------------------------------------------------------- pin & forward
async function pinMessage(messageId) {
  try {
    upsertConv(await api(`/api/conversations/${state.active}/pin`, { method: "POST", body: { message_id: messageId } }));
    renderHeader();
  } catch (e) { toast(e.message); }
}
el.pinnedOpen.addEventListener("click", () => {
  const pin = state.convs.get(state.active)?.pinned_message;
  if (pin) jumpTo(pin.id);
});
el.pinnedClose.addEventListener("click", () => pinMessage(null));

function openForward(msgs) {
  const chosen = new Set();
  let btn;
  const list = h("ul", { class: "list picker-results tall" });
  const input = h("input", { type: "search", placeholder: tr("Forward to"), autocomplete: "off" });
  function render() {
    const q = input.value.trim().toLowerCase();
    list.replaceChildren(...sortedConvs().filter((c) => !q || c.title.toLowerCase().includes(q)).map((c) =>
      h("li", {
        class: `item pick${chosen.has(c.id) ? " picked" : ""}`,
        onclick: () => { chosen.has(c.id) ? chosen.delete(c.id) : chosen.add(c.id); btn.disabled = !chosen.size; render(); },
      },
      paintAvatar(h("span", { class: "avatar" }), c.peer || { id: c.id, name: c.title }, { group: c.kind === "group" }),
      h("div", { class: "item-main" }, h("div", { class: "item-name" }, c.title)),
      h("span", { class: "check" }, svg(ICON.check)))));
  }
  input.addEventListener("input", render);
  openModal({
    title: tr("Forward"),
    body: h("div", { class: "picker" }, h("div", { class: "search in-modal" }, svg(ICON.search), input), list),
    actions: [
      { label: tr("Cancel") },
      {
        label: tr("Send"), kind: "btn-primary", ref: (b) => { btn = b; b.disabled = true; },
        onClick: async () => {
          try {
            await api("/api/forward", { method: "POST", body: { message_ids: msgs.map((m) => m.id), conversation_ids: [...chosen] } });
            toast(chosen.size === 1 ? tr("Forwarded") : trn(chosen.size, "Forwarded to {n} chat", "Forwarded to {n} chats"));
            if (chosen.size === 1) navigate([...chosen][0]);
          } catch (e) { toast(e.message); return false; }
        },
      },
    ],
  });
  render();
  setTimeout(() => input.focus(), 50);
}

async function deleteMessage(m) {
  const ok = await confirmModal({ title: tr("Delete this message?"), text: tr("It will disappear for everyone in the chat."), confirm: tr("Delete"), danger: true });
  if (ok && !socket.send({ type: "message.delete", id: m.id })) toast(tr("No connection"));
}

// ---------------------------------------------------------------- infinite scroll upwards
const topObserver = new IntersectionObserver((entries) => {
  if (entries.some((e) => e.isIntersecting)) loadOlder();
}, { root: el.scroller, rootMargin: "400px 0px 0px 0px" });
topObserver.observe(el.sentinel);

let loadingOlder = null;
function loadOlder() {
  if (!loadingOlder) loadingOlder = doLoadOlder().finally(() => { loadingOlder = null; });
  return loadingOlder;
}
async function doLoadOlder() {
  const id = state.active;
  const hist = state.history.get(id);
  if (!hist?.loaded || !hist.hasMore) return;
  const oldest = hist.msgs.find((m) => m.id);
  if (!oldest) return;
  try {
    const page = await fetchPage(`/api/conversations/${id}/messages?before=${oldest.id}`, id);
    if (state.active !== id) return;
    hist.hasMore = page.has_more;
    el.sentinel.classList.toggle("loading", hist.hasMore);
    if (!page.messages.length) return;

    // Keep the viewport visually still while content is added above it.
    const prevHeight = el.scroller.scrollHeight;
    const prevTop = el.scroller.scrollTop;
    const firstOld = hist.msgs[0];
    const firstOldNode = findNode(firstOld);
    const lastNew = page.messages[page.messages.length - 1];
    const frag = buildNodes(page.messages, null, firstOld);
    const topDay = el.list.firstElementChild;
    if (topDay?.classList.contains("day") && sameDay(new Date(lastNew.created_at), new Date(firstOld.created_at))) topDay.remove();
    el.list.prepend(frag);
    refreshGrouping(firstOld, lastNew, hist.msgs[1] || null, firstOldNode);
    hist.msgs = page.messages.concat(hist.msgs);
    el.scroller.scrollTop = prevTop + (el.scroller.scrollHeight - prevHeight);
  } catch { /* retried on next intersection */ }
}

// ---------------------------------------------------------------- scrolling & read receipts
function isNearBottom() {
  const s = el.scroller;
  return s.scrollHeight - s.scrollTop - s.clientHeight < NEAR_BOTTOM_PX;
}
function isReading() {
  return document.visibilityState === "visible" && !el.scroller.hidden && isNearBottom() && atLiveEnd();
}
// Row heights settle after the first paint (content-visibility), photos load, the composer grows:
// while the reader is at the end, any of that keeps them at the end.
let pinnedToEnd = false;
const endKeeper = new ResizeObserver(() => { if (pinnedToEnd) el.scroller.scrollTop = el.scroller.scrollHeight; });
endKeeper.observe(el.list);
endKeeper.observe(el.scroller);
function scrollToBottom(smooth = false) {
  pinnedToEnd = !smooth;
  requestAnimationFrame(() => el.scroller.scrollTo({ top: el.scroller.scrollHeight, behavior: smooth ? "smooth" : "instant" }));
}
function updateJump() {
  el.jump.hidden = el.scroller.hidden || (isNearBottom() && atLiveEnd());
  el.now.hidden = !atLiveEnd();
  el.jumpCount.hidden = !state.unseenBelow;
  el.jumpCount.textContent = state.unseenBelow;
}

let scrollQueued = false;
el.scroller.addEventListener("scroll", () => {
  if (scrollQueued) return;
  scrollQueued = true;
  requestAnimationFrame(() => {
    scrollQueued = false;
    pinnedToEnd = el.scroller.scrollHeight - el.scroller.scrollTop - el.scroller.clientHeight < 8;
    if (isNearBottom()) { state.unseenBelow = 0; maybeMarkRead(); }
    updateJump();
  });
}, { passive: true });
el.jump.addEventListener("click", () => {
  if (!atLiveEnd()) { openConversation(state.active, { force: true }); return; } // back from an old window
  el.scroller.scrollTo({ top: el.scroller.scrollHeight, behavior: "smooth" });
});

let readTimer = null;
function maybeMarkRead() {
  clearTimeout(readTimer);
  readTimer = setTimeout(() => {
    const id = state.active;
    const c = state.convs.get(id);
    const hist = state.history.get(id);
    if (!c || !hist?.loaded || !isReading()) return;
    const last = lastConfirmedId(hist);
    if (c.unread) { c.unread = 0; renderSidebarSoon(); }
    if (last > c.my_read) {
      c.my_read = last;
      socket.send({ type: "read", conversation: id, message_id: last });
    }
  }, 250);
}

// ---------------------------------------------------------------- composer: reply / edit mode
function setMode(mode) {
  const wasEdit = state.mode?.kind === "edit";
  state.mode = mode;
  if (!mode) {
    el.ctxBar.hidden = true;
    if (wasEdit) { el.input.value = state.drafts.get(state.active) || ""; autosize(); }
    return;
  }
  const m = mode.msg;
  const who = m.sender === state.me?.id ? tr("You") : state.users.get(m.sender)?.name || "";
  el.ctxIcon.replaceChildren(svg(mode.kind === "edit" ? ICON.edit : ICON.reply));
  el.ctxTitle.textContent = mode.kind === "edit" ? tr("Editing") : tr("Reply: {name}", { name: who });
  el.ctxSnippet.textContent = previewText(m);
  el.ctxBar.hidden = false;
  if (mode.kind === "edit") {
    if (!wasEdit) state.drafts.set(state.active, el.input.value);
    el.input.value = m.body || "";
    autosize();
  }
  el.input.focus();
  if (mode.kind === "edit") el.input.setSelectionRange(el.input.value.length, el.input.value.length);
}
el.ctxCancel.addEventListener("click", () => setMode(null));

function saveDraft() {
  if (state.active && state.mode?.kind !== "edit") state.drafts.set(state.active, el.input.value);
}
function restoreDraft(id) {
  el.input.value = state.drafts.get(id) || "";
  autosize();
}

function autosize() {
  el.input.style.height = "auto";
  el.input.style.height = Math.min(el.input.scrollHeight + 2, 168) + "px";
  updateSendButton();
}
function updateSendButton() {
  const hasContent = !!el.input.value.trim() || state.tray.length > 0 || state.mode?.kind === "edit";
  el.send.hidden = !hasContent && !recorder;
  el.mic.hidden = hasContent || !!recorder;
}

let lastTypingSent = 0;
el.input.addEventListener("input", () => {
  autosize();
  if (state.mode?.kind === "edit") return;
  const now = Date.now();
  if (el.input.value.trim() && now - lastTypingSent > TYPING_SEND_EVERY && state.active) {
    lastTypingSent = now;
    socket.send({ type: "typing", conversation: state.active });
  }
});

el.input.addEventListener("keydown", (e) => {
  if (e.key === "Enter" && !e.shiftKey && !e.isComposing && isDesktop()) {
    e.preventDefault();
    el.composer.requestSubmit();
  } else if (e.key === "Escape" && (state.mode || state.tray.length)) {
    e.preventDefault();
    setMode(null);
    clearTray();
  } else if (e.key === "ArrowUp" && !el.input.value && !state.mode) {
    // Up arrow in an empty box edits your last message, like desktop messengers.
    const msgs = state.history.get(state.active)?.msgs || [];
    const last = [...msgs].reverse().find((m) => m.id && m.sender === state.me?.id && !m.deleted && m.kind !== "system");
    if (last) { e.preventDefault(); setMode({ kind: "edit", msg: last }); }
  }
});

el.composer.addEventListener("submit", async (e) => {
  e.preventDefault();
  if (recorder) { finishRecording(); return; }
  if (state.mode?.kind !== "edit" && !atLiveEnd()) await openConversation(state.active, { force: true });
  const body = el.input.value.trim();
  const conv = state.active;
  if (!conv) return;

  if (state.mode?.kind === "edit") {
    const m = state.mode.msg;
    if (!body && !m.attachment) return;
    if (body !== (m.body || "") && !(await sendEdit(m, body))) { toast(tr("No connection")); return; }
    setMode(null);
    return;
  }

  if (!body && !state.tray.length) return;
  const reply = state.mode?.kind === "reply" ? state.mode.msg : null;
  const files = state.tray.splice(0);
  renderTray();
  files.forEach((f, i) => {
    // The caption goes with the last file, so the text appears under the photos.
    sendFile(conv, f.file, { body: i === files.length - 1 ? body : "", reply: i === 0 ? reply : null, kind: f.kind, localUrl: f.url });
  });
  if (!files.length) {
    const p = makePending(conv, body, reply);
    state.outbox.set(p.client_id, p);
    addMessage(p, { animate: true });
    sendText(p);
  }
  el.input.value = "";
  state.drafts.delete(conv);
  lastTypingSent = 0;
  setMode(null);
  autosize();
  el.input.focus({ preventScroll: true });
});

function makePending(conv, body, reply, extra = {}) {
  return {
    id: null, conversation: conv, sender: state.me?.id, kind: "text", body,
    client_id: uuid(), created_at: new Date().toISOString(),
    reply_to: reply ? { id: reply.id, sender: reply.sender, text: previewText(reply) } : null,
    ...extra,
  };
}

async function sendText(p) {
  // If the socket is down, the message waits in the outbox and goes out on reconnect.
  if (p.gif) return; // GIFs go over HTTP (sendGif)
  const msg = { type: "message.send", conversation: p.conversation, client_id: p.client_id, body: p.body, reply_to: p.reply_to?.id };
  if (p.kind === "sticker") msg.kind = "sticker";
  const c = state.convs.get(p.conversation);
  if (c?.kind === "secret") {
    // In secret chats a sticker is just encrypted text with a marker; the server can't tell.
    const plain = p.kind === "sticker" ? STICKER_MARK + p.body : p.body;
    delete msg.kind;
    try { msg.body = await e2e.encrypt(c, state.me.id, plain); msg.encrypted = true; }
    catch (e) { markFailed(p, e.message); return; }
  }
  socket.send(msg);
}

async function sendEdit(m, body) {
  const c = state.convs.get(m.conversation);
  let wire = body;
  if (m.encrypted) {
    try { wire = await e2e.encrypt(c, state.me.id, body); } catch (e) { toast(e.message); return false; }
  }
  return socket.send({ type: "message.edit", id: m.id, body: wire });
}

function markFailed(p, message) {
  p.failed = true;
  const node = el.list.querySelector(`[data-cid="${p.client_id}"]`);
  if (node) {
    node.classList.remove("uploading");
    node.classList.add("failed");
    node.querySelector(".progress")?.remove();
    setTick(node, "error");
    node.title = tr("{error}. Tap to retry", { error: message || tr("Error") });
  }
  if (message) toast(message);
}

function retry(cid) {
  const p = state.outbox.get(cid);
  if (!p) return;
  p.failed = false;
  const node = el.list.querySelector(`[data-cid="${cid}"]`);
  if (node) {
    node.classList.remove("failed");
    node.title = "";
    setTick(node, "clock");
  }
  if (p.file) {
    node?.classList.add("uploading");
    node?.querySelector(".bubble").append(progressRing(0));
    doUpload(p);
  } else sendText(p);
}

// ---------------------------------------------------------------- attachments
const fileKind = (file) => (IMAGE_TYPES.includes(file.type) ? "image" : "file");

function addToTray(files) {
  if (!state.active) return;
  for (const file of files) {
    if (file.size > MAX_UPLOAD) { toast(tr("“{name}” is larger than 25 MB", { name: file.name })); continue; }
    if (state.tray.length >= 10) { toast(tr("Up to 10 files at a time")); break; }
    const kind = fileKind(file);
    state.tray.push({ file, kind, url: kind === "image" ? URL.createObjectURL(file) : null });
  }
  renderTray();
  el.input.focus();
}

function renderTray() {
  el.tray.replaceChildren(...state.tray.map((t, i) =>
    h("div", { class: `tray-item ${t.kind}` },
      t.kind === "image" ? h("img", { src: t.url, alt: "" }) :
        h("div", { class: "tray-file" }, svg(ICON.file), h("span", {}, t.file.name), h("small", {}, fmtBytes(t.file.size))),
      h("button", {
        class: "tray-remove", type: "button", "aria-label": tr("Remove"),
        onclick: () => { const [x] = state.tray.splice(i, 1); if (x.url) URL.revokeObjectURL(x.url); renderTray(); },
      }, svg(ICON.close)))));
  el.tray.hidden = !state.tray.length;
  updateSendButton();
}
function clearTray() {
  for (const t of state.tray) if (t.url) URL.revokeObjectURL(t.url);
  state.tray = [];
  renderTray();
}

el.attach.addEventListener("click", () => el.fileInput.click());
el.fileInput.addEventListener("change", () => { addToTray([...el.fileInput.files]); el.fileInput.value = ""; });
el.input.addEventListener("paste", (e) => {
  const files = [...(e.clipboardData?.files || [])];
  if (files.length) { e.preventDefault(); addToTray(files); }
});
let dragDepth = 0;
const chatPane = document.querySelector(".chat");
chatPane.addEventListener("dragenter", (e) => {
  if (!state.active || !e.dataTransfer?.types.includes("Files")) return;
  dragDepth++;
  el.dropzone.hidden = false;
});
chatPane.addEventListener("dragleave", () => { if (--dragDepth <= 0) { dragDepth = 0; el.dropzone.hidden = true; } });
chatPane.addEventListener("dragover", (e) => { if (state.active) e.preventDefault(); });
chatPane.addEventListener("drop", (e) => {
  e.preventDefault();
  dragDepth = 0;
  el.dropzone.hidden = true;
  addToTray([...(e.dataTransfer?.files || [])]);
});

function imageSize(url) {
  return new Promise((res) => {
    const i = new Image();
    i.onload = () => res([i.naturalWidth, i.naturalHeight]);
    i.onerror = () => res([320, 240]);
    i.src = url;
  });
}

async function sendFile(conv, file, { body, reply, kind, localUrl, duration, waveform }) {
  const local = { name: file.name, size: file.size, url: localUrl, duration, waveform };
  if (kind === "image" && localUrl) [local.width, local.height] = await imageSize(localUrl);
  const p = makePending(conv, body, reply, { kind, file, localAttachment: local, localUrl, progress: 0, duration, waveform });
  state.outbox.set(p.client_id, p);
  addMessage(p, { animate: true });
  // One at a time, so several files arrive in the order they were picked.
  uploadChain = uploadChain.then(() => doUpload(p));
}
let uploadChain = Promise.resolve();

async function doUpload(p) {
  const form = new FormData();
  const c = state.convs.get(p.conversation);
  if (c?.kind === "secret") {
    // Encrypt the bytes, then put the real metadata (and the file IV) inside the encrypted body.
    try {
      const { iv, data } = await e2e.encryptBytes(c, state.me.id, await p.file.arrayBuffer());
      const la = p.localAttachment || {};
      const meta = { caption: p.body || "", file: { kind: p.kind || "file", name: p.file.name || "file", mime: p.file.type || "application/octet-stream",
        size: p.file.size, width: la.width, height: la.height, duration: p.duration, waveform: p.waveform, iv } };
      form.append("file", new Blob([data]), "encrypted.bin");
      form.append("body", await e2e.encrypt(c, state.me.id, FILE_MARK + JSON.stringify(meta)));
      form.append("encrypted", "1");
    } catch (e) { markFailed(p, e.message); return; }
    form.append("client_id", p.client_id);
    if (p.reply_to) form.append("reply_to", p.reply_to.id);
    return sendForm(p, form);
  }
  form.append("file", p.file, p.file.name);
  form.append("client_id", p.client_id);
  form.append("body", p.body || "");
  if (p.reply_to) form.append("reply_to", p.reply_to.id);
  if (p.kind === "voice") {
    form.append("kind", "voice");
    form.append("duration", String(p.duration || 0));
    form.append("waveform", JSON.stringify(p.waveform || []));
  }
  return sendForm(p, form);
}

async function sendForm(p, form) {
  let lastPaint = 0;
  try {
    const { message } = await upload(`/api/conversations/${p.conversation}/upload`, form, (ratio) => {
      p.progress = ratio;
      const now = performance.now();
      if (now - lastPaint < 50) return; // ~20 fps is plenty for a progress ring
      lastPaint = now;
      el.list.querySelector(`[data-cid="${p.client_id}"] .progress`)?.style.setProperty("--p", Math.round(ratio * 100));
    });
    queue(async () => onMessage(await reveal(message))); // the socket echo may come first or later; both paths are idempotent
  } catch (e) {
    markFailed(p, e.message);
  }
}

// ---------------------------------------------------------------- voice messages
let recorder = null;
el.mic.addEventListener("click", async () => {
  if (recorder) return;
  if (!canRecord()) {
    toast(window.isSecureContext ? tr("This browser can’t record audio") : tr("Voice messages need https or localhost"));
    return;
  }
  try {
    el.recWave.replaceChildren();
    recorder = await startRecording({
      onTick: (sec, level) => {
        el.recTime.textContent = fmtDuration(sec);
        el.recWave.append(h("i", { style: `height:${Math.max(10, Math.min(100, level * 380))}%` }));
        if (el.recWave.childElementCount > 70) el.recWave.firstElementChild.remove();
        if (sec > 15 * 60) finishRecording(); // hard cap
      },
    });
    el.recording.hidden = false;
    el.input.hidden = true;
    el.composer.classList.add("is-recording");
    updateSendButton();
  } catch (e) {
    recorder = null;
    toast(e.name === "NotAllowedError" ? tr("Allow microphone access in your browser settings") : tr("The microphone is unavailable"));
  }
});

function endRecordingUi() {
  recorder = null;
  el.recording.hidden = true;
  el.input.hidden = false;
  el.composer.classList.remove("is-recording");
  el.recTime.textContent = "0:00";
  updateSendButton();
}
el.recCancel.addEventListener("click", () => { recorder?.cancel(); endRecordingUi(); });

async function finishRecording() {
  const r = recorder;
  if (!r) return;
  const conv = state.active;
  endRecordingUi();
  const { blob, mime, duration, waveform } = await r.stop();
  if (duration < 0.6 || !blob.size) { toast(tr("The recording is too short")); return; }
  const ext = mime.includes("mp4") ? "m4a" : mime.includes("ogg") ? "ogg" : "webm";
  const file = new File([blob], `voice.${ext}`, { type: mime });
  const reply = state.mode?.kind === "reply" ? state.mode.msg : null;
  setMode(null);
  sendFile(conv, file, { body: "", reply, kind: "voice", localUrl: URL.createObjectURL(blob), duration, waveform: waveform.slice(0, WAVE_BARS) });
}

// ---------------------------------------------------------------- boot
(async function boot() {
  try {
    setMe(await api("/api/me"));
  } catch { return; }
  initProfile({ getMe: () => state.me, setMe, toast, meButton: el.meBtn });
  socket.connect();
  route(); // the chat list arrives from resync() once the socket opens
})();


// ---------------------------------------------------------------- channels
const subs = (n) => trn(n, "{n} subscriber", "{n} subscribers");
const channelLink = (handle) => `${location.origin}/#/join/${handle}`;

function renderChannels(channels) {
  el.channelsFound.replaceChildren(...channels.map((ch) =>
    h("li", { class: "item", dataset: { channel: ch.handle } },
      paintAvatar(h("span", { class: "avatar" }), { id: ch.id, name: ch.title }),
      h("div", { class: "item-main" },
        h("div", { class: "item-name channel" }, ch.title),
        h("div", { class: "item-preview" }, `@${ch.handle} · ${subs(ch.subscribers)}`)),
      h("span", { class: "tag" }, ch.joined ? tr("subscribed") : ""))));
  el.channelsLabel.hidden = !channels.length;
  if (channels.length) el.searchResults.hidden = false;
}

el.channelsFound.addEventListener("click", async (e) => {
  const li = e.target.closest("[data-channel]");
  if (!li) return;
  el.search.value = "";
  el.searchResults.hidden = true;
  renderSidebarSoon();
  openJoin(li.dataset.channel);
});

async function joinChannel(handle) {
  const conv = await api(`/api/channels/${encodeURIComponent(handle)}/join`, { method: "POST", body: {} });
  upsertConv(conv);
  renderSidebarSoon();
  navigate(conv.id);
}

async function openJoin(handle) {
  let ch;
  try { ch = await api(`/api/channels/${encodeURIComponent(handle)}`); } catch (e) { toast(e.message); return; }
  if (ch.joined) { if (!state.convs.has(ch.id)) await refreshConv(ch.id); navigate(ch.id); return; }
  openModal({
    title: tr("Channel"),
    body: h("div", { class: "profile-card" },
      paintAvatar(h("span", { class: "avatar xl" }), { id: ch.id, name: ch.title }),
      h("h3", {}, ch.title),
      h("p", { class: "muted" }, `@${ch.handle} · ${subs(ch.subscribers)}`),
      ch.description ? h("p", { class: "bio" }, ch.description) : ""),
    actions: [
      { label: tr("Close") },
      { label: tr("Subscribe"), kind: "btn-primary", onClick: async () => { try { await joinChannel(ch.handle); } catch (e) { toast(e.message); return false; } } },
    ],
  });
}

function openNewChannel() {
  let createBtn;
  const title = h("input", { class: "text-input", placeholder: tr("Channel name"), maxlength: 80, "aria-label": tr("Channel name") });
  const handle = h("input", { class: "text-input", placeholder: tr("link, for example pulse_news"), maxlength: 32, "aria-label": tr("Public link"), autocapitalize: "off", spellcheck: false });
  const desc = h("textarea", { class: "text-input", placeholder: tr("Description (optional)"), maxlength: 255, rows: 2, "aria-label": tr("Description") });
  const hint = h("small", { class: "muted" }, tr("Latin letters, digits and _, at least 4 characters. Anyone with the link can subscribe."));
  const valid = () => title.value.trim() && /^[a-z][a-z0-9_]{3,31}$/.test(handle.value.trim().replace(/^@/, "").toLowerCase());
  const update = () => { if (createBtn) createBtn.disabled = !valid(); };
  title.addEventListener("input", () => {
    // Suggest a handle from a Latin title until the user types their own.
    if (!handle.dataset.touched) handle.value = title.value.toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^[^a-z]+|_+$/g, "").slice(0, 32);
    update();
  });
  handle.addEventListener("input", () => { handle.dataset.touched = "1"; update(); });
  openModal({
    title: tr("New channel"),
    body: h("div", { class: "stack" }, title, h("label", { class: "handle-field" }, h("span", {}, "@"), handle), hint, desc),
    actions: [
      { label: tr("Cancel") },
      {
        label: tr("Create"), kind: "btn-primary", ref: (b) => { createBtn = b; update(); },
        onClick: async () => {
          try {
            const conv = await api("/api/conversations/channel", { method: "POST", body: { title: title.value, handle: handle.value, description: desc.value } });
            upsertConv(conv);
            renderSidebarSoon();
            navigate(conv.id);
          } catch (e) { toast(e.message); return false; }
        },
      },
    ],
  });
  setTimeout(() => title.focus(), 50);
}

function openChannelInfo(id) {
  const body = h("div", { class: "stack" });
  const rerender = (e) => { if (e.detail === id) render(); };
  const modal = openModal({ title: tr("Channel"), body, onClose: () => window.removeEventListener("pulse:conv", rerender) });
  window.addEventListener("pulse:conv", rerender);

  function render() {
    const c = state.convs.get(id);
    if (!c) { modal.close(); return; }
    const admin = canPost(c), owner = c.my_role === "owner";
    const title = h("input", { class: "text-input", value: c.title, maxlength: 80, "aria-label": tr("Channel name"), readOnly: !admin });
    const desc = h("textarea", { class: "text-input", maxlength: 255, rows: 2, placeholder: admin ? tr("Description") : "", "aria-label": tr("Description"), readOnly: !admin });
    desc.value = c.description || "";
    const save = h("button", { class: "btn btn-primary", type: "button", hidden: true }, tr("Save"));
    const dirty = () => { save.hidden = !admin || !title.value.trim() || (title.value.trim() === c.title && desc.value.trim() === (c.description || "")); };
    title.addEventListener("input", dirty);
    desc.addEventListener("input", dirty);
    save.addEventListener("click", async () => {
      try {
        if (title.value.trim() !== c.title) await api(`/api/conversations/${id}/rename`, { method: "POST", body: { title: title.value } });
        upsertConv(await api(`/api/conversations/${id}/channel`, { method: "POST", body: { description: desc.value } }));
        renderSidebarSoon(); renderHeader(); render();
      } catch (e) { toast(e.message); }
    });
    const admins = c.members.filter((m) => m.role !== "member");
    body.replaceChildren(
      h("div", { class: "group-head" }, paintAvatar(h("span", { class: "avatar xl" }), { id: c.id, name: c.title }),
        h("div", { class: "group-title" }, title, save)),
      desc,
      h("button", { class: "item action", type: "button", onclick: () => navigator.clipboard?.writeText(channelLink(c.handle)).then(() => toast(tr("Link copied"))) },
        h("span", { class: "avatar ghost" }, svg(ICON.link)),
        h("div", { class: "item-main" }, h("div", { class: "item-name" }, "@" + c.handle), h("div", { class: "item-preview" }, tr("Copy invite link"))), h("span")),
      h("div", { class: "side-label" }, tr("{subscribers}, admins:", { subscribers: subs(c.subscribers || 0) })),
      owner ? h("button", { class: "item action", type: "button", onclick: () => addChannelAdmins(c) },
        h("span", { class: "avatar ghost" }, svg(ICON.groupAdd)),
        h("div", { class: "item-main" }, h("div", { class: "item-name" }, tr("Add an admin"))), h("span")) : "",
      h("ul", { class: "list" }, admins.map((m) => memberRow(m, h("span", { class: "tag" }, m.role === "owner" ? tr("owner") : tr("admin"))))),
      admin ? h("div", { class: "side-label" }, tr("Auto-delete posts")) : "", admin ? ttlSelect(c) : "",
      h("button", { class: "btn btn-ghost", type: "button", onclick: () => setPrefs(c, { muted: !c.muted }).then(render) },
        svg(c.muted ? ICON.bell : ICON.mute), c.muted ? tr("Turn on notifications") : tr("Mute")),
      h("button", {
        class: "btn btn-danger-ghost", type: "button",
        onclick: async () => {
          const ok = await confirmModal({ title: owner ? tr("Leave your own channel?") : tr("Unsubscribe?"), text: owner ? tr("An admin will become the owner.") : tr("You’ll stop getting posts from “{title}”.", { title: c.title }), confirm: owner ? tr("Leave the channel") : tr("Unsubscribe"), danger: true });
          if (!ok) return;
          try { await api(`/api/conversations/${id}/leave`, { method: "POST", body: {} }); modal.close(); removeConv(id); }
          catch (e) { toast(e.message); }
        },
      }, svg(ICON.leave), owner ? tr("Leave channel") : tr("Unsubscribe")));
  }
  render();
}

function addChannelAdmins(c) {
  let ids = [], btn;
  const picker = peoplePicker({ exclude: new Set(c.members.filter((m) => m.role !== "member").map((m) => m.id)), onChange: (v) => { ids = v; if (btn) btn.disabled = !ids.length; } });
  openModal({
    title: tr("Channel admins"),
    body: h("div", { class: "stack" }, h("small", { class: "muted" }, tr("Admins can publish posts and edit the description.")), picker.node),
    actions: [
      { label: tr("Cancel") },
      {
        label: tr("Make admin"), kind: "btn-primary", ref: (b) => { btn = b; b.disabled = true; },
        onClick: async () => {
          try {
            upsertConv(await api(`/api/conversations/${c.id}/admins`, { method: "POST", body: { user_ids: ids } }));
            window.dispatchEvent(new CustomEvent("pulse:conv", { detail: c.id }));
          } catch (e) { toast(e.message); return false; }
        },
      },
    ],
  });
  setTimeout(() => picker.input.focus(), 50);
}

// ---------------------------------------------------------------- secret chats
let startingSecret = false;
async function startSecret(userId) {
  if (!e2e.supported) { toast(tr("This browser doesn’t support encryption")); return; }
  if (startingSecret) return; // double click / Enter on the button while the dialog closes
  startingSecret = true;
  try {
    await e2e.init();
    const conv = await api("/api/conversations/secret", { method: "POST", body: { user_id: userId, kid: e2e.deviceKid() } });
    upsertConv(conv);
    renderSidebarSoon();
    navigate(conv.id);
  } catch (e) { toast(e.message); }
  finally { startingSecret = false; }
}

function openNewSecret() {
  let ids = [], btn;
  const picker = peoplePicker({ exclude: new Set([state.me.id]), onChange: (v) => { ids = v; if (btn) btn.disabled = ids.length !== 1; } });
  openModal({
    title: tr("Secret chat"),
    body: h("div", { class: "stack" },
      h("p", { class: "secret-explain" }, svg(ICON.lock),
        tr("End-to-end encrypted: only your device and theirs hold the keys, and the server sees nothing but ciphertext. Messages can’t be forwarded, and you can make them disappear.")),
      picker.node),
    actions: [
      { label: tr("Cancel") },
      { label: tr("Start"), kind: "btn-primary", ref: (b) => { btn = b; b.disabled = true; }, onClick: () => { startSecret(ids[0]); } },
    ],
  });
  setTimeout(() => picker.input.focus(), 50);
}

function ttlSelect(c) {
  const sel = h("select", { class: "text-input", "aria-label": tr("Auto-delete messages") },
    TTL_OPTIONS.map(([v, label]) => h("option", { value: v, selected: v === (c.ttl || 0) }, label)));
  sel.addEventListener("change", async () => {
    try {
      upsertConv(await api(`/api/conversations/${c.id}/ttl`, { method: "POST", body: { ttl: Number(sel.value) } }));
      renderSidebarSoon();
      if (state.active === c.id) renderHeader();
    } catch (e) { toast(e.message); }
  });
  return sel;
}

const TTL_OPTIONS = [[0, tr("Off")], [30, tr("30 seconds")], [300, tr("5 minutes")], [3600, tr("1 hour")], [86400, tr("1 day")], [604800, tr("1 week")]];

async function openSecretInfo(id) {
  const c = state.convs.get(id);
  if (!c) return;
  const usable = e2e.usableHere(c, state.me?.id);
  const fp = await e2e.fingerprint(c).catch(() => null);
  const ttl = ttlSelect(c);
  const modal = openModal({
    title: tr("Secret chat"),
    body: h("div", { class: "stack" },
      h("div", { class: "profile-card" }, avatar(c.peer, { size: "xl", online: c.peer?.online }), h("h3", { class: "secret" }, c.title),
        h("p", { class: "muted" }, "@" + (c.peer?.username || ""))),
      h("div", { class: "side-label" }, tr("Encryption key")),
      fp ? h("div", { class: "fingerprint" }, h("div", { class: "fp-emoji" }, fp.emoji), h("code", {}, fp.hex),
        h("small", { class: "muted" }, tr("Compare these emoji with the other person face to face or on a call. If they match, nobody is tampering with your chat."))) : "",
      !usable ? h("p", { class: "secret-explain warn" }, svg(ICON.lock), tr("This chat was started on another device and can’t be decrypted here.")) : "",
      h("div", { class: "side-label" }, tr("Auto-delete messages")),
      ttl,
      h("button", {
        class: "btn btn-danger-ghost", type: "button",
        onclick: async () => {
          const ok = await confirmModal({ title: tr("Delete the secret chat?"), text: tr("The chat and all its messages will disappear for both of you."), confirm: tr("Delete"), danger: true });
          if (!ok) return;
          try { await api(`/api/conversations/${id}/leave`, { method: "POST", body: {} }); modal.close(); removeConv(id); }
          catch (e) { toast(e.message); }
        },
      }, svg(ICON.trash), tr("Delete secret chat"))),
  });
}

// Disappearing messages: hide them the moment their timer runs out (the server wipes them too).
setInterval(() => {
  const hist = state.active && state.history.get(state.active);
  if (!hist) return;
  const now = Date.now();
  for (const m of hist.msgs) {
    if (m.expires_at && !m.deleted && Date.parse(m.expires_at) <= now) onMessageUpdate({ ...m, deleted: true, body: "", reactions: {} });
  }
}, 1000);
