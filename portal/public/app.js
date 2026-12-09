/* 聚合控制台前端 */
const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];

const state = {
  view: 'status',
  status: null,
  running: false,
  ac: null,
  report: null,
  mode: 'full',
  timer: null,
};

/* ---------------- 基础 ---------------- */
function toast(msg, ms = 2200) {
  const el = $('#toast');
  el.textContent = msg;
  el.classList.add('on');
  clearTimeout(el._t);
  el._t = setTimeout(() => el.classList.remove('on'), ms);
}

async function api(path, opts = {}) {
  const res = await fetch(path, { headers: { 'content-type': 'application/json' }, ...opts });
  if (!res.ok) throw new Error((await res.text()).slice(0, 200));
  return res.json();
}

function fmtTime(ts) {
  if (!ts) return '—';
  const d = new Date(ts);
  const p = (n) => String(n).padStart(2, '0');
  return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}
function fmtAgo(ts) {
  if (!ts) return '从未';
  const s = Math.floor((Date.now() - ts) / 1000);
  if (s < 60) return `${s} 秒前`;
  if (s < 3600) return `${Math.floor(s / 60)} 分钟前`;
  if (s < 86400) return `${Math.floor(s / 3600)} 小时前`;
  return `${Math.floor(s / 86400)} 天前`;
}
function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

/* ---------------- 视图切换 ---------------- */
function activate(view) {
  const tab = $(`.tab[data-view="${view}"]`);
  const pane = $('#view-' + view);
  if (!tab || !pane) return;
  $$('.tab').forEach((x) => x.classList.remove('on'));
  tab.classList.add('on');
  $$('.view').forEach((v) => v.classList.remove('on'));
  pane.classList.add('on');
  state.view = view;
  if (location.hash.slice(1) !== view) history.replaceState(null, '', '#' + view);
  if (view === 'status') loadStatus();
}

$$('.tab').forEach((t) => t.addEventListener('click', () => activate(t.dataset.view)));
window.addEventListener('hashchange', () => {
  const v = location.hash.slice(1);
  if (['status', 'probe', 'load', 'settings'].includes(v)) activate(v);
});

/* ---------------- 渠道状态 ---------------- */
function sparkline(samples) {
  if (!samples || !samples.length) return '<span style="color:var(--muted);font-size:11.5px">暂无</span>';
  const arr = samples.slice(-46);
  const max = Math.max(1, ...arr.map((s) => s.ms || 0));
  return (
    '<div class="spark">' +
    arr
      .map((s) => {
        const h = s.ok ? Math.max(3, Math.round(((s.ms || 0) / max) * 20)) : 20;
        const title = `${fmtTime(s.t)} · ${s.ok ? (s.ms || 0) + 'ms' : '失败'}`;
        return `<i class="${s.ok ? '' : 'bad'}" style="height:${h}px" title="${title}"></i>`;
      })
      .join('') +
    '</div>'
  );
}

function renderStatus(d) {
  state.status = d;
  const o = d.overall || {};
  $('#stTotal').textContent = o.total ?? 0;
  $('#stEnabled').textContent = o.enabled ?? 0;
  $('#stHealthy').textContent = o.healthy ?? 0;
  $('#stUptime').innerHTML = (o.uptime24h ?? '–') + '<small>%</small>';

  const dot = $('#liveDot');
  const txt = $('#liveText');
  if (o.healthy > 0 && o.healthy === o.enabled) {
    dot.className = 'dot';
    txt.textContent = '全部正常';
  } else if (o.healthy > 0) {
    dot.className = 'dot';
    txt.textContent = '部分异常';
  } else if (o.enabled > 0) {
    dot.className = 'dot bad';
    txt.textContent = '存在故障';
  } else {
    dot.className = 'dot gray';
    txt.textContent = '无启用渠道';
  }

  if (d.dbPath) {
    $('#dbHint').textContent = 'DB: ' + String(d.dbPath).split(/[\\/]/).slice(-2).join('/');
  } else {
    $('#dbHint').textContent = '未找到数据库';
  }

  const wrap = $('#channelsWrap');
  if (d.dbError) {
    wrap.innerHTML = `<div class="empty"><div class="ico">⚠️</div><h4>数据库读取失败</h4><p>${esc(d.dbError)}</p><p>请在「设置」中检查 New API 数据库路径。</p></div>`;
    return;
  }
  if (!d.channels || !d.channels.length) {
    wrap.innerHTML = `<div class="empty">
      <div class="ico">🗂️</div>
      <h4>还没有可监控的渠道</h4>
      <p>请先到 New API 控制台的「渠道」页面添加至少一个上游渠道。添加后本页面会自动读取并按 <code>${d.intervalSec || 180}s</code> 间隔主动探测可用性。</p>
      <a class="btn" href="${esc(localStorage.getItem('newapiUrl') || 'http://127.0.0.1:3000')}" target="_blank" rel="noopener">前往添加渠道 ↗</a>
    </div>`;
    return;
  }

  const rows = d.channels
    .map((c) => {
      let badge = '<span class="badge mute">未探测</span>';
      if (c.status !== 1) badge = `<span class="badge mute">${esc(c.statusLabel)}</span>`;
      else if (c.lastOk === true) badge = '<span class="badge ok"><i class="dot" style="width:6px;height:6px;box-shadow:none"></i>正常</span>';
      else if (c.lastOk === false) badge = '<span class="badge bad"><i class="dot bad" style="width:6px;height:6px;box-shadow:none"></i>异常</span>';

      const up = c.uptime24h;
      const upColor = up === null ? 'var(--muted)' : up >= 99 ? 'var(--ok)' : up >= 90 ? 'var(--warn)' : 'var(--bad)';
      const upBar =
        up === null
          ? '<span style="color:var(--muted);font-size:12px">—</span>'
          : `<div class="bar"><i style="width:${Math.max(2, up)}%;background:${upColor}"></i></div><span class="num" style="color:${upColor}">${up}%</span>`;

      const lat = c.avgMs24h === null ? '—' : `<span style="font-variant-numeric:tabular-nums">${c.avgMs24h}<small style="color:var(--muted)">ms</small></span>`;
      return `<tr>
        <td>
          <div class="ch-name">${esc(c.name)} ${c.tag ? `<span class="tag">${esc(c.tag)}</span>` : ''}</div>
          <div style="font-size:11.5px;color:var(--muted);margin-top:2px">#${c.id} · ${esc(c.group)} · ${esc(c.baseUrl || '类型 ' + c.type)}</div>
        </td>
        <td>${badge}</td>
        <td><div class="uptime">${upBar}</div><div style="font-size:11px;color:var(--muted);margin-top:3px">${c.checks24h} 次探测</div></td>
        <td>${lat}<div style="font-size:11px;color:var(--muted)">${fmtAgo(c.lastCheckAt)}</div></td>
        <td>${sparkline(c.samples)}</td>
        <td><span style="font-variant-numeric:tabular-nums">${c.modelCount}</span> <span style="color:var(--muted);font-size:11.5px">个模型</span></td>
        <td><button class="btn sm" data-probe="${c.id}">单测</button></td>
      </tr>`;
    })
    .join('');

  wrap.innerHTML = `<div style="overflow:auto"><table class="ch-table">
    <thead><tr><th>渠道</th><th>状态</th><th>24h 可用率</th><th>平均延迟</th><th>延迟趋势</th><th>覆盖</th><th></th></tr></thead>
    <tbody>${rows}</tbody></table></div>`;

  $$('[data-probe]', wrap).forEach((b) =>
    b.addEventListener('click', async () => {
      b.disabled = true;
      b.textContent = '探测中…';
      try {
        const r = await api('/api/status/probe/' + b.dataset.probe, { method: 'POST' });
        renderStatus(r.snapshot);
        toast(r.result?.ok ? `连通正常 ${r.result.ms}ms` : `探测失败：${r.result?.note || '不可达'}`);
      } catch (e) {
        toast('探测失败：' + e.message);
      }
    })
  );
}

async function loadStatus() {
  try {
    const d = await api('/api/status');
    renderStatus(d);
  } catch (e) {
    $('#channelsWrap').innerHTML = `<div class="empty"><div class="ico">🔌</div><h4>无法连接本地服务</h4><p>${esc(e.message)}</p></div>`;
  }
}

$('#refreshBtn').addEventListener('click', async () => {
  const b = $('#refreshBtn');
  b.disabled = true;
  b.textContent = '刷新中…';
  await loadStatus();
  b.disabled = false;
  b.textContent = '立即刷新';
  toast('已刷新');
});

function scheduleStatus() {
  clearInterval(state.timer);
  state.timer = setInterval(() => {
    if (state.view === 'status' && $('#autoRefresh').checked) loadStatus();
  }, 10000);
}

/* ---------------- 19 针探测 ---------------- */
const modes = {
  quick: { hint: '抽取 8 项关键探针，约 1~2 分钟，Token 消耗最低' },
  full: { hint: '覆盖全部 19 项，长前缀缓存按 900 tok 复读' },
  deep: { hint: '全部 19 项 + 3400 tok 长前缀缓存终审，耗时与消耗最高' },
};

$('#modeSeg').addEventListener('click', (e) => {
  const b = e.target.closest('button');
  if (!b) return;
  $$('#modeSeg button').forEach((x) => x.classList.remove('on'));
  b.classList.add('on');
  state.mode = b.dataset.mode;
  $('#modeHint').textContent = modes[state.mode].hint;
});

// 记住 Base URL / 模型
const savedBase = localStorage.getItem('probeBase') || '';
const savedModel = localStorage.getItem('probeModel') || '';
$('#pBaseUrl').value = savedBase;
$('#pModel').value = savedModel;
$('#lBaseUrl').value = savedBase;
$('#lModel').value = savedModel;
['pBaseUrl', 'pModel'].forEach((id) =>
  $('#' + id).addEventListener('change', () => {
    localStorage.setItem('probeBase', $('#pBaseUrl').value.trim());
    localStorage.setItem('probeModel', $('#pModel').value.trim());
  })
);

$('#syncModelsBtn').addEventListener('click', async () => {
  const baseUrl = $('#pBaseUrl').value.trim();
  const apiKey = $('#pApiKey').value.trim();
  if (!baseUrl || !apiKey) return toast('请先填写地址与 Key');
  const b = $('#syncModelsBtn');
  b.disabled = true;
  b.textContent = '…';
  try {
    const r = await api('/api/models', { method: 'POST', body: JSON.stringify({ baseUrl, apiKey }) });
    if (!r.ok || !r.models?.length) return toast('拉取失败：' + (r.error || '无模型'));
    const sel = $('#pModelList');
    sel.innerHTML = r.models.map((m) => `<option>${esc(m)}</option>`).join('');
    sel.style.display = 'block';
    if (!sel.dataset.bound) {
      sel.dataset.bound = '1';
      sel.addEventListener('change', () => {
        $('#pModel').value = sel.value;
        localStorage.setItem('probeModel', sel.value);
      });
    }
    toast(`已同步 ${r.models.length} 个模型`);
  } catch (e) {
    toast('拉取失败：' + e.message);
  } finally {
    b.disabled = false;
    b.textContent = '同步';
  }
});

function buildProbeList(probes) {
  $('#probeList').innerHTML = probes
    .map(
      (p) => `<div class="pitem" data-idx="${p.index}">
        <div class="pnum">${String(p.index).padStart(2, '0')}</div>
        <div style="min-width:0;flex:1">
          <div class="pt">${esc(p.title)}</div>
          <div class="pe">${esc(p.categoryLabel)} · 权重 ${p.weight}</div>
        </div>
        <div class="ps">等待</div>
      </div>`
    )
    .join('');
}

async function startProbe() {
  const baseUrl = $('#pBaseUrl').value.trim();
  const apiKey = $('#pApiKey').value.trim();
  const model = $('#pModel').value.trim();
  if (!baseUrl || !apiKey || !model) return toast('请填写地址、Key 与模型');

  state.running = true;
  state.ac = new AbortController();
  state.report = null;
  $('#runProbeBtn').disabled = true;
  $('#stopProbeBtn').disabled = false;
  $('#probeIdle').style.display = 'none';
  $('#probeScore').style.display = 'none';
  $('#probeResults').style.display = 'none';
  $('#probeRunning').style.display = '';
  $('#probeBar').style.display = '';
  $('#probeBar').firstElementChild.style.width = '0%';
  $('#runModelTag').textContent = model;
  $('#runStep').textContent = '0 / 19';
  $('#probeList').innerHTML = '<div style="padding:12px;color:var(--muted);font-size:12.5px">正在建立连接…</div>';

  let meta = null;
  try {
    const bank = await api('/api/bank');
    meta = bank.probes;
    const list = state.mode === 'quick' ? meta.filter((p) => [1, 4, 5, 8, 10, 12, 15, 17].includes(p.index)) : meta;
    buildProbeList(list);
    $('#runStep').textContent = '0 / ' + list.length;
  } catch {
    /* ignore */
  }

  const done = new Set();
  let total = state.mode === 'quick' ? 8 : 19;

  try {
    const res = await fetch('/api/probe/run', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ baseUrl, apiKey, model, mode: state.mode }),
      signal: state.ac.signal,
    });
    if (!res.ok) throw new Error((await res.text()).slice(0, 200));
    const reader = res.body.getReader();
    const dec = new TextDecoder();
    let buf = '';
    for (;;) {
      const { done: d, value } = await reader.read();
      if (d) break;
      buf += dec.decode(value, { stream: true });
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i).trim();
        buf = buf.slice(i + 1);
        if (!line) continue;
        let evt;
        try {
          evt = JSON.parse(line);
        } catch {
          continue;
        }
        if (evt.type === 'run_start') {
          total = evt.total;
        } else if (evt.type === 'probe_start') {
          const el = $(`.pitem[data-idx="${evt.index}"]`);
          if (el) {
            el.classList.add('run');
            el.querySelector('.ps').textContent = '执行中';
          }
        } else if (evt.type === 'probe_done') {
          const it = evt.item;
          done.add(it.index);
          const el = $(`.pitem[data-idx="${it.index}"]`);
          if (el) {
            el.classList.remove('run');
            el.classList.add(it.status === 'pass' ? 'done' : it.status === 'warn' ? 'warn' : 'fail');
            el.querySelector('.ps').textContent = `${it.status === 'pass' ? '通过' : it.status === 'warn' ? '警告' : '失败'} · ${it.latency}ms`;
            el.querySelector('.pe').textContent = it.evidence.slice(0, 64);
          }
          $('#probeBar').firstElementChild.style.width = Math.round((done.size / total) * 100) + '%';
          $('#runStep').textContent = `${done.size} / ${total}`;
        } else if (evt.type === 'run_done') {
          state.report = evt.report;
          renderReport(evt.report);
        } else if (evt.type === 'error') {
          toast('探测异常：' + evt.message);
        }
      }
    }
  } catch (e) {
    if (e.name !== 'AbortError') toast('探测中断：' + e.message);
  } finally {
    state.running = false;
    $('#runProbeBtn').disabled = false;
    $('#stopProbeBtn').disabled = true;
    $('#pApiKey').value = ''; // 测完即焚
    if (!state.report && !done.size) {
      $('#probeRunning').style.display = 'none';
      $('#probeIdle').style.display = '';
    }
  }
}

$('#runProbeBtn').addEventListener('click', startProbe);
$('#stopProbeBtn').addEventListener('click', () => {
  state.ac?.abort();
  toast('已请求停止');
});

function renderReport(report) {
  const s = report.summary;
  $('#probeRunning').style.display = 'none';
  $('#probeScore').style.display = '';
  $('#probeResults').style.display = '';

  $('#scoreNum').textContent = s.score;
  $('#scoreGrade').textContent = s.grade;
  const color = s.score >= 85 ? '#15a34a' : s.score >= 70 ? '#4f46e5' : s.score >= 55 ? '#d97706' : '#dc2626';
  $('#dialArc').setAttribute('stroke', color);
  const circ = 289;
  $('#dialArc').setAttribute('stroke-dashoffset', String(circ - (circ * Math.min(100, s.score)) / 100));
  $('#scoreNum').style.color = color;
  $('#scoreGrade').style.color = color;

  const verdict = s.grade === 'S' ? '优秀 · 原生直连特征明显' : s.grade === 'A' ? '良好 · 协议实现完整' : s.grade === 'B' ? '可用 · 存在少量偏差' : s.grade === 'C' ? '存疑 · 多项不符合规范' : '高风险 · 疑似逆向套壳';
  const vb = $('#scoreVerdict');
  vb.textContent = verdict;
  vb.className = 'badge ' + (s.grade === 'S' || s.grade === 'A' ? 'ok' : s.grade === 'B' ? 'warn' : 'bad');

  $('#mPass').textContent = s.passed;
  $('#mWarn').textContent = s.warned;
  $('#mFail').textContent = s.failed;
  $('#mDur').textContent = (report.durationMs / 1000).toFixed(1) + 's';
  $('#scoreTarget').textContent = `${report.target} · ${report.model} · ${report.mode === 'quick' ? '极速模式' : report.mode === 'deep' ? '深度模式' : '标准模式'} · ${new Date(report.finishedAt).toLocaleString('zh-CN')}`;

  // 表格
  const cats = {};
  for (const it of report.items) {
    (cats[it.categoryLabel || it.category] ||= []).push(it);
  }
  let html = `<thead><tr><th style="width:44px">#</th><th>探针项</th><th style="width:76px">状态</th><th style="width:72px">耗时</th><th>实测证据</th></tr></thead><tbody>`;
  for (const [cat, list] of Object.entries(cats)) {
    html += `<tr class="cat-row"><td colspan="5">${esc(cat)}</td></tr>`;
    for (const it of list) {
      const st = it.status === 'pass' ? '通过' : it.status === 'warn' ? '警告' : it.status === 'skip' ? '跳过' : '失败';
      html += `<tr data-idx="${it.index}" style="cursor:pointer">
        <td style="color:var(--muted);font-variant-numeric:tabular-nums">${String(it.index).padStart(2, '0')}</td>
        <td><b>${esc(it.title)}</b></td>
        <td><span class="st-dot ${it.status}"></span>${st}</td>
        <td class="lat">${it.latency}ms</td>
        <td><div class="ev">${esc(it.evidence)}</div></td>
      </tr>
      <tr class="detail-row" data-detail="${it.index}" style="display:none"><td colspan="5"><div class="de">${esc(it.detail || '无附加细节')}</div>${
        it.metrics ? `<div class="mono-block" style="margin-top:8px">${esc(JSON.stringify(it.metrics, null, 2))}</div>` : ''
      }</td></tr>`;
    }
  }
  html += '</tbody>';
  $('#resultTable').innerHTML = html;
  $$('#resultTable tr[data-idx]').forEach((tr) => {
    tr.addEventListener('click', () => {
      const d = $(`#resultTable tr[data-detail="${tr.dataset.idx}"]`);
      d.style.display = d.style.display === 'none' ? '' : 'none';
    });
  });
}

$('#exportBtn').addEventListener('click', () => {
  if (!state.report) return toast('暂无报告');
  const blob = new Blob([JSON.stringify(state.report, null, 2)], { type: 'application/json' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `probe-${new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-')}.json`;
  a.click();
  URL.revokeObjectURL(a.href);
});

/* ---------------- 峰值压测 ---------------- */
let loadAbort = null;

$('#runLoadBtn').addEventListener('click', async () => {
  const baseUrl = $('#lBaseUrl').value.trim() || $('#pBaseUrl').value.trim();
  const apiKey = $('#lApiKey').value.trim();
  const model = $('#lModel').value.trim() || $('#pModel').value.trim();
  if (!baseUrl || !apiKey || !model) return toast('请填写地址、Key 与模型');

  const max = Number($('#lMaxConc').value);
  const levels = [1, 2, 4];
  if (max >= 8) levels.push(8);
  if (max >= 12) levels.push(12);
  if (max >= 16) levels.push(16);

  const btn = $('#runLoadBtn');
  btn.disabled = true;
  $('#stopLoadBtn').disabled = false;
  $('#loadBar').style.display = '';
  $('#loadChartCard').style.display = '';
  $('#loadBody').innerHTML = '<div style="color:var(--muted);font-size:13px;padding:8px">正在准备…</div>';
  $('#loadChart').innerHTML = '';
  loadAbort = new AbortController();
  const rows = [];

  try {
    const res = await fetch('/api/probe/load', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ baseUrl, apiKey, model, levels, maxTokens: Number($('#lMaxTokens').value) || 200 }),
      signal: loadAbort.signal,
    });
    const reader = res.body.getReader();
    const dec = new TextDecoder();
    let buf = '';
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i).trim();
        buf = buf.slice(i + 1);
        if (!line) continue;
        let evt;
        try {
          evt = JSON.parse(line);
        } catch {
          continue;
        }
        if (evt.type === 'level_start') {
          $('#loadStage').textContent = `并发 ${evt.concurrency} 测试中…`;
          $('#loadBar').firstElementChild.style.width = Math.round((rows.length / levels.length) * 100) + '%';
        } else if (evt.type === 'level_done') {
          rows.push(evt.row);
          renderLoadTable(rows, null);
          drawLoadChart(rows);
        } else if (evt.type === 'load_done') {
          renderLoadTable(evt.report.rows, evt.report.peak);
          drawLoadChart(evt.report.rows);
          $('#loadBar').firstElementChild.style.width = '100%';
          $('#loadStage').textContent = evt.report.peak ? `峰值 ${evt.report.peak.throughput} tok/s @ ${evt.report.peak.concurrency} 并发` : '完成';
        } else if (evt.type === 'error') {
          toast('压测异常：' + evt.message);
        }
      }
    }
  } catch (e) {
    if (e.name !== 'AbortError') toast('压测中断：' + e.message);
  } finally {
    btn.disabled = false;
    $('#stopLoadBtn').disabled = true;
    $('#lApiKey').value = '';
  }
});

$('#stopLoadBtn').addEventListener('click', () => {
  loadAbort?.abort();
  toast('已请求停止');
});

function renderLoadTable(rows, peak) {
  if (!rows.length) return;
  const html = `<table class="lv-table">
    <thead><tr><th>并发</th><th>成功</th><th>TTFT P50</th><th>TTFT P95</th><th>输出 tok/s</th><th>总输出</th></tr></thead><tbody>
    ${rows
      .map(
        (r) => `<tr class="${peak && peak.concurrency === r.concurrency ? 'peak' : ''}">
        <td><b>${r.concurrency}</b></td>
        <td>${r.success}/${r.total} <span style="color:var(--muted);font-size:11.5px">(${r.successRate}%)</span></td>
        <td>${r.ttftP50 ?? '—'}${r.ttftP50 ? 'ms' : ''}</td>
        <td>${r.ttftP95 ?? '—'}${r.ttftP95 ? 'ms' : ''}</td>
        <td style="color:${peak && peak.concurrency === r.concurrency ? 'var(--accent)' : 'inherit'};font-weight:${peak && peak.concurrency === r.concurrency ? 700 : 400}">${r.throughput}</td>
        <td>${r.totalTokens}</td>
      </tr>`
      )
      .join('')}
    </tbody></table>
    ${rows.some((r) => r.errors?.length) ? `<div style="margin-top:10px;font-size:12px;color:var(--bad)">错误样本：${rows.flatMap((r) => r.errors).slice(0, 3).map(esc).join(' · ')}</div>` : ''}`;
  $('#loadBody').innerHTML = html;
}

function drawLoadChart(rows) {
  const box = $('#loadChart');
  if (!rows.length) return;
  const W = Math.max(520, box.clientWidth || 640);
  const H = 220;
  const pad = { l: 46, r: 46, t: 18, b: 30 };
  const iw = W - pad.l - pad.r;
  const ih = H - pad.t - pad.b;
  const maxTp = Math.max(...rows.map((r) => r.throughput), 1) * 1.15;
  const xs = (i) => pad.l + (rows.length === 1 ? iw / 2 : (i / (rows.length - 1)) * iw);
  const ys = (v, max) => pad.t + ih - (v / max) * ih;

  const tpPts = rows.map((r, i) => `${xs(i)},${ys(r.throughput, maxTp)}`).join(' ');
  const area = `${pad.l},${pad.t + ih} ${tpPts} ${xs(rows.length - 1)},${pad.t + ih}`;

  let g = `<svg viewBox="0 0 ${W} ${H}" width="100%" height="${H}" style="display:block">
    <defs><linearGradient id="g1" x1="0" y1="0" x2="0" y2="1"><stop offset="0%" stop-color="#4f46e5" stop-opacity=".18"/><stop offset="100%" stop-color="#4f46e5" stop-opacity="0"/></linearGradient></defs>`;
  for (let i = 0; i <= 4; i++) {
    const y = pad.t + (ih / 4) * i;
    g += `<line x1="${pad.l}" y1="${y}" x2="${W - pad.r}" y2="${y}" stroke="#eef0f4" stroke-width="1"/>`;
    g += `<text x="${pad.l - 8}" y="${y + 3.5}" font-size="9.5" fill="#9aa1b0" text-anchor="end">${Math.round((maxTp / 4) * (4 - i))}</text>`;
  }
  g += `<polygon points="${area}" fill="url(#g1)"/>`;
  g += `<polyline points="${tpPts}" fill="none" stroke="#4f46e5" stroke-width="2.4" stroke-linejoin="round"/>`;
  rows.forEach((r, i) => {
    g += `<circle cx="${xs(i)}" cy="${ys(r.throughput, maxTp)}" r="4.5" fill="#fff" stroke="#4f46e5" stroke-width="2.4"/>`;
    g += `<text x="${xs(i)}" y="${H - 8}" font-size="10.5" fill="#8b93a3" text-anchor="middle">${r.concurrency}</text>`;
  });
  g += `<text x="${W - pad.r}" y="${pad.t - 4}" font-size="10" fill="#8b93a3" text-anchor="end">并发数</text>`;
  g += '</svg>';
  box.innerHTML = g;
}

/* ---------------- 设置 ---------------- */
async function loadConfig() {
  const r = await api('/api/config');
  $('#sDbPath').value = r.config.newApiDb || '';
  $('#sInterval').value = r.config.intervalSec || 180;
  $('#sApiUrl').value = r.config.newApiUrl || 'http://127.0.0.1:3000';
  $('#consoleLink').href = r.config.newApiUrl || 'http://127.0.0.1:3000';
  localStorage.setItem('newapiUrl', r.config.newApiUrl || 'http://127.0.0.1:3000');
}

$('#saveConfigBtn').addEventListener('click', async () => {
  const btn = $('#saveConfigBtn');
  btn.disabled = true;
  try {
    const r = await api('/api/config', {
      method: 'POST',
      body: JSON.stringify({
        newApiDb: $('#sDbPath').value.trim(),
        intervalSec: Number($('#sInterval').value) || 180,
        newApiUrl: $('#sApiUrl').value.trim(),
      }),
    });
    $('#consoleLink').href = r.config.newApiUrl;
    localStorage.setItem('newapiUrl', r.config.newApiUrl);
    renderStatus(r.snapshot);
    $('#cfgMsg').textContent = '已保存 · ' + new Date().toLocaleTimeString('zh-CN');
    toast('设置已保存');
  } catch (e) {
    toast('保存失败：' + e.message);
  } finally {
    btn.disabled = false;
  }
});

/* ---------------- 启动 ---------------- */
loadStatus();
loadConfig().catch(() => {});
scheduleStatus();
const initial = location.hash.slice(1);
if (['probe', 'load', 'settings'].includes(initial)) activate(initial);
