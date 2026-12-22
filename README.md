# Pulse: a real-time messenger

A fast, lightweight messenger built on **Django + Channels (WebSockets)** with a framework-free JavaScript client.
It has direct and group chats, photos, files and voice messages, replies, edits, read receipts and push notifications. It also installs as an app (PWA).

![Python](https://img.shields.io/badge/Python-3.11+-3776AB?logo=python&logoColor=white)
![Django](https://img.shields.io/badge/Django-5-092E20?logo=django&logoColor=white)
![Channels](https://img.shields.io/badge/Channels-WebSockets-DC270D)
![PostgreSQL](https://img.shields.io/badge/PostgreSQL-ready-4169E1?logo=postgresql&logoColor=white)
![Redis](https://img.shields.io/badge/Redis-scale--out-DC382D?logo=redis&logoColor=white)
![Docker](https://img.shields.io/badge/Docker-compose-2496ED?logo=docker&logoColor=white)

<p align="center">
  <img src="docs/screenshots/group-light.png" width="64%" alt="Group chat, light theme">
  <img src="docs/screenshots/mobile.png" width="22%" alt="Mobile layout">
</p>
<p align="center">
  <img src="docs/screenshots/group-dark.png" width="43%" alt="Dark theme">
  <img src="docs/screenshots/profile.png" width="43%" alt="Profile and settings">
</p>
<p align="center">
  <img src="docs/screenshots/call.png" width="43%" alt="Incoming video call">
  <img src="docs/screenshots/secret.png" width="43%" alt="Secret chat with end-to-end encryption">
</p>

## Design

A chat in Pulse is a strip of chart-recorder paper.

- **Time is an axis.** Your messages stand to the right of it, everyone else's to the left, and the clock runs down the middle. In groups, whoever speaks sits on the axis.
- **Silence takes up space.** The gap between two messages grows with the pause (on a logarithmic scale), and pauses of an hour or more are labelled.
- **Red means now.** Unread, online, typing, recording and ringing are the only red things in the interface. An incoming call turns the whole screen red.
- **Secret chats are off the record.** The paper disappears and the pane goes dark, in either theme.
- One typeface, [Geologica](https://github.com/googlefonts/geologica) (OFL, self-hosted), one flat colour per person, no gradients. On phones the axis runs behind the messages.

## Features

**Messaging**
- Direct chats and **group chats**: create, rename, add people, leave. Ownership passes on when the owner leaves.
- **Replies** with quote (click to jump to the original), **editing** (or press ↑ in an empty box), **deleting** for everyone
- **Photos** with server-side previews, any **files** up to 25 MB, and **voice messages** with a waveform and seeking
- Drag & drop, paste from clipboard, several files at once with a caption, and upload progress on the bubble
- Clickable links and @mentions; emoji-only messages are shown large
- **Stickers**: the app's own pack ("Pip", 20 moods, crisp SVG drawn by `scripts/make_stickers.py`), also in secret chats
- **GIFs**: animated GIF uploads stay animated; optional GIF search via Tenor (`TENOR_API_KEY`). The server stores its own copy, so receivers never contact a third party.
- **Reactions** (one per person, quick bar plus a full emoji picker with recent emoji)
- **Forwarding** to several chats at once, with a "Forwarded from" label. Attachments are copied, not re-uploaded.
- **Pinned message** per chat, shown in a bar for every member

**Channels**
- Public **channels** with an `@handle`, a description and a join link (`/#/join/<handle>`); found through search
- Only the owner and admins post; subscribers read, react and forward. Subscribers never see each other.
- Owner can appoint admins; ownership passes to an admin if the owner leaves

**Secret chats (end-to-end encrypted)**
- Each browser creates an ECDH P-256 key pair with WebCrypto. The private key is **non-extractable** and stays in IndexedDB; only the public key reaches the server.
- Per-chat key: ECDH → HKDF-SHA-256 → AES-256-GCM, a fresh IV per message, chat id bound as associated data. The server stores and relays only `e1.<iv>.<ciphertext>` and rejects plain text in secret chats.
- Bound to one device on each side; another device of the same person sees that it can't read the chat
- **Key fingerprint** (emoji + hex) to compare in person, **disappearing messages** (30 s to 1 week), deleting the chat removes it for both
- **Photos, files and voice messages are encrypted too**: the browser encrypts the bytes (AES-GCM, own IV) and puts the real name, type, size and dimensions inside the encrypted body. The server stores an opaque `encrypted.bin`.
- No forwarding and no server-side search by design, and push notifications never contain the text

**Calls**
- **Voice and video calls** (1:1, WebRTC, peer to peer). Signaling goes over the same WebSocket, so there is no extra server to run.
- Ringing on every open tab; answering on one stops the others. Answer with or without video.
- Mute, camera on/off, front/back camera switch, **screen sharing**, minimise the call to a pill and keep chatting
- Automatic ICE restart when the network changes, and the call ends cleanly if a side disappears
- Push notification for an incoming call when the app is closed; opening it within the ring time still connects
- **Call log** in the chat ("Missed call", "Outgoing video call, 2:13"), tap to call back
- STUN by default, optional TURN (`TURN_URL`, `TURN_USERNAME`, `TURN_PASSWORD`) for strict NATs

**Disappearing messages**
- A timer per chat (30 s to 1 week) for direct chats, groups, channels and secret chats; files are deleted from disk too
- Messages vanish on screen the second their timer ends; `manage.py purge_expired` (cron) and opening a chat clean the database

**Organising**
- **Global search** over people and message text. A result opens the chat right at that message, loading the history around it.
- **In-chat search** (Ctrl+F) with match counter and ↑/↓ navigation
- Pin chats to the top, **mute** them (no push or sound), **archive** them
- "Last seen" for offline contacts and a short **bio** in the profile

**Real time**
- Instant delivery, **typing indicators** ("Alice and Bob are typing"), **online status**
- **Read receipts** (✓ / ✓✓, in groups ✓✓ once everyone has read) and unread counters synced across tabs
- **Optimistic sending**: a message appears immediately and gets its tick when the server confirms it

**Reliability**
- Auto-reconnect with exponential backoff and jitter, a heartbeat, and catch-up of messages missed while offline
- An outbox resends unsent messages after reconnecting **without duplicates** (idempotent `client_id`)
- Failed uploads stay in the chat with a "tap to retry"

**App experience**
- **PWA**: install to the desktop or home screen, instant start from the cached app shell, and an offline page
- **Web Push** notifications when the site is closed, and system notifications when the tab is in the background
- Profile with an **avatar** (auto-cropped to 256×256 WebP) and display name. Changes reach your contacts live.
- Light, dark or system **theme**. Mobile layout with sliding panes and a working back button / gesture.

## Languages

The whole interface is in **English and Russian**: pages, the app, calls, errors, notifications.

- The language comes from `?lang=`, then the saved choice, then the browser; English is the default. People switch it on the public pages or in their profile (`chat/language.py`).
- Messages in one chat reach readers in different languages, so the server sends facts ("group_created", by, title) and each client words them. Pushes are worded per device.
- English texts in the code are the keys. Russian lives in `chat/locale/ru` (server, standard Django gettext) and `chat/static/chat/ru.js` (client). A test fails if a text has no translation.
- After changing server texts: `cd chat && django-admin makemessages -l ru && django-admin compilemessages`.

## Run locally

**Windows:** double-click `start.bat`. **macOS / Linux:** `./start.sh`.
Both create a virtualenv, install dependencies, migrate the database and open <http://localhost:8000>.

To try it with two people on one computer, open a second browser or a private window and register another account.
Voice messages and push notifications need `localhost` or HTTPS (browser requirement).

```bash
python -m venv .venv && . .venv/bin/activate
pip install -r requirements.txt
python manage.py migrate
python manage.py runserver
python manage.py test chat        # 58 tests: API, WebSocket, calls, channels, E2E, SEO, ...
```

## Deploy (Docker: PostgreSQL + Redis)

```bash
cp .env.example .env              # set SECRET_KEY, ALLOWED_HOSTS, CSRF_TRUSTED_ORIGINS, POSTGRES_PASSWORD
docker compose up --build -d      # http://localhost:8000
```

`daphne` serves HTTP and WebSockets on one port. Put it behind a TLS proxy (Caddy, nginx, or a PaaS router) that forwards `Upgrade` headers.
To scale out, run more `web` replicas: they share PostgreSQL, while Redis carries events and presence between processes.
This setup is tested with two workers and a user on each, chatting in real time.

## SEO

Only public pages are meant for search engines; everything behind the login stays private.

- `/` shows a server-rendered landing page to visitors (one `h1`, semantic sections, a live-looking sample chat in plain HTML and CSS, WebP screenshots with `srcset`, no JS) and the app to signed-in users.
- Each page has a `<title>`, meta description, canonical link, Open Graph and Twitter card tags (1200×630 preview image) and `lang`. Each language has its own address (`/` and `/?lang=ru`) linked with `hreflang`.
- The landing page has JSON-LD (`WebSite`, `WebApplication`, `FAQPage`) for rich results.
- `/robots.txt` and `/sitemap.xml` are generated from `SITE_URL`. The sitemap lists the landing and sign-up pages.
- Chats, `/api/`, `/media/` and `/login/` are `noindex` (meta tag plus `X-Robots-Tag` header), so private data never reaches search results.
- Google Search Console: set `GOOGLE_SITE_VERIFICATION` to the code from the HTML-tag method, deploy, verify, then submit `https://<domain>/sitemap.xml`.

## Architecture

```
browser tab ──WebSocket /ws/──► ChatConsumer ─┐
            ──HTTP /api/*────► JSON views ─────┼─► services.py (domain logic) ─► PostgreSQL / SQLite
                                                └─► channel layer group "user.<id>" ─► every tab of every member
service worker ◄── Web Push (only for users with no open tab)            (Redis when REDIS_URL is set)
```

- **One socket per tab, one group per user.** A message goes out with one `group_send` per member, however many tabs or chats they have open.
- **HTTP for reads and uploads, WebSocket for events.** History pages are easy to paginate and cache, and the socket carries only small JSON events.
- **Idempotent writes.** The client generates a `client_id` (UUID), and a unique `(sender, client_id)` constraint makes resending safe.
- **A read pointer per member** (`last_read_id`) instead of a row per message, so an unread count is one indexed range count.
- **Calls without a media server.** Audio and video go peer to peer (DTLS-SRTP). The server only relays SDP/ICE between the two sockets in the call, keeps call state in the shared cache so any worker can handle any side, and writes a call-log message at the end.
- **The server can't read secret chats.** Encryption and decryption happen in the browser; the server validates only the ciphertext format and never sees keys.
- **Private media.** Every file goes through a permission check (members only). Only server-decoded images and audio are served inline, everything else downloads with `Content-Security-Policy: sandbox`.

### WebSocket protocol

| Client → server | Server → client |
|---|---|
| `message.send {conversation, client_id, body, reply_to?}` | `message.new {message}` |
| `message.edit {id, body}` · `message.delete {id}` | `message.update {message}` |
| `typing {conversation}` | `typing {conversation, user}` |
| `read {conversation, message_id}` | `read {conversation, user, message_id}` |
| `react {id, emoji}` | `message.reactions {id, reactions}` |
| `call.start {conversation, video}` | `call.ringing` (caller) · `call.incoming` (callee's tabs) |
| `call.accept {id}` · `call.end {id}` | `call.accepted` · `call.answered` (other tabs) · `call.ended {id, status}` |
| `call.signal {id, data: sdp/candidate/state}` | `call.signal` relayed only to the other socket in the call |
| `ping` | `presence` · `user.update` · `conversation.update/removed` · `pong` · `error` |

## Performance notes

- The conversation list takes a **constant 4 SQL queries** for any number of chats (unread counts and last message come from subqueries and joins). A test checks this.
- A `(conversation, id)` index drives keyset pagination and unread counts. SQLite runs in WAL mode, PostgreSQL uses persistent connections.
- The client never re-renders the message list. New messages are appended, older pages are prepended without the viewport moving, and the sidebar is patched in place.
- DOM work is batched per animation frame, scroll handlers are passive and throttled, and `content-visibility: auto` skips off-screen messages.
- Images reserve their size before loading (no layout jumps), load lazily, and arrive as resized WebP previews. The full original loads only in the viewer.
- Animations use only `transform`/`opacity` and respect `prefers-reduced-motion`. Static files are gzip-compressed by WhiteNoise.
- Typing events are throttled on the client. Sending is rate-limited on the server (15 messages per 5 s per connection).
- Web Push runs on a background thread pool, so it never delays delivery.

## Project layout

```
chat/
  consumers.py     WebSocket: send / edit / delete / typing / read / presence / call signaling
  calls.py         call state machine (ringing, busy, answered elsewhere, missed) in the shared cache
  services.py      domain logic shared by HTTP and WebSocket
  attachments.py   uploads, image previews, voice metadata
  push.py          VAPID keys and Web Push to offline users
  profiles.py      name and avatar
  realtime.py      broadcasting helpers
  static/chat/     app.js (UI), calls.js (WebRTC), e2e.js (WebCrypto), util.js, socket.js,
                   media.js (voice, viewer), modal.js, profile.js, emoji.js, sw.js
config/            settings (env-driven), ASGI routing
scripts/           icon and sticker generators
```

## Configuration

| Variable | Default | |
|---|---|---|
| `DEBUG` | `1` | `0` in production |
| `SECRET_KEY` | dev key | **required** when `DEBUG=0` |
| `ALLOWED_HOSTS` | `localhost,127.0.0.1` | comma-separated |
| `CSRF_TRUSTED_ORIGINS` | — | e.g. `https://chat.example.com` |
| `DATABASE_URL` | SQLite | `postgres://user:pass@host:5432/db` |
| `REDIS_URL` | in-memory | needed for more than one worker process |
| `MEDIA_ROOT` | `./media` | uploaded files |
| `VAPID_PRIVATE_KEY_FILE` | `./data/vapid_private.pem` | generated automatically on first use |
| `VAPID_CLAIM_EMAIL` | `mailto:admin@example.com` | contact for push services |
| `SITE_URL` | from the request | public address for canonical links, Open Graph and the sitemap, e.g. `https://chat.example.com` |
| `GOOGLE_SITE_VERIFICATION` | — | code from Google Search Console (HTML tag) |
| `YANDEX_VERIFICATION` | — | code from Yandex Webmaster |
