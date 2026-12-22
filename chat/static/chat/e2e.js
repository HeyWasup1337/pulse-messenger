// End-to-end encryption for secret chats (WebCrypto, no libraries).
//
// Each browser has an ECDH P-256 key pair. The private key is created non-extractable and kept in
// IndexedDB, so it never leaves this device (not even to JavaScript). Only the public key goes to
// the server. A secret chat is bound to one device on each side, like a sealed envelope:
//   shared = ECDH(my private, peer public) -> HKDF-SHA-256(salt, "pulse/conv/<id>") -> AES-256-GCM key
// Every message gets a fresh 96-bit IV, and the conversation id is bound in as associated data,
// so a ciphertext can't be replayed into another chat. Wire format: "e1.<iv b64url>.<ciphertext b64url>".
import { tr } from "./i18n.js";
import { api } from "./util.js";

const DB = "pulse-e2e", STORE = "keys";
const subtle = globalThis.crypto?.subtle;
export const supported = !!subtle && !!globalThis.indexedDB;

const enc = new TextEncoder(), dec = new TextDecoder();
const b64u = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const unb64u = (s) => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));

function idb(mode, fn) {
  return new Promise((resolve, reject) => {
    const open = indexedDB.open(DB, 1);
    open.onupgradeneeded = () => open.result.createObjectStore(STORE);
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const tx = open.result.transaction(STORE, mode);
      const req = fn(tx.objectStore(STORE));
      tx.oncomplete = () => { open.result.close(); resolve(req?.result); };
      tx.onerror = () => reject(tx.error);
    };
  });
}

let device = null; // {kid, privateKey, jwk}
let ready = null;

// Loads (or creates) this device's key pair and makes sure the server knows the public half.
export function init() {
  if (!supported) return Promise.resolve(null);
  ready ||= (async () => {
    let rec = await idb("readonly", (s) => s.get("device")).catch(() => null);
    if (!rec) {
      const pair = await subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, false, ["deriveBits"]);
      const { kty, crv, x, y } = await subtle.exportKey("jwk", pair.publicKey);
      rec = { kid: b64u(crypto.getRandomValues(new Uint8Array(18))), privateKey: pair.privateKey, jwk: { kty, crv, x, y } };
      await idb("readwrite", (s) => s.put(rec, "device"));
    }
    device = rec;
    await api("/api/keys", { method: "POST", body: { kid: rec.kid, jwk: rec.jwk } }).catch((e) => console.warn("e2e key upload", e));
    return device;
  })();
  return ready;
}

export const deviceKid = () => device?.kid || null;

// Does this device hold the key this secret chat was created for?
export function usableHere(conv, meId) {
  return !!(device && conv?.secret?.keys?.[meId]?.kid === device.kid);
}

const keyCache = new Map(); // conv id -> Promise<CryptoKey>
function convKey(conv, meId) {
  if (!usableHere(conv, meId)) return null;
  let p = keyCache.get(conv.id);
  if (!p) {
    p = (async () => {
      const peerId = Object.keys(conv.secret.keys).find((id) => Number(id) !== meId);
      const peer = await subtle.importKey("jwk", { ...conv.secret.keys[peerId].jwk, ext: true }, { name: "ECDH", namedCurve: "P-256" }, false, []);
      const bits = await subtle.deriveBits({ name: "ECDH", public: peer }, device.privateKey, 256);
      const hkdf = await subtle.importKey("raw", bits, "HKDF", false, ["deriveKey"]);
      return subtle.deriveKey(
        { name: "HKDF", hash: "SHA-256", salt: enc.encode("pulse-e2e-v1"), info: enc.encode(`pulse/conv/${conv.id}`) },
        hkdf, { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
    })();
    keyCache.set(conv.id, p);
  }
  return p;
}

export async function encrypt(conv, meId, text) {
  const key = await convKey(conv, meId);
  if (!key) throw new Error(tr("This secret chat is open on another device"));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = await subtle.encrypt({ name: "AES-GCM", iv, additionalData: enc.encode(String(conv.id)) }, key, enc.encode(text));
  return `e1.${b64u(iv)}.${b64u(ct)}`;
}

// Files (photos, voice, documents) in secret chats: the bytes are encrypted with the chat key and
// a fresh IV; the IV travels inside the (also encrypted) message body, never in the clear.
export async function encryptBytes(conv, meId, buffer) {
  const key = await convKey(conv, meId);
  if (!key) throw new Error(tr("This secret chat is open on another device"));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const data = await subtle.encrypt({ name: "AES-GCM", iv, additionalData: enc.encode(`${conv.id}:file`) }, key, buffer);
  return { iv: b64u(iv), data };
}

export async function decryptBytes(conv, meId, iv, buffer) {
  const key = await convKey(conv, meId);
  if (!key) throw new Error(tr("This device doesn’t have the key"));
  return subtle.decrypt({ name: "AES-GCM", iv: unb64u(iv), additionalData: enc.encode(`${conv.id}:file`) }, key, buffer);
}

// Returns the plaintext, or null if this device can't decrypt it.
export async function decrypt(conv, meId, body) {
  try {
    const key = await convKey(conv, meId);
    const [v, iv, ct] = String(body || "").split(".");
    if (!key || v !== "e1" || !iv || !ct) return null;
    const pt = await subtle.decrypt({ name: "AES-GCM", iv: unb64u(iv), additionalData: enc.encode(String(conv.id)) }, key, unb64u(ct));
    return dec.decode(pt);
  } catch {
    return null;
  }
}

// A short visual fingerprint of both public keys: if both people see the same emoji, nobody is in the middle.
const EMOJI = "🐶🐱🦊🐻🐼🐨🐯🦁🐮🐷🐸🐵🐔🐧🐦🦆🦉🐴🦄🐝🦋🐌🐞🐢🐍🐙🦀🐠🐬🐳🌵🌲🌴🍀🍁🍄🌻🌙⭐🔥🌈⛄🍎🍋🍉🍇🍓🥝🥕🌽🍕🍩🎈🎁🎸🎲🚀⚓⏰💡🔑🎯🏀".match(/\p{Extended_Pictographic}/gu);
export async function fingerprint(conv) {
  const keys = Object.values(conv?.secret?.keys || {}).map((k) => k.jwk.x + k.jwk.y).sort().join("|");
  const hash = new Uint8Array(await subtle.digest("SHA-256", enc.encode(keys)));
  return {
    emoji: [...hash.slice(0, 8)].map((b) => EMOJI[b % EMOJI.length]).join(" "),
    hex: [...hash.slice(0, 16)].map((b) => b.toString(16).padStart(2, "0")).join("").match(/.{4}/g).join(" "),
  };
}
