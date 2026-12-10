// 24h 滑动清理器：
// - New API 数据库 logs 表：每小时清理 created_at 超过 24h 的消费日志（滑动窗口，非一次性删除）
// - New API 运行日志目录（logs/oneapi-*.log）：清理 24h 前的文件
// quota_data 聚合表不动，仪表盘统计不受影响。
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const TTL = 24 * 3600 * 1000; // 24h 滑动窗口
const SWEEP_INTERVAL = 60 * 60 * 1000; // 每小时滑动清理一次

export class Cleaner {
  constructor({ dbPath, logDir }) {
    this.dbPath = dbPath || null;
    this.logDir = logDir || null;
    this.timer = null;
    this.lastRun = null;
    this.lastResult = null;
  }

  start() {
    // 启动 1 分钟后先跑一次，之后每小时一次
    this.timer = setInterval(() => this.sweep(), SWEEP_INTERVAL);
    if (this.timer.unref) this.timer.unref();
    setTimeout(() => this.sweep(), 60 * 1000).unref?.();
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
  }

  async sweep() {
    const result = {};
    try {
      result.logsDeleted = this.cleanDbLogs();
    } catch (e) {
      result.dbError = String(e?.message || e);
    }
    try {
      result.logFilesRemoved = this.cleanLogFiles();
    } catch (e) {
      result.fileError = String(e?.message || e);
    }
    this.lastRun = Date.now();
    this.lastResult = result;
    return result;
  }

  // 数据库消费日志：删除 24h 前的（created_at 为秒级时间戳）
  cleanDbLogs() {
    if (!this.dbPath) return 0;
    let db;
    try {
      db = new DatabaseSync(this.dbPath);
      db.exec('PRAGMA busy_timeout = 5000');
      const cutoffSec = Math.floor((Date.now() - TTL) / 1000);
      const r = db.prepare('DELETE FROM logs WHERE created_at < ?').run(cutoffSec);
      return Number(r.changes) || 0;
    } finally {
      try {
        db?.close();
      } catch {
        /* ignore */
      }
    }
  }

  // 运行日志文件：删除 24h 前的 oneapi-*.log
  cleanLogFiles() {
    if (!this.logDir) return 0;
    let removed = 0;
    let entries;
    try {
      entries = fs.readdirSync(this.logDir);
    } catch {
      return 0;
    }
    const cutoff = Date.now() - TTL;
    for (const name of entries) {
      if (!/^oneapi-\d+\.log$/.test(name)) continue;
      const full = path.join(this.logDir, name);
      try {
        const st = fs.statSync(full);
        if (st.mtimeMs < cutoff) {
          fs.unlinkSync(full);
          removed += 1;
        }
      } catch {
        /* ignore */
      }
    }
    return removed;
  }

  status() {
    return { lastRun: this.lastRun, lastResult: this.lastResult, ttlMs: TTL };
  }
}
