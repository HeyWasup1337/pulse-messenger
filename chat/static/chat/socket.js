// Self-healing WebSocket: exponential backoff with jitter, heartbeat, reconnect on network/visibility changes.

import { LANG, tr } from "./i18n.js";

export function createSocket({ onOpen, onEvent, onStatus }) {
  const s = {
    ws: null, attempt: 0, timer: null, pingTimer: null, lastSeen: 0,

    connect() {
      clearTimeout(this.timer);
      if (this.ws && this.ws.readyState <= 1) return;
      const proto = location.protocol === "https:" ? "wss" : "ws";
      const ws = new WebSocket(`${proto}://${location.host}/ws/?lang=${LANG}`);
      this.ws = ws;
      ws.onopen = () => {
        this.attempt = 0;
        this.lastSeen = Date.now();
        onStatus(null);
        this.startHeartbeat();
        onOpen();
      };
      ws.onmessage = (e) => {
        this.lastSeen = Date.now();
        let data;
        try { data = JSON.parse(e.data); } catch { return; }
        onEvent(data);
      };
      ws.onclose = (e) => {
        this.stopHeartbeat();
        if (e.code === 4401) { location.href = "/login/"; return; }
        if (this.ws === ws) this.ws = null;
        this.scheduleReconnect();
      };
      ws.onerror = () => ws.close();
    },

    scheduleReconnect() {
      const delay = Math.min(10000, 500 * 2 ** this.attempt) * (0.7 + Math.random() * 0.6);
      this.attempt++;
      onStatus(navigator.onLine === false ? tr("You’re offline…") : tr("Reconnecting…"));
      this.timer = setTimeout(() => this.connect(), delay);
    },

    startHeartbeat() {
      this.stopHeartbeat();
      this.pingTimer = setInterval(() => {
        if (Date.now() - this.lastSeen > 45000) { this.ws?.close(); return; } // silently dead
        this.send({ type: "ping", t: Date.now() });
      }, 20000);
    },
    stopHeartbeat() { clearInterval(this.pingTimer); },

    get open() { return this.ws?.readyState === WebSocket.OPEN; },
    send(obj) {
      if (!this.open) return false;
      this.ws.send(JSON.stringify(obj));
      return true;
    },
    reconnectNow() { this.attempt = 0; if (!this.open) this.connect(); },
  };

  window.addEventListener("online", () => s.reconnectNow());
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") s.reconnectNow();
  });
  return s;
}
