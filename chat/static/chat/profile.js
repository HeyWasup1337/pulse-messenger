// Profile dialog, theme, notifications (in-page + Web Push) and the installable app (PWA).
import { LANG, LANGUAGES, setLanguage, tr } from "./i18n.js";
import { h, api, upload, avatar, svg, ICON } from "./util.js";
import { openModal } from "./modal.js";

let installPrompt = null;
window.addEventListener("beforeinstallprompt", (e) => { e.preventDefault(); installPrompt = e; });

// ---------------------------------------------------------------- service worker
async function registerSW() {
  if (!("serviceWorker" in navigator)) return null;
  try {
    const reg = await navigator.serviceWorker.register("/sw.js", { scope: "/" });
    // A notification click while a tab is open: jump to that chat in this tab.
    navigator.serviceWorker.addEventListener("message", (e) => {
      if (e.data?.type === "open") location.href = e.data.url;
    });
    return reg;
  } catch (e) {
    console.warn("service worker failed", e);
    return null;
  }
}

// ---------------------------------------------------------------- theme
const THEMES = [["system", tr("System")], ["light", tr("Light")], ["dark", tr("Dark")]];
function currentTheme() { return localStorage.getItem("pulse-theme") || "system"; }
function applyTheme(t) {
  if (t === "system") { delete document.documentElement.dataset.theme; localStorage.removeItem("pulse-theme"); }
  else { document.documentElement.dataset.theme = t; localStorage.setItem("pulse-theme", t); }
}

// ---------------------------------------------------------------- notifications
const pushSupported = () => "serviceWorker" in navigator && "PushManager" in window && "Notification" in window && window.isSecureContext;

function b64ToBytes(b64) {
  const pad = "=".repeat((4 - (b64.length % 4)) % 4);
  const raw = atob((b64 + pad).replace(/-/g, "+").replace(/_/g, "/"));
  return Uint8Array.from(raw, (c) => c.charCodeAt(0));
}

async function currentSubscription() {
  if (!pushSupported()) return null;
  const reg = await navigator.serviceWorker.ready;
  return reg.pushManager.getSubscription();
}

async function enableNotifications() {
  const perm = await Notification.requestPermission();
  if (perm !== "granted") throw new Error(tr("Notifications are blocked in your browser settings"));
  const reg = await navigator.serviceWorker.ready;
  const { key } = await api("/api/push/key");
  let sub = await reg.pushManager.getSubscription();
  if (!sub) sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: b64ToBytes(key) });
  await registerSubscription(sub);
}

// The server words pushes in the language this device used when it last registered.
async function registerSubscription(sub) {
  await api("/api/push/subscribe", { method: "POST", body: sub.toJSON() });
  localStorage.setItem("pulse-push-lang", LANG);
}

async function syncPushLanguage() {
  if (localStorage.getItem("pulse-push-lang") === LANG) return;
  const sub = await currentSubscription();
  if (sub) await registerSubscription(sub);
}

// ---------------------------------------------------------------- language
async function switchLanguage(code) {
  setLanguage(code);
  // The offline page is cached in the old language: fetch it again before leaving.
  const shell = "caches" in window && (await caches.keys()).find((k) => k.endsWith("-shell"));
  if (shell) await (await caches.open(shell)).add("/offline/").catch(() => {});
  location.reload();
}

async function disableNotifications() {
  const sub = await currentSubscription();
  if (!sub) return;
  await api("/api/push/unsubscribe", { method: "POST", body: { endpoint: sub.endpoint } }).catch(() => {});
  await sub.unsubscribe();
}

// While a tab is open but hidden, the socket still delivers messages: show them as system notifications.
function initInPageNotifications(getMe) {
  window.addEventListener("pulse:incoming", async ({ detail: { message: m, conversation: c } }) => {
    if (document.visibilityState === "visible" || Notification?.permission !== "granted") return;
    if (localStorage.getItem("pulse-notify") === "off" || c.muted) return;
    const reg = await navigator.serviceWorker?.getRegistration();
    const name = m.sender_info?.name || "Pulse";
    const body = m.encrypted ? tr("🔒 New message") : m.kind === "call" ? (m.call?.video ? tr("📹 Missed video call") : tr("📞 Missed call")) : m.kind === "image" ? "📷 " + (m.body || tr("Photo")) : m.kind === "voice" ? tr("🎤 Voice message") :
      m.kind === "file" ? "📎 " + (m.attachment?.name || tr("File")) : m.body;
    const opts = {
      body, tag: `conv-${c.id}`, renotify: true, icon: m.sender_info?.avatar || "/static/chat/icons/icon-192.png",
      data: { url: `/#/c/${c.id}` },
    };
    const title = c.kind === "group" ? `${name} · ${c.title}` : name;
    if (reg) reg.showNotification(title, opts);
    else new Notification(title, opts).onclick = () => { window.focus(); location.hash = `#/c/${c.id}`; };
  });
}

// ---------------------------------------------------------------- dialog
export function initProfile({ getMe, setMe, toast, meButton }) {
  registerSW();
  initInPageNotifications(getMe);
  syncPushLanguage().catch(() => {});
  meButton.addEventListener("click", () => openProfile({ getMe, setMe, toast }));
}

function openProfile({ getMe, setMe, toast }) {
  const me = getMe();
  const body = h("div", { class: "stack profile" });
  const fileInput = h("input", { type: "file", accept: "image/*", hidden: true });

  const av = avatar(me, { size: "xl" });
  const avatarBox = h("button", { class: "avatar-edit", type: "button", "aria-label": tr("Change photo"), onclick: () => fileInput.click() },
    av, h("span", { class: "avatar-edit-badge" }, svg(ICON.camera)));
  const removeBtn = h("button", { class: "link-btn", type: "button", hidden: !me.avatar }, tr("Remove photo"));

  fileInput.addEventListener("change", async () => {
    const file = fileInput.files[0];
    fileInput.value = "";
    if (!file) return;
    avatarBox.classList.add("busy");
    try {
      const form = new FormData();
      form.append("file", file);
      const user = await upload("/api/me/avatar", form);
      setMe(user);
      refresh();
    } catch (e) { toast(e.message); }
    finally { avatarBox.classList.remove("busy"); }
  });
  removeBtn.addEventListener("click", async () => {
    try { setMe(await api("/api/me/avatar/delete", { method: "POST", body: {} })); refresh(); }
    catch (e) { toast(e.message); }
  });

  const name = h("input", { class: "text-input", value: me.name, maxlength: 60, "aria-label": tr("Name") });
  const saveName = h("button", { class: "btn btn-primary", type: "button", hidden: true }, tr("Save"));
  name.addEventListener("input", () => { saveName.hidden = !name.value.trim() || name.value.trim() === getMe().name; });
  name.addEventListener("keydown", (e) => { if (e.key === "Enter") saveName.click(); });
  saveName.addEventListener("click", async () => {
    try { setMe(await api("/api/me", { method: "POST", body: { name: name.value } })); saveName.hidden = true; toast(tr("Name saved")); }
    catch (e) { toast(e.message); }
  });

  const bio = h("input", { class: "text-input", value: me.bio || "", maxlength: 140, placeholder: tr("A few words about you"), "aria-label": tr("About") });
  const saveBio = h("button", { class: "btn btn-primary", type: "button", hidden: true }, tr("Save"));
  bio.addEventListener("input", () => { saveBio.hidden = bio.value.trim() === (getMe().bio || ""); });
  bio.addEventListener("keydown", (e) => { if (e.key === "Enter") saveBio.click(); });
  saveBio.addEventListener("click", async () => {
    try { setMe(await api("/api/me", { method: "POST", body: { bio: bio.value } })); saveBio.hidden = true; toast(tr("Saved")); }
    catch (e) { toast(e.message); }
  });

  const theme = h("div", { class: "segmented", role: "radiogroup", "aria-label": tr("Theme") },
    THEMES.map(([value, label]) => h("button", {
      type: "button", role: "radio", class: currentTheme() === value ? "on" : "", "aria-checked": String(currentTheme() === value),
      onclick: (e) => {
        applyTheme(value);
        for (const b of theme.children) { b.classList.toggle("on", b === e.currentTarget); b.setAttribute("aria-checked", String(b === e.currentTarget)); }
      },
    }, label)));

  const language = h("div", { class: "segmented", role: "radiogroup", "aria-label": tr("Language") },
    LANGUAGES.map(([code, label]) => h("button", {
      type: "button", role: "radio", lang: code, class: code === LANG ? "on" : "", "aria-checked": String(code === LANG),
      onclick: () => { if (code !== LANG) switchLanguage(code); },
    }, label)));

  const notifyToggle = h("input", { type: "checkbox", role: "switch", disabled: !pushSupported() });
  const notifyHint = h("small", { class: "muted" });
  const notifyRow = h("label", { class: "row-setting" },
    h("span", { class: "row-icon" }, svg(ICON.bell)),
    h("span", { class: "row-text" }, h("b", {}, tr("Notifications")), notifyHint),
    h("span", { class: "switch" }, notifyToggle, h("i")));
  (async () => {
    if (!pushSupported()) {
      notifyHint.textContent = window.isSecureContext ? tr("This browser doesn’t support notifications") : tr("They need https or localhost");
      return;
    }
    const sub = await currentSubscription();
    notifyToggle.checked = !!sub && Notification.permission === "granted" && localStorage.getItem("pulse-notify") !== "off";
    notifyHint.textContent = notifyToggle.checked ? tr("Even when the site is closed") : tr("About new messages");
  })();
  notifyToggle.addEventListener("change", async () => {
    notifyToggle.disabled = true;
    try {
      if (notifyToggle.checked) { await enableNotifications(); localStorage.removeItem("pulse-notify"); notifyHint.textContent = tr("Even when the site is closed"); }
      else { await disableNotifications(); localStorage.setItem("pulse-notify", "off"); notifyHint.textContent = tr("About new messages"); }
    } catch (e) {
      notifyToggle.checked = false;
      toast(e.message);
    } finally { notifyToggle.disabled = false; }
  });

  const installBtn = h("button", { class: "row-setting as-button", type: "button", hidden: !installPrompt },
    h("span", { class: "row-icon" }, svg(ICON.download)),
    h("span", { class: "row-text" }, h("b", {}, tr("Install the app")), h("small", { class: "muted" }, tr("Its own window and an icon on your desktop"))));
  installBtn.addEventListener("click", async () => {
    if (!installPrompt) return;
    installPrompt.prompt();
    await installPrompt.userChoice;
    installPrompt = null;
    installBtn.hidden = true;
  });

  const logout = h("form", { method: "post", action: "/logout/" },
    h("input", { type: "hidden", name: "csrfmiddlewaretoken", value: (document.cookie.match(/csrftoken=([^;]+)/) || [])[1] || "" }),
    h("button", { class: "btn btn-danger-ghost", type: "submit" }, svg(ICON.leave), tr("Log out")));

  function refresh() {
    const m = getMe();
    const fresh = avatar(m, { size: "xl" });
    avatarBox.replaceChild(fresh, avatarBox.firstChild);
    removeBtn.hidden = !m.avatar;
  }

  body.append(
    h("div", { class: "profile-top" }, avatarBox, fileInput,
      h("div", { class: "muted" }, "@" + me.username), removeBtn),
    h("div", { class: "side-label" }, tr("Name")),
    h("div", { class: "inline-edit" }, name, saveName),
    h("div", { class: "side-label" }, tr("About")),
    h("div", { class: "inline-edit" }, bio, saveBio),
    h("div", { class: "side-label" }, tr("Theme")),
    theme,
    h("div", { class: "side-label" }, tr("Language")),
    language,
    h("div", { class: "side-label" }, tr("Settings")),
    notifyRow,
    installBtn,
    logout);
  openModal({ title: tr("Profile"), body });
}
