// 统一评分模型（百分制）：
//   综合 = 可用性×0.4 + 首字×0.3 + 19针评分×0.2 + 缓存×0.1
//   首字曲线：≤5s=100；5–10s 线性降至 60（10s 为明显降分分界）；10–20s 线性降至 20；≥20s=0
//   无 19 针得分时按缺失处理，其余三项按 0.8 权重归一
const FT_FULL_MS = 5000
const FT_BREAK_MS = 10000
const FT_FLOOR_MS = 20000

export const SCORE_WEIGHTS = { uptime: 0.4, firstToken: 0.3, probe: 0.2, cache: 0.1 }

// 首字毫秒 → 0-100
export function ftScore(ms) {
  if (ms === null || ms === undefined || ms <= 0) return null
  if (ms <= FT_FULL_MS) return 100
  if (ms <= FT_BREAK_MS) return 100 - ((ms - FT_FULL_MS) / (FT_BREAK_MS - FT_FULL_MS)) * 40 // 100→60
  if (ms <= FT_FLOOR_MS) return 60 - ((ms - FT_BREAK_MS) / (FT_FLOOR_MS - FT_BREAK_MS)) * 40 // 60→20
  return 0
}

const clamp = (v) => Math.max(0, Math.min(100, v))

// 单分组评分
// input: { uptime, firstTokenMs, probeScore, cacheRate }
export function scoreOf({ uptime, firstTokenMs, probeScore, cacheRate }) {
  const parts = {
    uptime: uptime === null || uptime === undefined ? null : clamp(uptime),
    firstToken: ftScore(firstTokenMs),
    probe: probeScore === null || probeScore === undefined ? null : clamp(probeScore),
    cache: cacheRate === null || cacheRate === undefined ? null : clamp(cacheRate),
  }
  const has = (v) => v !== null && v !== undefined
  const w = SCORE_WEIGHTS
  let sum = 0
  let weight = 0
  if (has(parts.uptime)) {
    sum += parts.uptime * w.uptime
    weight += w.uptime
  }
  if (has(parts.firstToken)) {
    sum += parts.firstToken * w.firstToken
    weight += w.firstToken
  }
  if (has(parts.probe)) {
    sum += parts.probe * w.probe
    weight += w.probe
  }
  if (has(parts.cache)) {
    sum += parts.cache * w.cache
    weight += w.cache
  }
  const score = weight > 0 ? Math.round((sum / weight) * 10) / 10 : null
  return { score, parts, weight: Math.round(weight * 100) / 100 }
}

// 批量：给分组列表附加 score / scoreParts，probeReports 为 {组名: {summary:{score}}}
export function scoreGroups(groups, probeReports = {}) {
  return groups.map((g) => {
    const probeScore = probeReports?.[g.name]?.summary?.score ?? null
    const { score, parts } = scoreOf({
      uptime: g.uptime,
      firstTokenMs: g.firstTokenMs,
      probeScore,
      cacheRate: g.cacheRate,
    })
    return { ...g, score, scoreParts: parts, probeScore }
  })
}

// 智能分组"状态最好"排序：评分降序，无评分按 0 处理；同分按名称稳定
export function sortByScore(groups) {
  return [...groups].sort(
    (a, b) => (b.score ?? -1) - (a.score ?? -1) || String(a.name).localeCompare(String(b.name))
  )
}
