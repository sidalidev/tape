const $ = (id) => document.getElementById(id);
const ACTIVE = new Set(['starting', 'downloading', 'merging']);
const VERSION = chrome.runtime.getManifest().version;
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

function renderJobs(jobs) {
  lastJobs = jobs;
  const box = $('jobs');
  if (!jobs.length) { box.innerHTML = '<div class="empty">Your downloads will show up here</div>'; return; }
  box.innerHTML = jobs.map((j) => {
    const [left, right] = stateLine(j);
    const active = ACTIVE.has(j.status);
    return `<div class="job ${esc(j.status)}" data-id="${esc(j.id)}">
      <div class="t" title="${esc(j.title)}">${esc(j.title)}</div>
      <div class="s"><span class="state">${esc(left)}</span><span>${esc(right)}</span></div>
      ${active ? `<div class="bar ${j.percent ? '' : 'indet'}"><i style="width:${Number(j.percent) || 0}%"></i></div>` : ''}
      ${j.subs && j.status !== 'failed' ? `<div class="cc">Subtitles: ${esc(j.subs)}</div>` : ''}
      ${j.status === 'failed' && j.error ? `<div class="err">${esc(j.error)}</div>` : ''}
      <div class="actions">
        ${active ? '<button data-a="cancel">Cancel</button>' : ''}
        ${j.status === 'done' && snipInstalled && !j.items && j.quality !== 'subs' ? '<button data-a="edit" title="Trim or crop in Snip">Edit</button>' : ''}
        ${j.status === 'done' ? '<button data-a="reveal">Show in folder</button>' : ''}
        ${['failed', 'cancelled'].includes(j.status) ? '<button data-a="retry">Retry</button>' : ''}
        ${j.status === 'failed' ? '<button data-a="copy">Copy error</button>' : ''}
        ${!active ? '<button data-a="forget">Remove</button>' : ''}
      </div>
    </div>`;
  }).join('');
}

async function showCachedJobs() {
  const { lastStatus } = await chrome.storage.session.get('lastStatus');
  if (lastStatus) renderJobs(lastStatus);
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
    b.innerHTML = `<span>Tape was updated to ${esc(justUpdated)}.</span><button id="ok">OK</button>`;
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

// ---- Current page ----
// ---- The videos the tab played, side by side, with the one Tape would pick marked ----
let pickedStream = null;
let pickedIsBest = true;
async function showStreams() {
  const box = $('streamlist');
  box.hidden = false;
  box.innerHTML = '<div class="hint">Looking at each video…</div>';
  const res = await chrome.runtime.sendMessage({ type: 'streams-info', tabId: tab.id }).catch(() => null);
  if (!res?.ok || !res.items?.length) { box.hidden = true; return; }
  if (res.items.length < 2 && !res.ads) { box.hidden = true; return; }
  const esc = (t) => String(t).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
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

async function init() {
  showCachedJobs();
  [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  const ok = tab?.url?.startsWith('http');
  $('page').textContent = ok ? tab.title || tab.url : 'Open a page with a video';
  $('grab').disabled = !ok;
  showBanner();

  showDir();
  let playlist = null;
  let scope = 'one';
  $('scope').onclick = (e) => {
    const b = e.target.closest('button');
    if (!b) return;
    scope = b.dataset.s;
    document.querySelectorAll('#scope button').forEach((x) => x.classList.toggle('on', x === b));
  };

  const { subtitles = true } = await chrome.storage.local.get('subtitles');
  $('subs').checked = subtitles;
  $('subs').onchange = () => chrome.storage.local.set({ subtitles: $('subs').checked });

  let chosen = '1080';
  const setQ = (q) => {
    chosen = q;
    $('subs').closest('.toggle').style.opacity = q === 'audio' || q === 'subs' ? 0.4 : 1;
    document.querySelectorAll('#quality button').forEach((b) => b.classList.toggle('on', b.dataset.q === q));
  };
  $('quality').onclick = (e) => {
    const b = e.target.closest('button');
    if (b) setQ(b.dataset.q);
  };

  if (ok) {
    const streams = (await chrome.storage.session.get(`media:${tab.id}`))[`media:${tab.id}`] || [];
    $('streams').textContent = streams.length
      ? `${streams.length} video stream${streams.length > 1 ? 's' : ''} seen on this page`
      : 'Tip: start the video first, Tape then sees its stream.';

    if (streams.length > 1) showStreams();

    chrome.runtime.sendMessage({ type: 'probe', tabId: tab.id }).then((p) => {
      if (p?.notVideo) {
        // Home, search, feeds: nothing to save until a video is open.
        $('quality').innerHTML = '';
        $('streams').textContent = '';
        $('grab').disabled = true;
        $('probeinfo').textContent = p.error;
        return;
      }
      if (!p?.ok) {
        $('quality').innerHTML = '<button data-q="best" class="on">Best</button><button data-q="audio">Audio</button><button data-q="subs">Subs</button>';
        $('probeinfo').textContent = 'Could not read the qualities. Download will still try.';
        const details = [`Tape ${VERSION} · checking qualities`, `Page: ${tab.url}`, ...(p?.errors || [p?.error || 'no answer'])].join('\n');
        showError(p?.error || 'Could not read this video', details);
        return;
      }
      if (p.playlist) {
        playlist = p.playlist;
        $('scope').hidden = false;
        $('scopeall').textContent = `All ${Number(p.playlist.count)} videos`;
        if (!p.options.length) {
          // A playlist or channel page with no single video: the whole list is the only choice.
          scope = 'all';
          $('scope').innerHTML = `<button data-s="all" class="on">All ${Number(p.playlist.count)} videos</button>`;
          $('page').textContent = p.playlist.title;
          $('quality').innerHTML = ['1080', '720', '480'].map((h) => `<button data-q="${h}">${h}p</button>`).join('')
            + '<button data-q="audio">Audio</button><button data-q="subs">Subs</button>';
          $('probeinfo').textContent = 'Each video in its own numbered file, in one folder.';
          setQ('1080');
          return;
        }
      }
      const opts = p.options.filter((o) => o.height);
      if (opts.length <= 1) {
        const o = opts[0] || p.options[0];
        $('quality').innerHTML = `<button data-q="best">${o?.height ? `${Number(o.height)}p` : 'Original'}${o?.size ? `<small>${fmtBytes(o.size)}</small>` : ''}</button>`;
        $('probeinfo').textContent = 'Only one quality is offered.';
      } else {
        $('quality').innerHTML = opts.map((o, i) =>
          `<button data-q="${Number(o.height)}">${Number(o.height)}p${o.size ? `<small>${fmtBytes(o.size)}</small>` : ''}</button>`).join('');
        $('probeinfo').textContent = `${opts.length} qualities offered.`;
      }
      if (p.duration) $('probeinfo').textContent += ` ${fmtDuration(p.duration)}.`;
      $('subslabel').textContent = p.subtitles
        ? `Subtitles: ${p.subtitles.lang}${p.subtitles.auto ? ' (automatic)' : ''}`
        : 'Subtitles (none offered here)';
      // Default: 1080p if offered, else the highest quality below it, else the highest.
      const def = opts.find((o) => o.height === 1080) || opts.find((o) => o.height < 1080) || opts[0];
      $('quality').insertAdjacentHTML('beforeend',
        `<button data-q="audio" title="Sound only, as an .m4a file">Audio${p.audio?.size ? `<small>${fmtBytes(p.audio.size)}</small>` : ''}</button>`
        + `<button data-q="subs" ${p.subtitles ? 'title="Subtitles only, as an .srt file"' : 'disabled title="No subtitles offered here"'}>Subs<small>only</small></button>`);
      setQ(opts.length > 1 && def ? String(def.height) : 'best');
    });
  } else {
    $('quality').innerHTML = '';
  }

  $('grab').onclick = async () => {
    $('grab').disabled = true;
    $('msg').className = 'msg';
    $('msg').textContent = 'Starting…';
    const res = await chrome.runtime.sendMessage({ type: 'grab', tabId: tab.id, quality: chosen, playlist: scope === 'all' ? playlist : null,
      stream: pickedStream && !pickedIsBest ? pickedStream : null });
    if (res?.ok) {
      $('msg').textContent = res.already ? 'Already downloading this page.' : 'Started.';
      setTimeout(() => { $('msg').textContent = ''; }, 2500);
    } else {
      showError(res?.error || 'Could not start.', `Tape ${VERSION}\nPage: ${tab.url}\nError: ${res?.error}`);
    }
    setTimeout(() => { $('grab').disabled = false; }, 2500);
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

document.getElementById("ver").textContent = `Tape ${VERSION}`;
init();
