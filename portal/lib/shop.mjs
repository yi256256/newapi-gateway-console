// 渠道广场 + 密钥生成器（删减版前台的数据层）
// - channels(): 复用分组状态快照，输出面向访客的「渠道广场」结构
// - createKey(): 站长自用，直接写入 New API tokens 表创建密钥
// - listKeys(): 最近创建的密钥列表（本地自用，含明文 key）
import crypto from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';

const QUOTA_PER_UNIT = 500000; // New API 默认 1 美元 = 500000 quota
const KEY_CHARS = '0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ';

function randomKey(len = 48) {
  const bytes = crypto.randomBytes(len);
  let out = '';
  for (let i = 0; i < len; i++) out += KEY_CHARS[bytes[i] % KEY_CHARS.length];
  return out;
}

// 全局首字中位数（只统计有数据的组）
function medianFirstToken(groups) {
  const arr = groups.map((g) => g.firstTokenMs).filter((v) => typeof v === 'number' && v > 0).sort((a, b) => a - b);
  if (!arr.length) return null;
  return arr[Math.floor(arr.length / 2)];
}

export class Shop {
  constructor({ monitor, config }) {
    this.monitor = monitor;
    this.config = config;
  }

  // 渠道广场数据：分组卡片（厂商/倍率/模型/可用性/延迟/价格）
  channels(windowKey = '24h') {
    const snap = this.monitor.groupSnapshot(windowKey);
    // 读取 ModelRatio / CompletionRatio，算出每个模型的实际单价（$/1M tokens）
    const ratios = this.readRatioOptions();
    const groups = snap.groups
      .filter((g) => g.modelCount > 0 || g.channelTotal > 0)
      .map((g) => {
        const gr = g.ratio ?? 1;
        const pricing = g.models.slice(0, 200).map((m) => {
          const raw = ratios.modelRatio[m];
          const isDefault = raw === undefined; // New API 未配置倍率时按 1 计费
          const mr = isDefault ? 1 : Number(raw);
          const inputPerM = Math.round(mr * gr * 2 * 1000) / 1000; // 1 ratio = $2/1M
          const cr = Number(ratios.completionRatio[m] ?? ratios.completionRatio['*'] ?? 1) || 1;
          return {
            model: m,
            inputPerM,
            outputPerM: Math.round(inputPerM * cr * 1000) / 1000,
            isDefault,
          };
        });
        // 代表价：取第一个有实际价格（>0）的模型；全为 0/免费则取第一个
        const rep = pricing.find((p) => p.inputPerM > 0) || pricing[0] || null;
        return {
          name: g.name,
          vendor: g.vendor,
          ratio: g.ratio,
          state: g.state,
          uptime: g.uptime,
          uptimeSource: g.uptimeSource || null,
          probeUptime: g.probeUptime ?? null,
          requestUptime: g.requestUptime ?? null,
          requestSamples: g.requestSamples ?? 0,
          requestFail: g.requestFail ?? 0,
          avgMs: g.avgMs,
          firstTokenMs: g.firstTokenMs,
          cacheRate: g.cacheRate,
          cacheSamples: g.cacheSamples,
          modelCount: g.modelCount,
          models: g.models,
          pricing,
          priceRep: rep,
          channelTotal: g.channelTotal,
          channelEnabled: g.channelEnabled,
          checks: g.checks,
          recent: (g.recent || []).slice(-20),
          lastCheckAt: g.lastCheckAt,
          probeModel: g.probeModel || null,
        };
      });
    const vendors = [...new Set(groups.map((g) => g.vendor))];
    const models = new Set();
    for (const g of groups) for (const m of g.models) models.add(m);
    const probed = groups.filter((g) => g.checks > 0).length;
    return {
      updatedAt: snap.updatedAt,
      intervalSec: snap.intervalSec,
      groups,
      stats: {
        vendors: vendors.length,
        groups: groups.length,
        models: models.size,
        uptime: snap.overall.uptime,
        uptimeSource: snap.overall.uptimeSource || null,
        requestSamples: snap.overall.requestSamples ?? 0,
        probeUptime: snap.overall.probeUptime ?? null,
        healthy: groups.filter((g) => g.uptime != null && g.uptime >= 70).length,
        warn: groups.filter((g) => g.uptime != null && g.uptime < 70 && g.uptime >= 30).length,
        down: groups.filter((g) => g.uptime != null && g.uptime < 30).length,
        none: groups.filter((g) => g.uptime == null).length,
        probes: groups.reduce((s, g) => s + (g.checks || 0), 0),
        probedGroups: probed,
        cacheRate: snap.overall.cacheRate ?? null,
        cacheOutOfWindow: !!snap.overall.cacheOutOfWindow,
        firstTokenMs: medianFirstToken(groups),
      },
    };
  }

  // 读取 ModelRatio / CompletionRatio（New API options 表）
  readRatioOptions() {
    const out = { modelRatio: {}, completionRatio: {} };
    if (!this.monitor.dbPath) return out;
    let db;
    try {
      db = new DatabaseSync(this.monitor.dbPath, { readOnly: true });
      const get = (key) => {
        const row = db.prepare('SELECT value FROM options WHERE key = ?').get(key);
        if (!row?.value) return null;
        try {
          return JSON.parse(row.value);
        } catch {
          return null;
        }
      };
      out.modelRatio = get('ModelRatio') || {};
      out.completionRatio = get('CompletionRatio') || {};
    } catch {
      /* ignore */
    } finally {
      try {
        db?.close();
      } catch {
        /* ignore */
      }
    }
    return out;
  }

  // 管理口令（首次调用生成并写入 config，由 launch/server 打印）
  adminKey() {
    if (!this.config.shopAdminKey) {
      this.config.shopAdminKey = crypto.randomBytes(6).toString('hex'); // 12 位
      if (typeof this.config.__save === 'function') this.config.__save();
    }
    return this.config.shopAdminKey;
  }

  verify(provided) {
    const expected = this.adminKey();
    if (!provided || typeof provided !== 'string') return false;
    const a = Buffer.from(provided);
    const b = Buffer.from(expected);
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  }

  openDb() {
    if (!this.monitor.dbPath) throw new Error('未配置 New API 数据库路径');
    const db = new DatabaseSync(this.monitor.dbPath);
    db.exec('PRAGMA busy_timeout = 5000');
    return db;
  }

  // 创建密钥：直接写 tokens 表（字段与 New API 生成的令牌一致）
  // groups: 分组数组——1 个=单分组；多个=智能分组（group=auto + auto_groups + 排序策略）
  // 支持：模型白名单、IP 白名单、批量创建（count 1-10）、策略 ratio/price/cache
  createKey({
    name,
    group,
    groups,
    strategy = 'ratio',
    dollars,
    expiresDays,
    modelLimits = [],
    allowIps = '',
    unlimited = true,
    count = 1,
  }) {
    const userId = Number(this.config.shopUserId) || 1;
    // 兼容单个 group 字符串与 groups 数组
    const picked = (Array.isArray(groups) && groups.length ? groups : group ? [group] : [])
      .map((g) => String(g).trim())
      .filter(Boolean);
    if (!picked.length) throw new Error('请选择分组');
    const isAuto = picked.length > 1;
    const groupColumn = isAuto ? 'auto' : picked[0];
    const autoGroupsJson = isAuto ? JSON.stringify(picked) : null;
    const strat = ['ratio', 'price', 'cache'].includes(strategy) ? strategy : 'ratio';

    const n = Math.min(10, Math.max(1, Number(count) || 1));
    const now = Math.floor(Date.now() / 1000);
    const expiredTime = Number(expiresDays) > 0 ? now + Math.round(Number(expiresDays) * 86400) : -1;
    const remainQuota = unlimited ? 0 : Math.max(0, Math.round((Number(dollars) || 0) * QUOTA_PER_UNIT));
    const limits = (modelLimits || []).map((m) => String(m).trim()).filter(Boolean);
    const ips = String(allowIps || '').trim();
    const baseName = String(name || '').trim() || `market-${new Date().toISOString().slice(0, 10)}`;

    const db = this.openDb();
    const created = [];
    try {
      const stmt = db.prepare(
        `INSERT INTO tokens
          (user_id, key, status, name, created_time, accessed_time, expired_time, remain_quota,
           unlimited_quota, model_limits_enabled, model_limits, allow_ips, used_quota, "group",
           cross_group_retry, auto_groups, auto_fallback, auto_group_strategy, allow_user_quota_query)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`
      );
      for (let i = 0; i < n; i++) {
        const key = randomKey(48);
        const tokenName = n > 1 ? `${baseName}-${i + 1}` : baseName;
        const info = stmt.run(
          userId,
          key,
          1,
          tokenName,
          now,
          now,
          expiredTime,
          remainQuota,
          unlimited ? 1 : 0,
          limits.length ? 1 : 0,
          limits.join(','),
          ips,
          0,
          groupColumn,
          isAuto ? 1 : 0, // 跨分组重试：智能分组下默认开启
          autoGroupsJson,
          1,
          strat,
          0
        );
        created.push({
          id: Number(info.lastInsertRowid),
          key: `sk-${key}`,
          name: tokenName,
          group: groupColumn,
          groups: picked,
          strategy: strat,
          unlimited,
          remain_quota: remainQuota,
          expired_time: expiredTime,
          model_limits: limits,
          allow_ips: ips,
        });
      }
      return created;
    } finally {
      try {
        db.close();
      } catch {
        /* ignore */
      }
    }
  }

  // 启用/禁用密钥
  setKeyStatus(id, status) {
    const db = this.openDb();
    try {
      const r = db.prepare('UPDATE tokens SET status = ? WHERE id = ? AND user_id = ?')
        .run(status ? 1 : 2, Number(id), Number(this.config.shopUserId) || 1);
      return Number(r.changes) > 0;
    } finally {
      try {
        db.close();
      } catch {
        /* ignore */
      }
    }
  }

  // 删除密钥（软删除，与 New API 一致）
  deleteKey(id) {
    const db = this.openDb();
    try {
      const now = new Date().toISOString().replace('T', ' ').replace('Z', '');
      const r = db.prepare('UPDATE tokens SET deleted_at = ? WHERE id = ? AND deleted_at IS NULL AND user_id = ?')
        .run(now, Number(id), Number(this.config.shopUserId) || 1);
      return Number(r.changes) > 0;
    } finally {
      try {
        db.close();
      } catch {
        /* ignore */
      }
    }
  }

  // 最近创建的密钥（本地自用，含明文 key）
  listKeys(limit = 30) {
    const db = this.openDb();
    try {
      const userId = Number(this.config.shopUserId) || 1;
      const rows = db
        .prepare(
          `SELECT id, key, name, status, created_time, accessed_time, expired_time, remain_quota,
                  unlimited_quota, used_quota, "group" AS grp, model_limits, allow_ips
           FROM tokens WHERE user_id = ? AND deleted_at IS NULL
           ORDER BY id DESC LIMIT ?`
        )
        .all(userId, Math.min(200, Math.max(1, limit)));
      return rows.map((r) => ({
        id: r.id,
        key: `sk-${r.key}`,
        name: r.name,
        status: r.status,
        createdTime: r.created_time,
        accessedTime: r.accessed_time,
        expiredTime: r.expired_time,
        remainQuota: r.remain_quota,
        unlimited: !!r.unlimited_quota,
        usedQuota: r.used_quota,
        group: r.grp,
        modelLimits: r.model_limits || '',
        allowIps: r.allow_ips || '',
      }));
    } finally {
      try {
        db.close();
      } catch {
        /* ignore */
      }
    }
  }
}
