import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(ROOT, 'public');
const DATA_DIR = process.env.DATA_DIR || '/data';
const PORT = Number(process.env.PORT || 8080);
const RPC_URL = process.env.TRANSMISSION_URL || 'http://transmission:9091/transmission/rpc';
const RPC_AUTH = process.env.TRANSMISSION_AUTH || null;

// Fixed product rules from the FDtorrent discussion.
const MAX_DOWNLOADS = 5;
const DOWNLOAD_WEIGHTS = [50, 30, 20, 10, 5];
const UPLOAD_LIMIT_KBPS = 12500; // 100 Mbit/s

const SETTINGS_FILE = path.join(DATA_DIR, 'settings.json');
const MODE_FILE = path.join(DATA_DIR, 'mode.json');
const DEFAULT_SETTINGS = {
  downloadDir: '/volume1/Moves/Downloads',
  autoMove: true,
  completedDir: '/volume1/Media/Moves',
  sequential: true,
};

const TORRENT_FIELDS = [
  'id', 'name', 'status', 'totalSize', 'percentDone', 'rateDownload', 'rateUpload',
  'eta', 'uploadRatio', 'addedDate', 'error', 'errorString', 'downloadDir',
  'leftUntilDone', 'queuePosition', 'recheckProgress',
];

let settings = loadSettings();
let mode = loadMode();
let rpcSessionId = '';
let ready = false;
let tickInProgress = false;
let schedulerHold = false;
let lastTickError = null;
let latestState = {
  ready: false,
  mode,
  settings,
  rules: { maxDownloads: MAX_DOWNLOADS, weights: DOWNLOAD_WEIGHTS, uploadLimitKbps: UPLOAD_LIMIT_KBPS },
  totals: { downloadSpeed: 0, uploadSpeed: 0, count: 0, activeDownloadCount: 0, completedCount: 0, seedingCount: 0 },
  torrents: [],
  updatedAt: Date.now(),
  error: null,
};

// In-memory scheduler state.
let capacityBytesPerSec = 0;
let lastCapacityGrowAt = 0;
let activeKey = '';
let weightWarmupUntil = 0;
let lastStartAttempt = new Map();
let lastMoveAttempt = new Map();
// id -> last applied downloadLimit in KB/s, or null for unlimited.
let appliedDownloadLimits = new Map();

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function loadSettings() {
  let result = { ...DEFAULT_SETTINGS };
  try {
    const raw = fs.readFileSync(SETTINGS_FILE, 'utf8');
    const parsed = JSON.parse(raw);
    if (typeof parsed.downloadDir === 'string') result.downloadDir = parsed.downloadDir;
    if (typeof parsed.completedDir === 'string') result.completedDir = parsed.completedDir;
    if (typeof parsed.autoMove === 'boolean') result.autoMove = parsed.autoMove;
    if (typeof parsed.sequential === 'boolean') result.sequential = parsed.sequential;
  } catch (error) {
    if (error?.code !== 'ENOENT') console.error('[fdtorrent] settings read failed:', error.message);
  }
  return result;
}

function saveSettings() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.writeFileSync(SETTINGS_FILE, JSON.stringify(settings, null, 2) + '\n', 'utf8');
}

function loadMode() {
  try {
    const parsed = JSON.parse(fs.readFileSync(MODE_FILE, 'utf8'));
    if (['running', 'paused', 'stopped'].includes(parsed.mode)) return parsed.mode;
  } catch (error) {
    if (error?.code !== 'ENOENT') console.error('[fdtorrent] mode read failed:', error.message);
  }
  return 'running';
}

function saveMode() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.writeFileSync(MODE_FILE, JSON.stringify({ mode }) + '\n', 'utf8');
}

function normalizeDirectory(value, fieldName) {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new Error(`${fieldName}: укажите путь к папке`);
  }
  const candidate = path.posix.normalize(value.trim());
  if (candidate !== '/volume1' && !candidate.startsWith('/volume1/')) {
    throw new Error(`${fieldName}: путь должен быть внутри /volume1`);
  }
  let stat;
  try {
    stat = fs.statSync(candidate);
  } catch {
    throw new Error(`${fieldName}: папка не найдена: ${candidate}`);
  }
  if (!stat.isDirectory()) throw new Error(`${fieldName}: это не папка: ${candidate}`);
  return candidate;
}

function rpcHeaders() {
  const headers = {
    'Content-Type': 'application/json',
    'Accept': 'application/json',
  };
  if (rpcSessionId) headers['X-Transmission-Session-Id'] = rpcSessionId;
  if (RPC_AUTH) headers.Authorization = `Basic ${Buffer.from(RPC_AUTH).toString('base64')}`;
  return headers;
}

async function rpc(method, args = {}, timeoutMs = 8000) {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    let response;
    try {
      response = await fetch(RPC_URL, {
        method: 'POST',
        headers: rpcHeaders(),
        body: JSON.stringify({ method, arguments: args }),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (error) {
      throw new Error(`Transmission недоступен: ${error.message}`);
    }
    if (response.status === 409) {
      rpcSessionId = response.headers.get('x-transmission-session-id') || '';
      continue;
    }
    if (!response.ok) {
      throw new Error(`Transmission RPC HTTP ${response.status}`);
    }
    const payload = await response.json();
    if (payload.result !== 'success') {
      throw new Error(`Transmission RPC: ${payload.result || 'unknown error'}`);
    }
    return payload.arguments || {};
  }
  throw new Error('Transmission RPC: не удалось получить session id');
}

async function applySessionSettings() {
  await rpc('session-set', {
    'download-dir': settings.downloadDir,
    'incomplete-dir-enabled': false,
    'speed-limit-down-enabled': false,
    'speed-limit-up-enabled': true,
    'speed-limit-up': UPLOAD_LIMIT_KBPS,
    'alt-speed-enabled': false,
    'alt-speed-time-enabled': false,
    'download-queue-enabled': false,
    'seed-queue-enabled': false,
    'seedRatioLimited': false,
    'idle-seeding-limit-enabled': false,
    'start-added-torrents': true,
  });
}

function isComplete(torrent) {
  return Number(torrent.percentDone) >= 1 && Number(torrent.leftUntilDone) === 0;
}

function isLocalError(torrent) {
  return Number(torrent.error) === 3;
}

function compareOrder(left, right) {
  return (Number(left.addedDate) || 0) - (Number(right.addedDate) || 0)
    || (Number(left.id) || 0) - (Number(right.id) || 0);
}

function normalizedShares(count) {
  const weights = DOWNLOAD_WEIGHTS.slice(0, count);
  const total = weights.reduce((sum, weight) => sum + weight, 0);
  return weights.map((weight) => weight / total);
}

async function clearOrApplyDownloadLimits(torrents, activeDownloads, allowWeightLimit) {
  const activeIndex = new Map(activeDownloads.map((torrent, index) => [torrent.id, index]));
  const shares = activeDownloads.length >= 2 ? normalizedShares(activeDownloads.length) : null;
  const currentIds = new Set(torrents.map((torrent) => torrent.id));
  for (const id of Array.from(appliedDownloadLimits.keys())) {
    if (!currentIds.has(id)) appliedDownloadLimits.delete(id);
  }

  for (const torrent of torrents) {
    let desired = null;
    const index = activeIndex.get(torrent.id);
    if (allowWeightLimit && index !== undefined && shares && capacityBytesPerSec > 0) {
      const share = shares[index];
      desired = Math.max(1, Math.floor((capacityBytesPerSec * share) / 1024));
    }
    const previous = appliedDownloadLimits.get(torrent.id);
    if (previous === desired) continue;
    const args = { ids: [torrent.id], downloadLimited: desired !== null };
    if (desired !== null) args.downloadLimit = desired;
    try {
      await rpc('torrent-set', args);
      appliedDownloadLimits.set(torrent.id, desired);
    } catch (error) {
      // Try again next tick; the state gets the error so it is not silent forever.
      lastTickError = error.message;
    }
  }
}

async function tick() {
  if (tickInProgress || schedulerHold) return;
  tickInProgress = true;
  try {
    const result = await rpc('torrent-get', { fields: TORRENT_FIELDS });
    const torrents = Array.isArray(result.torrents) ? [...result.torrents].sort(compareOrder) : [];
    const now = Date.now();

    const queue = torrents.filter((torrent) => !isComplete(torrent) && !isLocalError(torrent));
    const activeDownloads = mode === 'running' ? queue.slice(0, MAX_DOWNLOADS) : [];
    const activeDownloadIds = new Set(activeDownloads.map((torrent) => torrent.id));
    const currentActiveKey = activeDownloads.map((torrent) => torrent.id).join(',');
    if (currentActiveKey !== activeKey) {
      activeKey = currentActiveKey;
      weightWarmupUntil = now + 3000;
      lastCapacityGrowAt = now;
    }
    const shouldRun = new Set(activeDownloadIds);
    if (mode !== 'stopped') {
      for (const torrent of torrents) {
        if (isComplete(torrent) && !isLocalError(torrent)) shouldRun.add(torrent.id);
      }
    }

    const toStart = [];
    const toStop = [];
    for (const torrent of torrents) {
      const shouldBeRunning = shouldRun.has(torrent.id);
      if (shouldBeRunning && Number(torrent.status) === 0) {
        const blockedUntil = lastStartAttempt.get(torrent.id) || 0;
        if (now >= blockedUntil) {
          toStart.push(torrent.id);
          lastStartAttempt.set(torrent.id, now + 3000);
        }
      } else if (!shouldBeRunning && Number(torrent.status) !== 0 && ![1, 2].includes(Number(torrent.status))) {
        // Checking (1/2) is not downloading; let a hash check finish before pausing the torrent.
        toStop.push(torrent.id);
      }
    }
    if (toStop.length > 0) await rpc('torrent-stop', { ids: toStop });
    if (toStart.length > 0) await rpc('torrent-start', { ids: toStart });

    if (settings.autoMove) {
      for (const torrent of torrents) {
        if (!isComplete(torrent)) continue;
        const currentDir = path.posix.normalize(torrent.downloadDir || '');
        if (currentDir === path.posix.normalize(settings.completedDir)) continue;
        const last = lastMoveAttempt.get(torrent.id) || 0;
        if (now - last < 30000) continue;
        lastMoveAttempt.set(torrent.id, now);
        try {
          await rpc('torrent-set-location', {
            ids: [torrent.id],
            location: settings.completedDir,
            move: true,
          });
        } catch (error) {
          lastTickError = `Перемещение «${torrent.name}» не удалось: ${error.message}`;
        }
      }
    }

    const observedTotal = activeDownloads.reduce((sum, torrent) => sum + (Number(torrent.rateDownload) || 0), 0);
    if (observedTotal > capacityBytesPerSec) capacityBytesPerSec = observedTotal;
    const allowWeightLimit = mode === 'running' && activeDownloads.length >= 2
      && capacityBytesPerSec > 0 && now >= weightWarmupUntil;
    if (allowWeightLimit) {
      if (observedTotal >= capacityBytesPerSec * 0.97 && now - lastCapacityGrowAt > 5000) {
        capacityBytesPerSec = Math.ceil(capacityBytesPerSec * 1.2);
        lastCapacityGrowAt = now;
      }
    }
    await clearOrApplyDownloadLimits(torrents, activeDownloads, allowWeightLimit);

    const sum = (field) => torrents.reduce((total, torrent) => total + (Number(torrent[field]) || 0), 0);
    const totalState = {
      downloadSpeed: sum('rateDownload'),
      uploadSpeed: sum('rateUpload'),
      count: torrents.length,
      activeDownloadCount: activeDownloads.length,
      completedCount: torrents.filter(isComplete).length,
      seedingCount: torrents.filter((torrent) => [5, 6].includes(Number(torrent.status))).length,
    };
    const shares = activeDownloads.length >= 2 ? normalizedShares(activeDownloads.length) : [];
    const priorityByIndex = new Map(activeDownloads.map((torrent, index) => [torrent.id, index]));
          latestState = {
      ready: true,
      mode,
      settings,
      rules: { maxDownloads: MAX_DOWNLOADS, weights: DOWNLOAD_WEIGHTS, uploadLimitKbps: UPLOAD_LIMIT_KBPS },
      totals: totalState,
      torrents: torrents.map((torrent) => {
        const index = priorityByIndex.get(torrent.id);
        return {
          id: torrent.id,
          name: torrent.name,
          status: torrent.status,
          percent: torrent.percentDone,
          recheckProgress: torrent.recheckProgress || 0,
          size: torrent.totalSize,
          rateDown: torrent.rateDownload,
          rateUp: torrent.rateUpload,
          eta: torrent.eta,
          ratio: torrent.uploadRatio,
          addedDate: torrent.addedDate,
          error: torrent.error,
          errorString: torrent.errorString,
          downloadDir: torrent.downloadDir,
          complete: isComplete(torrent),
          active: activeDownloadIds.has(torrent.id),
          priority: index === undefined ? null : index + 1,
          share: index === undefined ? null : (shares.length ? shares[index] : 1),
        };
      }),
      updatedAt: now,
      error: lastTickError,
    };
    ready = true;
    lastTickError = null;
  } catch (error) {
    lastTickError = error.message;
    latestState = { ...latestState, error: lastTickError, updatedAt: Date.now() };
  } finally {
    tickInProgress = false;
  }
}

function sendJson(response, statusCode, payload) {
  const body = Buffer.from(JSON.stringify(payload));
  response.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': body.length,
    'Cache-Control': 'no-store',
  });
  response.end(body);
}

function readJson(request, limit = 30 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    request.on('data', (chunk) => {
      size += chunk.length;
      if (size > limit) {
        reject(new Error('Слишком большой запрос'));
        request.destroy();
        return;
      }
      chunks.push(chunk);
    });
    request.on('end', () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'));
      } catch {
        reject(new Error('Некорректный JSON'));
      }
    });
    request.on('error', reject);
  });
}

async function handleApi(request, response, pathname) {
  if (request.method === 'GET' && pathname === '/api/state') {
    sendJson(response, 200, latestState);
    return true;
  }
  if (request.method !== 'POST') return false;

  if (pathname === '/api/mode') {
    const body = await readJson(request);
    if (!['running', 'paused', 'stopped'].includes(body.mode)) {
      sendJson(response, 400, { ok: false, error: 'Неизвестный режим' });
      return true;
    }
    mode = body.mode;
    saveMode();
    latestState = { ...latestState, mode };
    // Apply quickly instead of waiting for the next polling tick.
    await tick();
    sendJson(response, 200, { ok: true, mode });
    return true;
  }

  if (pathname === '/api/add') {
    const body = await readJson(request);
    const magnet = typeof body.magnet === 'string' ? body.magnet.trim() : '';
    const metainfo = typeof body.metainfo === 'string' ? body.metainfo : '';
    if (!magnet && !metainfo) {
      sendJson(response, 400, { ok: false, error: 'Нужна magnet-ссылка или .torrent-файл' });
      return true;
    }
    // Hold the new torrent until local data has been hash-checked. This makes
    // an existing full or partial download reusable instead of restarting at 0%.
    const args = { paused: true, 'download-dir': settings.downloadDir };
    if (magnet) {
      if (!magnet.toLowerCase().startsWith('magnet:')) {
        sendJson(response, 400, { ok: false, error: 'Это не magnet-ссылка' });
        return true;
      }
      args.filename = magnet;
    } else {
      args.metainfo = metainfo;
    }
    if (settings.sequential) args.sequential_download = true;
    schedulerHold = true;
    try {
      const result = await rpc('torrent-add', args);
      if (result['torrent-duplicate']) {
        const duplicate = result['torrent-duplicate'];
        let verifyStarted = false;
        if (duplicate?.id !== undefined) {
          try {
            await rpc('torrent-start', { ids: [duplicate.id] });
            await rpc('torrent-verify', { ids: [duplicate.id] });
            verifyStarted = true;
          } catch (error) {
            lastTickError = `Проверка файлов не запустилась: ${error.message}`;
          }
        }
        schedulerHold = false;
        await tick();
        sendJson(response, 200, { ok: true, duplicate: true, name: duplicate.name, verifyStarted });
        return true;
      }
      const addedTorrent = result['torrent-added'];
      if (mode !== 'running') {
        mode = 'running';
        saveMode();
      }
      let verifyStarted = false;
      if (addedTorrent?.id !== undefined) {
        try {
          await rpc('torrent-start', { ids: [addedTorrent.id] });
          await rpc('torrent-verify', { ids: [addedTorrent.id] });
          verifyStarted = true;
        } catch (error) {
          lastTickError = `Проверка файлов не запустилась: ${error.message}`;
        }
      }
      schedulerHold = false;
      await tick();
      sendJson(response, 200, { ok: true, duplicate: false, name: addedTorrent?.name || null, verifyStarted });
    } catch (error) {
      schedulerHold = false;
      sendJson(response, 500, { ok: false, error: error.message });
    }
    return true;
  }

  if (pathname === '/api/delete') {
    const body = await readJson(request);
    const id = Number(body.id);
    if (!Number.isFinite(id)) {
      sendJson(response, 400, { ok: false, error: 'Неверный id торрента' });
      return true;
    }
    try {
      await rpc('torrent-remove', { ids: [id], 'delete-local-data': Boolean(body.deleteFiles) });
      await tick();
      sendJson(response, 200, { ok: true });
    } catch (error) {
      sendJson(response, 500, { ok: false, error: error.message });
    }
    return true;
  }

  if (pathname === '/api/verify') {
    const body = await readJson(request);
    const id = Number(body.id);
    if (!Number.isFinite(id)) {
      sendJson(response, 400, { ok: false, error: 'Неверный id торрента' });
      return true;
    }
    try {
      await rpc('torrent-start', { ids: [id] });
      await rpc('torrent-verify', { ids: [id] });
      await tick();
      sendJson(response, 200, { ok: true });
    } catch (error) {
      sendJson(response, 500, { ok: false, error: error.message });
    }
    return true;
  }

  if (pathname === '/api/settings') {
    const body = await readJson(request);
    try {
      const next = { ...settings };
      if (body.downloadDir !== undefined) next.downloadDir = normalizeDirectory(body.downloadDir, 'Папка загрузки');
      if (body.completedDir !== undefined) next.completedDir = normalizeDirectory(body.completedDir, 'Папка завершённых');
      if (body.autoMove !== undefined) next.autoMove = Boolean(body.autoMove);
      if (body.sequential !== undefined) next.sequential = Boolean(body.sequential);
      settings = next;
      saveSettings();
      await applySessionSettings();
      if (body.sequential !== undefined) {
        await rpc('torrent-set', { ids: 'all', sequential_download: settings.sequential }).catch(() => {});
      }
      latestState = { ...latestState, settings };
      await tick();
      sendJson(response, 200, { ok: true, settings });
    } catch (error) {
      sendJson(response, 400, { ok: false, error: error.message });
    }
    return true;
  }

  return false;
}

const CONTENT_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.png': 'image/png',
};

function serveStatic(response, pathname) {
  let relative = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
  try {
    relative = decodeURIComponent(relative);
  } catch {
    response.writeHead(400);
    response.end();
    return;
  }
  const filePath = path.resolve(PUBLIC_DIR, relative);
  if (filePath !== PUBLIC_DIR && !filePath.startsWith(PUBLIC_DIR + path.sep)) {
    response.writeHead(403);
    response.end();
    return;
  }
  let data;
  try {
    data = fs.readFileSync(filePath);
  } catch {
    response.writeHead(404);
    response.end('Not found');
    return;
  }
  const ext = path.extname(filePath).toLowerCase();
  response.writeHead(200, {
    'Content-Type': CONTENT_TYPES[ext] || 'application/octet-stream',
    'Content-Length': data.length,
    'Cache-Control': 'no-cache',
  });
  response.end(data);
}

const server = http.createServer(async (request, response) => {
  try {
    const url = new URL(request.url || '/', 'http://localhost');
    if (url.pathname.startsWith('/api/')) {
      const handled = await handleApi(request, response, url.pathname);
      if (!handled) sendJson(response, 404, { ok: false, error: 'Не найдено' });
      return;
    }
    if (request.method === 'GET' || request.method === 'HEAD') {
      serveStatic(response, url.pathname);
      return;
    }
    response.writeHead(405);
    response.end();
  } catch (error) {
    console.error('[fdtorrent] request error:', error);
    if (!response.headersSent) sendJson(response, 500, { ok: false, error: error.message });
    else response.end();
  }
});

async function waitForTransmission() {
  for (let attempt = 0; ; attempt += 1) {
    try {
      await rpc('session-get');
      console.log('[fdtorrent] transmission rpc ready');
      return;
    } catch (error) {
      if (attempt % 10 === 0) console.error('[fdtorrent] waiting for transmission:', error.message);
      await sleep(2000);
    }
  }
}

async function start() {
  server.listen(PORT, '0.0.0.0', () => {
    console.log(`[fdtorrent] listening on http://0.0.0.0:${PORT}`);
  });
  await waitForTransmission();
  await applySessionSettings();
  ready = true;
  for (;;) {
    await tick();
    await sleep(1000);
  }
}

start().catch((error) => {
  console.error('[fdtorrent] fatal:', error);
  process.exit(1);
});
