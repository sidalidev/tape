// Tape native helper.
//
// The browser extension talks to this program through native messaging. It downloads with
// yt-dlp, using the browser's own cookies, so it sees exactly what you see in your tab.
//
// Commands:
//   grab     { pageUrl, title, userAgent, browser, media[], quality, subtitles, lang }
//   probe    { pageUrl, userAgent, browser, media[] }   real qualities of the video
//   status                                               recent downloads
//   cancel | reveal | retry | forget  { id }
//   clear | open-folder
//   check-update { version }  /  update
//
// Each download runs in a detached worker that writes its state to <state>/jobs/<id>.json.

'use strict';

const { spawn, spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const REPO = 'sidalidev/tape';
const APP_DIR = path.resolve(__dirname, '..');
const MAC = process.platform === 'darwin';
const HOME = os.homedir();

const CONFIG = (() => {
  try { return JSON.parse(fs.readFileSync(path.join(__dirname, 'config.json'), 'utf8')); } catch { return {}; }
})();
const BIN = {
  ytdlp: CONFIG.ytdlp || 'yt-dlp',
  ffprobe: CONFIG.ffprobe || 'ffprobe',
  aria2c: CONFIG.aria2c || '',
};
const ENV = { ...process.env, PATH: [CONFIG.path, '/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin', process.env.PATH].filter(Boolean).join(':') };

const OUT_DIR = path.join(HOME, 'Downloads', 'Tape');
const STATE_DIR = MAC
  ? path.join(HOME, 'Library', 'Application Support', 'Tape')
  : path.join(process.env.XDG_DATA_HOME || path.join(HOME, '.local', 'share'), 'tape');
const JOBS = path.join(STATE_DIR, 'jobs');
const LOG = MAC ? path.join(HOME, 'Library', 'Logs', 'Tape.log') : path.join(STATE_DIR, 'tape.log');
const ACTIVE = new Set(['starting', 'downloading', 'merging']);

fs.mkdirSync(JOBS, { recursive: true, mode: 0o700 });
try { fs.chmodSync(STATE_DIR, 0o700); fs.chmodSync(JOBS, 0o700); } catch {}

function log(...a) {
  try { fs.appendFileSync(LOG, `[${new Date().toISOString()}] ${a.join(' ')}\n`); } catch {}
}

function notify(title, text) {
  if (MAC) {
    const q = (s) => JSON.stringify(String(s).slice(0, 180));
    spawnSync('osascript', ['-e', `display notification ${q(text)} with title ${q(title)}`]);
  } else {
    spawnSync('notify-send', ['-a', 'Tape', title, String(text).slice(0, 180)], { env: ENV });
  }
}

function openPath(p, reveal) {
  if (MAC) spawnSync('open', reveal ? ['-R', p] : [p]);
  else spawnSync('xdg-open', [reveal ? path.dirname(p) : p], { env: ENV });
}

// ---- Job files ----
const ID_RE = /^[0-9a-f]{12}$/;
const jobPath = (id) => {
  if (!ID_RE.test(String(id))) throw new Error('Bad download id');
  return path.join(JOBS, `${id}.json`);
};
function readJob(id) {
  try { return JSON.parse(fs.readFileSync(jobPath(id), 'utf8')); } catch { return null; }
}
function writeJob(job) {
  job.updatedAt = Date.now();
  const tmp = `${jobPath(job.id)}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(job));
  fs.renameSync(tmp, jobPath(job.id));
}
function pidAlive(pid) {
  try { process.kill(pid, 0); return true; } catch { return false; }
}
// A stored pid may have been reused by another program: only signal our own worker.
function isOurWorker(pid, id) {
  const r = spawnSync('ps', ['-o', 'command=', '-p', String(pid)], { encoding: 'utf8' });
  return (r.stdout || '').includes('tape-host.js --work ' + id);
}

function allJobs() {
  const jobs = fs.readdirSync(JOBS).filter((f) => f.endsWith('.json'))
    .map((f) => readJob(f.slice(0, -5))).filter(Boolean);
  for (const j of jobs) {
    // A worker that died without saying so (computer asleep, killed): say it.
    if (ACTIVE.has(j.status) && j.pid && !pidAlive(j.pid)) {
      j.status = 'failed'; j.error = 'Stopped unexpectedly'; writeJob(j);
    }
  }
  return jobs.sort((a, b) => b.createdAt - a.createdAt);
}

// ---- Keeping yt-dlp current ----
// Sites change often and an old yt-dlp quietly stops working. Upgrade at most once a day in
// the background, and right away when an error looks like an outdated yt-dlp.
const STAMP = path.join(STATE_DIR, 'last-ytdlp-update');
const STALE = /n challenge|Requested format is not available|Only images are available|Sign in to confirm|nsig|player response|Unable to extract|please report this issue|confirm you are on the latest/i;

function updateCommand() {
  switch (CONFIG.ytdlpManager) {
    case 'brew': return [CONFIG.brew || 'brew', ['upgrade', 'yt-dlp']];
    case 'pipx': return ['pipx', ['upgrade', 'yt-dlp']];
    case 'pip': return [CONFIG.python || 'python3', ['-m', 'pip', 'install', '--user', '-U', 'yt-dlp']];
    case 'none': return null;
    default: return [BIN.ytdlp, ['-U']];
  }
}

function updateYtdlp({ force = false, wait = false } = {}) {
  const cmd = updateCommand();
  if (!cmd) return false;
  let last = 0;
  try { last = fs.statSync(STAMP).mtimeMs; } catch {}
  const age = Date.now() - last;
  if (!force && age < 24 * 3600 * 1000) return false;
  if (force && age < 10 * 60 * 1000) return false; // tried a moment ago
  fs.writeFileSync(STAMP, String(Date.now()));
  log('updating yt-dlp:', cmd[0], cmd[1].join(' '));
  if (wait) {
    const r = spawnSync(cmd[0], cmd[1], { env: ENV, timeout: 300000, encoding: 'utf8' });
    log('yt-dlp update finished', r.status, (r.stdout || r.stderr || '').trim().split('\n').pop());
    return r.status === 0;
  }
  spawn(cmd[0], cmd[1], { detached: true, stdio: 'ignore', env: ENV }).unref();
  return true;
}

// ---- Updating Tape itself ----
function cmpVersion(a, b) {
  const pa = String(a).replace(/^v/, '').split('.').map(Number);
  const pb = String(b).replace(/^v/, '').split('.').map(Number);
  for (let i = 0; i < 3; i++) if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) - (pb[i] || 0);
  return 0;
}

// Releases are signed with an Ed25519 key kept offline. An update is applied only if the
// archive's signature checks out against this public key and its version is strictly newer.
const UPDATE_KEY = 'MCowBQYDK2VwAyEAlfjwQpYOTyk8rvvCnGg49J9U+w8bQR+nFO8LVZP14io=';
const ASSET_HOSTS = /^https:\/\/(github\.com|objects\.githubusercontent\.com|release-assets\.githubusercontent\.com)\//;

async function latestRelease() {
  const res = await fetch(`https://api.github.com/repos/${REPO}/releases/latest`, {
    headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'tape' },
  });
  if (!res.ok) throw new Error(`GitHub answered ${res.status}`);
  const r = await res.json();
  const version = r.tag_name.replace(/^v/, '');
  const asset = (name) => (r.assets || []).find((a) => a.name === name)?.browser_download_url;
  return {
    version,
    notes: (r.body || '').slice(0, 400),
    archive: asset(`tape-${version}.tar.gz`),
    signature: asset(`tape-${version}.tar.gz.sig`),
  };
}

async function checkUpdate(current) {
  const latest = await latestRelease();
  return { ok: true, current, latest: latest.version, available: cmpVersion(latest.version, current) > 0, notes: latest.notes };
}

async function download(url) {
  if (!url || !ASSET_HOSTS.test(url)) throw new Error('Update is not hosted where expected');
  const res = await fetch(url, { headers: { 'User-Agent': 'tape' }, redirect: 'follow' });
  if (!res.ok || !ASSET_HOSTS.test(res.url)) throw new Error(`Download failed (${res.status})`);
  return Buffer.from(await res.arrayBuffer());
}

function currentVersion() {
  try { return JSON.parse(fs.readFileSync(path.join(APP_DIR, 'extension', 'manifest.json'), 'utf8')).version; } catch { return '0.0.0'; }
}

// Downloads the signed archive of the latest release, checks it, swaps the extension and helper
// files in place, and registers the helper again. The extension reloads itself afterwards.
async function selfUpdate() {
  if (allJobs().some((j) => ACTIVE.has(j.status))) return { ok: false, error: 'Downloads in progress' };
  const latest = await latestRelease();
  // The files on disk may already be the latest while the browser still runs an older copy of the
  // extension (updated by hand, or by git). Nothing to download then: the extension just reloads.
  if (cmpVersion(latest.version, currentVersion()) <= 0) return { ok: true, version: currentVersion(), reloadOnly: true };
  const archive = await download(latest.archive);
  const signature = Buffer.from((await download(latest.signature)).toString('utf8').trim(), 'base64');
  const key = crypto.createPublicKey({ key: Buffer.from(UPDATE_KEY, 'base64'), format: 'der', type: 'spki' });
  if (!crypto.verify(null, archive, key, signature)) throw new Error('Update signature is not valid');

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tape-update-'));
  try {
    const tarFile = path.join(tmp, 'tape.tar.gz');
    fs.writeFileSync(tarFile, archive);
    const list = spawnSync('tar', ['-tzf', tarFile], { encoding: 'utf8', env: ENV }).stdout.split('\n').filter(Boolean);
    if (list.some((f) => f.startsWith('/') || f.split('/').includes('..'))) throw new Error('Unsafe paths in the update');
    const long = spawnSync('tar', ['-tvzf', tarFile], { encoding: 'utf8', env: ENV }).stdout.split('\n').filter(Boolean);
    if (long.some((l) => /^[lh]/.test(l))) throw new Error('Links are not allowed in the update');
    const x = spawnSync('tar', ['-xzf', tarFile, '-C', tmp, '--strip-components', '1'], { env: ENV });
    if (x.status !== 0) throw new Error('Could not unpack the update');
    // The signed archive carries its own version: it must be the release's and newer than ours,
    // so an old signed archive cannot be replayed under a new tag.
    const inside = JSON.parse(fs.readFileSync(path.join(tmp, 'extension', 'manifest.json'), 'utf8')).version;
    if (inside !== latest.version || cmpVersion(inside, currentVersion()) <= 0) throw new Error('Update version does not match');
    for (const part of ['extension', 'host', 'install.sh', 'uninstall.sh', 'README.md', 'LICENSE', 'PRIVACY.md', 'CHANGELOG.md']) {
      const from = path.join(tmp, part);
      if (fs.existsSync(from)) fs.cpSync(from, path.join(APP_DIR, part), { recursive: true, force: true });
    }
    const r = spawnSync('/bin/sh', [path.join(APP_DIR, 'install.sh'), '--quiet'], { env: ENV, encoding: 'utf8' });
    if (r.status !== 0) throw new Error(`Install step failed: ${(r.stderr || '').trim().split('\n').pop()}`);
    log('updated to', latest.version);
    return { ok: true, version: latest.version };
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

// ---- Native messaging framing ----
function readMessage() {
  return new Promise((resolve, reject) => {
    let buf = Buffer.alloc(0);
    process.stdin.on('data', (c) => {
      buf = Buffer.concat([buf, c]);
      if (buf.length >= 4) {
        const len = buf.readUInt32LE(0);
        if (buf.length >= 4 + len) resolve(JSON.parse(buf.subarray(4, 4 + len).toString('utf8')));
      }
    });
    process.stdin.on('end', () => reject(new Error('no message')));
  });
}
function send(obj) {
  const body = Buffer.from(JSON.stringify(obj), 'utf8');
  const head = Buffer.alloc(4);
  head.writeUInt32LE(body.length, 0);
  process.stdout.write(Buffer.concat([head, body]));
}

// ---- Commands ----
function startWorker(id) {
  spawn(process.execPath, [__filename, '--work', id], { detached: true, stdio: 'ignore', env: ENV }).unref();
}

function snipApp() {
  if (!MAC) return null;
  for (const p of ['/Applications/Snip.app', path.join(HOME, 'Applications', 'Snip.app')]) if (fs.existsSync(p)) return p;
  return null;
}

function validDir(d) {
  try { return d && fs.statSync(d).isDirectory() ? d : null; } catch { return null; }
}

// Native folder picker, so the extension can offer "Save to…".
function chooseFolder(current) {
  if (MAC) {
    const def = validDir(current) ? ` default location (POSIX file ${JSON.stringify(current)})` : '';
    const r = spawnSync('osascript', ['-e', 'tell application "System Events"', '-e', 'activate',
      '-e', `POSIX path of (choose folder with prompt "Save downloads to"${def})`, '-e', 'end tell'], { encoding: 'utf8' });
    if (r.status !== 0) return { ok: false, cancelled: true };
    return { ok: true, dir: r.stdout.trim().replace(/\/$/, '') };
  }
  const r = spawnSync('zenity', ['--file-selection', '--directory', '--title=Save downloads to'], { env: ENV, encoding: 'utf8' });
  if (r.error) return { ok: false, error: 'Install zenity to pick a folder' };
  if (r.status !== 0) return { ok: false, cancelled: true };
  return { ok: true, dir: r.stdout.trim() };
}

function grab(msg) {
  if (!/^https?:\/\//.test(msg.pageUrl || '')) { log('grab refused: not a web page', typeof msg.pageUrl); return { ok: false, error: 'Not a web page' }; }
  if (YT_LISTING.test(msg.pageUrl)) { log('grab refused: a listing page'); return { ok: false, error: NOT_A_VIDEO }; }
  const running = allJobs().find((j) => j.pageUrl === msg.pageUrl && ACTIVE.has(j.status));
  if (running) return { ok: true, id: running.id, already: true };
  const job = {
    id: crypto.randomBytes(6).toString('hex'),
    pageUrl: msg.pageUrl,
    title: safeName(msg.title),
    userAgent: msg.userAgent || '',
    browser: msg.browser || 'chrome',
    // A stream picked by hand in the panel: only that one, without reading the page.
    stream: typeof msg.stream === 'string' ? msg.stream : null,
    media: typeof msg.stream === 'string' ? (msg.media || []).filter((m) => m.url === msg.stream) : msg.media || [],
    quality: msg.quality || 'best',
    subtitles: msg.subtitles !== false,
    lang: msg.lang || '',
    outDir: validDir(msg.outDir) || OUT_DIR,
    playlist: msg.playlist ? { count: msg.playlist.count || 0, title: msg.playlist.title || '' } : null,
    status: 'starting',
    step: 'Starting',
    percent: 0,
    createdAt: Date.now(),
  };
  writeJob(job);
  startWorker(job.id);
  return { ok: true, id: job.id };
}

async function handle(msg) {
  if (msg.id !== undefined && !ID_RE.test(String(msg.id))) return { ok: false, error: 'Bad download id' };
  const job = msg.id ? readJob(msg.id) : null;
  switch (msg.cmd) {
    case 'grab': return grab(msg);
    case 'probe': return probe(msg);
    case 'streams-info': return streamsInfo(msg);
    case 'status':
      return { ok: true, snip: snipApp(), jobs: allJobs().slice(0, 20).map(({ media, userAgent, ...j }) => ({ ...j, streams: (media || []).length })) };
    case 'cancel':
      if (job?.pid && isOurWorker(job.pid, job.id)) { try { process.kill(-job.pid, 'SIGTERM'); } catch { try { process.kill(job.pid, 'SIGTERM'); } catch {} } }
      if (job) { job.status = 'cancelled'; job.step = 'Cancelled'; writeJob(job); }
      return { ok: true };
    case 'edit': {
      // Opens a finished download in Snip, the trim and crop app, when it is installed.
      const app = snipApp();
      if (!app || !job?.file || !fs.existsSync(job.file)) return { ok: false, error: 'Snip is not installed' };
      spawnSync('open', ['-a', app, job.file]);
      return { ok: true };
    }
    case 'reveal':
      if (job?.file && fs.existsSync(job.file)) openPath(job.file, true);
      else openPath(job?.outDir || OUT_DIR);
      return { ok: true };
    case 'retry':
      if (!job) return { ok: false, error: 'Unknown download' };
      if (allJobs().some((j) => j.id !== job.id && j.pageUrl === job.pageUrl && ACTIVE.has(j.status))) {
        return { ok: false, error: 'This page is already downloading' };
      }
      Object.assign(job, { status: 'starting', step: 'Starting', percent: 0, error: null, attempts: [], createdAt: Date.now() });
      writeJob(job); startWorker(job.id);
      return { ok: true };
    case 'forget':
      try { fs.unlinkSync(jobPath(msg.id)); } catch {}
      if (job && !ACTIVE.has(job.status)) fs.rmSync(workDir(job), { recursive: true, force: true });
      return { ok: true };
    case 'clear':
      for (const j of allJobs()) if (!ACTIVE.has(j.status)) { try { fs.unlinkSync(jobPath(j.id)); } catch {} fs.rmSync(workDir(j), { recursive: true, force: true }); }
      return { ok: true };
    case 'open-folder': {
      const dir = validDir(msg.dir) || OUT_DIR;
      fs.mkdirSync(dir, { recursive: true });
      openPath(dir);
      return { ok: true };
    }
    case 'choose-folder': return chooseFolder(msg.dir);
    case 'check-update':
      // The browser running an older copy than the files on disk: worth a line, it should reload soon.
      if (String(msg.version) !== currentVersion()) log('extension runs', String(msg.version).slice(0, 20), 'while the files are', currentVersion());
      return checkUpdate(msg.version);
    case 'update': log('extension asks to update'); return selfUpdate();
    case 'note': log('extension:', String(msg.text || '').slice(0, 300)); return { ok: true };
    case 'ping': return { ok: true, ytdlp: (spawnSync(BIN.ytdlp, ['--version'], { env: ENV, encoding: 'utf8' }).stdout || '').trim() };
    default: return { ok: false, error: 'Unknown command' };
  }
}

// ---- Download logic ----
function safeName(s) {
  // Titles taken from a URL come encoded ("Watch+and+cry"): make them readable.
  if (s && /\+/.test(s) && !/ /.test(s.replace(/\+/g, ''))) {
    try { s = decodeURIComponent(s.replace(/\+/g, ' ')); } catch { s = s.replace(/\+/g, ' '); }
  }
  return (s || 'video').replace(/[\/\\:*?"<>|\n\r\t]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 120) || 'video';
}

// quality is 'best', 'audio', or a height picked from what the video really offers (see probe).
function formatFor(q) {
  if (q === 'audio') return 'ba/b';
  const h = parseInt(q, 10);
  return h ? `bv*[height<=${h}]+ba/b[height<=${h}]/bv*+ba/b` : 'bv*+ba/b';
}

function qualityArgs(job) {
  if (job.quality === 'subs') return [];
  if (job.quality === 'audio') return ['-f', 'ba/b', '-x', '--audio-format', 'm4a', '--audio-quality', '0'];
  return ['-f', formatFor(job.quality), ...SORT, '--merge-output-format', 'mp4'];
}

// Plain video files: many servers cap the speed of each connection, so aria2 fetches the file in
// 16 pieces at once. Segmented streams (HLS, DASH) are already fetched in parallel by yt-dlp.
function speedArgs() {
  if (!BIN.aria2c) return [];
  return ['--downloader', 'http:aria2c', '--downloader-args',
    'aria2c:-x 16 -s 16 -k 2M --file-allocation=none --summary-interval=1 --console-log-level=warn --auto-file-renaming=false'];
}

const UNITS = { B: 1, KiB: 1024, MiB: 1024 ** 2, GiB: 1024 ** 3 };
function parseEta(t) {
  if (!t) return null;
  let sec = 0;
  for (const [, n, u] of t.matchAll(/(\d+)([hms])/g)) sec += Number(n) * ({ h: 3600, m: 60, s: 1 })[u];
  return sec;
}
// Same resolution: prefer H.264 and AAC so the file plays everywhere.
const SORT = ['-S', 'res,vcodec:h264,acodec:m4a'];

const BROWSERS = new Set(['brave', 'chrome', 'chromium', 'edge', 'opera', 'vivaldi', 'whale']);
function baseArgs(job) {
  const browser = BROWSERS.has(job.browser) ? job.browser : 'chrome';
  return ['--cookies-from-browser', browser, ...(job.userAgent ? ['--user-agent', job.userAgent] : []), '--no-playlist'];
}

// Streams on the local network or this computer are never fetched: a page could otherwise make
// Tape send requests, with cookies, to a router or a local service.
function publicHttpUrl(u) {
  let h;
  try { const x = new URL(u); if (!/^https?:$/.test(x.protocol)) return false; h = x.hostname.replace(/^\[|\]$/g, ''); } catch { return false; }
  if (/^(localhost|.*\.local|.*\.localhost|.*\.internal|.*\.lan|.*\.home)$/i.test(h)) return false;
  if (/^(127\.|10\.|0\.|169\.254\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.)/.test(h)) return false;
  if (/^(::1?$|f[cd][0-9a-f]{2}:|fe80:)/i.test(h)) return false;
  return true;
}

// Video ads play as streams of their own, often before the real video. They come from known ad
// servers, or they are short: the video you want is the long one.
const AD_URL = /(doubleclick|googlesyndication|googleads|imasdk|adservice|adnxs|exoclick|exosrv|exdynsrv|trafficjunky|trafficstars|juicyads|adtng|tsyndicate|realsrv|magsrv|popads|propellerads|adsterra|clickadu|hilltopads|[/._-]vast[/._?-]|pre-?roll|\/ads?\/)/i;
const SHORT_AD = 60;

function probeDuration(job, url, referer) {
  return new Promise((resolve) => {
    const args = ['-v', 'error', ...(job.userAgent ? ['-user_agent', job.userAgent] : []),
      ...(referer ? ['-headers', `Referer: ${referer}\r\n`] : []),
      '-show_entries', 'format=duration', '-of', 'csv=p=0', url];
    const p = spawn(BIN.ffprobe, args, { env: ENV });
    let out = '';
    const timer = setTimeout(() => p.kill('SIGKILL'), 8000);
    p.stdout.on('data', (d) => { out += d; });
    p.on('close', () => { clearTimeout(timer); resolve(parseFloat(out) || null); });
    p.on('error', () => { clearTimeout(timer); resolve(null); });
  });
}

// Measures each stream the tab played, so the longest is tried first and short ads are left out.
async function measureStreams(job) {
  const media = (job.media || []).filter((m) => publicHttpUrl(m.url) && !AD_URL.test(m.url));
  if (media.length) {
    await Promise.all(media.slice(-8).map(async (m) => {
      m.duration = await probeDuration(job, m.url, m.frameUrl) || await probeDuration(job, m.url, null);
    }));
    const longest = Math.max(0, ...media.map((m) => m.duration || 0));
    job.media = media.filter((m) => !(m.duration && m.duration < SHORT_AD && longest >= SHORT_AD * 2));
  } else {
    job.media = media;
  }
  log('streams', job.media.map((m) => `${new URL(m.url).host} ${m.duration ? Math.round(m.duration) + 's' : '?'}`).join(', '));
}

// The longest video the tab played. A result much shorter than it is a preview or an ad.
const longestStream = (job) => Math.max(0, ...(job.media || []).map((m) => m.duration || 0));
const tooShort = (job, duration) => {
  const longest = longestStream(job);
  return longest >= SHORT_AD && (!duration || duration < longest / 2);
};

function run(bin, args, { timeout = 10000, binary = false } = {}) {
  return new Promise((resolve) => {
    const p = spawn(bin, args, { env: ENV });
    const chunks = [];
    const timer = setTimeout(() => p.kill('SIGKILL'), timeout);
    p.stdout.on('data', (d) => chunks.push(d));
    p.on('close', (code) => { clearTimeout(timer); const out = Buffer.concat(chunks); resolve(code === 0 ? (binary ? out : out.toString('utf8')) : null); });
    p.on('error', () => { clearTimeout(timer); resolve(null); });
  });
}

// What each stream of the tab is: length, picture size, weight and a frame from it, so the
// panel can show them side by side and point at the one Tape would pick.
async function streamsInfo(msg) {
  const job = { userAgent: msg.userAgent, media: msg.media || [] };
  const all = job.media.filter((m) => publicHttpUrl(m.url));
  const ads = all.filter((m) => AD_URL.test(m.url)).length;
  const media = all.filter((m) => !AD_URL.test(m.url)).slice(-8);
  const ua = job.userAgent ? ['-user_agent', job.userAgent] : [];
  const items = await Promise.all(media.map(async (m) => {
    let referer = m.frameUrl || null;
    const hdr = () => (referer ? ['-headers', `Referer: ${referer}\r\n`] : []);
    const ask = () => run(BIN.ffprobe, ['-v', 'error', ...ua, ...hdr(), '-select_streams', 'v:0',
      '-show_entries', 'stream=height:format=duration,size,bit_rate', '-of', 'json', m.url]);
    let out = await ask();
    if (!out && referer) { referer = null; out = await ask(); }
    let j = {};
    try { j = JSON.parse(out || '{}'); } catch {}
    const duration = Number(j.format?.duration) || null;
    const size = Number(j.format?.size) || (Number(j.format?.bit_rate) && duration ? Math.round(Number(j.format.bit_rate) * duration / 8) : null);
    const at = duration ? Math.min(duration * 0.2, 60) : 3;
    const jpg = out ? await run(path.join(path.dirname(BIN.ffprobe), 'ffmpeg'), ['-v', 'error', ...ua, ...hdr(), '-ss', String(at), '-i', m.url,
      '-frames:v', '1', '-vf', 'scale=192:-2', '-f', 'image2', '-c:v', 'mjpeg', 'pipe:1'], { timeout: 12000, binary: true }) : null;
    return {
      url: m.url, host: new URL(m.url).host, duration, height: j.streams?.[0]?.height || null, size,
      thumb: jpg && jpg.length ? `data:image/jpeg;base64,${jpg.toString('base64')}` : null,
      reachable: !!out,
    };
  }));
  const longest = Math.max(0, ...items.map((i) => i.duration || 0));
  // One video often shows up twice: the player's address, then the file server it redirects to.
  // Same length to the second and same picture size: shown once.
  const seen = new Set();
  const order = [...items].sort((a, b) => (b.duration || 0) - (a.duration || 0) || (b.reachable - a.reachable))
    .filter((i) => {
      if (!i.duration) return true;
      const k = `${Math.round(i.duration)}|${i.height || 0}`;
      if (seen.has(k)) return false;
      seen.add(k);
      return true;
    });
  const best = order.find((i) => i.reachable) || order[0];
  for (const i of items) {
    i.best = i === best;
    i.short = !!(i.duration && i.duration < SHORT_AD && longest >= SHORT_AD * 2);
  }
  return { ok: true, items: order, ads };
}

function rank(m) {
  if (/mpegurl|\.m3u8/i.test(m.type + m.url)) return 0;
  if (/dash|\.mpd/i.test(m.type + m.url)) return 1;
  return 2;
}

// Where to try, in order: the page (yt-dlp knows thousands of sites), then each stream the tab
// played. A stream is requested the way the frame that played it did: embedded players often
// only answer to their own embed page as Referer, or to no Referer at all.
function sources(job) {
  const list = job.stream ? [] : [{ label: 'Reading the page', url: job.pageUrl, headers: [], page: true }];
  const media = [...(job.media || [])].filter((m) => publicHttpUrl(m.url) && !AD_URL.test(m.url))
    .sort((a, b) => (b.duration || 0) - (a.duration || 0) || rank(a) - rank(b) || b.at - a.at);
  const pageOrigin = new URL(job.pageUrl).origin;
  media.forEach((m, i) => {
    const label = `Stream ${i + 1} of ${media.length}`;
    const host = new URL(m.url).host;
    const refs = [];
    if (m.frameUrl) refs.push([m.frameUrl, new URL(m.frameUrl).origin]);
    if (m.initiator && m.initiator !== pageOrigin) refs.push([`${m.initiator}/`, m.initiator]);
    refs.push([null, null]);
    refs.push([job.pageUrl, pageOrigin]);
    const seen = new Set();
    for (const [referer, origin] of refs) {
      if (seen.has(referer)) continue;
      seen.add(referer);
      const headers = referer ? ['--referer', referer, '--add-header', `Origin:${origin}`] : [];
      list.push({ label, host, url: m.url, headers });
    }
  });
  return list;
}

function extract(job, src, timeout = 30000) {
  const r = spawnSync(BIN.ytdlp, [...baseArgs(job), ...src.headers, '-J', '--no-warnings', src.url],
    { env: ENV, timeout, maxBuffer: 128 * 1024 * 1024, encoding: 'utf8' });
  if (r.status !== 0) {
    const err = (r.stderr || 'timed out').trim().split('\n').pop().replace(/^ERROR:\s*/, '');
    return { err };
  }
  try {
    let info = JSON.parse(r.stdout);
    if (info.entries) info = info.entries[0];
    return { info, raw: r.stdout };
  } catch (e) {
    return { err: e.message };
  }
}

// Subtitles in the video's own language: real subtitles first, else the original-language
// automatic captions. Translated automatic captions are never picked.
function pickSubtitles(info, fallbackLang) {
  const base = (l) => String(l || '').toLowerCase().split(/[-_]/)[0];
  const manual = Object.keys(info.subtitles || {}).filter((k) => k !== 'live_chat');
  const auto = Object.keys(info.automatic_captions || {});
  const lang = info.language || fallbackLang;
  if (lang) {
    const m = manual.find((k) => k === lang) || manual.find((k) => base(k) === base(lang));
    if (m) return { key: m, auto: false };
    const a = auto.find((k) => k === `${lang}-orig`) || auto.find((k) => base(k) === base(lang) && k.endsWith('-orig'));
    if (a) return { key: a, auto: true };
  }
  if (manual.length === 1) return { key: manual[0], auto: false };
  const orig = auto.find((k) => k.endsWith('-orig'));
  if (orig) return { key: orig, auto: true };
  if (lang) {
    const a = auto.find((k) => k === lang) || auto.find((k) => base(k) === base(lang));
    if (a) return { key: a, auto: true };
  }
  return null;
}

const LANG_NAMES = (() => {
  try { return new Intl.DisplayNames(['en'], { type: 'language' }); } catch { return null; }
})();
function langName(key) {
  const code = String(key).replace(/-orig$/, '');
  try { return LANG_NAMES?.of(code) || code; } catch { return code; }
}

// Playlists and channels: a quick flat listing (titles only), never a full extraction.
const LISTY = /[?&]list=|\/playlist|\/@[^/]+\/?(videos|streams|shorts)?\/?$|\/(channel|c|user)\/[^/]+\/?(videos)?\/?$|\/sets\/|\/album\//i;
// A YouTube Mix (list=RD...) is a radio YouTube keeps making up as it plays: listing it pages
// through hundreds of videos, 25 at a time (15 s for 495), and "all of them" means nothing.
// Its page is the video you are on. YouTube Music's own playlists (RDCLAK...) are real lists.
const MIX = /^https:\/\/(([a-z]+\.)?youtube\.com|youtu\.be)\/[^#]*[?&]list=RD(?!CLAK)/;
// YouTube's home, search and feeds only list videos: nothing to save there, and reading them
// fully runs yt-dlp past any time limit.
const YT_LISTING = /^https:\/\/(www\.|m\.|music\.)?youtube\.com\/(results|search|feed\/[^?#]*)?([?#]|$)/;
const NOT_A_VIDEO = 'This page only lists videos. Open one, then Tape can save it.';

async function playlistInfo(job) {
  if (!LISTY.test(job.pageUrl) || MIX.test(job.pageUrl)) return null;
  const out = await run(BIN.ytdlp, [...baseArgs(job).filter((a) => a !== '--no-playlist'), '--yes-playlist', '--flat-playlist', '-J', '--no-warnings', job.pageUrl],
    { timeout: 45000 });
  if (!out) return null;
  try {
    const info = JSON.parse(out);
    const count = info.playlist_count || (info.entries || []).length;
    // A channel lists its tabs (Videos, Shorts...): count the videos tab when there is one.
    return count > 1 ? { title: info.title || 'Playlist', count } : null;
  } catch { return null; }
}

async function probe(msg) {
  const started = Date.now();
  const res = await readQualities(msg);
  const what = res.notVideo ? 'not a video' : res.options?.length ? `${res.options.length} qualities` : res.playlist ? 'a list' : 'nothing';
  log('probe', `${Date.now() - started} ms,`, what, MIX.test(msg.pageUrl || '') ? '(mix)' : '');
  return res;
}

async function readQualities(msg, retried = false) {
  if (YT_LISTING.test(msg.pageUrl || '')) return { ok: false, notVideo: true, error: NOT_A_VIDEO, errors: [] };
  updateYtdlp();
  const job = { pageUrl: msg.pageUrl, userAgent: msg.userAgent, browser: msg.browser, media: msg.media || [] };
  await measureStreams(job);
  // The list is counted while the video is read, not before it.
  const listing = playlistInfo(job);
  try {
    // A playlist or channel page without a video: the list is all there is.
    if (!/[?&]v=|\/watch\b/.test(job.pageUrl)) {
      const playlist = await listing;
      if (playlist) return { ok: true, playlist, options: [], audio: { size: null }, subtitles: null, errors: [] };
    }
    return await readVideo(job, msg, listing, retried);
  } finally {
    // The helper quits once it answers: never leave the listing running behind it.
    await listing;
  }
}

// The video's own picture, small, for the panel. Fetched here, so the panel loads nothing from the web.
async function coverOf(job, info) {
  const url = info.thumbnail;
  if (!publicHttpUrl(url)) return null;
  const jpg = await run(path.join(path.dirname(BIN.ffprobe), 'ffmpeg'), ['-v', 'error', ...(job.userAgent ? ['-user_agent', job.userAgent] : []),
    '-i', url, '-frames:v', '1', '-vf', 'scale=640:-2', '-q:v', '5', '-f', 'image2', '-c:v', 'mjpeg', 'pipe:1'], { timeout: 6000, binary: true });
  return jpg && jpg.length && jpg.length < 400000 ? `data:image/jpeg;base64,${jpg.toString('base64')}` : null;
}

async function readVideo(job, msg, listing, retried) {
  const errors = [];
  for (const src of sources(job)) {
    const { info, err } = extract(job, src, 25000);
    if (!info) {
      errors.push(`${src.label}${src.host ? ` (${src.host})` : ''}: ${err}`);
      continue;
    }
    const byHeight = new Map();
    for (const f of info.formats || [info]) {
      if (f.vcodec === 'none') continue;
      const h = f.height || 0;
      const size = f.filesize || f.filesize_approx || 0;
      const prev = byHeight.get(h);
      if (!prev || size > prev.size) byHeight.set(h, { height: h, size });
    }
    const options = [...byHeight.values()].sort((a, b) => b.height - a.height);
    const audioSize = Math.max(0, ...(info.formats || []).filter((f) => f.vcodec === 'none' && f.acodec !== 'none')
      .map((f) => f.filesize || f.filesize_approx || 0));
    let duration = info.duration || null;
    if (src.page && tooShort(job, duration)) {
      errors.push(`${src.label}: only a ${Math.round(duration || 0)} s preview, the tab played a longer video`);
      continue;
    }
    // A plain video file says nothing about itself to yt-dlp: ask ffprobe.
    if (options.length === 1 && !options[0].height) {
      const ref = src.headers[0] === '--referer' ? src.headers[1] : null;
      const fp = spawnSync(BIN.ffprobe, [
        '-v', 'error', ...(job.userAgent ? ['-user_agent', job.userAgent] : []),
        ...(ref ? ['-headers', `Referer: ${ref}\r\n`] : []),
        '-select_streams', 'v:0', '-show_entries', 'stream=height:format=duration,size', '-of', 'json', src.url,
      ], { env: ENV, timeout: 15000, encoding: 'utf8' });
      try {
        const j = JSON.parse(fp.stdout);
        options[0].height = j.streams?.[0]?.height || 0;
        options[0].size = Number(j.format?.size) || options[0].size;
        duration = Number(j.format?.duration) || duration;
      } catch {}
    }
    const subs = pickSubtitles(info, msg.lang);
    const [cover, playlist] = await Promise.all([coverOf(job, info), listing]);
    return {
      ok: true, source: src.label, title: info.title, duration, options, errors, audio: { size: audioSize || null }, playlist, cover,
      subtitles: subs ? { lang: langName(subs.key), auto: subs.auto } : null,
    };
  }
  if (!retried && errors.some((e) => STALE.test(e)) && updateYtdlp({ force: true, wait: true })) return readQualities(msg, true);
  return { ok: false, error: errors[errors.length - 1] || 'Nothing to download on this page', errors };
}

// Decodes a few seconds at the start, middle and end: a damaged file is caught here,
// not when you sit down to watch it.
function fileDuration(file) {
  const r = spawnSync(BIN.ffprobe, ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', file], { env: ENV, encoding: 'utf8' });
  return parseFloat(r.stdout) || null;
}

function playable(file) {
  const probe = spawnSync(BIN.ffprobe, ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', file], { env: ENV, encoding: 'utf8' });
  const duration = parseFloat(probe.stdout);
  if (!duration) return false;
  const ffmpeg = path.join(path.dirname(BIN.ffprobe), 'ffmpeg');
  for (const at of [0, duration / 2, Math.max(0, duration - 5)]) {
    const r = spawnSync(ffmpeg, ['-v', 'error', '-xerror', '-ss', String(at), '-i', file, '-t', '2', '-f', 'null', '-'],
      { env: ENV, encoding: 'utf8', timeout: 60000 });
    if (r.status !== 0 || /Invalid NAL|Error splitting|corrupt/i.test(r.stderr || '')) return false;
  }
  return true;
}

function runYtdlp(job, args, stepLabel) {
  return new Promise((resolve) => {
    let errTail = '';
    const p = spawn(BIN.ytdlp, args, { env: ENV });
    job.status = 'downloading'; job.step = stepLabel; job.percent = 0; writeJob(job);
    let lastWrite = 0;
    const onLine = (line) => {
      line = line.trim();
      if (!line) return;
      if (line.startsWith('TAPEPROG ')) {
        try {
          const pr = JSON.parse(line.slice(9));
          const total = pr.total_bytes || pr.total_bytes_estimate || 0;
          const itemPct = total ? Math.min(100, (pr.downloaded_bytes / total) * 100) : 0;
          job.percent = job.items ? (((job.item || 1) - 1) + itemPct / 100) / job.items * 100 : (total ? itemPct : job.percent);
          job.downloaded = pr.downloaded_bytes || 0;
          job.total = total;
          job.speed = pr.speed || 0;
          job.eta = pr.eta ?? null;
        } catch {}
      } else if (/^\[#\w+ [\d.]+\w+\/[\d.]+\w+/.test(line)) {
        // aria2 progress: [#a1b2c3 373MiB/676MiB(55%) CN:16 DL:6.9MiB ETA:43s]
        const m = line.match(/\[#\w+ ([\d.]+)(\w+)\/([\d.]+)(\w+)\((\d+)%\).*?DL:([\d.]+)(\w+)(?: ETA:(\w+))?/);
        if (m) {
          job.downloaded = parseFloat(m[1]) * (UNITS[m[2]] || 1);
          job.total = parseFloat(m[3]) * (UNITS[m[4]] || 1);
          job.percent = job.total ? (job.downloaded / job.total) * 100 : Number(m[5]);
          job.speed = parseFloat(m[6]) * (UNITS[m[7]] || 1);
          job.eta = parseEta(m[8]);
          job.connections = Number((line.match(/CN:(\d+)/) || [])[1]) || null;
        }
      } else if (/^\[download\] Downloading item \d+ of \d+/.test(line)) {
        const m = line.match(/item (\d+) of (\d+)/);
        job.item = Number(m[1]); job.items = Number(m[2]);
      } else if (line.startsWith('TAPETITLE ')) {
        try { const t = JSON.parse(line.slice(10)); if (typeof t === 'string' && t) job.title = safeName(t); } catch {}
      } else if (line.startsWith('TAPEFILE ')) {
        try { const f = JSON.parse(line.slice(9)); if (typeof f === 'string') job.file = f; } catch {}
      } else if (/\[Merger\]|\[EmbedSubtitle\]|\[FixupM3u8\]|\[ExtractAudio\]|\[EmbedThumbnail\]|\[Metadata\]/.test(line)) {
        job.status = 'merging';
        job.step = /Subtitle/.test(line) ? 'Adding subtitles' : /ExtractAudio/.test(line) ? 'Extracting the audio'
          : /Thumbnail|Metadata/.test(line) ? 'Adding cover and details' : 'Merging audio and video';
      } else if (/has already been downloaded/.test(line)) {
        const m = line.match(/\[download\] (.+) has already been downloaded/);
        if (m) job.file = m[1];
      } else if (/^ERROR/.test(line)) {
        errTail = line.replace(/^ERROR:\s*/, '');
        if (job.playlist) job.failedItems = (job.failedItems || 0) + 1;
        log('yt-dlp', line.slice(0, 300));
      }
      const now = Date.now();
      if (job.status === 'merging' && /^\[download\]|TAPEPROG/.test(line)) job.status = 'downloading';
      if (now - lastWrite > 500) { lastWrite = now; writeJob(job); }
    };
    const split = (stream) => {
      let rest = '';
      stream.on('data', (d) => {
        const parts = (rest + d).split(/\r|\n/);
        rest = parts.pop();
        parts.forEach(onLine);
      });
    };
    split(p.stdout); split(p.stderr);
    p.on('close', (code) => resolve({ code, err: errTail }));
  });
}

// Each download works in its own folder and lands in yours only when it is finished: its pieces
// (.part, the original stream, the cover picture) never show up there, and two downloads can never
// write the same file. The file name must stay relative: with an absolute one, yt-dlp ignores these
// paths and works in your folder itself.
const workDir = (job) => path.join(STATE_DIR, 'tmp', job.id);
const placeArgs = (job, home) => ['-P', `home:${home}`, '-P', `temp:${workDir(job)}`];

// Pieces kept for a retry go once their download is removed from the list, or after a week.
function sweepWorkDirs() {
  const root = path.join(STATE_DIR, 'tmp');
  let ids = [];
  try { ids = fs.readdirSync(root); } catch { return; }
  for (const id of ids) {
    const j = ID_RE.test(id) ? readJob(id) : null;
    if (j && (ACTIVE.has(j.status) || Date.now() - (j.updatedAt || 0) < 7 * 24 * 3600 * 1000)) continue;
    fs.rmSync(path.join(root, id), { recursive: true, force: true });
  }
}

async function work(id) {
  const job = readJob(id);
  if (!job) return;
  sweepWorkDirs();
  process.on('SIGTERM', () => process.exit(0));
  job.pid = process.pid;
  job.ytdlp = (spawnSync(BIN.ytdlp, ['--version'], { env: ENV, encoding: 'utf8' }).stdout || '').trim();
  job.attempts = [];
  await measureStreams(job);
  writeJob(job);
  const dir = validDir(job.outDir) || OUT_DIR;
  fs.mkdirSync(dir, { recursive: true });
  log('job', job.pageUrl, `${job.media.length} streams seen`);

  const common = [
    ...baseArgs(job),
    '--newline', '--progress', '--no-warnings',
    '--progress-template', 'download:TAPEPROG %(progress)j',
    '--print', 'before_dl:TAPETITLE %(title)j',
    '--print', 'after_move:TAPEFILE %(filepath)j',
    ...qualityArgs(job),
    // Cover picture, title, author, date and description inside the file.
    '--embed-metadata', '--embed-thumbnail', '--convert-thumbnails', 'jpg',
    '--concurrent-fragments', '8',
  ];

  if (job.playlist) return workPlaylist(job, common, dir);
  if (job.quality === 'subs') return workSubs(job, dir);

  let r;
  for (const src of sources(job)) {
    let args;
    if (src.page) {
      // Read the page once, pick subtitles from what it offers, then download from that reading.
      job.status = 'downloading'; job.step = 'Reading the page'; writeJob(job);
      const { info, raw, err } = extract(job, src, 60000);
      if (!info) {
        job.attempts.push(`Reading the page: ${err}`);
        log('attempt failed', 'page', err);
        r = { err };
        continue;
      }
      if (tooShort(job, info.duration)) {
        job.attempts.push(`Reading the page: only a ${Math.round(info.duration || 0)} s preview, trying the streams`);
        r = { err: 'Only a preview on the page' };
        continue;
      }
      const infoFile = path.join(STATE_DIR, `${job.id}.info.json`);
      fs.writeFileSync(infoFile, raw);
      const subs = job.subtitles && job.quality !== 'audio' ? pickSubtitles(info, job.lang) : null;
      if (subs) job.subs = `${langName(subs.key)}${subs.auto ? ' (automatic)' : ''}`;
      args = [
        ...(subs ? [subs.auto ? '--write-auto-subs' : '--write-subs', '--sub-langs', subs.key, '--convert-subs', 'srt', '--embed-subs'] : []),
        '-o', '%(title).120B.%(ext)s', ...placeArgs(job, dir),
        '--load-info-json', infoFile,
        // Big sites (YouTube...) already serve fast and dislike many connections: aria2 only for plain files.
        ...(info.extractor_key === 'Generic' ? speedArgs() : []),
      ];
      r = await runYtdlp(job, [...common, ...args], 'Downloading');
      // Subtitles refused (YouTube often answers 429): the video still matters, fetch it without.
      if (subs && r.code !== 0 && /video subtitles/i.test(r.err || '') && readJob(id)?.status !== 'cancelled') {
        log('subtitles refused', r.err);
        job.subs = 'not added, the site refused them';
        const skip = new Set(['--write-auto-subs', '--write-subs', '--embed-subs', '--sub-langs', '--convert-subs', subs.key, 'srt']);
        r = await runYtdlp(job, [...common, ...args.filter((a) => !skip.has(a))], 'Downloading');
      }
      fs.rmSync(infoFile, { force: true });
    } else {
      // A bare stream only knows the server's file id as its title: write the page's title instead.
      const titleTag = ['--replace-in-metadata', 'title', '^.*$', job.title.replace(/\\/g, '\\\\')];
      args = [...speedArgs(), ...titleTag, ...src.headers, '-o', `${job.title.replace(/%/g, '%%')}.%(ext)s`, ...placeArgs(job, dir), src.url];
      r = await runYtdlp(job, [...common, ...args], src.label);
    }
    if (readJob(id)?.status === 'cancelled') return;
    if (r.code === 0 && job.file && tooShort(job, fileDuration(job.file))) {
      r = { code: 1, err: `Got a ${Math.round(fileDuration(job.file) || 0)} s clip instead of the video` };
      if (path.resolve(job.file).startsWith(path.resolve(dir) + path.sep)) fs.rmSync(job.file, { force: true });
      job.file = null;
    }
    if (r.code === 0 && job.file && !playable(job.file)) {
      r = { code: 1, err: 'The downloaded file is damaged' };
      if (path.resolve(job.file).startsWith(path.resolve(dir) + path.sep)) fs.rmSync(job.file, { force: true });
      job.file = null;
    }
    if (r.code === 0) {
      fs.rmSync(workDir(job), { recursive: true, force: true });
      Object.assign(job, { status: 'done', step: 'Done', percent: 100, speed: 0, eta: 0 });
      writeJob(job);
      log('done', job.title);
      notify('Tape', `Downloaded: ${job.title}`);
      return;
    }
    const referer = src.page ? '' : ` (referer ${src.headers[1] ? src.headers[1].slice(0, 80) : 'none'})`;
    job.attempts.push(`${src.label}${src.host ? ` on ${src.host}` : ''}${referer}: ${r.err || `exit ${r.code}`}`);
    log('attempt failed', src.label, r.err);
  }
  if (!job.updatedYtdlp && job.attempts.some((a) => STALE.test(a))) {
    job.updatedYtdlp = true;
    Object.assign(job, { status: 'starting', step: 'Updating yt-dlp, then retrying' });
    writeJob(job);
    if (updateYtdlp({ force: true, wait: true })) return work(id);
  }
  Object.assign(job, { status: 'failed', step: 'Failed', error: r?.err || 'No downloadable video found on this page' });
  writeJob(job);
  notify('Tape: download failed', job.error);
}

// Subtitles alone: an .srt file in the video's language, and no video. The page is tried first,
// then the streams, which sometimes carry their own subtitle tracks.
async function workSubs(job, dir) {
  const tmp = workDir(job);
  const infoFile = path.join(STATE_DIR, `${job.id}.info.json`);
  let error = 'This site offers no subtitles for this video';
  for (const src of sources(job)) {
    job.status = 'downloading'; job.step = 'Looking for subtitles'; writeJob(job);
    const { info, raw, err } = extract(job, src, 60000);
    if (!info) { job.attempts.push(`${src.label}: ${err}`); log('attempt failed', src.label, err); continue; }
    const subs = pickSubtitles(info, job.lang);
    if (!subs) { job.attempts.push(`${src.label}: no subtitles here`); continue; }
    if (info.title && src.page) job.title = safeName(info.title);
    fs.rmSync(tmp, { recursive: true, force: true });
    fs.mkdirSync(tmp, { recursive: true });
    fs.writeFileSync(infoFile, raw);
    const r = await runYtdlp(job, [...baseArgs(job), ...src.headers, '--newline', '--no-warnings', '--skip-download',
      subs.auto ? '--write-auto-subs' : '--write-subs', '--sub-langs', subs.key, '--convert-subs', 'srt',
      '-o', path.join(tmp.replace(/%/g, '%%'), 'subs.%(ext)s'), '--load-info-json', infoFile], 'Downloading subtitles');
    fs.rmSync(infoFile, { force: true });
    if (readJob(job.id)?.status === 'cancelled') return;
    const got = fs.readdirSync(tmp).find((f) => f.endsWith('.srt')) || fs.readdirSync(tmp).find((f) => /\.(vtt|ass)$/.test(f));
    if (!got) { error = /429/.test(r.err || '') ? 'The site is refusing subtitle downloads right now (too many requests). Try again later.' : r.err || 'The subtitles could not be downloaded'; job.attempts.push(`${src.label}: ${error}`); continue; }
    const name = `${safeName(job.title)}.${subs.key.replace(/-orig$/, '')}${path.extname(got)}`;
    const file = path.join(dir, name);
    fs.copyFileSync(path.join(tmp, got), file);
    fs.rmSync(tmp, { recursive: true, force: true });
    Object.assign(job, { status: 'done', step: 'Done', percent: 100, speed: 0, eta: 0, file,
      subs: `${langName(subs.key)}${subs.auto ? ' (automatic)' : ''}` });
    writeJob(job);
    log('done', job.title);
    notify('Tape', `Subtitles saved: ${job.title}`);
    return;
  }
  fs.rmSync(tmp, { recursive: true, force: true });
  Object.assign(job, { status: 'failed', step: 'Failed', error });
  writeJob(job);
  notify('Tape: no subtitles', job.error);
}

// A whole playlist or channel: one folder, numbered files, and one private or removed video
// does not stop the rest.
async function workPlaylist(job, common, dir) {
  const folder = path.join(dir, safeName(job.playlist.title || job.title));
  const lang = (job.lang || '').split('-')[0];
  const only = job.quality === 'subs';
  const subs = only || (job.subtitles && job.quality !== 'audio')
    ? ['--write-subs', '--write-auto-subs', '--sub-langs', [lang && `${lang}`, '.*-orig'].filter(Boolean).join(','), '--convert-subs', 'srt', ...(only ? [] : ['--embed-subs'])]
    : [];
  job.title = job.playlist.title || job.title;
  job.items = job.playlist.count;
  job.file = folder;
  const args = [...common.filter((a) => a !== '--no-playlist'), '--yes-playlist', '--ignore-errors', '--download-archive',
    path.join(folder, '.tape-archive'), ...subs, '-o', '%(playlist_index)03d - %(title).100B.%(ext)s', ...placeArgs(job, folder), job.pageUrl];
  if (only) {
    // No video, so nothing to put inside one.
    for (const flag of ['--embed-metadata', '--embed-thumbnail']) args.splice(args.indexOf(flag), 1);
    args.splice(args.indexOf('--convert-thumbnails'), 2);
    args.unshift('--skip-download');
  }
  const titleArgIdx = args.indexOf('before_dl:TAPETITLE %(title)j');
  if (titleArgIdx > 0) args.splice(titleArgIdx - 1, 2); // keep the playlist's name as the title
  const r = await runYtdlp(job, args, 'Downloading');
  if (readJob(job.id)?.status === 'cancelled') return;
  fs.rmSync(workDir(job), { recursive: true, force: true });
  const failed = job.failedItems || 0;
  const got = Math.max(0, (job.items || 0) - failed);
  if (got === 0 && r.code !== 0) {
    Object.assign(job, { status: 'failed', step: 'Failed', error: r.err || 'Nothing could be downloaded' });
    writeJob(job);
    notify('Tape: download failed', job.error);
    return;
  }
  Object.assign(job, { status: 'done', step: 'Done', percent: 100, speed: 0, eta: 0,
    summary: failed ? `${got} of ${job.items} videos (${failed} unavailable)` : `${job.items} video${job.items > 1 ? 's' : ''}` });
  // Subtitles are inside each video: drop the loose copies yt-dlp leaves for some languages.
  if (!only) try { for (const f of fs.readdirSync(folder)) if (f.endsWith('.srt')) fs.rmSync(path.join(folder, f)); } catch {}
  writeJob(job);
  notify('Tape', `${job.title}: ${job.summary}`);
}

// ---- Entry ----
process.on('uncaughtException', (e) => { log('crash', e.stack); process.exit(1); });

if (process.argv[2] === '--work') {
  work(process.argv[3]).catch((e) => {
    log('worker crash', e.stack);
    const j = readJob(process.argv[3]);
    if (j) { j.status = 'failed'; j.error = e.message; writeJob(j); }
  });
} else {
  readMessage()
    .then(handle)
    .then(send)
    .catch((e) => { log('helper error', e.message); send({ ok: false, error: e.message }); })
    .finally(() => setTimeout(() => process.exit(0), 30));
}
