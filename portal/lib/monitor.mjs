// 渠道可用性监控：读取 New API 的 SQLite 渠道表 + 定时真实探测
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const DEFAULT_BASE = {
  1: 'https://api.openai.com',
  3: 'https://api.anthropic.com',
  14: 'https://api.anthropic.com',
  24: 'https://generativelanguage.googleapis.com',
  33: 'https://api.deepseek.com',
  42: 'https://api.moonshot.cn',
};

const HISTORY_KEEP = 576; // 约 24h @ 2.5min

export function findNewApiDb(rootDir) {
  const candidates = [];
  const push = (p) => {
    if (p && !candidates.includes(p)) candidates.push(p);
  };
  push(path.join(rootDir, 'data', 'one-api.db'));
  push(path.join(rootDir, 'data', 'new-api.db'));
  push(path.join(rootDir, 'one-api.db'));
  push(path.join(rootDir, 'new-api.db'));
  // 兜底：扫一级目录
  try {
    for (const d of fs.readdirSync(rootDir, { withFileTypes: true })) {
      if (!d.isDirectory()) continue;
      if (['node_modules', 'portal', '.git', '_dl'].includes(d.name)) continue;
      for (const f of ['one-api.db', 'new-api.db']) push(path.join(rootDir, d.name, f));
    }
  } catch {
    /* ignore */
  }
  for (const c of candidates) {
    try {
      if (fs.statSync(c).isFile()) return c;
    } catch {
      /* ignore */
    }
  }
  return null;
}

export function readChannels(dbPath) {
  if (!dbPath) return [];
  let db;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    db.exec('PRAGMA busy_timeout = 3000');
    const cols = db.prepare('PRAGMA table_info(channels)').all().map((c) => c.name);
    if (!cols.length) return [];
    const want = ['id', 'name', 'type', 'status', 'base_url', 'models', 'group', 'priority', 'weight', 'test_time', 'response_time', 'key', 'auto_ban', 'tag', 'used_quota', 'balance'];
    const sel = want.filter((c) => cols.includes(c));
    const rows = db.prepare(`SELECT ${sel.map((c) => `"${c}"`).join(',')} FROM channels ORDER BY priority DESC, id ASC`).all();
    return rows.map((r) => ({
      id: r.id,
      name: r.name || `渠道 #${r.id}`,
      type: r.type,
      status: r.status,
      baseUrl: r.base_url || '',
      models: (r.models || '').split(',').map((s) => s.trim()).filter(Boolean),
      group: r.group || 'default',
      priority: r.priority ?? 0,
      weight: r.weight ?? 0,
      testTime: r.test_time || 0,
      responseTime: r.response_time || 0,
      tag: r.tag || '',
      balance: typeof r.balance === 'number' ? r.balance : null,
      usedQuota: r.used_quota ?? 0,
      _key: r.key || '',
    }));
  } catch (e) {
    return { error: String(e?.message || e) };
  } finally {
    try {
      db?.close();
    } catch {
      /* ignore */
    }
  }
}

function firstKey(raw) {
  return String(raw || '').split(/\r?\n/).map((s) => s.trim()).filter(Boolean)[0] || '';
}

function joinV1(base) {
  let s = String(base || '').trim().replace(/\/+$/, '');
  if (!s) return '';
  if (!/^https?:\/\//i.test(s)) s = 'https://' + s;
  if (/\/v\d+$/i.test(s)) return s;
  return s + '/v1';
}

async function probeOnce(ch, timeoutMs = 15000) {
  const key = firstKey(ch._key);
  let base = ch.baseUrl || DEFAULT_BASE[ch.type] || '';
  if (!base) return { ok: false, ms: 0, code: 0, note: '无 base_url，无法直连探测' };
  if (ch.type === 3 || ch.type === 14) return { ok: false, ms: 0, code: 0, note: 'Anthropic 原生协议，需在 New API 内自检' };
  const url = joinV1(base) + '/models';
  const t0 = performance.now();
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(new Error('timeout')), timeoutMs);
  try {
    const res = await fetch(url, {
      headers: { authorization: `Bearer ${key}`, accept: 'application/json' },
      signal: ac.signal,
    });
    const ms = Math.round(performance.now() - t0);
    const text = await res.text();
    const ok = res.status >= 200 && res.status < 300;
    return { ok, ms, code: res.status, note: ok ? '' : String(text).slice(0, 120) };
  } catch (e) {
    return { ok: false, ms: Math.round(performance.now() - t0), code: 0, note: e?.name === 'Error' && /timeout/.test(e.message) ? '超时' : String(e?.message || e).slice(0, 120) };
  } finally {
    clearTimeout(timer);
  }
}

export class Monitor {
  constructor({ rootDir, dataDir, config }) {
    this.rootDir = rootDir;
    this.dataDir = dataDir;
    this.config = config;
    this.historyPath = path.join(dataDir, 'status-history.json');
    this.history = {};
    this.channels = [];
    this.dbError = null;
    this.lastScan = 0;
    this.running = false;
    this.timer = null;
    this.inflight = new Set();
    this.loadHistory();
  }

  loadHistory() {
    try {
      this.history = JSON.parse(fs.readFileSync(this.historyPath, 'utf8'));
    } catch {
      this.history = {};
    }
  }

  saveHistory() {
    try {
      fs.mkdirSync(this.dataDir, { recursive: true });
      fs.writeFileSync(this.historyPath, JSON.stringify(this.history));
    } catch {
      /* ignore */
    }
  }

  scan() {
    let dbPath = this.config.newApiDb || findNewApiDb(this.rootDir);
    // 配置里的路径已失效时自动回落探测
    if (dbPath) {
      try {
        if (!fs.statSync(dbPath).isFile()) dbPath = findNewApiDb(this.rootDir);
      } catch {
        dbPath = findNewApiDb(this.rootDir);
      }
    }
    this.dbPath = dbPath;
    if (dbPath && !this.config.newApiDb) this.config.newApiDb = dbPath;
    const rows = readChannels(dbPath);
    if (rows && rows.error) {
      this.dbError = rows.error;
      this.channels = [];
    } else {
      this.dbError = null;
      this.channels = rows;
    }
    this.lastScan = Date.now();
    return this.channels;
  }

  start() {
    this.scan();
    this.tick();
    this.timer = setInterval(() => this.tick(), 15000);
    if (this.timer.unref) this.timer.unref();
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
  }

  async tick() {
    if (this.running) return;
    this.running = true;
    try {
      if (!this.dbPath || Date.now() - this.lastScan > 60000) this.scan();
      const now = Date.now();
      const interval = (this.config.intervalSec || 180) * 1000;
      const due = this.channels.filter((c) => {
        const h = this.history[c.id];
        const last = h?.samples?.length ? h.samples[h.samples.length - 1].t : 0;
        return c.status === 1 && !this.inflight.has(c.id) && now - last >= interval;
      });
      // 限并发 4
      const queue = [...due];
      const workers = Array.from({ length: Math.min(4, queue.length) }, async () => {
        while (queue.length) {
          const ch = queue.shift();
          if (!ch || this.inflight.has(ch.id)) continue;
          this.inflight.add(ch.id);
          try {
            const r = await probeOnce(ch);
            this.record(ch.id, r);
          } finally {
            this.inflight.delete(ch.id);
          }
        }
      });
      await Promise.all(workers);
      if (due.length) this.saveHistory();
    } finally {
      this.running = false;
    }
  }

  record(id, r) {
    const h = this.history[id] || { samples: [] };
    h.samples.push({ t: Date.now(), ok: r.ok, ms: r.ms, code: r.code, note: r.note || '' });
    if (h.samples.length > HISTORY_KEEP) h.samples = h.samples.slice(-HISTORY_KEEP);
    this.history[id] = h;
  }

  async probeNow(id) {
    const ch = this.channels.find((c) => String(c.id) === String(id));
    if (!ch) return null;
    if (this.inflight.has(ch.id)) return { busy: true };
    // 手动单测冷却：5 秒内重复点击直接返回上次结果，避免被刷
    const samples = this.history[ch.id]?.samples;
    const last = samples?.length ? samples[samples.length - 1] : null;
    if (last && Date.now() - last.t < 5000) {
      return { ok: last.ok, ms: last.ms, code: last.code, note: last.note, cached: true };
    }
    this.inflight.add(ch.id);
    try {
      const r = await probeOnce(ch);
      this.record(ch.id, r);
      this.saveHistory();
      return r;
    } finally {
      this.inflight.delete(ch.id);
    }
  }

  snapshot() {
    const now = Date.now();
    const dayAgo = now - 24 * 3600 * 1000;
    const list = this.channels.map((c) => {
      const h = this.history[c.id] || { samples: [] };
      const recent = h.samples.filter((s) => s.t >= dayAgo);
      const okCount = recent.filter((s) => s.ok).length;
      const last = h.samples[h.samples.length - 1] || null;
      const latencies = recent.filter((s) => s.ok).map((s) => s.ms);
      const avg = latencies.length ? Math.round(latencies.reduce((a, b) => a + b, 0) / latencies.length) : null;
      return {
        id: c.id,
        name: c.name,
        type: c.type,
        status: c.status,
        statusLabel: c.status === 1 ? '启用' : c.status === 2 ? '手动禁用' : c.status === 3 ? '自动禁用' : `状态 ${c.status}`,
        baseUrl: c.baseUrl ? c.baseUrl.replace(/(sk-)[A-Za-z0-9_-]{4,}/g, '$1***') : '',
        models: c.models,
        modelCount: c.models.length,
        group: c.group,
        priority: c.priority,
        tag: c.tag,
        testTime: c.testTime,
        responseTime: c.responseTime,
        balance: c.balance,
        samples: h.samples.slice(-96).map((s) => ({ t: s.t, ok: s.ok, ms: s.ms })),
        lastCheckAt: last?.t || null,
        lastOk: last ? last.ok : null,
        lastMs: last?.ms ?? null,
        lastNote: last?.note || '',
        uptime24h: recent.length ? Math.round((okCount / recent.length) * 1000) / 10 : null,
        avgMs24h: avg,
        checks24h: recent.length,
      };
    });
    const totalChecks = list.reduce((s, c) => s + (c.checks24h || 0), 0);
    const totalOk = list.reduce((s, c) => s + (c.uptime24h !== null ? (c.uptime24h / 100) * c.checks24h : 0), 0);
    return {
      updatedAt: now,
      dbPath: this.dbPath || null,
      dbError: this.dbError,
      intervalSec: this.config.intervalSec || 180,
      channels: list,
      overall: {
        total: list.length,
        enabled: list.filter((c) => c.status === 1).length,
        healthy: list.filter((c) => c.status === 1 && c.lastOk === true).length,
        uptime24h: totalChecks ? Math.round((totalOk / totalChecks) * 1000) / 10 : null,
      },
    };
  }

  // 读取 options 表里的 GroupRatio（分组倍率），失败返回 null
  readGroupRatios() {
    if (!this.dbPath) return null;
    let db;
    try {
      db = new DatabaseSync(this.dbPath, { readOnly: true });
      const row = db.prepare("SELECT value FROM options WHERE key = 'GroupRatio'").get();
      if (!row || !row.value) return null;
      const parsed = JSON.parse(row.value);
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
    } catch {
      return null;
    } finally {
      try {
        db?.close();
      } catch {
        /* ignore */
      }
    }
  }

  // 分组状态快照：把渠道按 group 字段（逗号分隔）聚合，叠加倍率与探测统计
  groupSnapshot() {
    const chans = this.snapshot().channels;
    const ratios = this.readGroupRatios() || {};
    const now = Date.now();
    const hourAgo = now - 3600 * 1000;
    const dayAgo = now - 24 * 3600 * 1000;

    const map = new Map();
    const ensure = (g) => {
      if (!map.has(g)) map.set(g, { name: g, channels: [], models: new Set() });
      return map.get(g);
    };
    for (const ch of chans) {
      const names = String(ch.group || 'default')
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
      for (const g of names) {
        const entry = ensure(g);
        entry.channels.push(ch);
        for (const m of ch.models) entry.models.add(m);
      }
    }
    // GroupRatio 里定义了但没有任何渠道挂载的分组也展示
    for (const g of Object.keys(ratios)) ensure(g);

    const TEN_MIN = 10 * 60 * 1000;
    const groups = [...map.values()].map(({ name, channels, models }) => {
      const enabled = channels.filter((c) => c.status === 1);
      const healthy = enabled.filter((c) => c.lastOk === true);
      const modelList = [...models].sort();

      let checks = 0;
      let okSum = 0;
      let msSum = 0;
      let msChecks = 0;
      let checks1h = 0;
      let ok1h = 0;
      let lastCheckAt = 0;
      const buckets = new Map(); // 10min → { t, ok, total }
      for (const c of channels) {
        for (const s of c.samples) {
          if (s.t < dayAgo) continue;
          checks += 1;
          if (s.ok) okSum += 1;
          if (s.ok && typeof s.ms === 'number' && s.ms > 0) {
            msSum += s.ms;
            msChecks += 1;
          }
          if (s.t >= hourAgo) {
            checks1h += 1;
            if (s.ok) ok1h += 1;
          }
          if (s.t > lastCheckAt) lastCheckAt = s.t;
          const bt = Math.floor(s.t / TEN_MIN) * TEN_MIN;
          const b = buckets.get(bt) || { t: bt, ok: 0, total: 0 };
          b.total += 1;
          if (s.ok) b.ok += 1;
          buckets.set(bt, b);
        }
      }

      let state = 'unknown';
      if (!channels.length) state = 'empty';
      else if (!enabled.length) state = 'disabled';
      else if (healthy.length > 0) state = 'ok';
      else if (enabled.some((c) => c.lastOk === false)) state = 'down';

      const ratioRaw = ratios[name];
      const ratio = typeof ratioRaw === 'number' ? ratioRaw : Number.isFinite(Number(ratioRaw)) ? Number(ratioRaw) : null;

      return {
        name,
        ratio,
        state,
        channelTotal: channels.length,
        channelEnabled: enabled.length,
        channelHealthy: healthy.length,
        modelCount: modelList.length,
        models: modelList,
        uptime24h: checks ? Math.round((okSum / checks) * 1000) / 10 : null,
        avgMs24h: msChecks ? Math.round(msSum / msChecks) : null,
        success1h: checks1h ? Math.round((ok1h / checks1h) * 1000) / 10 : null,
        checks24h: checks,
        lastCheckAt: lastCheckAt || null,
        trend: [...buckets.values()].sort((a, b) => a.t - b.t),
      };
    });
    groups.sort((a, b) => {
      const rank = { ok: 0, unknown: 1, down: 2, disabled: 3, empty: 4 };
      return (rank[a.state] ?? 9) - (rank[b.state] ?? 9) || a.name.localeCompare(b.name);
    });

    let gChecks = 0;
    let gOk = 0;
    for (const g of groups) {
      if (g.uptime24h !== null && g.checks24h) {
        gChecks += g.checks24h;
        gOk += (g.uptime24h / 100) * g.checks24h;
      }
    }
    return {
      updatedAt: now,
      dbPath: this.dbPath || null,
      dbError: this.dbError,
      intervalSec: this.config.intervalSec || 180,
      groups,
      overall: {
        total: groups.length,
        ok: groups.filter((g) => g.state === 'ok').length,
        down: groups.filter((g) => g.state === 'down').length,
        disabled: groups.filter((g) => g.state === 'disabled' || g.state === 'empty').length,
        uptime24h: gChecks ? Math.round((gOk / gChecks) * 1000) / 10 : null,
      },
    };
  }
}
