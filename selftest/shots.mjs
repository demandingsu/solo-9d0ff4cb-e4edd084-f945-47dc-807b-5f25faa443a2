// 生成录音页各状态截图（人工核对 UI / 作为演示证据）。
// node selftest/shots.mjs
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const ART = path.join(__dirname, 'artifacts', 'shots');
fs.mkdirSync(ART, { recursive: true });

const PORT = '8124';
const BASE = `http://127.0.0.1:${PORT}`;
const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || '/tmp/pwtools/node_modules/playwright/index.mjs');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitEval(page, fn, label, timeout = 20000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (await page.evaluate(fn)) return;
    await sleep(120);
  }
  throw new Error(`等待超时：${label}`);
}

const pyPath = [
  process.env.PYTHONPATH || '',
  ROOT,
  '/tmp/pylibs/usr/lib/python3/dist-packages',
  '/tmp/pyuser/lib/python3.11/site-packages',
].filter(Boolean).join(':');
const server = spawn('python3', ['-m', 'gunicorn', 'app.server:app', '-b', `127.0.0.1:${PORT}`, '--workers', '1', '--threads', '2'], {
  cwd: ROOT,
  env: { ...process.env, PYTHONPATH: pyPath, PYTHONUSERBASE: '/tmp/pyuser' },
  stdio: 'ignore',
});
process.on('exit', () => server.kill('SIGKILL'));

for (let i = 0; i < 60; i += 1) {
  try { if ((await fetch(`${BASE}/healthz`)).ok) break; } catch { /* wait */ }
  await sleep(300);
}

const libDirs = ['/tmp/pwlibs/lib/x86_64-linux-gnu', '/tmp/pwlibs/usr/lib/x86_64-linux-gnu', '/tmp/pwlibs/usr/lib', '/tmp/pwlibs/lib']
  .filter((p) => fs.existsSync(p));
const browser = await chromium.launch({
  executablePath: process.env.CHROME_BIN || '/tmp/pw-browsers/chromium_headless_shell-1148/chrome-linux/headless_shell',
  headless: true,
  args: ['--no-sandbox', '--disable-dev-shm-usage', '--disable-gpu', '--autoplay-policy=no-user-gesture-required'],
  env: {
    ...process.env,
    LD_LIBRARY_PATH: libDirs.join(':'),
    HOME: '/tmp/fakehome',
    XDG_CACHE_HOME: '/tmp/xdg-cache',
    XDG_DATA_HOME: '/tmp/pwlibs/usr/share',
  },
});
const context = await browser.newContext({ viewport: { width: 1360, height: 1000 }, deviceScaleFactor: 1 });
await context.addInitScript(() => {
  const freqs = [250, 1000];
  let call = 0;
  Object.defineProperty(navigator.mediaDevices, 'getUserMedia', {
    configurable: true,
    value: async () => {
      const freq = freqs[(call += 1) - 1] || 440;
      const Ctx = window.AudioContext || window.webkitAudioContext;
      const actx = new Ctx();
      const dest = actx.createMediaStreamDestination();
      const osc = actx.createOscillator();
      osc.frequency.value = freq;
      const g = actx.createGain(); g.gain.value = 0.9;
      osc.connect(g); g.connect(dest); osc.start();
      return dest.stream;
    },
  });
});
await context.grantPermissions(['microphone'], { origin: BASE });
const page = await context.newPage();
await page.goto(BASE + '/', { waitUntil: 'domcontentloaded' });
await waitEval(page, () => Boolean(window.ORAL), 'ORAL');
await page.waitForSelector('#btnStart:not([disabled])');
await sleep(400);
await page.screenshot({ path: path.join(ART, '01-initial.png'), fullPage: true });

// 录制中
await page.click('#btnStart');
await waitEval(page, () => window.ORAL.state().liveSeq === 1, 'live1');
await sleep(900);
await page.screenshot({ path: path.join(ART, '02-recording.png'), fullPage: true });

// 停止 → 试听确认卡
await page.click('#btnStopKeep');
await page.waitForSelector('.seg-card[data-status="review"]');
await sleep(300);
await page.screenshot({ path: path.join(ART, '03-review.png'), fullPage: true });

// 保留第 1 段，再录第 2 段并保留
await page.click('.seg-card[data-seq="1"] [data-action="keep"]');
await waitEval(page, () => window.ORAL.state().segments.filter((s) => s.status === 'saved').length === 1, 'saved1');
await page.click('#btnStart');
await waitEval(page, () => window.ORAL.state().liveSeq === 2, 'live2');
await sleep(1200);
await page.click('#btnStopKeep');
await page.waitForSelector('.seg-card[data-seq="2"][data-status="review"]');
await page.click('.seg-card[data-seq="2"] [data-action="keep"]');
await waitEval(page, () => window.ORAL.state().merged !== null, 'merged');
await waitEval(page, () => document.getElementById('mergeSegNumbers').textContent === '1、2', 'badge 1、2');
await sleep(600);
await page.screenshot({ path: path.join(ART, '04-saved-session.png'), fullPage: true });

// 刷新后恢复
await page.reload({ waitUntil: 'domcontentloaded' });
await waitEval(page, () => Boolean(window.ORAL), 'ORAL reload');
await page.waitForSelector('#restoreBanner:not([hidden])');
await waitEval(page, () => window.ORAL.state().segments.filter((s) => s.status === 'saved').length === 2, 'restored2');
await waitEval(page, () => document.getElementById('mergeSegNumbers').textContent === '1、2', '刷新后 badge 1、2');
await sleep(600);
await page.screenshot({ path: path.join(ART, '05-after-refresh.png'), fullPage: true });

console.log('SHOTS_OK', ART);
await browser.close();
server.kill('SIGTERM');
setTimeout(() => process.exit(0), 300);
