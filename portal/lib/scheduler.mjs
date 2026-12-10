// 定时 19 针探测调度器：
// 管理员在门户配置 probeScheduler.groups（分组 → 探测目标映射），
// 每 intervalMin 分钟对所有配置分组各跑一轮 19 针，结果留存 24 小时。
import fs from 'node:fs';
import path from 'node:path';
import { runProbes } from './engine.mjs';

const KEEP_MS = 24 * 3600 * 1000; // 历史留存 24h（滑动窗口）
const MAX_ROUNDS = 24; // 双保险：最多保留轮数

export class ProbeScheduler {
  constructor({ dataDir, config }) {
    this.dataDir = dataDir;
    this.config = config;
    this.historyPath = path.join(dataDir, 'probe-history.json');
    this.history = [];
    this.timer = null;
    this.running = false;
    this.loadHistory();
  }

  loadHistory() {
    try {
      this.history = JSON.parse(fs.readFileSync(this.historyPath, 'utf8'));
      if (!Array.isArray(this.history)) this.history = [];
      this.prune();
    } catch {
      this.history = [];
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

  // 滑动窗口清理：只留 24h 内的记录
  prune() {
    const cutoff = Date.now() - KEEP_MS;
    this.history = this.history.filter((r) => r.t >= cutoff).slice(-MAX_ROUNDS);
  }

  cfg() {
    const s = this.config?.probeScheduler || {};
    return {
      enabled: !!s.enabled,
      intervalMin: Number(s.intervalMin) > 0 ? Number(s.intervalMin) : 30,
      mode: s.mode === 'quick' ? 'quick' : 'full',
      model: String(s.model || '').trim(), // 全局探测模型（分组未指定时使用）
      groupModels: s.groupModels && typeof s.groupModels === 'object' ? s.groupModels : {},
      groups: Array.isArray(s.groups) ? s.groups : [],
    };
  }

  // 分组生效的探测模型：定时任务分组条目 > 卡片配置(groupModels) > 全局 model
  effectiveModel(groupName) {
    const { model, groupModels, groups } = this.cfg();
    const entry = groups.find((x) => x?.group === groupName && x?.model);
    if (entry) return entry.model;
    if (groupModels[groupName]) return String(groupModels[groupName]);
    return model || null;
  }

  // 保存单分组的探测模型（分组状态卡片上的选择器）
  setGroupModel(groupName, model) {
    const ps = { ...(this.config?.probeScheduler || {}) };
    const gm = { ...(ps.groupModels || {}) };
    if (model) gm[groupName] = String(model);
    else delete gm[groupName];
    ps.groupModels = gm;
    this.config = { ...(this.config || {}), probeScheduler: ps };
    return this.config;
  }

  // 当前生效的探测模型（页面顶部展示：全局值，或第一个指定了模型的分组值）
  currentModel() {
    const { model, groups } = this.cfg();
    if (model) return model;
    const g = groups.find((x) => x?.model);
    return g?.model || null;
  }

  start() {
    this.stop();
    const { enabled, intervalMin } = this.cfg();
    if (!enabled || !this.cfg().groups.length) return;
    this.timer = setInterval(() => void this.runOnce(), intervalMin * 60 * 1000);
    if (this.timer.unref) this.timer.unref();
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  restart() {
    this.start();
  }

  async runOnce() {
    const { enabled, mode, groups } = this.cfg();
    if (this.running || !enabled || !groups.length) return { skipped: true };
    this.running = true;
    const ran = [];
    try {
      for (const g of groups) {
        if (!g?.group || !g?.apiKey) continue;
        const baseUrl = g.baseUrl || this.config?.newApiUrl || 'http://127.0.0.1:3000';
        // 模型每轮开始时读取当前配置：换模型后从下一轮探测生效
        const model = this.effectiveModel(g.group) || 'gpt-4o-mini';
        try {
          const report = await runProbes({ baseUrl, apiKey: g.apiKey, model, mode });
          ran.push({
            group: g.group,
            t: Date.now(),
            mode,
            baseUrl,
            model,
            summary: report.summary,
            items: report.items.map((it) => ({
              index: it.index,
              title: it.title,
              status: it.status,
              factor: it.factor,
              latency: it.latency,
              evidence: String(it.evidence || '').slice(0, 160),
            })),
          });
        } catch (e) {
          ran.push({
            group: g.group,
            t: Date.now(),
            mode,
            baseUrl,
            model,
            error: String(e?.message || e).slice(0, 200),
            summary: null,
            items: [],
          });
        }
      }
      if (ran.length) {
        this.history.push(...ran);
        this.prune();
        this.saveHistory();
      }
      return { ran: ran.length };
    } finally {
      this.running = false;
    }
  }

  // 每分组最近一轮的摘要（给分组状态卡片用）
  latestByGroup() {
    const out = {};
    for (const r of this.history) {
      if (!out[r.group] || r.t > out[r.group].t) out[r.group] = r;
    }
    return out;
  }

  // 24h 内完整历史（倒序）
  snapshot() {
    this.prune();
    return { updatedAt: Date.now(), rounds: [...this.history].reverse() };
  }
}
