// Pulse service worker: instant app shell, cached media, offline page, push notifications.
const VERSION = "pulse-v9";
const SHELL_CACHE = `${VERSION}-shell`;
const MEDIA_CACHE = "pulse-media"; // attachment URLs are immutable, so this survives version bumps
const MEDIA_LIMIT = 300;
const SHELL = [
  "/offline/",
  "/static/chat/app.css",
  "/static/chat/app.js",
  "/static/chat/i18n.js",
  "/static/chat/ru.js",
  "/static/chat/util.js",
  "/static/chat/socket.js",
  "/static/chat/media.js",
  "/static/chat/modal.js",
  "/static/chat/profile.js",
  "/static/chat/emoji.js",
  "/static/chat/calls.js",
  "/static/chat/e2e.js",
  "/static/chat/fonts/geologica-cyrillic.woff2",
  "/static/chat/fonts/geologica-latin.woff2",
  "/static/chat/icons/icon-192.png",
];

self.addEventListener("install", (event) => {
  event.waitUntil(caches.open(SHELL_CACHE).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener("activate", (event) => {
  event.waitUntil((async () => {
    for (const key of await caches.keys()) {
      if (key !== SHELL_CACHE && key !== MEDIA_CACHE) await caches.delete(key);
    }
    await self.clients.claim();
  })());
});

async function staleWhileRevalidate(request) {
  const cache = await caches.open(SHELL_CACHE);
  const cached = await cache.match(request);
  const network = fetch(request).then((res) => {
    if (res.ok) cache.put(request, res.clone());
    return res;
  }).catch(() => cached);
  return cached || network;
}

async function trim(cache) {
  const keys = await cache.keys();
  for (let i = 0; i < keys.length - MEDIA_LIMIT; i++) await cache.delete(keys[i]);
}

async function cacheFirst(request) {
  const cache = await caches.open(MEDIA_CACHE);
  const cached = await cache.match(request);
  if (cached) return cached;
  const res = await fetch(request);
  if (res.ok && res.status === 200) { cache.put(request, res.clone()); trim(cache); }
  return res;
}

self.addEventListener("fetch", (event) => {
  const req = event.request;
  const url = new URL(req.url);
  if (req.method !== "GET" || url.origin !== location.origin) return;
  if (req.headers.has("range")) return; // audio seeking: let the network handle partial requests

  if (url.pathname.startsWith("/static/")) {
    event.respondWith(staleWhileRevalidate(req));
  } else if (url.pathname.startsWith("/media/a/") || url.pathname.startsWith("/media/avatar/")) {
    event.respondWith(cacheFirst(req));
  } else if (req.mode === "navigate") {
    event.respondWith(fetch(req).catch(async () => (await caches.match("/offline/")) || Response.error()));
  }
});

// ---------------------------------------------------------------- push
self.addEventListener("push", (event) => {
  let data = {};
  try { data = event.data?.json() || {}; } catch { data = { title: "Pulse", body: event.data?.text() }; }
  event.waitUntil((async () => {
    const wins = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
    if (wins.some((w) => w.focused)) return; // the open tab already shows it
    await self.registration.showNotification(data.title || "Pulse", {
      body: data.body || (navigator.language.startsWith("ru") ? "Новое сообщение" : "New message"),
      icon: data.icon || "/static/chat/icons/icon-192.png",
      badge: "/static/chat/icons/icon-192.png",
      tag: data.tag || `conv-${data.conversation || "x"}`,
      requireInteraction: !!data.tag,
      renotify: true,
      data: { url: data.url || "/" },
    });
  })());
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const url = new URL(event.notification.data?.url || "/", location.origin).href;
  event.waitUntil((async () => {
    const wins = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
    const win = wins.find((w) => new URL(w.url).origin === location.origin);
    if (win) {
      await win.focus();
      win.postMessage({ type: "open", url });
      return;
    }
    await self.clients.openWindow(url);
  })());
});
