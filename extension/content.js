// Tape: a small Save button on the video you point at. It lives in its own closed shadow root,
// loads nothing, and sends nothing until you click it: then the page is saved by the helper,
// exactly as from the panel.
(() => {
  if (window.__tapeSave) return;
  window.__tapeSave = true;

  const COPPER = '#B5653A';
  let enabled = true;
  let root = null;
  let ui = null;
  let video = null;
  let state = 'idle';
  let jobId = null;
  let hideTimer = 0;
  let pending = false;
  let pointer = { x: -1, y: -1 };

  chrome.storage.local.get('videoButton').then(({ videoButton = true }) => { enabled = videoButton; }).catch(() => {});
  chrome.storage.onChanged.addListener((c, area) => {
    if (area === 'local' && c.videoButton) { enabled = c.videoButton.newValue !== false; if (!enabled) hide(true); }
  });

  // YouTube's home, search and feeds play previews under the pointer: nothing to save there.
  const listingPage = () => /(^|\.)youtube\.com$/.test(location.hostname) && /^\/(results|search|feed\/|$)/.test(location.pathname);

  const CASSETTE = `<svg class="cas" viewBox="0 0 24 24" aria-hidden="true"><rect x="2.5" y="5" width="19" height="14" rx="3.5"/><circle class="r" cx="8.5" cy="11" r="2.2"/><circle class="r" cx="15.5" cy="11" r="2.2"/><path d="M7 19l1.4-3h7.2L17 19"/></svg>`;
  const CHECK = `<svg class="ok" viewBox="0 0 24 24" aria-hidden="true"><path d="M5 12.5l4.2 4L19 7"/></svg>`;
  const CSS = `
    :host { all: initial; }
    .tape { position: fixed; top: 0; left: 0; z-index: 2147483647; display: flex; align-items: center; gap: 2px; height: 34px; padding: 3px;
      border-radius: 999px; background: ${COPPER}; color: #fff; font: 600 13px/1 -apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, sans-serif;
      box-shadow: 0 2px 10px rgba(0,0,0,.28); opacity: 0; transform-origin: top right; pointer-events: none;
      max-width: min(360px, calc(100vw - 16px)); box-sizing: border-box;
      transition: opacity .18s ease, scale .28s cubic-bezier(.34,1.4,.64,1); scale: .9; }
    .tape.on { opacity: 1; scale: 1; pointer-events: auto; }
    button { all: unset; box-sizing: border-box; display: flex; align-items: center; gap: 6px; height: 28px; padding: 0 11px 0 8px; border-radius: 999px; cursor: pointer;
      transition: background .15s; white-space: nowrap; }
    button:hover, button:focus-visible { background: rgba(255,255,255,.16); }
    button:focus-visible { outline: 2px solid #fff; outline-offset: 1px; }
    button:active { scale: .96; }
    svg { width: 18px; height: 18px; fill: none; stroke: #fff; stroke-width: 1.9; stroke-linecap: round; stroke-linejoin: round; flex: none; }
    .r { transform-box: fill-box; transform-origin: center; stroke-dasharray: 3 1.6; }
    .saving .r { animation: spin 1.2s linear infinite; }
    .choice, .status { display: none; align-items: center; gap: 2px; }
    .menu .main { display: none; } .menu .choice { display: flex; }
    .saving .main, .done .main, .failed .main { display: none; }
    .saving .status, .done .status, .failed .status { display: flex; padding: 0 12px 0 8px; gap: 7px; min-width: 0; }
    .text { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; min-width: 0; }
    .choice button { padding: 0 12px; }
    .choice .sep { width: 1px; height: 16px; background: rgba(255,255,255,.35); }
    .ok { display: none; stroke-width: 2.4; }
    .done .status .cas { display: none; } .done .status .ok { display: block; }
    .done { background: #2f7d4f; }
    .failed { background: #9c3a2e; }
    .bar { position: absolute; left: 14px; right: 14px; bottom: 3px; height: 2px; border-radius: 1px; background: rgba(255,255,255,.3); overflow: hidden; display: none; }
    .saving .bar { display: block; }
    .bar i { display: block; height: 100%; width: 0; background: #fff; border-radius: 1px; transition: width .5s ease; }
    @keyframes spin { to { transform: rotate(360deg); } }
    @media (prefers-reduced-motion: reduce) { .tape, .bar i { transition: none; } .saving .r { animation: none; } }
  `;

  function build() {
    const host = document.createElement('tape-save');
    root = host.attachShadow({ mode: 'closed' });
    root.innerHTML = `<style>${CSS}</style>
      <div class="tape" role="group" aria-label="Tape">
        <button class="main" title="Save this video with Tape">${CASSETTE}<span>Save</span></button>
        <div class="choice"><button data-q="1080" title="The video, up to 1080p">Video</button><span class="sep"></span><button data-q="audio" title="Only the sound, as an .m4a file">Audio</button></div>
        <div class="status">${CASSETTE}${CHECK}<span class="text" role="status"></span></div>
        <div class="bar"><i></i></div>
      </div>`;
    ui = root.querySelector('.tape');
    ui.querySelector('.main').onclick = (e) => { e.stopPropagation(); setState('menu'); };
    ui.querySelectorAll('.choice button').forEach((b) => { b.onclick = (e) => { e.stopPropagation(); save(b.dataset.q); }; });
    ui.addEventListener('pointerenter', () => clearTimeout(hideTimer));
    ui.addEventListener('pointerleave', () => hideSoon());
    // Clicks on the button never reach the player underneath.
    for (const t of ['pointerdown', 'mousedown', 'mouseup', 'click', 'dblclick']) ui.addEventListener(t, (e) => e.stopPropagation());
    place(host);
    return host;
  }

  function place(host = root?.host) {
    if (!host) return;
    const parent = document.fullscreenElement && document.fullscreenElement.tagName !== 'VIDEO' ? document.fullscreenElement : document.documentElement;
    if (host.parentNode !== parent) parent.appendChild(host);
  }

  function setState(s, text = '') {
    state = s;
    if (s !== 'failed') ui.title = '';
    ui.className = `tape on ${s}`;
    ui.querySelector('.text').textContent = text;
    position();
  }

  function position() {
    if (!ui || !video) return;
    const r = video.getBoundingClientRect();
    const w = ui.offsetWidth || 90;
    const x = Math.max(8, Math.min(r.right, innerWidth) - w - 12);
    const y = Math.max(8, r.top + 12);
    ui.style.translate = `${Math.round(x)}px ${Math.round(y)}px`;
  }

  function show(v) {
    if (!ui) build();
    else place();
    const resting = state === 'idle' || state === 'menu';
    if (resting) video = v;
    if (!ui.classList.contains('on')) setState(state === 'menu' ? 'idle' : state, ui.querySelector('.text').textContent);
    position();
    // Like a player's own controls: gone when the pointer rests, back when it moves.
    if (resting) hideSoon(2600);
  }

  function hideSoon(delay = 1400) {
    clearTimeout(hideTimer);
    if (state === 'saving') return;
    hideTimer = setTimeout(() => hide(), delay);
  }

  function hide(now = false) {
    if (!ui || (state === 'saving' && !now)) return;
    ui.classList.remove('on');
    if (state !== 'saving') state = 'idle';
  }

  async function save(quality) {
    setState('saving', 'Starting…');
    try {
      const res = await chrome.runtime.sendMessage({ type: 'quick-grab', quality });
      if (!res?.ok) throw new Error(res?.error || 'Could not start');
      jobId = res.id;
      setState('saving', res.already ? 'Already saving' : 'Saving…');
    } catch (e) {
      const gone = /context invalidated/i.test(e.message || '');
      console.warn('[Tape] could not save:', e.message || e);
      setState('failed', gone ? 'Tape was updated: reload this page' : `Not saved: ${e.message || 'open Tape'}`);
      ui.title = e.message || '';
      hideSoon(6000);
    }
  }

  chrome.runtime.onMessage.addListener((msg) => {
    if (msg?.type !== 'tape-progress' || !ui || msg.id !== jobId) return;
    if (msg.status === 'done') {
      setState('done', 'Saved');
      jobId = null;
      hideSoon(3500);
    } else if (msg.status === 'failed' || msg.status === 'cancelled') {
      setState('failed', msg.status === 'failed' ? 'Not saved: open Tape to see why' : 'Cancelled');
      jobId = null;
      hideSoon(5000);
    } else {
      const pct = Math.floor(msg.percent || 0);
      ui.querySelector('.text').textContent = msg.status === 'merging' ? 'Finishing…' : pct ? `Saving ${pct} %` : 'Saving…';
      ui.querySelector('.bar i').style.width = `${pct}%`;
      position();
    }
  });

  // The video under the pointer: checked once a frame at most, and only on pages that have one.
  function check() {
    pending = false;
    if (!enabled || listingPage()) return;
    const vids = document.getElementsByTagName('video');
    let found = null;
    for (const v of vids) {
      if (v.readyState < 1) continue;
      const r = v.getBoundingClientRect();
      if (r.width < 220 || r.height < 124) continue;
      if (pointer.x >= r.left && pointer.x <= r.right && pointer.y >= r.top && pointer.y <= r.bottom) { found = v; break; }
    }
    if (found) show(found);
    else if (ui?.classList.contains('on') && state !== 'saving') hideSoon();
  }
  document.addEventListener('pointermove', (e) => {
    pointer = { x: e.clientX, y: e.clientY };
    if (!pending && document.getElementsByTagName('video').length) { pending = true; requestAnimationFrame(check); }
  }, { passive: true, capture: true });
  addEventListener('scroll', () => { if (ui?.classList.contains('on')) position(); }, { passive: true, capture: true });
  addEventListener('resize', () => position(), { passive: true });
  document.addEventListener('fullscreenchange', () => { place(); position(); });
  // A click anywhere else closes the choice.
  document.addEventListener('pointerdown', (e) => { if (state === 'menu' && !e.composedPath().includes(root?.host)) setState('idle'); }, { capture: true });
})();
