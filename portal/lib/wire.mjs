// 线缆层：统一封装对目标网关的请求，精确采集每一帧到达时间
// 所有耗时以 performance.now() 计算，单位毫秒

const SECRET_PAT = /(sk-[A-Za-z0-9_\-]{6,}|Bearer\s+[A-Za-z0-9_\-\.]{6,})/g;
export function redact(text) {
  if (typeof text !== 'string') return text;
  return text.replace(SECRET_PAT, '[REDACTED_KEY]');
}

export function normalizeTarget(input) {
  let s = String(input || '').trim();
  if (!s) throw new Error('缺少 Base URL');
  if (!/^https?:\/\//i.test(s)) {
    const host = s.split('/')[0].replace(/:\d+$/, '').toLowerCase();
    const isLocal = ['localhost', '127.0.0.1', '0.0.0.0', '::1', '[::1]'].includes(host) || !host.includes('.');
    s = (isLocal ? 'http://' : 'https://') + s;
  }
  s = s.replace(/\/+$/, '');
  s = s.replace(/\/chat\/completions$/i, '');
  s = s.replace(/\/responses$/i, '');
  const hasV1 = /\/v1$/i.test(s);
  const apiBase = hasV1 ? s : s + '/v1';
  return {
    apiBase,
    chatUrl: apiBase + '/chat/completions',
    responsesUrl: apiBase + '/responses',
    modelsUrl: apiBase + '/models',
    // 备用形态：不带 /v1 的裸端点，供 404 时回退
    altChatUrl: hasV1 ? s.replace(/\/v1$/i, '') + '/chat/completions' : s + '/chat/completions',
  };
}

function parseSseChunk(raw) {
  const lines = raw.split(/\r?\n/);
  let event = null;
  const dataLines = [];
  for (const line of lines) {
    if (line.startsWith(':')) {
      event = event || 'comment';
      continue;
    }
    const idx = line.indexOf(':');
    const field = idx === -1 ? line : line.slice(0, idx);
    const value = idx === -1 ? '' : line.slice(idx + 1).replace(/^ /, '');
    if (field === 'event') event = value || event;
    else if (field === 'data') dataLines.push(value);
  }
  return { event, data: dataLines.join('\n') };
}

/**
 * 一次流式请求，逐帧记录。
 */
export async function wireStream(opts) {
  const {
    url,
    apiKey,
    body,
    timeoutMs = 90000,
    headers = {},
    signal,
  } = opts;

  const ac = new AbortController();
  const onAbort = () => ac.abort(new Error('aborted'));
  if (signal) {
    if (signal.aborted) throw new Error('aborted');
    signal.addEventListener('abort', onAbort, { once: true });
  }
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    ac.abort(new Error('timeout'));
  }, timeoutMs);

  const t0 = performance.now();
  const frames = [];
  const result = {
    url,
    status: 0,
    headers: {},
    t0,
    headersAt: null,
    firstByteAt: null,
    lastFrameAt: null,
    content: '',
    reasoning: '',
    usage: null,
    model: null,
    id: null,
    finishReason: null,
    frames,
    error: null,
    bodyText: '',
    timedOut: false,
  };

  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'text/event-stream',
        authorization: `Bearer ${apiKey}`,
        ...headers,
      },
      body: JSON.stringify(body),
      signal: ac.signal,
    });
    result.headersAt = performance.now() - t0;
    result.status = res.status;
    result.headers = Object.fromEntries(res.headers.entries());

    const ct = (result.headers['content-type'] || '').toLowerCase();
    const isSse = ct.includes('text/event-stream');
    result.isSse = isSse;

    if (!res.body) {
      result.bodyText = '';
      return result;
    }

    if (!isSse) {
      const text = await res.text();
      result.bodyText = text;
      result.firstByteAt = result.headersAt;
      result.lastFrameAt = performance.now() - t0;
      try {
        const j = JSON.parse(text);
        extractShape(j, null, result);
      } catch {
        /* 非 JSON，保留原文 */
      }
      return result;
    }

    const reader = res.body.getReader();
    const dec = new TextDecoder();
    let buf = '';
    let done = false;
    while (!done) {
      const { done: d, value } = await reader.read();
      if (d) break;
      const now = performance.now() - t0;
      if (result.firstByteAt === null) result.firstByteAt = now;
      buf += dec.decode(value, { stream: true });
      // 事件以空行分隔
      let sep;
      while ((sep = buf.search(/\r?\n\r?\n/)) !== -1) {
        const m = buf.slice(sep).match(/^\r?\n\r?\n/);
        const raw = buf.slice(0, sep);
        buf = buf.slice(sep + m[0].length);
        const t = now;
        const parsed = parseSseChunk(raw);
        const frame = { t, raw: redact(raw), kind: 'other', chars: 0, content: '', isDone: false };
        classifyFrame(parsed, frame, result);
        frames.push(frame);
        result.lastFrameAt = t;
      }
    }
    if (buf.trim()) {
      const parsed = parseSseChunk(buf);
      const frame = { t: performance.now() - t0, raw: redact(buf), kind: 'other', chars: 0, content: '', isDone: false };
      classifyFrame(parsed, frame, result);
      frames.push(frame);
    }
  } catch (e) {
    result.error = timedOut ? '请求超时' : redact(e?.message || String(e));
    result.timedOut = timedOut;
  } finally {
    clearTimeout(timer);
    if (signal) signal.removeEventListener('abort', onAbort);
  }
  return result;
}

function extractShape(j, frame, result) {
  if (!j || typeof j !== 'object') return;
  if (j.id) result.id = j.id;
  if (j.model) result.model = j.model;
  if (j.usage) result.usage = j.usage;
  if (j.service_tier) result.serviceTier = j.service_tier;
  const ch = j.choices?.[0];
  if (ch) {
    if (ch.finish_reason) result.finishReason = ch.finish_reason;
    const msg = ch.message || ch.delta;
    if (msg) {
      if (typeof msg.content === 'string' && msg.content) {
        result.content += msg.content;
        if (frame) {
          frame.content = msg.content;
          frame.chars = msg.content.length;
          frame.hasText = /\S/.test(msg.content);
        }
      }
      if (typeof msg.reasoning_content === 'string' && msg.reasoning_content) {
        result.reasoning += msg.reasoning_content;
      }
    }
  }
}

function classifyFrame(parsed, frame, result) {
  if (parsed.event === 'comment') {
    frame.kind = 'comment';
    return;
  }
  const d = parsed.data;
  if (!d) {
    frame.kind = 'empty';
    return;
  }
  if (d.trim() === '[DONE]') {
    frame.kind = 'done';
    frame.isDone = true;
    return;
  }
  let j = null;
  try {
    j = JSON.parse(d);
  } catch {
    frame.kind = 'text';
    return;
  }
  if (j.error) {
    frame.kind = 'error';
    result.error = redact(j.error.message || JSON.stringify(j.error));
    return;
  }
  // /v1/responses 事件
  if (typeof j.type === 'string' && !j.choices) {
    frame.kind = 'event:' + j.type;
    if (j.type === 'response.output_text.delta' && typeof j.delta === 'string') {
      result.content += j.delta;
      frame.content = j.delta;
      frame.chars = j.delta.length;
      frame.hasText = /\S/.test(j.delta);
      frame.kind = 'content';
    }
    if (j.type === 'response.completed') {
      if (j.response?.model) result.model = j.response.model;
      if (j.response?.usage) result.usage = j.response.usage;
      if (j.response?.id) result.id = j.response.id;
    }
    if (j.type === 'response.created' && j.response?.model) result.model = j.response.model;
    return;
  }
  const prevLen = result.content.length;
  extractShape(j, frame, result);
  const ch = j.choices?.[0];
  if (!ch) {
    frame.kind = 'empty';
    return;
  }
  const delta = ch.delta || {};
  const keys = Object.keys(delta).filter((k) => delta[k] !== null && delta[k] !== undefined);
  if (result.content.length > prevLen) frame.kind = 'content';
  else if (keys.length === 0) frame.kind = frame.raw.includes('role') ? 'role' : 'empty_delta';
  else if (keys.length === 1 && keys[0] === 'role') frame.kind = 'role';
  else if (delta.reasoning_content) frame.kind = 'reasoning';
  else if (delta.tool_calls) frame.kind = 'tool_calls';
  else frame.kind = 'meta';
}

/** 非流式请求 */
export async function wireJson(opts) {
  const { url, apiKey, body, timeoutMs = 90000, headers = {}, signal, method = 'POST' } = opts;
  const ac = new AbortController();
  const onAbort = () => ac.abort(new Error('aborted'));
  if (signal) {
    if (signal.aborted) throw new Error('aborted');
    signal.addEventListener('abort', onAbort, { once: true });
  }
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    ac.abort(new Error('timeout'));
  }, timeoutMs);
  const t0 = performance.now();
  const out = { url, status: 0, headers: {}, json: null, text: '', latency: 0, error: null, timedOut: false, ttfb: 0 };
  try {
    const res = await fetch(url, {
      method,
      headers: {
        'content-type': 'application/json',
        accept: 'application/json',
        authorization: `Bearer ${apiKey}`,
        ...headers,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: ac.signal,
    });
    out.status = res.status;
    out.ttfb = performance.now() - t0;
    out.headers = Object.fromEntries(res.headers.entries());
    out.text = await res.text();
    out.latency = performance.now() - t0;
    try {
      out.json = JSON.parse(out.text);
    } catch {
      out.json = null;
    }
  } catch (e) {
    out.error = timedOut ? '请求超时' : redact(e?.message || String(e));
    out.timedOut = timedOut;
    out.latency = performance.now() - t0;
  } finally {
    clearTimeout(timer);
    if (signal) signal.removeEventListener('abort', onAbort);
  }
  return out;
}

/** 从流式结果推导鉴伪指标 */
export function analyzeStream(r) {
  const frames = r.frames || [];
  const contentFrames = frames.filter((f) => f.hasText);
  const preFrames = [];
  for (const f of frames) {
    if (f.hasText) break;
    preFrames.push(f);
  }
  const rawFirstFrame = frames.length ? frames[0].t : null;
  const realFirstToken = contentFrames.length ? contentFrames[0].t : null;
  const endAt = r.lastFrameAt ?? rawFirstFrame ?? 0;
  const spanned = realFirstToken !== null ? endAt - realFirstToken : 0;

  const itl = [];
  for (let i = 1; i < contentFrames.length; i++) {
    itl.push(contentFrames[i].t - contentFrames[i - 1].t);
  }
  const sorted = [...itl].sort((a, b) => a - b);
  const p = (q) => (sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * q))] : 0);

  // 缓冲伪流式：真实首字出现在整条流 88% 之后，且之后瞬间倾泻
  const totalDur = realFirstToken !== null ? endAt - (r.headersAt || 0) : 0;
  const leadRatio = totalDur > 0 && realFirstToken !== null ? (realFirstToken - (r.headersAt || 0)) / totalDur : 0;
  const tailSpeed = spanned > 0 ? contentFrames.length / (spanned / 1000) : 0;

  const invalidPre = preFrames.filter((f) => f.kind === 'comment' || f.kind === 'empty_delta' || f.kind === 'empty').length;

  return {
    frameCount: frames.length,
    contentFrames: contentFrames.length,
    rawFirstFrame,
    realFirstToken,
    ttfb: r.headersAt,
    waterMs: rawFirstFrame !== null && realFirstToken !== null ? realFirstToken - rawFirstFrame : null,
    invalidPre,
    preKinds: preFrames.map((f) => f.kind),
    leadRatio,
    tailSpeed,
    itlP50: p(0.5),
    itlP95: p(0.95),
    itlMean: itl.length ? itl.reduce((a, b) => a + b, 0) / itl.length : 0,
    chars: (r.content || '').length,
    text: r.content || '',
    pseudoBuffer: totalDur > 600 && leadRatio > 0.88 && contentFrames.length > 3,
    doneSeen: frames.some((f) => f.isDone),
    usage: r.usage,
    model: r.model,
    id: r.id,
    finishReason: r.finishReason,
  };
}
