// 探针编排器 + 并发爬坡峰值压测
import { PROBES, scoreResult, probeMeta, normalizeTarget, CAT_LABEL } from './probes.mjs';
import { wireStream, analyzeStream } from './wire.mjs';
import { countTokens } from 'gpt-tokenizer';

const QUICK_SET = [1, 4, 5, 8, 10, 12, 15, 17];

export { probeMeta, normalizeTarget };

/**
 * 执行 19 针
 * @param {{baseUrl:string, apiKey:string, model:string, mode:'full'|'quick'|'deep', onEvent:Function, signal:AbortSignal}} o
 */
export async function runProbes(o) {
  const { baseUrl, apiKey, model, mode = 'full', onEvent = () => {}, signal } = o;
  const norm = normalizeTarget(baseUrl);
  const timeoutMs = mode === 'deep' ? 180000 : 120000;
  const ctx = { norm, apiKey, model, timeoutMs, signal, deep: mode === 'deep', shared: {} };

  const list = mode === 'quick' ? PROBES.filter((p) => QUICK_SET.includes(p.index)) : PROBES;
  const results = [];
  const startedAt = Date.now();

  onEvent({ type: 'run_start', total: list.length, mode, model, baseUrl: norm.apiBase, startedAt });

  for (let i = 0; i < list.length; i++) {
    const p = list[i];
    if (signal?.aborted) {
      onEvent({ type: 'run_aborted', done: i, total: list.length });
      break;
    }
    onEvent({ type: 'probe_start', index: p.index, title: p.title, step: i + 1, total: list.length });
    const t0 = performance.now();
    let res;
    try {
      res = await p.run(ctx);
    } catch (e) {
      res = { status: 'fail', factor: 0, evidence: '执行异常：' + (e?.message || String(e)), detail: null, metrics: null };
    }
    const latency = Math.round(performance.now() - t0);
    const item = {
      index: p.index,
      key: p.key,
      title: p.title,
      category: p.category,
      categoryLabel: CAT_LABEL[p.category] || p.category,
      weight: p.weight,
      status: res.status,
      factor: res.factor,
      evidence: res.evidence || '',
      detail: res.detail || '',
      metrics: res.metrics || null,
      latency,
    };
    results.push(item);
    onEvent({ type: 'probe_done', item });
  }

  const summary = scoreResult(results);
  const report = {
    type: 'report',
    target: norm.apiBase,
    model,
    mode,
    finishedAt: new Date().toISOString(),
    durationMs: Date.now() - startedAt,
    summary,
    items: results,
  };
  onEvent({ type: 'run_done', report });
  return report;
}

/**
 * 并发爬坡峰值压测
 */
export async function runLoad(o) {
  const { baseUrl, apiKey, model, levels = [1, 2, 4, 8], maxTokens = 200, rounds = 1, onEvent = () => {}, signal } = o;
  const norm = normalizeTarget(baseUrl);
  const prompt = '请用约 150 字说明 HTTP/2 多路复用与头部压缩的原理，并给出两点工程实践建议。';
  const rows = [];
  let peak = null;

  onEvent({ type: 'load_start', levels, model, baseUrl: norm.apiBase });

  for (const conc of levels) {
    if (signal?.aborted) break;
    onEvent({ type: 'level_start', concurrency: conc });
    const all = [];
    for (let r = 0; r < rounds; r++) {
      const t0 = performance.now();
      const tasks = Array.from({ length: conc }, (_, i) =>
        wireStream({
          url: norm.chatUrl,
          apiKey,
          timeoutMs: 180000,
          signal,
          body: {
            model,
            stream: true,
            max_tokens: maxTokens,
            temperature: 0.7,
            messages: [{ role: 'user', content: `[峰值测试 通道#${i + 1}] ${prompt}` }],
          },
        })
      );
      const rs = await Promise.all(tasks);
      const wall = (performance.now() - t0) / 1000;
      for (const r2 of rs) {
        const a = analyzeStream(r2);
        const toks = r2.usage?.completion_tokens ?? (a.chars ? countTokens(a.text) : 0);
        all.push({
          ok: r2.status >= 200 && r2.status < 300 && a.chars > 0,
          ttft: a.realFirstToken,
          tokens: toks,
          chars: a.chars,
          status: r2.status,
          error: r2.error,
          wall,
        });
      }
    }
    const ok = all.filter((x) => x.ok);
    const ttfts = ok.map((x) => x.ttft).filter((x) => typeof x === 'number').sort((a, b) => a - b);
    const pct = (q) => (ttfts.length ? Math.round(ttfts[Math.min(ttfts.length - 1, Math.floor(ttfts.length * q))]) : null);
    const totalTok = ok.reduce((s, x) => s + x.tokens, 0);
    const avgWall = ok.length ? ok.reduce((s, x) => s + x.wall, 0) / ok.length : 0;
    const throughput = avgWall > 0 ? totalTok / avgWall : 0;
    const row = {
      concurrency: conc,
      success: ok.length,
      total: all.length,
      successRate: all.length ? Math.round((ok.length / all.length) * 1000) / 10 : 0,
      ttftP50: pct(0.5),
      ttftP95: pct(0.95),
      totalTokens: totalTok,
      throughput: Math.round(throughput * 10) / 10,
      avgChars: ok.length ? Math.round(ok.reduce((s, x) => s + x.chars, 0) / ok.length) : 0,
      errors: [...new Set(all.filter((x) => !x.ok).map((x) => x.error || `HTTP ${x.status}`))].slice(0, 3),
    };
    if (row.successRate >= 80 && (!peak || row.throughput > peak.throughput)) peak = row;
    rows.push(row);
    onEvent({ type: 'level_done', row });
  }

  const report = { type: 'load_report', target: norm.apiBase, model, rows, peak, finishedAt: new Date().toISOString() };
  onEvent({ type: 'load_done', report });
  return report;
}
