// 把 dump 里的「价格与分组」类配置合并进本地 options
// 用法: node tools/merge-options.mjs <dump.sql> <目标.db> [--apply]
import fs from 'node:fs'
import { DatabaseSync } from 'node:sqlite'

const [dumpPath, dbPath, ...flags] = process.argv.slice(2)
const apply = flags.includes('--apply')
if (!dumpPath || !dbPath) {
  console.error('用法: node tools/merge-options.mjs <dump.sql> <目标.db> [--apply]')
  process.exit(1)
}

// 只合并与计价/分组相关的键，站点名称、公告、计费模式等保留本地
const TARGETS = [
  'GroupRatio',
  'GroupGroupRatio',
  'UserUsableGroups',
  'group_ratio_setting.group_special_usable_group',
  'ModelRatio',
  'CompletionRatio',
  'CacheRatio',
  'CreateCacheRatio',
  'ModelPrice',
  'AudioRatio',
  'AudioCompletionRatio',
  'ImageRatio',
  'AutoGroups',
]

const sql = fs.readFileSync(dumpPath, 'utf8')
const cloud = {}
const re = /INSERT INTO public\.options \([^)]*\) VALUES \('((?:[^']|'')*)', '((?:[^']|'')*)'\);/g
let m
while ((m = re.exec(sql))) {
  const key = m[1].replace(/''/g, "'")
  const value = m[2].replace(/''/g, "'")
  if (TARGETS.includes(key)) cloud[key] = value
}

const db = new DatabaseSync(dbPath)
db.exec('PRAGMA busy_timeout=5000')

const getLocal = (k) => {
  const r = db.prepare('SELECT value FROM options WHERE key = ?').get(k)
  return r ? String(r.value) : null
}
const putLocal = (k, v) => {
  const exists = db.prepare('SELECT 1 FROM options WHERE key = ?').get(k)
  if (exists) db.prepare('UPDATE options SET value = ? WHERE key = ?').run(v, k)
  else db.prepare('INSERT INTO options (key, value) VALUES (?, ?)').run(k, v)
}
const tryJson = (s, fallback) => {
  try {
    return JSON.parse(s)
  } catch {
    return fallback
  }
}

// 需要「云端为主、保留本地若干键」的合并规则
const MERGE = {
  GroupRatio: (c, l) => ({ default: 1, svip: 1, vip: 1, ...c, ...l }),
  UserUsableGroups: (c, l) => ({
    ...c,
    ...l,
    auto: l?.auto ?? '自动分组',
  }),
  ModelRatio: (c, l) => ({ ...c, ...l }),
  GroupGroupRatio: (c, l) => ({ ...c, ...l }),
}

const summary = []
for (const key of TARGETS) {
  if (!(key in cloud)) continue
  const localRaw = getLocal(key)
  let next = cloud[key]

  if (MERGE[key]) {
    const c = tryJson(cloud[key], {})
    const l = localRaw ? tryJson(localRaw, {}) : {}
    next = JSON.stringify(MERGE[key](c, l))
  }

  const before = localRaw ? localRaw.length : 0
  summary.push(`${key.padEnd(46)} ${before} → ${next.length} 字符`)
  if (apply) putLocal(key, next)
}

console.log('=== 配置合并 ===')
summary.forEach((s) => console.log('  ' + s))
if (!apply) console.log('\n预演，未写库。加 --apply 执行。')
else console.log('\n已写入。')
db.close()
