const $ = (id) => document.getElementById(id);
const ACTIVE = new Set(['starting', 'downloading', 'merging']);
const VERSION = chrome.runtime.getManifest().version;
const MAC = /Mac/.test(navigator.platform);
const host = (payload) => chrome.runtime.sendMessage({ type: 'host', payload });
let tab;
let lastJobs = [];
let snipInstalled = false;

// ---- Formatting ----
const fmtBytes = (b) => {
  if (!b) return '';
  const u = ['B', 'KB', 'MB', 'GB'];
  let i = 0;
  while (b >= 1024 && i < u.length - 1) { b /= 1024; i++; }
  return `${b.toFixed(i > 1 ? 1 : 0)} ${u[i]}`;
};
const fmtEta = (s) => {
  if (s == null || !isFinite(s)) return '';
  if (s < 60) return `${Math.round(s)} s left`;
  const m = Math.floor(s / 60);
  return m < 60 ? `${m} min left` : `${Math.floor(m / 60)} h ${m % 60} min left`;
};
const fmtDuration = (s) => {
  if (!s) return '';
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  return h ? `${h} h ${m} min` : `${m} min ${String(Math.round(s % 60)).padStart(2, '0')} s`;
};
// On the cover, like a player: 1:02:07, 4:05.
const fmtClock = (s) => {
  if (!s) return '';
  s = Math.round(s);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = String(s % 60).padStart(2, '0');
  return h ? `${h}:${String(m).padStart(2, '0')}:${sec}` : `${m}:${sec}`;
};
const ago = (t) => {
  const s = (Date.now() - t) / 1000;
  if (s < 60) return 'just now';
  if (s < 3600) return `${Math.floor(s / 60)} min ago`;
  if (s < 86400) return `${Math.floor(s / 3600)} h ago`;
  return new Date(t).toLocaleDateString();
};
const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

// ---- Copyable reports ----
function report(j) {
  return [
    `Tape ${VERSION} · yt-dlp ${j.ytdlp || '?'}`,
    `Page: ${j.pageUrl}`,
    `Browser: ${j.browser || '?'}`,
    `Status: ${j.status} (${j.step || ''})`,
    `Quality asked: ${j.quality}`,
    `Streams seen: ${j.streams ?? '?'}`,
    j.error ? `Error: ${j.error}` : '',
    ...(j.attempts?.length ? ['Attempts:', ...j.attempts.map((a) => `- ${a}`)] : []),
  ].filter(Boolean).join('\n');
}

async function copy(text, btn) {
  await navigator.clipboard.writeText(text);
  const old = btn.textContent;
  btn.textContent = 'Copied';
  btn.classList.add('copied');
  setTimeout(() => { btn.textContent = old; btn.classList.remove('copied'); }, 1500);
}

function showError(text, details) {
  $('msg').className = 'msg err';
  $('msg').innerHTML = `<span>${esc(text)}</span><button class="copy">Copy</button>`;
  $('msg').querySelector('.copy').onclick = (e) => copy(details, e.target);
}

// ---- Segmented controls: the puck slides under the chosen button ----
function placePuck(seg, still = false) {
  let puck = seg.querySelector('.puck');
  if (!puck) {
    puck = document.createElement('i');
    puck.className = 'puck';
    seg.prepend(puck);
    still = true;
  }
  const on = seg.querySelector('button.on');
  if (!on || seg.hidden) return;
  puck.classList.toggle('still', still);
  puck.style.width = `${on.offsetWidth}px`;
  puck.style.height = `${on.offsetHeight}px`;
  puck.style.transform = `translate(${on.offsetLeft}px, ${on.offsetTop}px)`;
  if (still) requestAnimationFrame(() => puck.classList.remove('still'));
}
function choose(seg, btn) {
  seg.querySelectorAll('button').forEach((b) => {
    b.classList.toggle('on', b === btn);
    if (b.getAttribute('role') === 'radio') b.setAttribute('aria-checked', String(b === btn));
  });
  placePuck(seg);
}

// ---- Downloads list ----
function stateLine(j) {
  switch (j.status) {
    case 'starting': return [j.step && j.step !== 'Starting' ? `${j.step}…` : 'Starting…', ''];
    case 'downloading': {
      if (!j.percent) return [`${j.step}…`, ''];
      const left = `${j.percent.toFixed(1)} %${j.total ? ` of ${fmtBytes(j.total)}` : ''}`;
      const right = [j.speed ? `${fmtBytes(j.speed)}/s` : '', fmtEta(j.eta)].filter(Boolean).join(' · ');
      const item = j.items ? ` · video ${j.item || 1} of ${j.items}` : '';
      return [left + (/^Stream/.test(j.step) ? ` · ${j.step}` : '') + item, right];
    }
    case 'merging': return [`${j.step}…`, ''];
    case 'done': return [j.summary ? `Done · ${j.summary}` : 'Done', [j.summary ? '' : fmtBytes(j.total), ago(j.updatedAt)].filter(Boolean).join(' · ')];
    case 'failed': return ['Failed', ago(j.updatedAt)];
    case 'cancelled': return ['Cancelled', ago(j.updatedAt)];
    default: return [j.status, ''];
  }
}

// Two reels: the tape winds from the left one to the right one as the download goes.
const MINI = `<svg class="mini" viewBox="0 0 54 36" aria-hidden="true">
  <rect class="body-c" x="1" y="1" width="52" height="34" rx="10"/>
  <circle class="pack a" cx="16" cy="17" r="12"/><circle class="pack b" cx="38" cy="17" r="4"/>
  <g class="spin"><circle class="hub" cx="16" cy="17" r="4.4"/><path class="spoke" d="M16 14.4v1.4M18.25 18.3l-1.2-.7M13.75 18.3l1.2-.7"/></g>
  <g class="spin"><circle class="hub" cx="38" cy="17" r="4.4"/><path class="spoke" d="M38 14.4v1.4M40.25 18.3l-1.2-.7M35.75 18.3l1.2-.7"/></g>
  <g class="mark ok"><circle cx="45" cy="27" r="7.5"/><path d="M41.6 27.2l2.4 2.3 4.4-4.6"/></g>
  <g class="mark no"><circle cx="45" cy="27" r="7.5"/><path d="M45 23.4v4.2M45 30.6v.1"/></g>
</svg>`;
const EMPTY = `<div class="empty">${MINI.replace('class="mini"', 'class="mini still"')}<span>Your downloads will show up here</span></div>`;

let firstRender = true;
const lastStatus = new Map();
function renderJobs(jobs) {
  lastJobs = jobs;
  const box = $('jobs');
  document.body.classList.toggle('busy', jobs.some((j) => ACTIVE.has(j.status)));
  if (!jobs.length) {
    if (!box.querySelector('.empty')) box.innerHTML = EMPTY;
    firstRender = false;
    return;
  }
  box.querySelector('.empty')?.remove();
  const seen = new Set();
  jobs.forEach((j, i) => {
    seen.add(j.id);
    let el = box.querySelector(`.job[data-id="${CSS.escape(j.id)}"]`);
    if (!el) {
      el = document.createElement('div');
      el.dataset.id = j.id;
      el.innerHTML = `${MINI}<div class="body"><div class="t"></div><div class="s"><span class="state"></span><span class="right"></span></div><div class="extra"></div><div class="actions"></div></div>`;
      el.style.setProperty('--i', firstRender ? i : 0);
      el.dataset.enter = '1';
    }
    if (box.children[i] !== el) box.insertBefore(el, box.children[i] || null);
    updateJob(el, j);
  });
  for (const el of [...box.querySelectorAll('.job')]) if (!seen.has(el.dataset.id)) el.remove();
  firstRender = false;
}

function updateJob(el, j) {
  const active = ACTIVE.has(j.status);
  const before = lastStatus.get(j.id);
  lastStatus.set(j.id, j.status);
  el.className = `job ${j.status}${el.dataset.enter ? ' enter' : ''}${before && before !== 'done' && j.status === 'done' ? ' just-done' : ''}`;
  const [left, right] = stateLine(j);
  el.querySelector('.t').textContent = j.title;
  el.querySelector('.t').title = j.title;
  el.querySelector('.state').textContent = left;
  el.querySelector('.right').textContent = right;
  const p = j.status === 'done' ? 1 : Math.max(0, Math.min(1, (j.percent || 0) / 100));
  el.querySelector('.pack.a').style.r = `${4 + 8 * (1 - p)}px`;
  el.querySelector('.pack.b').style.r = `${4 + 8 * p}px`;
  const extra = [
    j.subs && j.status !== 'failed' ? `<div class="cc">Subtitles: ${esc(j.subs)}</div>` : '',
    j.status === 'failed' && j.error ? `<div class="err">${esc(j.error)}</div>` : '',
  ].join('');
  if (el.querySelector('.extra').innerHTML !== extra) el.querySelector('.extra').innerHTML = extra;
  const actions = [
    active ? '<button data-a="cancel">Cancel</button>' : '',
    j.status === 'done' && snipInstalled && !j.items && j.quality !== 'subs' ? '<button data-a="edit" title="Trim or crop in Snip">Edit</button>' : '',
    j.status === 'done' ? '<button data-a="reveal">Show in folder</button>' : '',
    ['failed', 'cancelled'].includes(j.status) ? '<button data-a="retry">Retry</button>' : '',
    j.status === 'failed' ? '<button data-a="copy">Copy error</button>' : '',
    !active ? '<button data-a="forget">Remove</button>' : '',
  ].join('');
  if (el.querySelector('.actions').innerHTML !== actions) el.querySelector('.actions').innerHTML = actions;
}

async function showCachedJobs() {
  const { lastStatus: cached } = await chrome.storage.session.get('lastStatus');
  if (cached) renderJobs(cached);
}

async function refresh() {
  const res = await host({ cmd: 'status' });
  if (!res?.ok) {
    const missing = /not found|forbidden/i.test(res?.error || '');
    $('jobs').innerHTML = `<div class="empty">${missing
      ? 'The Tape helper is not installed. Run install.sh from the Tape folder, then reopen this panel.'
      : `Helper not reachable: ${esc(res?.error || 'unknown')}`}</div>`;
    return;
  }
  snipInstalled = !!res.snip;
  renderJobs(res.jobs);
}

// ---- Update banner ----
async function showBanner() {
  const { update, justUpdated } = await chrome.storage.local.get(['update', 'justUpdated']);
  const b = $('banner');
  if (justUpdated) {
    b.hidden = false;
    b.innerHTML = `<span>Tape was updated to ${esc(justUpdated)}.</span><button id="ok">Close</button>`;
    $('ok').onclick = () => { chrome.storage.local.remove('justUpdated'); b.hidden = true; };
  } else if (update?.available) {
    b.hidden = false;
    b.innerHTML = `<span>Tape ${esc(update.latest)} is available.</span><button id="upd">Update now</button>`;
    $('upd').onclick = async () => {
      $('upd').textContent = 'Updating…';
      const r = await chrome.runtime.sendMessage({ type: 'update' });
      if (!r?.ok) b.innerHTML = `<span>Update failed: ${esc(r?.error)}</span>`;
    };
  }
}

async function showDir() {
  const { outDir = '' } = await chrome.storage.local.get('outDir');
  $('dirname').textContent = outDir ? outDir.split('/').slice(-2).join('/') : 'Downloads/Tape';
  $('dirname').title = outDir || '~/Downloads/Tape';
}

// ---- The videos the tab played, side by side, with the one Tape would pick marked ----
let pickedStream = null;
let pickedIsBest = true;
async function showStreams() {
  const box = $('streamlist');
  box.hidden = false;
  box.innerHTML = '<div class="note">Looking at each video…</div>';
  const res = await chrome.runtime.sendMessage({ type: 'streams-info', tabId: tab.id }).catch(() => null);
  if (!res?.ok || !res.items?.length) { box.hidden = true; return; }
  if (res.items.length < 2 && !res.ads) { box.hidden = true; return; }
  box.innerHTML = res.items.map((i, n) => {
    const facts = [i.duration ? fmtDuration(i.duration) : null, i.height ? `${Number(i.height)}p` : null, i.size ? fmtBytes(i.size) : null].filter(Boolean).join(' · ');
    const tag = i.best ? '<span class="tag">Probably this one</span>'
      : i.short ? '<span class="tag warn">Short clip, likely an ad or preview</span>'
      : !i.reachable ? '<span class="tag warn">Could not be read</span>' : '';
    const img = i.thumb ? `<img src="${esc(i.thumb)}" alt="">` : '<div class="noimg"></div>';
    return `<button class="stream${i.best ? ' on' : ''}${i.short || !i.reachable ? ' dim' : ''}" data-n="${n}">${img}<div class="meta"><b>${esc(facts || 'Unknown length')}</b><span>${esc(i.host)}</span>${tag}</div></button>`;
  }).join('') + `<button class="link more" id="morestreams">See all ${res.items.length} videos${res.ads ? ` (${Number(res.ads)} ad${res.ads > 1 ? 's' : ''} left out)` : ''}</button>`;
  // Folded by default: only Tape's pick shows, the others are one click away.
  box.classList.add('folded');
  $('morestreams').onclick = (e) => {
    e.stopPropagation();
    const folded = box.classList.toggle('folded');
    $('morestreams').textContent = folded ? `See all ${res.items.length} videos` : 'Show only the chosen one';
  };
  const best = res.items.find((i) => i.best);
  pickedStream = best?.url || null;
  pickedIsBest = true;
  box.onclick = (e) => {
    const b = e.target.closest('.stream');
    if (!b) return;
    const item = res.items[Number(b.dataset.n)];
    pickedStream = item.url;
    pickedIsBest = !!item.best;
    box.querySelectorAll('.stream').forEach((x) => x.classList.toggle('on', x === b));
  };
}

// ---- What to save: the kind (video, audio, subtitles), and the quality for a video ----
const pick = { kind: 'video', height: 1080, options: [], audio: null, subs: null, playlist: null, scope: 'one', known: false };
const chosenQuality = () => (pick.kind === 'video' ? (pick.height ? String(pick.height) : 'best') : pick.kind);

function paintButton() {
  const all = pick.scope === 'all' && pick.playlist;
  const n = all ? Number(pick.playlist.count) : 0;
  const label = { video: all ? `Save ${n} videos` : 'Save video', audio: all ? `Save ${n} as audio` : 'Save audio',
    subs: all ? `Save ${n} subtitles` : 'Save subtitles' }[pick.kind];
  let detail = '';
  if (pick.kind === 'video') {
    const o = pick.options.find((x) => x.height === pick.height);
    detail = pick.height ? [`${pick.height}p`, !all && o?.size ? fmtBytes(o.size) : ''].filter(Boolean).join(' · ') : 'Best quality';
    if (!pick.known && !all) detail = 'Up to 1080p';
  } else if (pick.kind === 'audio') {
    detail = ['M4A', !all && pick.audio?.size ? fmtBytes(pick.audio.size) : ''].filter(Boolean).join(' · ');
  } else {
    detail = pick.subs ? `${pick.subs.lang}${pick.subs.auto ? ' (automatic)' : ''} · SRT` : 'SRT';
  }
  $('grablabel').textContent = label;
  $('grabdetail').textContent = detail;
  $('substoggle').classList.toggle('off', pick.kind !== 'video' || (pick.known && !pick.subs));
  $('quality').hidden = pick.kind !== 'video' || (!pick.options.length && pick.known && !pick.playlist);
}

function paintChips() {
  const box = $('quality');
  const heights = pick.playlist && !pick.options.length ? [1080, 720, 480].map((h) => ({ height: h })) : pick.options;
  if (heights.length <= 1) {
    const o = heights[0];
    box.innerHTML = `<span class="note">${o?.height ? `${Number(o.height)}p is the only quality offered.` : 'One quality is offered.'}</span>`;
    pick.height = o?.height || 0;
    return;
  }
  box.style.setProperty('--n', Math.min(4, heights.length));
  box.innerHTML = heights.map((o, i) => `<button data-h="${Number(o.height)}" style="animation-delay:${i * 30}ms">${Number(o.height)}p${o.size ? `<small>${fmtBytes(o.size)}</small>` : ''}</button>`).join('');
  // Default: 1080p if offered, else the highest quality below it, else the highest.
  const def = heights.find((o) => o.height === 1080) || heights.find((o) => o.height < 1080) || heights[0];
  if (!heights.some((o) => o.height === pick.height)) pick.height = def.height;
  box.querySelectorAll('button').forEach((b) => b.classList.toggle('on', Number(b.dataset.h) === pick.height));
}

function showProbe(p) {
  $('cover').classList.remove('loading');
  if (p?.notVideo) {
    // Home, search, feeds: nothing to save until a video is open.
    $('page').textContent = 'Open a video to save it';
    $('streams').textContent = p.error;
    $('kind').hidden = true;
    $('quality').hidden = true;
    $('substoggle').hidden = true;
    $('grab').disabled = true;
    $('grabdetail').textContent = 'Or right-click a video link';
    return;
  }
  if (!p?.ok) {
    pick.known = false;
    pick.options = [];
    $('quality').innerHTML = '<span class="note">Could not read the qualities. Saving will still try.</span>';
    const details = [`Tape ${VERSION} · checking qualities`, `Page: ${tab.url}`, ...(p?.errors || [p?.error || 'no answer'])].join('\n');
    showError(p?.error || 'Could not read this video', details);
    paintButton();
    return;
  }
  pick.known = true;
  pick.options = (p.options || []).filter((o) => o.height).sort((a, b) => b.height - a.height);
  pick.audio = p.audio || null;
  pick.subs = p.subtitles || null;
  pick.playlist = p.playlist || null;
  if (p.title) $('page').textContent = p.title;
  if (p.cover) {
    $('coverimg').src = p.cover;
    $('coverimg').hidden = false;
  }
  if (p.duration) {
    $('duration').textContent = fmtClock(p.duration);
    $('duration').hidden = false;
  }
  const where = (() => { try { return new URL(tab.url).hostname.replace(/^www\./, ''); } catch { return ''; } })();
  const facts = [where, pick.options.length > 1 ? `${pick.options.length} qualities` : ''];
  if (pick.playlist) {
    $('scope').hidden = false;
    $('scopeall').textContent = `All ${Number(pick.playlist.count)} videos`;
    $('listbadge').textContent = `${Number(pick.playlist.count)} videos`;
    $('listbadge').hidden = false;
    if (!pick.options.length) {
      // A playlist or channel page with no single video: the whole list is the only choice.
      pick.scope = 'all';
      $('scope').hidden = true;
      $('page').textContent = pick.playlist.title;
      facts.push('each video in its own numbered file');
    } else {
      placePuck($('scope'), true);
    }
  }
  $('streams').textContent = facts.filter(Boolean).join(' · ');
  $('subslabel').textContent = pick.subs
    ? `Subtitles inside: ${pick.subs.lang}${pick.subs.auto ? ' (automatic)' : ''}`
    : 'Subtitles inside the video (none offered here)';
  const subsBtn = $('kind').querySelector('[data-k="subs"]');
  subsBtn.disabled = !pick.subs && !pick.playlist;
  subsBtn.title = subsBtn.disabled ? 'No subtitles offered here' : 'Subtitles only, as an .srt file';
  if (subsBtn.disabled && pick.kind === 'subs') { pick.kind = 'video'; choose($('kind'), $('kind').querySelector('[data-k="video"]')); }
  paintChips();
  paintButton();
}

async function init() {
  showCachedJobs();
  [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  const ok = tab?.url?.startsWith('http');
  $('page').textContent = ok ? tab.title || tab.url : 'Open a page with a video';
  $('grab').disabled = !ok;
  showBanner();
  showDir();
  placePuck($('kind'), true);

  $('kind').onclick = (e) => {
    const b = e.target.closest('button');
    if (!b || b.disabled) return;
    pick.kind = b.dataset.k;
    choose($('kind'), b);
    paintButton();
  };
  $('scope').onclick = (e) => {
    const b = e.target.closest('button');
    if (!b) return;
    pick.scope = b.dataset.s;
    choose($('scope'), b);
    paintButton();
  };
  $('quality').onclick = (e) => {
    const b = e.target.closest('button');
    if (!b) return;
    pick.height = Number(b.dataset.h);
    $('quality').querySelectorAll('button').forEach((x) => x.classList.toggle('on', x === b));
    paintButton();
  };

  const { subtitles = true, videoButton = true } = await chrome.storage.local.get(['subtitles', 'videoButton']);
  $('subs').checked = subtitles;
  $('subs').onchange = () => chrome.storage.local.set({ subtitles: $('subs').checked });
  $('videobtn').checked = videoButton;
  $('videobtn').onchange = () => chrome.storage.local.set({ videoButton: $('videobtn').checked });

  if (ok) {
    $('cover').classList.add('loading');
    const streams = (await chrome.storage.session.get(`media:${tab.id}`))[`media:${tab.id}`] || [];
    if (streams.length > 1) showStreams();
    chrome.runtime.sendMessage({ type: 'probe', tabId: tab.id }).then((p) => {
      showProbe(p);
      if (!p?.ok && !p?.notVideo && !streams.length) $('probeinfo').textContent = 'Start the video, then open Tape again: it will see its stream.';
      else if (streams.length) $('probeinfo').textContent = `${streams.length} video stream${streams.length > 1 ? 's' : ''} seen on this page.`;
    });
  } else {
    $('kind').hidden = true;
    $('quality').hidden = true;
    $('substoggle').hidden = true;
    $('grabdetail').textContent = '';
    $('streams').textContent = 'Tape saves the video of the page you are on.';
  }
  paintButton();

  $('grab').onclick = async () => {
    const btn = $('grab');
    btn.disabled = true;
    btn.classList.remove('sent');
    void btn.offsetWidth;
    btn.classList.add('sent');
    $('msg').className = 'msg';
    $('msg').textContent = '';
    $('grablabel').textContent = 'Starting…';
    const res = await chrome.runtime.sendMessage({ type: 'grab', tabId: tab.id, quality: chosenQuality(), playlist: pick.scope === 'all' ? pick.playlist : null,
      stream: pickedStream && !pickedIsBest ? pickedStream : null });
    if (res?.ok) {
      $('grablabel').textContent = res.already ? 'Already saving' : 'Saving, see below';
    } else {
      showError(res?.error || 'Could not start.', `Tape ${VERSION}\nPage: ${tab.url}\nError: ${res?.error}`);
    }
    setTimeout(() => { btn.disabled = false; paintButton(); }, 2200);
    refresh();
  };

  $('jobs').onclick = async (e) => {
    const a = e.target.dataset.a;
    const id = e.target.closest('.job')?.dataset.id;
    if (a === 'copy') return copy(report(lastJobs.find((j) => j.id === id)), e.target);
    if (a && id) { await host({ cmd: a, id }); refresh(); }
  };
  $('clear').onclick = async () => { await host({ cmd: 'clear' }); refresh(); };
  $('folder').onclick = () => chrome.runtime.sendMessage({ type: 'open-folder' });
  $('choosedir').onclick = () => chrome.runtime.sendMessage({ type: 'choose-folder' }).then(showDir);

  refresh();
  setInterval(refresh, 1000);
}

$('ver').textContent = `Tape ${VERSION}`;
if (!MAC) document.querySelectorAll('footer kbd').forEach((k, i) => { k.textContent = ['Alt', 'Shift', 'D'][i]; });
init();
