// 本地 API 聚合门户：渠道状态 + 19 针探测台
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Monitor, findNewApiDb } from './lib/monitor.mjs';
import { runProbes, runLoad, probeMeta, normalizeTarget } from './lib/engine.mjs';
import { ProbeScheduler } from './lib/scheduler.mjs';
import { Cleaner } from './lib/cleaner.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const PUBLIC = path.join(__dirname, 'public');
const DATA = path.join(__dirname, 'data');
const CONFIG_PATH = path.join(DATA, 'config.json');
const PORT = Number(process.env.PORT || 3001);
const HOST = process.env.HOST || '127.0.0.1';

fs.mkdirSync(DATA, { recursive: true });

const defaultConfig = { newApiDb: '', intervalSec: 180, newApiUrl: 'http://127.0.0.1:3000' };
function loadConfig() {
  try {
    return { ...defaultConfig, ...JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8')) };
  } catch {
    return { ...defaultConfig };
  }
}
function saveConfig(c) {
  fs.writeFileSync(CONFIG_PATH, JSON.stringify(c, null, 2));
}
let config = loadConfig();
if (!config.newApiDb) {
  const found = findNewApiDb(ROOT);
  if (found) {
    config.newApiDb = found;
    saveConfig(config);
  }
}

const monitor = new Monitor({ rootDir: ROOT, dataDir: DATA, config });
const scheduler = new ProbeScheduler({ dataDir: DATA, config });
// 24h 滑动清理：数据库消费日志 + 运行日志文件（由 /api/config 更新 dbPath）
const cleaner = new Cleaner({ dbPath: config.newApiDb || null, logDir: path.join(ROOT, 'logs') });

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
};

function sendJson(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'access-control-allow-origin': '*' });
  res.end(body);
}

function readBody(req, limit = 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) {
        reject(new Error('body too large'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      if (!raw) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(new Error('invalid json'));
      }
    });
    req.on('error', reject);
  });
}

function serveStatic(req, res, pathname) {
  let rel = decodeURIComponent(pathname);
  if (rel === '/' || rel === '') rel = '/index.html';
  const file = path.join(PUBLIC, rel);
  if (!file.startsWith(PUBLIC)) {
    res.writeHead(403);
    return res.end('forbidden');
  }
  fs.stat(file, (err, st) => {
    if (err || !st.isFile()) {
      res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
      return res.end('404 Not Found');
    }
    const ext = path.extname(file).toLowerCase();
    res.writeHead(200, { 'content-type': MIME[ext] || 'application/octet-stream', 'cache-control': ext === '.html' ? 'no-cache' : 'public, max-age=300' });
    fs.createReadStream(file).pipe(res);
  });
}

function streamSetup(res) {
  res.writeHead(200, {
    'content-type': 'application/x-ndjson; charset=utf-8',
    'cache-control': 'no-cache, no-transform',
    connection: 'keep-alive',
    'x-accel-buffering': 'no',
  });
  if (res.socket) res.socket.setNoDelay(true);
  return (evt) => {
    if (res.writableEnded) return;
    try {
      res.write(JSON.stringify(evt) + '\n');
    } catch {
      /* client gone */
    }
  };
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  const p = url.pathname;

  if (req.method === 'OPTIONS') {
    res.writeHead(204, { 'access-control-allow-origin': '*', 'access-control-allow-headers': 'content-type', 'access-control-allow-methods': 'GET,POST,OPTIONS' });
    return res.end();
  }

  try {
    if (p === '/api/ping') return sendJson(res, 200, { ok: true, ts: Date.now() });
    if (p === '/api/bank') return sendJson(res, 200, { ok: true, probes: probeMeta() });

    if (p === '/api/status' && req.method === 'GET') {
      return sendJson(res, 200, { ok: true, ...monitor.snapshot() });
    }

    if (p === '/api/groups' && req.method === 'GET') {
      const windowKey = url.searchParams.get('window') || '24h';
      const snap = monitor.groupSnapshot(windowKey);
      // 每分组附加当前生效的探测模型（卡片展示/选择用）
      snap.groups = snap.groups.map((g) => ({ ...g, probeModel: scheduler.effectiveModel(g.name) }));
      return sendJson(res, 200, { ok: true, ...snap, probeReports: scheduler.latestByGroup(), probeModel: scheduler.currentModel() });
    }

    // 分组状态卡片上的探测模型选择（管理员）：保存到 probeScheduler.groupModels
    if (p === '/api/group-model' && req.method === 'POST') {
      const body = await readBody(req);
      const group = String(body.group || '').trim();
      const model = String(body.model || '').trim();
      if (!group) return sendJson(res, 400, { ok: false, error: '缺少 group' });
      config = scheduler.setGroupModel(group, model);
      saveConfig(config);
      return sendJson(res, 200, { ok: true, group, model: scheduler.effectiveModel(group) });
    }

    if (p === '/api/probe-history' && req.method === 'GET') {
      return sendJson(res, 200, { ok: true, ...scheduler.snapshot() });
    }

    if (p.startsWith('/api/status/probe/') && req.method === 'POST') {
      const id = p.split('/').pop();
      const r = await monitor.probeNow(id);
      if (!r) return sendJson(res, 404, { ok: false, error: '渠道不存在' });
      return sendJson(res, 200, { ok: true, result: r, snapshot: monitor.snapshot() });
    }

    if (p === '/api/config' && req.method === 'GET') {
      return sendJson(res, 200, { ok: true, config });
    }
    if (p === '/api/config' && req.method === 'POST') {
      const body = await readBody(req);
      config = { ...config, ...body };
      saveConfig(config);
      monitor.config = config;
      monitor.scan();
      // 定时探测配置可能已变更：重载历史并按新间隔重启调度
      scheduler.config = config;
      scheduler.restart();
      cleaner.dbPath = config.newApiDb || null;
      return sendJson(res, 200, { ok: true, config, snapshot: monitor.snapshot() });
    }

    if (p === '/api/probe/run' && req.method === 'POST') {
      const body = await readBody(req);
      const { baseUrl, apiKey, model, mode } = body;
      if (!baseUrl || !apiKey || !model) return sendJson(res, 400, { ok: false, error: '缺少 baseUrl / apiKey / model' });
      try {
        normalizeTarget(baseUrl);
      } catch (e) {
        return sendJson(res, 400, { ok: false, error: e.message });
      }
      const ac = new AbortController();
      req.on('close', () => ac.abort());
      const send = streamSetup(res);
      try {
        await runProbes({ baseUrl, apiKey, model, mode: mode || 'full', onEvent: send, signal: ac.signal });
      } catch (e) {
        send({ type: 'error', message: String(e?.message || e) });
      }
      res.end();
      return;
    }

    if (p === '/api/probe/load' && req.method === 'POST') {
      const body = await readBody(req);
      const { baseUrl, apiKey, model, levels, maxTokens, rounds } = body;
      if (!baseUrl || !apiKey || !model) return sendJson(res, 400, { ok: false, error: '缺少 baseUrl / apiKey / model' });
      const ac = new AbortController();
      req.on('close', () => ac.abort());
      const send = streamSetup(res);
      try {
        await runLoad({
          baseUrl,
          apiKey,
          model,
          levels: Array.isArray(levels) && levels.length ? levels : [1, 2, 4, 8],
          maxTokens: maxTokens || 200,
          rounds: rounds || 1,
          onEvent: send,
          signal: ac.signal,
        });
      } catch (e) {
        send({ type: 'error', message: String(e?.message || e) });
      }
      res.end();
      return;
    }

    if (p === '/api/models' && req.method === 'POST') {
      const body = await readBody(req);
      const { baseUrl, apiKey } = body;
      if (!baseUrl || !apiKey) return sendJson(res, 400, { ok: false, error: '缺少 baseUrl / apiKey' });
      const norm = normalizeTarget(baseUrl);
      try {
        const r = await fetch(norm.modelsUrl, { headers: { authorization: `Bearer ${apiKey}`, accept: 'application/json' }, signal: AbortSignal.timeout(20000) });
        const text = await r.text();
        let json = null;
        try {
          json = JSON.parse(text);
        } catch {
          /* ignore */
        }
        const models = (json?.data || json?.models || []).map((m) => (typeof m === 'string' ? m : m.id || m.name)).filter(Boolean);
        return sendJson(res, 200, { ok: r.ok, status: r.status, models, error: r.ok ? null : text.slice(0, 200) });
      } catch (e) {
        return sendJson(res, 200, { ok: false, models: [], error: String(e?.message || e) });
      }
    }

    if (p.startsWith('/api/')) return sendJson(res, 404, { ok: false, error: 'not found' });

    return serveStatic(req, res, p);
  } catch (e) {
    if (!res.headersSent) return sendJson(res, 500, { ok: false, error: String(e?.message || e) });
    try {
      res.end();
    } catch {
      /* ignore */
    }
  }
});

monitor.start();
scheduler.start();
cleaner.start();
server.listen(PORT, HOST, () => {
  console.log(`[portal] 聚合门户已启动 http://${HOST === '0.0.0.0' ? '127.0.0.1' : HOST}:${PORT}`);
  console.log(`[portal] New API 数据库：${config.newApiDb || '未找到（可在页面内配置）'}`);
});

process.on('SIGINT', () => {
  monitor.stop();
  process.exit(0);
});
