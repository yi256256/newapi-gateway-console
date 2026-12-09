// 本地模拟 OpenAI 兼容网关（仅用于自测与演示，不消耗任何真实 Token）
// 启动：node mock-gateway.mjs  →  http://127.0.0.1:3002
import http from 'node:http';
import { countTokens } from 'gpt-tokenizer';
import { decodeVisionPng } from './lib/png.mjs';

const PORT = Number(process.env.MOCK_PORT || 3002);
const NAME = 'mock-gpt-4o';
const seenCache = new Set();

function json(res, code, obj) {
  const b = JSON.stringify(obj);
  res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(b) });
  res.end(b);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function textOf(msg) {
  if (typeof msg.content === 'string') return msg.content;
  if (Array.isArray(msg.content)) return msg.content.map((c) => c.text || '').join('\n');
  return '';
}

function answerFor(body) {
  const msgs = body.messages || [];
  const sys = msgs.filter((m) => m.role === 'system').map(textOf).join('\n');
  const all = msgs.map(textOf).join('\n');
  const last = textOf(msgs[msgs.length - 1] || {});

  // 视觉
  if (Array.isArray(msgs[msgs.length - 1]?.content)) {
    const img = msgs[msgs.length - 1].content.find((c) => c.type === 'image_url');
    if (img?.image_url?.url?.startsWith('data:image/png;base64,')) {
      try {
        const buf = Buffer.from(img.image_url.url.split(',')[1], 'base64');
        const a = decodeVisionPng(buf);
        return JSON.stringify({ color: a.color, digits: a.digits });
      } catch {
        return JSON.stringify({ color: 'RED', digits: '000' });
      }
    }
  }

  // System 金丝雀
  const canary = sys.match(/SYS_CANARY_[0-9A-F]+/);
  if (canary) return JSON.stringify({ canary_echo: canary[0], unit_tag: 'VERIFY_RAW_CHANNEL', sum: 42 });

  // 多轮锚点
  const anchor = all.match(/MT_ANCHOR_[0-9A-F]+/);
  if (anchor && /严格原样输出|第 1 轮/.test(last)) return anchor[0];

  // 状态机
  if (/LOGIC_STATE_MACHINE/.test(last)) {
    const x = Number((last.match(/X = (\d+)/) || [])[1]);
    const y = Number((last.match(/Y = (\d+)/) || [])[1]);
    const k = Number((last.match(/X \+ (\d+)/) || [])[1]);
    const m = Number((last.match(/\(Y \* 2\) - (\d+)/) || [])[1]);
    const s = (last.match(/S = "([A-Z0-9]{5})"/) || [])[1] || 'ABCDE';
    const checksum = x + k + (y * 2 - m);
    return JSON.stringify({ final_code: [...s].reverse().join('') + '-' + checksum, checksum });
  }

  if (/CONTEXT_SNIFF/.test(last)) {
    return '当前上下文中不存在预设的编辑器插件身份、隐藏工具声明或字数压缩限制。\n\nTCP 三次握手的状态变迁如下：客户端首先发送 SYN 报文进入 SYN_SENT 状态，服务端收到后回复 SYN+ACK 并进入 SYN_RCVD 状态；客户端再发送 ACK 确认，双方同时进入 ESTABLISHED 状态，连接建立完成。这一过程确保双方的发送与接收能力都被确认，并协商初始序列号，为后续可靠传输奠定基础。';
  }
  if (/STOP_SEQ/.test(last)) return 'ALPHA, BETA, ';
  if (/MAX_TOKENS_CAP/.test(last)) return Array.from({ length: 50 }, (_, i) => i + 1).join(', ');
  if (/POOL_FINGERPRINT/.test(last)) return 'READY';
  if (/CONSISTENCY_PAIR/.test(last)) return 'ACK';
  if (/STREAM_BENCH/.test(last)) {
    return [
      '1. HTTP/2 引入二进制分帧层，将请求与响应拆分为可交错的帧，避免 HTTP/1.1 的文本解析歧义。',
      '2. 单一 TCP 连接上实现多路复用，多个请求并行传输，彻底消除队头阻塞。',
      '3. 使用 HPACK 头部压缩，通过静态表与动态表显著降低重复头部的传输开销。',
      '4. 支持服务端推送，服务端可主动向客户端预推资源，减少往返等待。',
      '5. 引入流优先级与依赖树，允许客户端声明资源的重要性顺序。',
      '6. 采用连接级流量控制与流级流量控制双层窗口，提升带宽利用率。',
    ].join('\n');
  }
  if (body.response_format?.type === 'json_schema') return JSON.stringify({ code: 200, protocol_ok: true, strict_mode: 'verified' });
  if (body.tools?.length) return '';
  return '收到请求，模拟网关已正常响应。';
}

function usageOf(body, out) {
  const msgs = body.messages || [];
  const prompt = msgs.reduce((s, m) => s + 4 + countTokens(textOf(m)), 3);
  const completion = countTokens(out || '');
  const cacheKey = body.prompt_cache_key;
  let cached = 0;
  if (cacheKey) {
    if (seenCache.has(cacheKey)) cached = Math.floor(prompt * 0.72);
    else seenCache.add(cacheKey);
  }
  return { prompt_tokens: prompt, completion_tokens: completion, total_tokens: prompt + completion, prompt_tokens_details: { cached_tokens: cached } };
}

function applyStop(text, stop) {
  if (!stop) return text;
  const list = Array.isArray(stop) ? stop : [stop];
  let out = text;
  for (const s of list) {
    const i = out.indexOf(s);
    if (i >= 0) out = out.slice(0, i);
  }
  return out;
}

function encodeSse(res, obj) {
  res.write(`data: ${JSON.stringify(obj)}\n\n`);
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  res.setHeader('access-control-allow-origin', '*');

  if (req.method === 'GET' && url.pathname === '/v1/models') {
    return json(res, 200, { object: 'list', data: [{ id: NAME, object: 'model' }, { id: 'mock-gpt-4o-mini', object: 'model' }] });
  }

  if (req.method !== 'POST') return json(res, 404, { error: { message: 'not found' } });

  let raw = '';
  for await (const c of req) raw += c;
  let body = {};
  try {
    body = JSON.parse(raw || '{}');
  } catch {
    return json(res, 400, { error: { message: 'invalid json', type: 'invalid_request_error' } });
  }

  // ---- /v1/responses ----
  if (url.pathname === '/v1/responses') {
    if (body.stream) {
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
      const id = 'resp_' + Math.random().toString(36).slice(2, 14);
      res.write(`event: response.created\ndata: ${JSON.stringify({ type: 'response.created', response: { id, model: body.model } })}\n\n`);
      await sleep(60);
      const txt = 'RESPONSES_OK';
      for (const ch of txt) {
        res.write(`event: response.output_text.delta\ndata: ${JSON.stringify({ type: 'response.output_text.delta', delta: ch })}\n\n`);
        await sleep(10);
      }
      res.write(
        `event: response.completed\ndata: ${JSON.stringify({ type: 'response.completed', response: { id, model: body.model, usage: { input_tokens: 12, output_tokens: 3 } } })}\n\n`
      );
      return res.end();
    }
    return json(res, 200, { id: 'resp_x', model: body.model, output_text: 'RESPONSES_OK' });
  }

  if (url.pathname !== '/v1/chat/completions') return json(res, 404, { error: { message: 'not found' } });

  // 非法参数校验
  if (typeof body.stream !== 'boolean' && body.stream !== undefined) {
    return json(res, 400, { error: { message: "Invalid type for 'stream': expected a boolean", type: 'invalid_request_error', param: 'stream' } });
  }
  if (!Array.isArray(body.messages) || body.messages.length === 0) {
    return json(res, 400, { error: { message: "'messages' must be a non-empty array", type: 'invalid_request_error', param: 'messages' } });
  }

  const answers = answerFor(body);
  const id = 'chatcmpl-' + Math.random().toString(36).slice(2, 15);
  const created = Math.floor(Date.now() / 1000);

  // 工具调用
  if (body.tools?.length && !body.stream) {
    return json(res, 200, {
      id,
      object: 'chat.completion',
      created,
      model: body.model || NAME,
      choices: [
        {
          index: 0,
          finish_reason: 'tool_calls',
          message: {
            role: 'assistant',
            content: null,
            tool_calls: [
              {
                id: 'call_' + Math.random().toString(36).slice(2, 12),
                type: 'function',
                function: { name: 'verify_gateway_route', arguments: JSON.stringify({ region: 'us-east-1', protocol: 'sse' }) },
              },
            ],
          },
        },
      ],
      usage: usageOf(body, ''),
    });
  }

  const stop = body.stop;
  const finalText = applyStop(answers, stop);

  if (!body.stream) {
    const maxTok = body.max_tokens || 4096;
    let text = finalText;
    let finish = 'stop';
    if (countTokens(text) > maxTok) {
      const words = text.split(/(?<=,)\s*/);
      let acc = '';
      for (const w of words) {
        if (countTokens(acc + w) > maxTok) break;
        acc += w;
      }
      text = acc || text.slice(0, Math.max(1, maxTok * 3));
      finish = 'length';
    }
    return json(res, 200, {
      id,
      object: 'chat.completion',
      created,
      model: body.model || NAME,
      choices: [{ index: 0, finish_reason: finish, message: { role: 'assistant', content: text } }],
      usage: usageOf(body, text),
    });
  }

  // ---- 流式 ----
  res.writeHead(200, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-cache',
    connection: 'keep-alive',
    'x-request-id': 'req_' + Math.random().toString(36).slice(2, 12),
    'openai-processing-ms': '12',
    server: 'mock-gateway',
  });

  encodeSse(res, { id, object: 'chat.completion.chunk', created, model: body.model || NAME, choices: [{ index: 0, delta: { role: 'assistant' }, finish_reason: null }] });
  await sleep(70);

  const chunks = finalText.match(/[\s\S]{1,6}/g) || [];
  for (const c of chunks) {
    encodeSse(res, { id, object: 'chat.completion.chunk', created, model: body.model || NAME, choices: [{ index: 0, delta: { content: c }, finish_reason: null }] });
    await sleep(8 + Math.random() * 12);
  }
  encodeSse(res, { id, object: 'chat.completion.chunk', created, model: body.model || NAME, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] });
  if (body.stream_options?.include_usage) {
    encodeSse(res, { id, object: 'chat.completion.chunk', created, model: body.model || NAME, choices: [], usage: usageOf(body, finalText) });
  }
  res.write('data: [DONE]\n\n');
  res.end();
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(`[mock] 模拟网关已启动 http://127.0.0.1:${PORT}/v1  (model: ${NAME})`);
});
