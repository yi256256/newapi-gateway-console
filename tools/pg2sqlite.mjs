// 把 pg_dump --data-only --column-inserts 导出的 New API 数据转到 SQLite
//
// 用法：
//   node tools/pg2sqlite.mjs <dump.sql> <目标.db> [--apply] [--skip=abilities,...]
//
// 说明：
// - 按「分号」切分语句，而不是按行——JSON 字段里有真实换行，按行会切坏
// - 只保留目标库真实存在的列，版本差异导致的新增/缺失列自动对齐
// - true/false → 1/0，去掉 ::类型 转换与 E'' 前缀
// - users 按 username 去重，tokens 按 key 去重；其余表冲突即跳过
import fs from 'node:fs'
import { DatabaseSync } from 'node:sqlite'

const [dumpPath, dbPath, ...flags] = process.argv.slice(2)
if (!dumpPath || !dbPath) {
  console.error('用法: node tools/pg2sqlite.mjs <dump.sql> <目标.db> [--apply] [--skip=t1,t2]')
  process.exit(1)
}
const apply = flags.includes('--apply')
const skipFlag = flags.find((f) => f.startsWith('--skip='))
const skipTables = new Set(skipFlag ? skipFlag.slice(7).split(',') : [])

const db = new DatabaseSync(dbPath)
db.exec('PRAGMA busy_timeout=5000; PRAGMA foreign_keys=OFF;')

const localCols = {}
function cols(table) {
  if (!localCols[table]) {
    try {
      localCols[table] = db.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name)
    } catch {
      localCols[table] = []
    }
  }
  return localCols[table]
}

/** 按分号切语句，忽略引号内的分号与换行 */
function splitStatements(text) {
  const out = []
  let cur = ''
  let inQuote = false
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]
    if (ch === "'") {
      cur += ch
      if (inQuote && text[i + 1] === "'") {
        cur += text[i + 1]
        i++
        continue
      }
      inQuote = !inQuote
      continue
    }
    if (ch === ';' && !inQuote) {
      out.push(cur)
      cur = ''
      continue
    }
    cur += ch
  }
  if (cur.trim()) out.push(cur)
  return out
}

/** 按 SQL 字面量切 VALUES，正确处理引号内的逗号与换行 */
function splitValues(raw) {
  const out = []
  let cur = ''
  let inQuote = false
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i]
    if (ch === "'") {
      cur += ch
      if (inQuote && raw[i + 1] === "'") {
        cur += raw[i + 1]
        i++
        continue
      }
      inQuote = !inQuote
      continue
    }
    if (ch === ',' && !inQuote) {
      out.push(cur.trim())
      cur = ''
      continue
    }
    cur += ch
  }
  if (cur.trim()) out.push(cur.trim())
  return out
}

function normalizeValue(v) {
  let s = v.trim()
  if (/^true$/i.test(s)) return '1'
  if (/^false$/i.test(s)) return '0'
  if (/^E'/i.test(s)) s = s.slice(1) // E'...' → '...'
  return s.replace(/::[\w\s[\]."]+$/, '')
}

const text = fs.readFileSync(dumpPath, 'utf8')
// 关键：pg_dump 的注释行形如 `-- Name: users; Type: TABLE DATA;`
// 本身含分号，必须先整行删除，否则会把后面的 INSERT 切碎
const cleaned = text
  .split(/\r?\n/)
  .filter((line) => !line.startsWith('--') && !line.startsWith('\\'))
  .join('\n')
const statements = splitStatements(cleaned)

const stats = {}
const skipped = {}
const errors = {}

/** 去掉语句块开头的 pg_dump 注释行（-- xxx）与 psql 元命令 */
function stripLeadingNoise(text) {
  let s = text
  for (;;) {
    const next = s.replace(/^\s*(?:--[^\n]*\n|\\[^\n]*\n)\s*/, '')
    if (next === s) break
    s = next
  }
  return s.trim()
}

for (const stmt of statements) {
  const trimmed = stripLeadingNoise(stmt)
  if (!/^INSERT INTO/i.test(trimmed)) continue
  const m = trimmed.match(/^INSERT INTO\s+(?:"?public"?\.)?"?([\w]+)"?\s*\(([\s\S]*?)\)\s*VALUES\s*\(([\s\S]*)\)$/i)
  if (!m) continue

  const table = m[1]
  if (skipTables.has(table)) continue
  const target = cols(table)
  if (!target.length) continue // 目标库没这张表，静默跳过

  stats[table] = stats[table] ?? 0
  skipped[table] = skipped[table] ?? 0
  errors[table] = errors[table] ?? 0

  const srcCols = m[2].split(',').map((c) => c.trim().replace(/^"|"$/g, ''))
  const values = splitValues(m[3])
  if (srcCols.length !== values.length) {
    errors[table]++
    if (errors[table] <= 3) console.error(`  ! ${table} 列值数量不一致 (${srcCols.length} vs ${values.length})`)
    continue
  }

  const targetSet = new Set(target)
  const keep = []
  srcCols.forEach((c, i) => {
    if (targetSet.has(c)) keep.push({ col: c, val: normalizeValue(values[i]) })
  })
  if (!keep.length) continue

  // 列名统一加双引号：group / order 等是 SQLite 保留字，不加会语法错误
  const sql = `INSERT OR IGNORE INTO ${table} (${keep.map((k) => `"${k.col}"`).join(',')}) VALUES (${keep.map((k) => k.val).join(',')})`

  if (!apply) {
    stats[table]++
    continue
  }
  try {
    const info = db.prepare(sql).run()
    if (info.changes > 0) stats[table]++
    else skipped[table]++
  } catch (e) {
    errors[table]++
    if (errors[table] <= 3) console.error(`  ! ${table}: ${e.message}\n    ${sql.slice(0, 140)}`)
  }
}

const touched = Object.keys(stats).sort((a, b) => stats[b] - stats[a])
console.log('=== 结果 ===')
for (const t of touched) {
  const parts = [`${t}: ${apply ? '插入' : '待插入'} ${stats[t]}`]
  if (skipped[t]) parts.push(`跳过 ${skipped[t]}`)
  if (errors[t]) parts.push(`失败 ${errors[t]}`)
  console.log('  ' + parts.join('，') + `  (本地表 ${cols(t).length} 列)`)
}
console.log(apply ? '\n已写入数据库。' : '\n预演完成，未写库。确认无误加 --apply 执行。')
db.close()
