package main

// The viewer is served BY THE AGENT, on the mesh, deliberately.
//
// Fleet remote desktop is never published on a public hostname: a client must be on the Pangolin
// network to connect, full stop. That constraint rules out the obvious alternative of proxying the
// stream through asmltr's public edge, and it also rules out serving the player from the dashboard:
// an HTTPS page cannot fetch `http://<alias>.mesh:7682` without the browser blocking it as mixed
// content.
//
// Serving the player from the agent makes the mesh resource the page's own origin. Same scheme,
// same host, same port — no mixed content, no CORS, no proxy, and the host credential never has to
// leave the machine it belongs to. The Fleet UI therefore links to the mesh URL rather than
// embedding a player.
//
// The token arrives once as a query parameter and is immediately exchanged for an HttpOnly cookie,
// so it stops appearing in the address bar, in history, or in any Referer the page later sends.
const playerHTML = `<!doctype html>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<title>__NAME__ — asmltr</title>
<style>
  :root { --violet:#8B5CF6; --magenta:#EC4899; --cyan:#22D3EE; --ink:#ECEBF2; --bg:#15151B; }
  * { box-sizing:border-box; margin:0; padding:0; }
  html,body { height:100%; background:var(--bg); color:var(--ink);
    font:13px/1.45 ui-sans-serif,system-ui,-apple-system,sans-serif; overflow:hidden; }
  #wrap { position:fixed; inset:0; display:grid; place-items:center; }
  /* object-fit:contain keeps the desktop's aspect ratio on a 16:9 glasses display without
     cropping the taskbar or stretching text. */
  video { width:100%; height:100%; object-fit:contain; background:#000; display:block;
    touch-action:none; }
  #hud { position:fixed; top:0; left:0; right:0; display:flex; gap:10px; align-items:center;
    padding:7px 11px; font-size:12px; z-index:5;
    background:linear-gradient(180deg,rgba(21,21,27,.92),rgba(21,21,27,0));
    transition:opacity .25s; }
  #hud.hide { opacity:0; pointer-events:none; }
  #hud b { font-weight:650; background:linear-gradient(90deg,var(--violet),var(--magenta));
    -webkit-background-clip:text; background-clip:text; color:transparent; }
  #stat { color:#9A97AB; font-variant-numeric:tabular-nums; }
  .sp { margin-left:auto; display:flex; gap:7px; }
  button { background:rgba(255,255,255,.08); color:var(--ink); border:1px solid rgba(255,255,255,.14);
    border-radius:7px; padding:5px 9px; font:inherit; font-size:12px; cursor:pointer; }
  button:hover { background:rgba(139,92,246,.22); border-color:rgba(139,92,246,.55); }
  button.on { background:rgba(34,211,238,.22); border-color:rgba(34,211,238,.6); color:#CFFAFE; }
  #msg { position:fixed; inset:0; display:grid; place-items:center; text-align:center;
    padding:24px; z-index:10; background:rgba(21,21,27,.94); }
  #msg div { max-width:30rem; }
  #msg h2 { font-size:15px; margin-bottom:8px; }
  #msg p { color:#9A97AB; font-size:12.5px; }
  #msg.gone { display:none; }
  #kb { position:fixed; opacity:0; pointer-events:none; width:1px; height:1px; }
</style>
<div id="wrap"><video id="v" autoplay muted playsinline></video></div>
<div id="hud">
  <b>__NAME__</b>
  <span id="stat">connecting…</span>
  <span class="sp">
    <button id="snd" title="Unmute the host's audio">sound</button>
    <button id="ctl" title="Send mouse and keyboard to the host">control</button>
    <button id="key" title="Open the on-screen keyboard">keyboard</button>
    <button id="fs" title="Fullscreen (use this on glasses)">fullscreen</button>
  </span>
</div>
<div id="msg"><div><h2 id="mh">Starting the stream…</h2><p id="mp">The host begins encoding when the first viewer attaches.</p></div></div>
<input id="kb" autocapitalize="off" autocomplete="off" autocorrect="off" spellcheck="false">
<script>
(() => {
  "use strict";
  const v = document.getElementById('v'), msg = document.getElementById('msg');
  const mh = document.getElementById('mh'), mp = document.getElementById('mp');
  const stat = document.getElementById('stat'), hud = document.getElementById('hud');
  const kb = document.getElementById('kb');
  // Substituted by the agent: the codecs string MUST match what the muxer actually writes,
  // or MediaSource.isTypeSupported passes and addSourceBuffer then rejects the real segments.
  const MIME = '__MIME__';

  function fail(h, p) { mh.textContent = h; mp.textContent = p || ''; msg.classList.remove('gone'); }
  function ok() { msg.classList.add('gone'); }

  if (!('MediaSource' in window) || !MediaSource.isTypeSupported(MIME)) {
    fail('This browser cannot play the stream', 'Media Source Extensions with H.264 baseline is required.');
    return;
  }

  // ---- video: append fMP4 fragments into a SourceBuffer as they arrive ----
  //
  // The queue exists because appendBuffer is asynchronous and throws if called while an append is
  // in flight. Fragments arrive faster than they drain during a keyframe burst, so they are
  // buffered and fed one at a time on updateend.
  let sb = null, queue = [], ended = false, bytes = 0, lastBytes = 0, kbps = 0;
  const ms = new MediaSource();
  v.src = URL.createObjectURL(ms);

  ms.addEventListener('sourceopen', async () => {
    try { sb = ms.addSourceBuffer(MIME); } catch (e) { return fail('Cannot open the decoder', String(e)); }
    sb.mode = 'segments';
    sb.addEventListener('updateend', pump);
    sb.addEventListener('error', () => fail('Decoder error', 'The stream was rejected by the decoder.'));
    read();
  });

  function pump() {
    if (!sb || sb.updating || !queue.length) return;
    try { sb.appendBuffer(queue.shift()); } catch (e) {
      // QuotaExceeded: the buffer is full of frames we have already shown. Drop everything
      // older than a couple of seconds behind live and retry — this is a live stream, nobody
      // is going to seek backwards.
      if (e && e.name === 'QuotaExceededError') {
        try {
          const end = sb.buffered.length ? sb.buffered.end(sb.buffered.length - 1) : 0;
          sb.remove(0, Math.max(0, end - 2));
        } catch (_) {}
      } else { fail('Append failed', String(e)); }
    }
  }

  // Live edge: MSE will happily let playback drift seconds behind. Nudge forward whenever the
  // gap grows, which is what keeps this feeling like a remote desktop rather than a recording.
  setInterval(() => {
    if (!sb || !sb.buffered.length) return;
    const end = sb.buffered.end(sb.buffered.length - 1);
    if (end - v.currentTime > 0.6) v.currentTime = end - 0.1;
  }, 1000);

  async function read() {
    let resp;
    try { resp = await fetch('stream.mp4', { credentials: 'same-origin', cache: 'no-store' }); }
    catch (e) { return fail('Could not reach the host', String(e)); }
    if (resp.status === 401) return fail('Not authorised', 'Open this page using the link from the Fleet view so it can set its session cookie.');
    if (!resp.ok) return fail('Host returned HTTP ' + resp.status, await resp.text().catch(() => ''));
    const rd = resp.body.getReader();
    ok();
    for (;;) {
      const { done, value } = await rd.read();
      if (done) { ended = true; return fail('Stream ended', 'The host stopped sending. Reload to reconnect.'); }
      bytes += value.byteLength;
      queue.push(value);
      pump();
    }
  }

  v.addEventListener('playing', ok);
  setInterval(() => {
    kbps = Math.round((bytes - lastBytes) * 8 / 1000); lastBytes = bytes;
    const b = (sb && sb.buffered.length) ? (sb.buffered.end(sb.buffered.length - 1) - v.currentTime) : 0;
    stat.textContent = ended ? 'ended' : kbps + ' kbps · ' + Math.round(b * 1000) + ' ms behind';
  }, 1000);

  // ---- input: batched per animation frame ----
  //
  // A drag produces ~60 events a second. One request each would spend more time in HTTP than in
  // the gesture, so events accumulate and flush once per frame. Pointer MOVES additionally
  // collapse to the newest one: an intermediate position that has already been superseded is of
  // no interest to the host.
  let control = false, pending = [], flushing = false;
  const ctlBtn = document.getElementById('ctl');
  ctlBtn.onclick = () => {
    control = !control;
    ctlBtn.classList.toggle('on', control);
    ctlBtn.textContent = control ? 'control on' : 'control';
    if (control) kb.focus({ preventScroll: true });
  };

  function send(ev) {
    if (!control) return;
    if (ev.t === 'move') { const i = pending.findIndex(p => p.t === 'move'); if (i >= 0) pending.splice(i, 1); }
    pending.push(ev);
    if (!flushing) { flushing = true; requestAnimationFrame(flush); }
  }
  async function flush() {
    flushing = false;
    if (!pending.length) return;
    const batch = pending; pending = [];
    try {
      const r = await fetch('input', {
        method: 'POST', credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(batch),
      });
      if (r.status === 403) { control = false; ctlBtn.classList.remove('on'); ctlBtn.textContent = 'control';
        fail('Control is not permitted', 'This host was provisioned without control, or your grant does not include it.'); }
    } catch (_) { /* a dropped batch is not worth retrying: the next frame supersedes it */ }
  }

  // Normalised [0,1] coordinates over the DISPLAYED video area. object-fit:contain letterboxes,
  // so the element's box is not the picture: the offsets have to be backed out or the pointer
  // lands in the wrong place on any aspect-ratio mismatch (i.e. always, on glasses).
  function norm(e) {
    const r = v.getBoundingClientRect();
    const vw = v.videoWidth || 16, vh = v.videoHeight || 9;
    const scale = Math.min(r.width / vw, r.height / vh);
    const dw = vw * scale, dh = vh * scale;
    const ox = r.left + (r.width - dw) / 2, oy = r.top + (r.height - dh) / 2;
    return { x: Math.min(1, Math.max(0, (e.clientX - ox) / dw)),
             y: Math.min(1, Math.max(0, (e.clientY - oy) / dh)) };
  }
  const BTN = ['left', 'middle', 'right'];

  v.addEventListener('pointermove', e => { const p = norm(e); send({ t: 'move', x: p.x, y: p.y }); });
  v.addEventListener('pointerdown', e => { const p = norm(e); send({ t: 'down', x: p.x, y: p.y, button: BTN[e.button] || 'left' }); });
  v.addEventListener('pointerup',   e => { const p = norm(e); send({ t: 'up',   x: p.x, y: p.y, button: BTN[e.button] || 'left' }); });
  v.addEventListener('contextmenu', e => e.preventDefault());
  v.addEventListener('wheel', e => { e.preventDefault(); send({ t: 'scroll', dx: Math.round(e.deltaX), dy: Math.round(e.deltaY) }); }, { passive: false });

  // The hidden input is what makes a phone's soft keyboard appear at all; keystrokes are read
  // off it rather than from the (unfocusable) video element.
  document.getElementById('key').onclick = () => kb.focus({ preventScroll: true });
  for (const type of ['keydown', 'keyup']) {
    kb.addEventListener(type, e => {
      if (!control) return;
      e.preventDefault();
      send({ t: 'key', code: e.code, key: e.key, down: type === 'keydown' });
    });
  }
  // The element starts muted because every browser blocks autoplay WITH sound; unmuting has to
  // be driven by a user gesture, so it gets its own button rather than happening silently.
  const sndBtn = document.getElementById('snd');
  sndBtn.onclick = async () => {
    v.muted = !v.muted;
    sndBtn.classList.toggle('on', !v.muted);
    sndBtn.textContent = v.muted ? 'sound' : 'sound on';
    if (!v.muted) { try { await v.play(); } catch (_) {} }
  };

  document.getElementById('fs').onclick = () => {
    const el = document.documentElement;
    if (document.fullscreenElement) document.exitFullscreen();
    else if (el.requestFullscreen) el.requestFullscreen({ navigationUI: 'hide' });
  };

  // Auto-hide the HUD so the desktop owns the glasses display; any touch brings it back.
  let t = null;
  const bump = () => { hud.classList.remove('hide'); clearTimeout(t); t = setTimeout(() => hud.classList.add('hide'), 2600); };
  ['pointerdown', 'pointermove', 'keydown'].forEach(e => document.addEventListener(e, bump, { passive: true }));
  bump();
})();
</script>
`
