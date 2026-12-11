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
const HISTORY_TTL = 24 * 3600 * 1000; // 滑动窗口：探测历史只留 24h
const AGG_TTL = 30 * 24 * 3600 * 1000; // 小时聚合快照保留 30 天（支撑 7d/30d 视图）

// 支持的时间窗口（秒）。全部 ≤ 24h，均使用原始探测样本与消费日志
const WINDOWS = { '1h': 3600, '6h': 21600, '12h': 43200, '24h': 86400 };

// 厂商映射：渠道 type 优先，模型名前缀兜底（截图按厂商分区展示）
const VENDOR_BY_TYPE = {
  1: 'OpenAI', 3: 'OpenAI', 8: 'Custom',
  14: 'Anthropic', 15: 'Anthropic', 34: 'Anthropic',
  24: 'Google', 25: 'Google',
  33: 'DeepSeek', 41: 'xAI', 42: 'Moonshot',
  29: 'Qwen', 31: 'Zhipu', 23: 'Baidu',
  30: 'ByteDance', 36: 'Moonshot', 39: 'MiniMax',
};
const VENDOR_BY_MODEL = [
  [/^(gpt|o1|o3|o4|chatgpt|davinci|text-embedding|dall-e|whisper|codex)/i, 'OpenAI'],
  [/^claude/i, 'Anthropic'],
  [/^grok/i, 'xAI'],
  [/^(gemini|gemma|imagen)/i, 'Google'],
  [/^deepseek/i, 'DeepSeek'],
  [/^glm/i, 'Zhipu'],
  [/^(kimi|moonshot)/i, 'Moonshot'],
  [/^qwen/i, 'Qwen'],
  [/^doubao/i, 'ByteDance'],
  [/^(minimax|abab)/i, 'MiniMax'],
  [/^mimo/i, 'Xiaomi'],
  [/^sensenova/i, 'SenseNova'],
  [/^ernie/i, 'Baidu'],
  [/^hunyuan/i, 'Tencent'],
  [/^(spark|generalv)/i, 'iFlytek'],
  [/^llama/i, 'Meta'],
  [/^(mistral|mixtral)/i, 'Mistral'],
];
const VENDOR_ORDER = ['OpenAI', 'Anthropic', 'xAI', 'Google', 'DeepSeek', 'Zhipu', 'Moonshot', 'Qwen', 'ByteDance', 'MiniMax', 'Xiaomi', 'SenseNova', 'Baidu', 'Tencent', 'iFlytek', 'Meta', 'Mistral', 'Custom', '其它'];

function vendorOfType(type) {
  return VENDOR_BY_TYPE[type] || null;
}
function vendorOfModel(model) {
  for (const [re, v] of VENDOR_BY_MODEL) if (re.test(model)) return v;
  return null;
}
// 分组主要厂商：模型名前缀众数优先（glm/kimi/deepseek 等按模型归类），
// 没有可识别模型名时用渠道 type 兜底
function vendorOfGroup(channels, models) {
  const counts = new Map();
  for (const m of models) {
    const v = vendorOfModel(m);
    if (v) counts.set(v, (counts.get(v) || 0) + 1);
  }
  if (counts.size) {
    // 众数并列时按 VENDOR_ORDER 顺序取先者，保证稳定
    return [...counts.entries()]
      .sort((a, b) => b[1] - a[1] || VENDOR_ORDER.indexOf(a[0]) - VENDOR_ORDER.indexOf(b[0]))[0][0];
  }
  for (const c of channels) {
    const v = vendorOfType(c.type);
    if (v) return v;
  }
  return '其它';
}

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
    this.aggPath = path.join(dataDir, 'agg-history.json');
    this.history = {};
    this.agg = []; // 小时聚合 [{t(小时桶), groups:{name:{ok,total,ms}}} ]，保留 30 天
    this.channels = [];
    this.dbError = null;
    this.lastScan = 0;
    this.running = false;
    this.timer = null;
    this.inflight = new Set();
    this.loadHistory();
    this.loadAgg();
  }

  // ===== 小时聚合快照（支撑 7d/30d 视图）=====
  loadAgg() {
    try {
      this.agg = JSON.parse(fs.readFileSync(this.aggPath, 'utf8'));
      if (!Array.isArray(this.agg)) this.agg = [];
      this.pruneAgg();
    } catch {
      this.agg = [];
    }
  }

  saveAgg() {
    try {
      fs.mkdirSync(this.dataDir, { recursive: true });
      fs.writeFileSync(this.aggPath, JSON.stringify(this.agg));
    } catch {
      /* ignore */
    }
  }

  pruneAgg() {
    const cutoff = Date.now() - AGG_TTL;
    this.agg = this.agg.filter((a) => a.t >= cutoff);
  }

  // 把某个小时桶内（[t, t+3600s) ）的原始样本按分组聚合落盘。t 为小时桶起点毫秒。
  rollupHour(tBucket) {
    if (this.agg.some((a) => a.t === tBucket)) return false; // 已落盘
    const start = tBucket;
    const end = tBucket + 3600 * 1000;
    const perGroup = new Map();
    for (const c of this.channels) {
      const h = this.history[c.id];
      if (!h?.samples?.length) continue;
      const names = String(c.group || 'default').split(',').map((s) => s.trim()).filter(Boolean);
      for (const s of h.samples) {
        if (s.t < start || s.t >= end) continue;
        for (const g of names) {
          const e = perGroup.get(g) || { ok: 0, total: 0, ms: 0, msN: 0 };
          e.total += 1;
          if (s.ok) {
            e.ok += 1;
            if (s.ms > 0) {
              e.ms += s.ms;
              e.msN += 1;
            }
          }
          perGroup.set(g, e);
        }
      }
    }
    const groups = {};
    for (const [g, e] of perGroup) groups[g] = e;
    this.agg.push({ t: tBucket, groups });
    this.pruneAgg();
    this.saveAgg();
    return true;
  }

  // 定时调用：把「上一个完整小时桶」聚合落盘
  rollupPreviousHour() {
    const nowBucket = Math.floor(Date.now() / 3600000) * 3600000;
    return this.rollupHour(nowBucket - 3600000);
  }

  loadHistory() {
    try {
      this.history = JSON.parse(fs.readFileSync(this.historyPath, 'utf8'));
    } catch {
      this.history = {};
    }
  }

  // 滑动窗口清理：丢弃 24h 之前的探测样本（条数上限作为双保险）
  pruneHistory() {
    const cutoff = Date.now() - HISTORY_TTL;
    for (const id of Object.keys(this.history)) {
      const h = this.history[id];
      if (h?.samples?.length) {
        h.samples = h.samples.filter((s) => s.t >= cutoff);
        if (!h.samples.length) delete this.history[id];
      }
    }
  }

  saveHistory() {
    try {
      this.pruneHistory();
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
    // 每 10 分钟尝试把「上一个完整小时」聚合落盘（幂等，已落盘跳过）
    this.aggTimer = setInterval(() => this.rollupPreviousHour(), 10 * 60 * 1000);
    if (this.aggTimer.unref) this.aggTimer.unref();
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    if (this.aggTimer) clearInterval(this.aggTimer);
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

  // 每分组近 60 条消费日志的缓存命中率与首字延迟（按窗口过滤）。
  // 缓存率 = cache_tokens / prompt_tokens（token 加权，原始值不折扣）；
  // 首 TOKEN = other.frt（真实请求首字延迟 ms）的窗口内平均。
  // logs 表按 24h 滑动清理，窗口超出时返回 { outOfWindow: true }。
  readCacheStats(windowSec) {
    if (!this.dbPath) return {};
    if (windowSec > 86400) return { outOfWindow: true };
    let db;
    try {
      db = new DatabaseSync(this.dbPath, { readOnly: true });
      db.exec('PRAGMA busy_timeout = 3000');
      const cutoffSec = Math.floor((Date.now() - windowSec * 1000) / 1000);
      const rows = db
        .prepare(
          `SELECT "group" AS grp, prompt_tokens AS pt, other
           FROM logs WHERE type = 2 AND created_at >= ?
           ORDER BY id DESC LIMIT 5000`
        )
        .all(cutoffSec);
      const perGroup = new Map(); // grp -> [{pt, cache, frt}]
      for (const r of rows) {
        let cache = 0;
        let frt = null;
        try {
          const o = JSON.parse(r.other || '{}');
          const pub = o && typeof o === 'object' ? (o.public || o) : {};
          cache = Number(pub.cache_tokens) || 0;
          if (Number(pub.frt) > 0) frt = Number(pub.frt);
        } catch {
          /* ignore */
        }
        const g = String(r.grp || 'default');
        if (!perGroup.has(g)) perGroup.set(g, []);
        perGroup.get(g).push({ pt: Number(r.pt) || 0, cache, frt });
      }
      const stats = {};
      for (const [g, list] of perGroup) {
        const recent = list.slice(0, 60); // 已按 id 倒序，取最近 60 条
        let ptSum = 0;
        let cacheSum = 0;
        let frtSum = 0;
        let frtN = 0;
        for (const it of recent) {
          ptSum += it.pt;
          cacheSum += Math.min(it.cache, it.pt > 0 ? it.pt : it.cache);
          if (it.frt !== null) {
            frtSum += it.frt;
            frtN += 1;
          }
        }
        stats[g] = {
          cacheRate: ptSum > 0 ? Math.round((cacheSum / ptSum) * 1000) / 10 : null,
          samples: recent.length,
          firstTokenMs: frtN > 0 ? Math.round(frtSum / frtN) : null,
          ptSum,
          cacheSum,
        };
      }
      // 全局合计（右上角整体缓存率）
      let gPt = 0;
      let gCache = 0;
      for (const s of Object.values(stats)) {
        if (s.ptSum) {
          gPt += s.ptSum;
          gCache += s.cacheSum;
        }
      }
      stats.global = {
        cacheRate: gPt > 0 ? Math.round((gCache / gPt) * 1000) / 10 : null,
        samples: rows.length,
      };
      return stats;
    } catch {
      return {};
    } finally {
      try {
        db?.close();
      } catch {
        /* ignore */
      }
    }
  }

  // 真实请求可用率：成功请求(type=2) / (成功 + 上游失败 type=5)
  // 口径：按 request_id 去重（一次请求跨分组重试只算一次，成功优先归属成功分组；
  // 全部失败则归属最后一次尝试的分组）。4xx/客户端取消不计入分母。
  readRequestStats(windowSec) {
    if (!this.dbPath) return {};
    let db;
    try {
      db = new DatabaseSync(this.dbPath, { readOnly: true });
      db.exec('PRAGMA busy_timeout = 3000');
      const cutoff = Math.floor((Date.now() - windowSec * 1000) / 1000);
      const rows = db
        .prepare(
          `SELECT req, grp, type, other, content FROM (
             SELECT COALESCE(NULLIF(request_id, ''), 'row-' || id) AS req,
                    "group" AS grp,
                    type,
                    other,
                    content,
                    ROW_NUMBER() OVER (
                      PARTITION BY COALESCE(NULLIF(request_id, ''), 'row-' || id)
                      ORDER BY (type = 2) DESC, id DESC
                    ) AS rn
             FROM logs
             WHERE type IN (2, 5) AND created_at >= ?
           ) WHERE rn = 1`
        )
        .all(cutoff);
      const stats = {};
      for (const r of rows) {
        const g = String(r.grp || 'default');
        if (!stats[g]) stats[g] = { ok: 0, fail: 0, total: 0 };
        if (r.type === 2) {
          stats[g].ok += 1;
          stats[g].total += 1;
          continue;
        }
        // type=5：只统计上游侧失败；4xx/用户取消不算渠道的问题
        let code = 0;
        try {
          const o = JSON.parse(r.other || '{}');
          code = Number(o.status_code ?? o.statusCode ?? 0) || 0;
        } catch {
          code = 0;
        }
        const content = String(r.content || '');
        const clientGone = /context canceled|client disconnected|client closed|broken pipe/i.test(content);
        const upstreamFail = code === 0 || code === 429 || code >= 500;
        if (clientGone || !upstreamFail) continue;
        stats[g].fail += 1;
        stats[g].total += 1;
      }
      const out = {};
      let allOk = 0;
      let allTotal = 0;
      for (const [g, s] of Object.entries(stats)) {
        if (!s.total) continue;
        out[g] = {
          ok: s.ok,
          fail: s.fail,
          total: s.total,
          uptime: Math.round((s.ok / s.total) * 1000) / 10,
        };
        allOk += s.ok;
        allTotal += s.total;
      }
      out.global = {
        ok: allOk,
        total: allTotal,
        uptime: allTotal ? Math.round((allOk / allTotal) * 1000) / 10 : null,
      };
      return out;
    } catch {
      return {};
    } finally {
      try {
        db?.close();
      } catch {
        /* ignore */
      }
    }
  }

  // 分组状态快照：把渠道按 group 字段（逗号分隔）聚合，叠加倍率与探测统计。
  // windowKey: 90m/24h（原始样本）| 7d/30d（小时聚合；缓存率/首字降级为 null）
  groupSnapshot(windowKey = '24h') {
    const windowSec = WINDOWS[windowKey] || WINDOWS['24h'];
    const chans = this.snapshot().channels;
    const ratios = this.readGroupRatios() || {};
    const cacheStats = this.readCacheStats(windowSec);
    const reqStats = this.readRequestStats(windowSec);
    const cacheOutOfWindow = cacheStats.outOfWindow === true;
    const now = Date.now();
    const winStart = now - windowSec * 1000;
    const useAgg = windowSec > 86400;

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

    const MIN = 60 * 1000;
    const groups = [...map.values()].map(({ name, channels, models }) => {
      const enabled = channels.filter((c) => c.status === 1);
      const modelList = [...models].sort();
      const vendor = vendorOfGroup(channels, modelList);

      // ---- 探测统计：90m/24h 用原始样本；7d/30d 用小时聚合 ----
      let checks = 0;
      let okSum = 0;
      let msSum = 0;
      let msChecks = 0;
      let lastCheckAt = 0;
      // 近 19 次探测事件（60 秒粒度合并同轮多渠道；不管窗口，取最近的）
      const events = []; // { t, okN, total, ms }
      if (!useAgg) {
        for (const c of channels) {
          for (const s of c.samples) {
            if (s.t < winStart) continue;
            checks += 1;
            if (s.ok) okSum += 1;
            if (s.ok && typeof s.ms === 'number' && s.ms > 0) {
              msSum += s.ms;
              msChecks += 1;
            }
            if (s.t > lastCheckAt) lastCheckAt = s.t;
          }
        }
        // 事件合并：全样本按 60s 桶归并
        const evMap = new Map();
        for (const c of channels) {
          for (const s of c.samples) {
            const bt = Math.floor(s.t / MIN) * MIN;
            const e = evMap.get(bt) || { t: bt, okN: 0, total: 0, msSum: 0, msN: 0 };
            e.total += 1;
            if (s.ok) {
              e.okN += 1;
              if (s.ms > 0) {
                e.msSum += s.ms;
                e.msN += 1;
              }
            }
            evMap.set(bt, e);
          }
        }
        const sorted = [...evMap.values()].sort((a, b) => b.t - a.t).slice(0, 19);
        for (const e of sorted) {
          events.push({
            t: e.t,
            okN: e.okN,
            total: e.total,
            ms: e.msN ? Math.round(e.msSum / e.msN) : null,
          });
        }
        events.sort((a, b) => a.t - b.t);
      } else {
        // 聚合模式：窗口内小时桶累计
        for (const a of this.agg) {
          if (a.t < winStart) continue;
          const e = a.groups?.[name];
          if (!e) continue;
          checks += e.total;
          okSum += e.ok;
          if (e.msN) {
            msSum += e.ms;
            msChecks += e.msN;
          }
        }
        // 事件从聚合桶生成（每桶一个事件，倒序取 19）
        const aggEvents = this.agg
          .filter((a) => a.t >= winStart && a.groups?.[name])
          .sort((a, b) => b.t - a.t)
          .slice(0, 19)
          .map((a) => {
            const e = a.groups[name];
            return {
              t: a.t,
              okN: e.ok,
              total: e.total,
              ms: e.msN ? Math.round(e.ms / e.msN) : null,
            };
          });
        events.push(...aggEvents.reverse());
      }

      const probeUptime = checks ? Math.round((okSum / checks) * 1000) / 10 : null;
      // 展示口径：真实请求优先（成功/上游失败），无请求流量时回退到探测连通率
      const req = reqStats[name];
      const requestUptime = req && req.total ? req.uptime : null;
      const uptime = requestUptime !== null ? requestUptime : probeUptime;
      const uptimeSource = requestUptime !== null ? 'request' : probeUptime !== null ? 'probe' : null;
      // 状态徽章口径：可用率 ≥70% 健康（绿）/ ≥30% 需关注（黄）/ <30% 异常（红）
      let state = 'unknown';
      if (!channels.length) state = 'empty';
      else if (!enabled.length) state = 'disabled';
      else if (uptime === null) state = 'unknown';
      else if (uptime >= 70) state = 'ok';
      else if (uptime >= 30) state = 'warn';
      else state = 'down';

      const ratioRaw = ratios[name];
      const ratio = typeof ratioRaw === 'number' ? ratioRaw : Number.isFinite(Number(ratioRaw)) ? Number(ratioRaw) : null;
      const cs = cacheStats[name];

      return {
        name,
        vendor,
        ratio,
        state,
        channelTotal: channels.length,
        channelEnabled: enabled.length,
        channelHealthy: enabled.filter((c) => c.lastOk === true).length,
        modelCount: modelList.length,
        models: modelList,
        uptime,
        uptimeSource,
        probeUptime,
        requestUptime,
        requestSamples: req?.total ?? 0,
        requestOk: req?.ok ?? 0,
        requestFail: req?.fail ?? 0,
        avgMs: msChecks ? Math.round(msSum / msChecks) : null,
        firstTokenMs: cacheOutOfWindow ? null : cs?.firstTokenMs ?? null,
        cacheRate: cacheOutOfWindow ? null : cs?.cacheRate ?? null,
        cacheSamples: cs?.samples ?? 0,
        cacheOutOfWindow,
        checks,
        lastCheckAt: lastCheckAt || null,
        recent: events,
      };
    });
    groups.sort((a, b) => {
      const rank = { ok: 0, warn: 1, down: 2, unknown: 3, disabled: 4, empty: 5 };
      return (rank[a.state] ?? 9) - (rank[b.state] ?? 9) || a.name.localeCompare(b.name);
    });

    let gChecks = 0;
    let gOk = 0;
    let rTotal = 0;
    let rOk = 0;
    for (const g of groups) {
      if (g.probeUptime !== null && g.checks) {
        gChecks += g.checks;
        gOk += (g.probeUptime / 100) * g.checks;
      }
      if (g.requestUptime !== null && g.requestSamples) {
        rTotal += g.requestSamples;
        rOk += (g.requestUptime / 100) * g.requestSamples;
      }
    }
    const probeOverall = gChecks ? Math.round((gOk / gChecks) * 1000) / 10 : null;
    const requestOverall = rTotal ? Math.round((rOk / rTotal) * 1000) / 10 : null;
    return {
      updatedAt: now,
      windowKey,
      windowSec,
      dbPath: this.dbPath || null,
      dbError: this.dbError,
      intervalSec: this.config.intervalSec || 180,
      groups,
      overall: {
        total: groups.length,
        healthy: groups.filter((g) => g.state === 'ok').length,
        warn: groups.filter((g) => g.state === 'warn').length,
        down: groups.filter((g) => g.state === 'down').length,
        uptime: requestOverall !== null ? requestOverall : probeOverall,
        uptimeSource: requestOverall !== null ? 'request' : probeOverall !== null ? 'probe' : null,
        requestUptime: requestOverall,
        requestSamples: rTotal,
        probeUptime: probeOverall,
        cacheRate: cacheStats.global?.cacheRate ?? null,
        cacheSamples: cacheStats.global?.samples ?? 0,
        cacheOutOfWindow,
      },
    };
  }
}
