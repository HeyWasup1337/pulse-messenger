// 1:1 voice and video calls over WebRTC. Signaling rides on the chat WebSocket.
//
// Flow: caller sends call.start -> callee's tabs ring (call.incoming) -> one tab answers
// (call.accept) -> the caller's tab gets call.accepted and sends an SDP offer -> answer and
// ICE candidates go through call.signal, relayed by the server only between the two tabs.
// Both sides create one audio and one video transceiver up front, so turning the camera on,
// switching cameras or sharing the screen is a replaceTrack() with no renegotiation.
import { tr } from "./i18n.js";
import { h, svg, ICON, paintAvatar } from "./util.js";

const ICE = (() => { try { return JSON.parse(document.getElementById("ice-servers")?.textContent || "[]"); } catch { return []; } })();
const AUDIO = { echoCancellation: true, noiseSuppression: true, autoGainControl: true };
const VIDEO = { width: { ideal: 1280 }, height: { ideal: 720 }, frameRate: { ideal: 30 } };

export function initCalls({ socket, toast, getMe }) {
  let call = null; // {info, role, phase, pc, local, remote, mic, cam, screen, facing, timer, startedAt, pending[]}

  // ------------------------------------------------------------------ UI
  const remoteVideo = h("video", { class: "call-remote", autoplay: true, playsInline: true });
  const localVideo = h("video", { class: "call-local", autoplay: true, playsInline: true, muted: true });
  const ava = h("span", { class: "avatar xl" });
  const name = h("strong", { class: "call-name" });
  const status = h("span", { class: "call-status" });
  const peerMuted = h("span", { class: "call-peer-muted", hidden: true }, svg(ICON.micOff), tr("Microphone off"));
  const btn = (icon, label, cls, onclick) =>
    h("button", { type: "button", class: `call-btn ${cls || ""}`, "aria-label": label, title: label, onclick },
      svg(ICON[icon]), h("small", {}, label));
  const b = {
    accept: btn("phone", tr("Answer"), "accept", () => answer(false)),
    acceptVideo: btn("video", tr("With video"), "accept", () => answer(true)),
    decline: btn("hangup", tr("Decline"), "hang", () => hangup()),
    mic: btn("mic", tr("Microphone"), "", () => toggleMic()),
    cam: btn("video", tr("Camera"), "", () => toggleCam()),
    flip: btn("flip", tr("Switch camera"), "", () => flipCam()),
    screen: btn("screen", tr("Screen"), "", () => toggleScreen()),
    hang: btn("hangup", tr("End call"), "hang", () => hangup()),
  };
  const minBtn = h("button", { type: "button", class: "icon-btn call-min", "aria-label": tr("Minimise"), title: tr("Minimise"), onclick: () => minimize(true) }, svg(ICON.minimize));
  const controls = h("div", { class: "call-controls" });
  const root = h("div", { class: "call", id: "call", hidden: true, role: "dialog", "aria-label": tr("Call"), popover: "manual" },
    remoteVideo,
    h("div", { class: "call-top" }, minBtn),
    h("div", { class: "call-peer" }, ava, name, status, peerMuted),
    localVideo,
    controls);
  // Minimized: a pill that brings the call back.
  const pillTime = h("span", {});
  const pill = h("button", { type: "button", class: "call-pill", hidden: true, onclick: () => minimize(false) },
    svg(ICON.phone), h("span", { class: "call-pill-name" }), pillTime);
  document.body.append(root, pill);
  if (!("showPopover" in root)) root.removeAttribute("popover");

  function show() {
    root.hidden = false;
    try { root.showPopover?.(); } catch { /* already open */ }
  }
  function hide() {
    root.hidden = true; pill.hidden = true;
    try { root.hidePopover?.(); } catch { /* not open */ }
  }
  function minimize(on) {
    if (!call) return;
    root.classList.toggle("minimized", on);
    pill.hidden = !on;
    if (on) { try { root.hidePopover?.(); } catch { /* */ } root.hidden = true; } else show();
  }

  function render() {
    if (!call) { hide(); return; }
    if (call.phase === "starting") return; // nothing to show until the server confirms
    const peer = peerOf(call.info);
    paintAvatar(ava, peer);
    name.textContent = peer.name;
    pill.querySelector(".call-pill-name").textContent = peer.name;
    const ph = call.phase;
    status.textContent = {
      outgoing: tr("Calling…"), incoming: call.info.video ? tr("Incoming video call") : tr("Incoming call"),
      connecting: tr("Connecting…"), reconnecting: tr("Reconnecting…"), active: fmt(call),
    }[ph] || "";
    controls.replaceChildren(...(ph === "incoming"
      ? [b.decline, b.accept, call.info.video && b.acceptVideo].filter(Boolean)
      : [b.mic, b.cam, call.cams > 1 && b.flip, navigator.mediaDevices?.getDisplayMedia && !isTouch() && b.screen, b.hang].filter(Boolean)));
    b.mic.classList.toggle("off", !call.mic);
    b.mic.firstChild.replaceWith(svg(call.mic ? ICON.mic : ICON.micOff));
    b.cam.classList.toggle("off", !call.cam);
    b.cam.firstChild.replaceWith(svg(call.cam ? ICON.video : ICON.videoOff));
    b.screen.classList.toggle("on", !!call.screen);
    root.dataset.phase = ph;
    root.classList.toggle("has-remote-video", !!call.peerVideo);
    root.classList.toggle("has-local-video", call.cam || !!call.screen);
    root.classList.toggle("mirror", call.cam && !call.screen && call.facing === "user");
    peerMuted.hidden = call.peerMic !== false || ph !== "active";
    minBtn.hidden = ph === "incoming";
  }

  const isTouch = () => matchMedia("(pointer: coarse)").matches;
  const peerOf = (info) => (info.caller === getMe()?.id ? info.peer_callee : info.peer_caller);
  function fmt(c) {
    const s = c.startedAt ? Math.floor((Date.now() - c.startedAt) / 1000) : 0;
    return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
  }

  // ------------------------------------------------------------------ sounds
  // Generated tones: no audio files to ship. Ringback for the caller, a two-tone ring for the callee.
  let audioCtx = null, toneTimer = null;
  function tone(kind) {
    stopTone();
    try {
      audioCtx ||= new (window.AudioContext || window.webkitAudioContext)();
      audioCtx.resume?.();
    } catch { return; }
    const beep = (freqs, len) => {
      const t = audioCtx.currentTime, g = audioCtx.createGain();
      g.gain.setValueAtTime(0, t);
      g.gain.linearRampToValueAtTime(0.12, t + 0.03);
      g.gain.setValueAtTime(0.12, t + len - 0.05);
      g.gain.linearRampToValueAtTime(0, t + len);
      g.connect(audioCtx.destination);
      for (const f of freqs) {
        const o = audioCtx.createOscillator();
        o.frequency.value = f; o.connect(g); o.start(t); o.stop(t + len);
      }
    };
    const play = kind === "ring"
      ? () => { beep([660, 880], 0.4); setTimeout(() => beep([660, 880], 0.4), 550); if (navigator.userActivation?.hasBeenActive) navigator.vibrate?.([400, 150, 400]); }
      : kind === "back" ? () => beep([425], 1.0)
      : () => beep([480, 620], 0.25);
    play();
    if (kind !== "end") toneTimer = setInterval(play, kind === "ring" ? 2500 : 4000);
  }
  function stopTone() { clearInterval(toneTimer); toneTimer = null; if (navigator.userActivation?.hasBeenActive) navigator.vibrate?.(0); }

  // ------------------------------------------------------------------ media
  async function getMedia(video) {
    if (!navigator.mediaDevices?.getUserMedia) {
      throw new Error(window.isSecureContext ? tr("This browser doesn’t support calls") : tr("Calls need https or localhost"));
    }
    try {
      return await navigator.mediaDevices.getUserMedia({ audio: AUDIO, video: video ? { ...VIDEO, facingMode: "user" } : false });
    } catch (e) {
      if (video && e.name !== "NotAllowedError") return getMedia(false); // no camera: fall back to voice
      throw new Error(e.name === "NotAllowedError" ? tr("Allow microphone and camera access in your browser settings") : tr("The microphone is unavailable"));
    }
  }

  async function countCams() {
    try { return (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === "videoinput").length; }
    catch { return 0; }
  }

  function newPeer() {
    const pc = new RTCPeerConnection({ iceServers: ICE });
    call.remote = new MediaStream();
    remoteVideo.srcObject = call.remote;
    pc.ontrack = (e) => {
      if (!call.remote.getTracks().includes(e.track)) call.remote.addTrack(e.track);
      remoteVideo.play?.().catch(() => {});
    };
    pc.onicecandidate = (e) => e.candidate && signal({ candidate: e.candidate.toJSON() });
    pc.onconnectionstatechange = () => {
      if (!call || call.pc !== pc) return;
      const st = pc.connectionState;
      if (st === "connected") {
        if (!call.startedAt) { call.startedAt = Date.now(); call.timer = setInterval(tick, 1000); }
        call.phase = "active";
        sendState();
      } else if (st === "disconnected") {
        call.phase = "reconnecting";
      } else if (st === "failed") {
        call.phase = "reconnecting";
        if (call.role === "caller") restartIce();
      }
      render();
    };
    return pc;
  }

  function tick() {
    if (!call) return;
    if (call.phase === "active") status.textContent = fmt(call);
    pillTime.textContent = fmt(call);
  }

  function signal(data) { if (call) socket.send({ type: "call.signal", id: call.info.id, data }); }
  function sendState() { signal({ state: { mic: call.mic, video: call.cam || !!call.screen } }); }

  async function makeOffer(opts) {
    const offer = await call.pc.createOffer(opts);
    await call.pc.setLocalDescription(offer);
    signal({ sdp: call.pc.localDescription.toJSON() });
  }
  async function restartIce() {
    try { await makeOffer({ iceRestart: true }); } catch { /* next state change retries */ }
  }

  async function onSignal(data) {
    if (!call || !call.pc) return;
    const pc = call.pc;
    try {
      if (data.sdp) {
        await pc.setRemoteDescription(data.sdp);
        if (data.sdp.type === "offer") {
          if (!call.attached) attachToOffer();
          const answer = await pc.createAnswer();
          await pc.setLocalDescription(answer);
          signal({ sdp: pc.localDescription.toJSON() });
        }
        for (const c of call.pending.splice(0)) await pc.addIceCandidate(c).catch(() => {});
      } else if (data.candidate) {
        if (pc.remoteDescription) await pc.addIceCandidate(data.candidate).catch(() => {});
        else call.pending.push(data.candidate);
      } else if (data.state) {
        call.peerVideo = !!data.state.video;
        call.peerMic = !!data.state.mic;
        render();
      }
    } catch (e) {
      console.warn("call signaling", e);
    }
  }

  // Callee: reuse the transceivers from the offer so both sides have audio+video slots.
  function attachToOffer() {
    call.attached = true;
    for (const t of call.pc.getTransceivers()) {
      const kind = t.receiver.track?.kind;
      t.direction = "sendrecv";
      const track = call.local.getTracks().find((x) => x.kind === kind);
      if (kind === "audio") { call.audioSender = t.sender; if (track) t.sender.replaceTrack(track); }
      if (kind === "video") { call.videoSender = t.sender; if (track) t.sender.replaceTrack(track); }
    }
  }

  // ------------------------------------------------------------------ actions
  async function start(conversationId, video) {
    if (call) { toast(tr("You’re already on a call")); return; }
    if (!socket.send({ type: "ping", t: Date.now() })) { toast(tr("No connection")); return; }
    call = blank({ id: null, conversation: conversationId, video, caller: getMe()?.id }, "caller", "starting");
    let local;
    try { local = await getMedia(video); } catch (e) { call = null; toast(e.message); return; }
    if (!call) { local.getTracks().forEach((t) => t.stop()); return; }
    setLocal(local);
    socket.send({ type: "call.start", conversation: conversationId, video: !!video });
  }

  function blank(info, role, phase) {
    return { info, role, phase, pc: null, local: null, remote: null, mic: true, cam: false, screen: null,
      facing: "user", timer: null, startedAt: 0, pending: [], peerVideo: false, peerMic: true, cams: 0 };
  }

  function setLocal(stream) {
    call.local = stream;
    call.cam = stream.getVideoTracks().length > 0;
    localVideo.srcObject = stream;
    countCams().then((n) => { if (call) { call.cams = n; render(); } });
  }

  async function answer(video) {
    if (!call || call.phase !== "incoming") return;
    stopTone();
    call.phase = "connecting";
    render();
    let local;
    try { local = await getMedia(video); } catch (e) { toast(e.message); hangup(); return; }
    if (!call) { local.getTracks().forEach((t) => t.stop()); return; }
    setLocal(local);
    call.pc = newPeer();
    if (!socket.send({ type: "call.accept", id: call.info.id })) { toast(tr("No connection")); cleanup(); return; }
    render();
  }

  // Caller, once answered: one audio + one video transceiver, then the offer.
  async function onAccepted(info) {
    if (!call || call.info.id !== info.id) return;
    stopTone();
    call.info = info;
    call.phase = "connecting";
    call.pc = newPeer();
    const a = call.local.getAudioTracks()[0], v = call.local.getVideoTracks()[0];
    call.audioSender = call.pc.addTransceiver(a || "audio", { direction: "sendrecv", streams: [call.local] }).sender;
    call.videoSender = call.pc.addTransceiver(v || "video", { direction: "sendrecv", streams: [call.local] }).sender;
    call.attached = true;
    render();
    try { await makeOffer(); } catch (e) { console.warn(e); hangup(); }
  }

  function toggleMic() {
    if (!call?.local) return;
    call.mic = !call.mic;
    for (const t of call.local.getAudioTracks()) t.enabled = call.mic;
    sendState(); render();
  }

  async function toggleCam() {
    if (!call?.local) return;
    if (call.screen) await stopScreen();
    if (call.cam) {
      for (const t of call.local.getVideoTracks()) { t.stop(); call.local.removeTrack(t); }
      await call.videoSender?.replaceTrack(null);
      call.cam = false;
    } else {
      try {
        const s = await navigator.mediaDevices.getUserMedia({ video: { ...VIDEO, facingMode: call.facing } });
        const track = s.getVideoTracks()[0];
        if (!call) { track.stop(); return; }
        call.local.addTrack(track);
        await call.videoSender?.replaceTrack(track);
        call.cam = true;
        localVideo.srcObject = call.local;
      } catch { toast(tr("The camera is unavailable")); return; }
    }
    sendState(); render();
  }

  async function flipCam() {
    if (!call?.cam) return;
    call.facing = call.facing === "user" ? "environment" : "user";
    const old = call.local.getVideoTracks()[0];
    try {
      const s = await navigator.mediaDevices.getUserMedia({ video: { ...VIDEO, facingMode: { exact: call.facing } } });
      const track = s.getVideoTracks()[0];
      old?.stop(); if (old) call.local.removeTrack(old);
      call.local.addTrack(track);
      await call.videoSender?.replaceTrack(track);
      localVideo.srcObject = call.local;
    } catch { call.facing = call.facing === "user" ? "environment" : "user"; toast(tr("Couldn’t switch the camera")); }
    render();
  }

  async function toggleScreen() {
    if (!call) return;
    if (call.screen) { await stopScreen(); sendState(); render(); return; }
    try {
      const s = await navigator.mediaDevices.getDisplayMedia({ video: { frameRate: { ideal: 15 } }, audio: false });
      const track = s.getVideoTracks()[0];
      if (!call) { track.stop(); return; }
      call.screen = track;
      track.onended = () => { if (call?.screen === track) { stopScreen().then(() => { sendState(); render(); }); } };
      await call.videoSender?.replaceTrack(track);
      localVideo.srcObject = s;
    } catch { return; }
    sendState(); render();
  }
  async function stopScreen() {
    const t = call.screen;
    call.screen = null;
    t?.stop();
    await call.videoSender?.replaceTrack(call.local.getVideoTracks()[0] || null);
    localVideo.srcObject = call.local;
  }

  function hangup() {
    if (!call) return;
    if (call.info.id) socket.send({ type: "call.end", id: call.info.id });
    tone("end");
    cleanup();
  }

  function cleanup() {
    stopTone();
    if (!call) return;
    clearInterval(call.timer);
    call.local?.getTracks().forEach((t) => t.stop());
    call.screen?.stop();
    try { call.pc?.close(); } catch { /* closed */ }
    remoteVideo.srcObject = null;
    localVideo.srcObject = null;
    call = null;
    root.classList.remove("minimized", "has-remote-video", "has-local-video");
    hide();
    document.title = document.title.replace(/^📞 /, "");
  }

  const ENDED = {
    busy: tr("They’re on another call"), declined: tr("Call declined"), missed: tr("No answer"), cancelled: tr("Call cancelled"),
  };

  // ------------------------------------------------------------------ server events
  function handle(ev) {
    switch (ev.type) {
      case "call.ringing":
        // Hung up before the server answered: cancel it so the other side stops ringing.
        if (!call || call.phase !== "starting") { socket.send({ type: "call.end", id: ev.call.id }); break; }
        {
          call.info = ev.call; call.phase = "outgoing";
          tone("back"); show(); render();
        }
        break;
      case "call.incoming":
        if (call) { if (call.info.id !== ev.call.id) return; break; } // busy: server already refused others
        call = blank(ev.call, "callee", "incoming");
        tone("ring"); show(); render();
        if (document.hidden && "Notification" in window && Notification.permission === "granted") {
          const peer = peerOf(ev.call);
          const n = new Notification(peer.name, { body: status.textContent, tag: "call-" + ev.call.id, icon: peer.avatar || "/static/chat/icons/icon-192.png" });
          n.onclick = () => { window.focus(); n.close(); };
        }
        break;
      case "call.answered": // answered in another tab of ours
        if (call?.info.id === ev.call.id && call.phase === "incoming") cleanup();
        break;
      case "call.accepted": onAccepted(ev.call); break;
      case "call.signal": if (call?.info.id === ev.id) onSignal(ev.data); break;
      case "call.ended":
        if (call && (call.info.id === ev.id || (call.phase === "starting" && ev.status === "busy"))) {
          const wasCaller = call.role === "caller";
          cleanup();
          tone("end");
          if (wasCaller && ENDED[ev.status]) toast(ENDED[ev.status]);
        }
        break;
      case "error":
        if (call?.phase === "starting" && ["busy_self", "unsupported", "not_found"].includes(ev.code)) cleanup();
        else if (ev.code === "call_gone" && call?.phase !== "active") cleanup();
        break;
    }
  }

  // The socket dropped: the server has ended our call, so end it here too.
  function onReconnect() {
    if (call && call.phase !== "starting") { cleanup(); toast(tr("Call ended: the connection was lost")); }
  }

  addEventListener("beforeunload", () => { if (call?.info.id) socket.send({ type: "call.end", id: call.info.id }); });
  addEventListener("keydown", (e) => { if (e.key === "Escape" && call && !root.hidden && call.phase !== "incoming") minimize(true); });

  return { start, handle, onReconnect, active: () => !!call };
}
