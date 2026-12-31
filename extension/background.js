// Tape: remembers the video streams each tab plays, and talks to the local helper, which
// downloads with yt-dlp using this browser's own cookies.

const HOST = 'dev.sidali.tape';
const MEDIA_EXT = /\.(m3u8|mpd|mp4|webm|m4v|mov)(\?|#|$)/i;
const SEGMENT = /\.(ts|m4s|aac|vtt)(\?|#|$)|\/seg[-_]?\d+|\/chunk[-_]?\d+|[?&](range|bytes)=/i;
const MEDIA_TYPE = /^(video\/|application\/(x-)?mpegurl|application\/vnd\.apple\.mpegurl|application\/dash\+xml)/i;
const ACTIVE = new Set(['starting', 'downloading', 'merging']);
const VERSION = chrome.runtime.getManifest().version;

const key = (tabId) => `media:${tabId}`;
const call = (msg) => chrome.runtime.sendNativeMessage(HOST, msg);
// What went wrong in here goes to the helper's log (Tape.log), where it can be read.
const note = (text) => call({ cmd: 'note', text: String(text).slice(0, 300) }).catch(() => {});

// Which browser we run in, so yt-dlp reads the right cookie store.
async function browserName() {
  if (navigator.brave && (await navigator.brave.isBrave())) return 'brave';
  const brands = (navigator.userAgentData?.brands || []).map((b) => b.brand);
  if (brands.includes('Microsoft Edge')) return 'edge';
  if (brands.includes('Opera')) return 'opera';
  if (brands.includes('Vivaldi')) return 'vivaldi';
  if (brands.includes('Google Chrome')) return 'chrome';
  if (brands.includes('Chromium')) return 'chromium';
  return 'chrome';
}

async function context() {
  const { subtitles = true, outDir = '' } = await chrome.storage.local.get(['subtitles', 'outDir']);
  return { userAgent: navigator.userAgent, browser: await browserName(), lang: navigator.language, subtitles, outDir };
}

// ---- Stream detection ----
async function remember(d, type) {
  const { tabId, url } = d;
  if (tabId < 0 || SEGMENT.test(url)) return;
  // The frame that played it (an embedded player): its URL is often the Referer the server expects.
  let frameUrl = null;
  if (d.frameId > 0) {
    try { frameUrl = (await chrome.webNavigation.getFrame({ tabId, frameId: d.frameId }))?.url || null; } catch {}
  }
  const k = key(tabId);
  const list = (await chrome.storage.session.get(k))[k] || [];
  if (list.some((m) => m.url === url)) return;
  list.push({ url, type, at: Date.now(), initiator: d.initiator || null, frameUrl });
  await chrome.storage.session.set({ [k]: list.slice(-30) });
  if (list.length === 1) prefetch(tabId);
}

// ---- Qualities read ahead of time, so the panel opens with them already there ----
const probeKey = (url) => `probe:${url}`;
const PROBE_TTL = 10 * 60 * 1000;
const pending = new Map();

async function probeTab(tab, { fresh = false } = {}) {
  const k = probeKey(tab.url);
  if (!fresh) {
    const hit = (await chrome.storage.session.get(k))[k];
    if (hit && Date.now() - hit.at < PROBE_TTL) return hit.res;
  }
  if (pending.has(k)) return pending.get(k);
  const run = (async () => {
    const res = await call({ cmd: 'probe', pageUrl: tab.url, media: await streamsOf(tab.id), ...(await context()) });
    if (res?.ok) {
      await chrome.storage.session.set({ [k]: { at: Date.now(), res } });
      pruneProbes();
    }
    return res;
  })().finally(() => pending.delete(k));
  pending.set(k, run);
  return run;
}

// Readings carry the video's cover: drop the stale ones so the session store never fills up.
async function pruneProbes() {
  const all = await chrome.storage.session.get(null);
  const old = Object.keys(all).filter((k) => k.startsWith('probe:') && Date.now() - (all[k]?.at || 0) > PROBE_TTL);
  if (old.length) await chrome.storage.session.remove(old);
}

const prefetchTimers = new Map();
function prefetch(tabId) {
  // Wait a moment so the page's other streams are seen too.
  clearTimeout(prefetchTimers.get(tabId));
  prefetchTimers.set(tabId, setTimeout(async () => {
    prefetchTimers.delete(tabId);
    try {
      const tab = await chrome.tabs.get(tabId);
      if (tab?.url?.startsWith('http')) await probeTab(tab);
    } catch {}
  }, 1500));
}

// Big video sites stream in pieces Tape does not record: read ahead when such a page loads.
const VIDEO_PAGE = /^https:\/\/(www\.|m\.)?(youtube\.com\/(watch|shorts\/|live\/)|youtu\.be\/|vimeo\.com\/\d|dailymotion\.com\/video\/|twitch\.tv\/videos\/)/;
chrome.tabs.onUpdated.addListener((tabId, info, tab) => {
  if (info.status === 'complete' && VIDEO_PAGE.test(tab.url || '')) prefetch(tabId);
});

chrome.webRequest.onHeadersReceived.addListener(
  (d) => {
    const ct = (d.responseHeaders || []).find((h) => h.name.toLowerCase() === 'content-type')?.value || '';
    if (MEDIA_TYPE.test(ct) || MEDIA_EXT.test(d.url)) remember(d, ct.split(';')[0]);
  },
  { urls: ['<all_urls>'], types: ['media', 'xmlhttprequest', 'other'] },
  ['responseHeaders']
);

chrome.tabs.onUpdated.addListener((tabId, info) => {
  if (info.url) chrome.storage.session.remove(key(tabId));
});
chrome.tabs.onRemoved.addListener((tabId) => chrome.storage.session.remove(key(tabId)));

const streamsOf = async (tabId) => (await chrome.storage.session.get(key(tabId)))[key(tabId)] || [];

async function grabTab(tab, quality, playlist, stream) {
  const res = await call({
    cmd: 'grab',
    stream: stream || null,
    playlist: playlist || null,
    pageUrl: tab.url,
    title: tab.title || '',
    media: await streamsOf(tab.id),
    quality: quality || '1080', // default: 1080p when offered, else the best below it, else the best
    ...(await context()),
  });
  watch();
  return res;
}

// ---- Badge: overall progress, polled while something runs ----
let watching = false;
async function watch() {
  if (watching) return;
  watching = true;
  try {
    let misses = 0;
    for (;;) {
      const res = await call({ cmd: 'status' }).catch(() => null);
      // A helper that does not answer once is not the end of the downloads: ask again a few times.
      if (!res?.ok && ++misses < 5) { await new Promise((r) => setTimeout(r, 1500)); continue; }
      misses = 0;
      await relay(res?.ok ? res.jobs || [] : null);
      const active = (res?.jobs || []).filter((j) => ACTIVE.has(j.status));
      if (!active.length) {
        const last = res?.jobs?.[0];
        const recentFail = last && last.status === 'failed' && Date.now() - last.updatedAt < 60000;
        chrome.action.setBadgeText({ text: recentFail ? '!' : '' });
        chrome.action.setBadgeBackgroundColor({ color: '#C0392B' });
        break;
      }
      const pct = Math.floor(active.reduce((s, j) => s + (j.percent || 0), 0) / active.length);
      chrome.action.setBadgeText({ text: active.length > 1 ? `${active.length}↓` : `${pct}%` });
      chrome.action.setBadgeBackgroundColor({ color: '#B5653A' });
      await new Promise((r) => setTimeout(r, 1500));
    }
  } finally {
    watching = false;
  }
}

// The Save button drawn on a video follows its download: progress, then saved or not.
async function track(id, tabId, frameId) {
  const { tracked = {} } = await chrome.storage.session.get('tracked');
  tracked[id] = { tabId, frameId };
  await chrome.storage.session.set({ tracked });
  watch();
}
async function relay(jobs) {
  if (!jobs) return; // the helper did not answer this time: no news is not a failure
  const { tracked = {} } = await chrome.storage.session.get('tracked');
  const ids = Object.keys(tracked);
  if (!ids.length) return;
  let changed = false;
  for (const id of ids) {
    const j = jobs.find((x) => x.id === id);
    const msg = { type: 'tape-progress', id, status: j ? j.status : 'failed', percent: j?.percent || 0 };
    chrome.tabs.sendMessage(tracked[id].tabId, msg, { frameId: tracked[id].frameId }).catch(() => {});
    if (!j || !ACTIVE.has(j.status)) { delete tracked[id]; changed = true; }
  }
  if (changed) await chrome.storage.session.set({ tracked });
}

// ---- Right-click: save the page's video, or the one a link points to ----
const MENUS = [
  { id: 'page-video', title: 'Save video', contexts: ['page', 'video', 'audio', 'frame'], quality: '1080' },
  { id: 'page-audio', title: 'Save audio only', contexts: ['page', 'video', 'audio', 'frame'], quality: 'audio' },
  { id: 'link-video', title: 'Save linked video', contexts: ['link'], quality: '1080' },
  { id: 'link-audio', title: 'Save linked audio only', contexts: ['link'], quality: 'audio' },
];
chrome.runtime.onInstalled.addListener(() => {
  chrome.contextMenus.removeAll(() => {
    for (const m of MENUS) chrome.contextMenus.create({ id: m.id, title: m.title, contexts: m.contexts, documentUrlPatterns: ['http://*/*', 'https://*/*'] });
  });
});
const flagError = () => {
  chrome.action.setBadgeBackgroundColor({ color: '#C0392B' });
  chrome.action.setBadgeText({ text: '!' });
};
async function grabUrl(url, quality) {
  const res = await call({ cmd: 'grab', stream: null, playlist: null, pageUrl: url, title: '', media: [], quality, ...(await context()) });
  watch();
  return res;
}
chrome.contextMenus.onClicked.addListener(async (info, tab) => {
  const m = MENUS.find((x) => x.id === info.menuItemId);
  if (!m || !tab) return;
  const link = m.id.startsWith('link') && /^https?:\/\//.test(info.linkUrl || '') ? info.linkUrl : null;
  const res = await (link ? grabUrl(link, m.quality) : grabTab(tab, m.quality)).catch(() => null);
  if (!res?.ok) flagError();
});

// ---- Updates: once a day, applied when nothing is downloading ----
async function checkForUpdate({ apply = true } = {}) {
  const res = await call({ cmd: 'check-update', version: VERSION }).catch((e) => ({ ok: false, error: e.message }));
  await chrome.storage.local.set({ update: { ...res, checkedAt: Date.now() } });
  if (apply && res?.ok && res.available) return applyUpdate();
  return res;
}

async function applyUpdate() {
  const res = await call({ cmd: 'update' }).catch((e) => ({ ok: false, error: e.message }));
  if (res?.ok) {
    await chrome.storage.local.set({ justUpdated: res.version, update: null });
    chrome.runtime.reload();
  }
  return res;
}

chrome.alarms.create('update-check', { periodInMinutes: 24 * 60, delayInMinutes: 1 });
chrome.alarms.onAlarm.addListener((a) => {
  if (a.name === 'update-check') checkForUpdate();
});

// ---- Keyboard shortcut: download without opening the panel ----
chrome.commands.onCommand.addListener(async (cmd) => {
  if (cmd !== 'grab-now') return;
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (tab?.url?.startsWith('http')) grabTab(tab).catch(() => chrome.action.setBadgeText({ text: '!' }));
});

// ---- Messages from the panel ----
chrome.runtime.onMessage.addListener((msg, sender, reply) => {
  (async () => {
    try {
      if (msg.type === 'grab') {
        reply(await grabTab(await chrome.tabs.get(msg.tabId), msg.quality, msg.playlist, msg.stream));
      } else if (msg.type === 'quick-grab') {
        // From the Save button drawn on a video: the tab it sits in, read again so its address is current.
        const tab = sender.tab?.id != null ? await chrome.tabs.get(sender.tab.id).catch(() => sender.tab) : (await chrome.tabs.query({ active: true, lastFocusedWindow: true }))[0];
        if (!tab?.url) throw new Error('This tab could not be read');
        const res = await grabTab(tab, msg.quality === 'audio' ? 'audio' : '1080');
        if (!res?.ok) note(`Save button: ${res?.error || 'no answer from the helper'}`);
        if (res?.ok && res.id) await track(res.id, tab.id, sender.frameId || 0);
        reply(res);
      } else if (msg.type === 'streams-info') {
        reply(await call({ cmd: 'streams-info', media: await streamsOf(msg.tabId), ...(await context()) }));
      } else if (msg.type === 'probe') {
        reply(await probeTab(await chrome.tabs.get(msg.tabId), { fresh: msg.fresh }));
      } else if (msg.type === 'streams') {
        reply(await streamsOf(msg.tabId));
      } else if (msg.type === 'choose-folder') {
        // Runs here, not in the panel: the panel closes when the folder dialog takes focus.
        const { outDir = '' } = await chrome.storage.local.get('outDir');
        const res = await call({ cmd: 'choose-folder', dir: outDir });
        if (res?.ok && res.dir) await chrome.storage.local.set({ outDir: res.dir });
        reply(res);
      } else if (msg.type === 'open-folder') {
        const { outDir = '' } = await chrome.storage.local.get('outDir');
        reply(await call({ cmd: 'open-folder', dir: outDir }));
      } else if (msg.type === 'update') {
        reply(await applyUpdate());
      } else if (!msg.payload?.cmd) {
        throw new Error(`Unknown request: ${msg.type}`);
      } else {
        const res = await call(msg.payload);
        if (msg.payload.cmd === 'status' && res?.ok) chrome.storage.session.set({ lastStatus: res.jobs });
        if (msg.payload.cmd === 'retry') watch();
        reply(res);
      }
    } catch (e) {
      note(`${msg.type}: ${e?.message || e}`);
      reply({ ok: false, error: e?.message || String(e) });
    }
  })();
  return true;
});

chrome.runtime.onStartup.addListener(watch);
watch();
