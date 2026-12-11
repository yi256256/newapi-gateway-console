// 统一启动器：拉起 New API + 演示网关 + 聚合门户，Ctrl+C 一次性停止
import { spawn } from 'node:child_process';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const DEMO_ONLY = process.argv.includes('--demo');
const NEW_API_PORT = Number(process.env.NEW_API_PORT || 3000);
const PORTAL_PORT = Number(process.env.PORT || 3001);

const children = [];
const isWin = process.platform === 'win32';

function launch(name, cmd, args, cwd, env = {}) {
  const child = spawn(cmd, args, {
    cwd,
    env: { ...process.env, ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
    shell: false,
  });
  const tag = `[${name}]`;
  const pipe = (stream, out) => {
    let buf = '';
    stream.on('data', (d) => {
      buf += d.toString();
      const lines = buf.split(/\r?\n/);
      buf = lines.pop();
      for (const l of lines) if (l.trim()) out.write(`${tag} ${l}\n`);
    });
  };
  pipe(child.stdout, process.stdout);
  pipe(child.stderr, process.stderr);
  child.on('exit', (code) => {
    console.log(`${tag} 已退出 code=${code}`);
  });
  children.push(child);
  return child;
}

async function waitReady(url, timeoutMs = 40000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    try {
      const r = await fetch(url, { signal: AbortSignal.timeout(1500) });
      if (r.ok) return true;
    } catch {
      /* retry */
    }
    await new Promise((r) => setTimeout(r, 700));
  }
  return false;
}

function openBrowser(url) {
  if (isWin) spawn('cmd', ['/c', 'start', '', url], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
  else if (process.platform === 'darwin') spawn('open', [url], { detached: true, stdio: 'ignore' }).unref();
  else spawn('xdg-open', [url], { detached: true, stdio: 'ignore' }).unref();
}

function shutdown() {
  console.log('\n正在停止全部服务…');
  for (const c of children) {
    try {
      if (isWin) spawn('taskkill', ['/F', '/T', '/PID', String(c.pid)], { windowsHide: true, stdio: 'ignore' });
      else c.kill('SIGTERM');
    } catch {
      /* ignore */
    }
  }
  setTimeout(() => process.exit(0), 800);
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

console.log('============================================');
console.log('  本地 API 聚合站');
console.log('============================================\n');

if (!DEMO_ONLY) {
  if (!fs.existsSync(path.join(ROOT, 'new-api.exe'))) {
    console.error('[错误] 未找到 new-api.exe');
    process.exit(1);
  }
  console.log(`[1/3] 启动 New API (端口 ${NEW_API_PORT}) …`);
  launch('new-api', path.join(ROOT, 'new-api.exe'), [], ROOT, {
    PORT: String(NEW_API_PORT),
    // 失败请求也写日志（type=5）：分组可用率 = 成功请求 / (成功 + 上游失败)
    // 默认关闭会导致分母只剩成功数，可用率恒为 100%
    ERROR_LOG_ENABLED: 'true',
  });
  const ok = await waitReady(`http://127.0.0.1:${NEW_API_PORT}/api/status`);
  console.log(ok ? '      New API 就绪' : '      New API 启动超时，仍继续启动门户');
} else {
  console.log('[演示模式] 跳过 New API');
}

console.log('[2/3] 启动演示网关 (端口 3002) …');
launch('mock', process.execPath, [path.join(__dirname, 'mock-gateway.mjs')], __dirname, { MOCK_PORT: '3002' });
await waitReady('http://127.0.0.1:3002/v1/models', 8000);

console.log(`[3/3] 启动聚合门户 (端口 ${PORTAL_PORT}) …`);
launch('portal', process.execPath, [path.join(__dirname, 'server.mjs')], __dirname, { PORT: String(PORTAL_PORT) });
await waitReady(`http://127.0.0.1:${PORTAL_PORT}/api/ping`, 15000);

const portalUrl = `http://127.0.0.1:${PORTAL_PORT}`;
const consoleUrl = `http://127.0.0.1:${NEW_API_PORT}`;
console.log(`
--------------------------------------------
  控制台     ${consoleUrl}
    ├ 分组状态  ${consoleUrl}/gateway-status
    └ 19 针探测 ${consoleUrl}/probe
${DEMO_ONLY ? '' : `  管理员     root / Admin@12345（请登录后修改）`}
  探测引擎   ${portalUrl}  （New API 自动调用，无需手动打开）
--------------------------------------------
  按 Ctrl+C 停止全部服务
`);
if (!process.argv.includes('--no-open') && !process.env.NO_OPEN) openBrowser(DEMO_ONLY ? portalUrl : consoleUrl);

