// 录音页演示：复现“第 2 段没存成 → 保留第 3 段 → 马上重试第 2 段”，
// 并通过合成闸门确定性制造两次整场合成乱序完成，截图/下载留证。
//
// 有 Docker 时：`docker compose up --build` 后用浏览器打开 http://localhost:8000 即可手动演示；
// 本脚本会自行拉起与 Dockerfile CMD 相同的 gunicorn 入口（-w 2 --threads 4），
// 用注入的合成音源 + 合成闸门自动演示同一修复场景。
// 运行：node selftest/demo-merge.mjs
// 可用环境变量：E2E_PORT、PLAYWRIGHT_MODULE、CHROME_BIN。
// 产物：selftest/artifacts/demo-merge/ 下的截图、WAV 与 demo-summary.json。

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { analyzeWavFile } from './analyze-wav.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const OUT = path.join(__dirname, 'artifacts', 'demo-merge');
fs.mkdirSync(OUT, { recursive: true });

const PORT = process.env.E2E_PORT || '8125';
const BASE = `http://127.0.0.1:${PORT}`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const LOCAL_PW_MODULE = '/tmp/pwtools/node_modules/playwright/index.mjs';

async function loadPlaywright() {
  if (process.env.PLAYWRIGHT_MODULE) return import(process.env.PLAYWRIGHT_MODULE);
  try {
    return await import('playwright');
  } catch {
    if (fs.existsSync(LOCAL_PW_MODULE)) return import(LOCAL_PW_MODULE);
    throw new Error('找不到 playwright：npm install playwright && npx playwright install chromium，或设置 PLAYWRIGHT_MODULE');
  }
}

function findLocalChrome() {
  if (process.env.CHROME_BIN && fs.existsSync(process.env.CHROME_BIN)) return process.env.CHROME_BIN;
  const root = '/tmp/pw-browsers';
  if (!fs.existsSync(root)) return undefined;
  for (const name of fs.readdirSync(root)) {
    const cand = path.join(root, name, 'chrome-linux', 'headless_shell');
    if (fs.existsSync(cand)) return cand;
  }
  return undefined;
}

function collectLibDirs() {
  const dirs = new Set();
  const walk = (dir, depth) => {
    if (depth > 4 || !fs.existsSync(dir)) return;
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    let hasSo = false;
    for (const e of entries) {
      if (e.isFile() && e.name.includes('.so')) { hasSo = true; break; }
    }
    if (hasSo) dirs.add(dir);
    for (const e of entries) {
      if (e.isDirectory() && !e.name.startsWith('.')) walk(path.join(dir, e.name), depth + 1);
    }
  };
  walk('/tmp/pwlibs', 0);
  return [...dirs];
}

const { chromium } = await loadPlaywright();
const CHROME_BIN = findLocalChrome();
const libDirs = collectLibDirs();
console.log(`[demo] base=${BASE} chrome=${CHROME_BIN || '(playwright 默认)'}`);

// 与 Dockerfile CMD 相同的入口/参数（容器内绑 0.0.0.0:8000；演示绑回环端口）
const pyPath = [
  process.env.PYTHONPATH || '',
  ROOT,
  '/tmp/pylibs/usr/lib/python3/dist-packages',
  '/tmp/pyuser/lib/python3.11/site-packages',
].filter(Boolean).join(':');
const server = spawn('python3', ['-m', 'gunicorn', 'app.server:app', '-b', `127.0.0.1:${PORT}`, '--workers', '2', '--threads', '4', '--timeout', '60', '--access-logfile', '-', '--error-logfile', '-'], {
  cwd: ROOT,
  env: { ...process.env, PYTHONPATH: pyPath },
});
server.stdout.on('data', (d) => process.stdout.write(`[gunicorn] ${d}`));
server.stderr.on('data', (d) => process.stderr.write(`[gunicorn] ${d}`));

const evidence = { steps: [], checks: [] };
function record(step, detail = {}) {
  evidence.steps.push({ t: new Date().toISOString(), step, ...detail });
  console.log(`[demo] ${step} ${JSON.stringify(detail)}`);
}
function check(name, cond, detail = '') {
  evidence.checks.push({ name, ok: Boolean(cond), detail: String(detail) });
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${detail ? ` :: ${detail}` : ''}`);
}

async function waitFor(fn, { timeout = 20000, interval = 120, label = 'condition' } = {}) {
  const deadline = Date.now() + timeout;
  let lastErr;
  while (Date.now() < deadline) {
    try {
      const v = await fn();
      if (v) return v;
    } catch (err) { lastErr = err; }
    await sleep(interval);
  }
  throw new Error(`等待超时：${label}${lastErr ? `（${lastErr.message}）` : ''}`);
}

// 每段不同频率的假麦克风：第 1/2/3 段分别为 250/1000/1500 Hz
function toneStubInit() {
  return () => {
    const freqs = [250, 1000, 1500];
    let call = 0;
    Object.defineProperty(navigator.mediaDevices, 'getUserMedia', {
      configurable: true,
      value: async function getUserMedia() {
        const n = (call += 1);
        const freq = freqs[(n - 1) % freqs.length];
        const Ctx = window.AudioContext || window.webkitAudioContext;
        const actx = new Ctx();
        const dest = actx.createMediaStreamDestination();
        const osc = actx.createOscillator();
        osc.type = 'sine';
        osc.frequency.value = freq;
        const gain = actx.createGain();
        gain.gain.value = 0.9;
        osc.connect(gain);
        gain.connect(dest);
        osc.start();
        return dest.stream;
      },
    });
  };
}

let browser;
try {
  await waitFor(async () => {
    try { return (await fetch(`${BASE}/healthz`)).ok; } catch { return false; }
  }, { label: 'gunicorn 健康检查', timeout: 30000 });

  const launchEnv = { ...process.env };
  const launchOptions = {
    headless: true,
    args: ['--no-sandbox', '--disable-dev-shm-usage', '--disable-gpu', '--disable-breakpad', '--autoplay-policy=no-user-gesture-required'],
    env: launchEnv,
  };
  if (CHROME_BIN) launchOptions.executablePath = CHROME_BIN;
  if (libDirs.length) launchEnv.LD_LIBRARY_PATH = libDirs.join(':');
  if (fs.existsSync('/tmp/fakehome')) {
    launchEnv.HOME = '/tmp/fakehome';
    launchEnv.XDG_CACHE_HOME = '/tmp/xdg-cache';
    if (fs.existsSync('/tmp/pwlibs/usr/share')) launchEnv.XDG_DATA_HOME = '/tmp/pwlibs/usr/share';
  }
  browser = await chromium.launch(launchOptions);
  const context = await browser.newContext({ viewport: { width: 1360, height: 1024 } });
  await context.addInitScript(toneStubInit());
  await context.grantPermissions(['microphone'], { origin: BASE }).catch(() => {});
  const page = await context.newPage();
  const pageErrors = [];
  page.on('pageerror', (e) => pageErrors.push(`pageerror: ${e.message}`));
  page.on('console', (m) => { if (m.type() === 'error') pageErrors.push(`console.error: ${m.text()}`); });

  const oralState = () => page.evaluate(() => window.ORAL.state());
  const panel = () => page.evaluate(() => ({
    state: document.getElementById('playerBox').dataset.mergeState,
    badge: document.getElementById('mergeSegNumbers').textContent,
    version: document.getElementById('mergeVersion').textContent,
    text: document.getElementById('mergeStatusText').textContent,
    playerSrc: document.getElementById('mergedPlayer').src,
    dlHref: document.getElementById('btnDownload').href,
  }));
  const waitPanel = (state) => waitFor(async () => (await panel()).state === state ? true : null, { label: `面板 ${state}` });
  const jobGen = async (seqs) => {
    const v = (await oralState()).merge;
    const job = v.jobs.find((j) => JSON.stringify(j.seqs) === JSON.stringify(seqs));
    if (!job) throw new Error(`找不到任务 [${seqs.join(',')}]：${v.jobs.map((j) => `[${j.seqs}]${j.status}`).join(' ')}`);
    return job.gen;
  };

  async function recordToReview(seq, ms) {
    await page.click('#btnStart');
    await waitFor(async () => (await oralState()).liveSeq === seq, { label: `live ${seq}` });
    await sleep(ms);
    await page.click('#btnStopKeep');
    await waitFor(async () => (await oralState()).segments.find((x) => x.seq === seq && x.status === 'review'), { label: `review ${seq}` });
  }
  async function keep(seq) {
    await page.click(`.seg-card[data-seq="${seq}"] [data-action="keep"]`);
    await waitFor(async () => (await oralState()).segments.find((x) => x.seq === seq && x.status === 'saved'), { label: `saved ${seq}` });
  }
  async function download(name) {
    const outPath = path.join(OUT, name);
    const [dl] = await Promise.all([
      page.waitForEvent('download', { timeout: 15000 }),
      page.click('#btnDownload'),
    ]);
    await dl.saveAs(outPath);
    return outPath;
  }
  const shot = (name) => page.screenshot({ path: path.join(OUT, name), fullPage: true });

  // —— 打开录音页 ——
  await page.goto(BASE + '/', { waitUntil: 'domcontentloaded' });
  await waitFor(() => page.evaluate(() => Boolean(window.ORAL)), { label: 'ORAL' });
  await waitFor(async () => /可以开录|不能开录/.test(await page.textContent('#capBadgeText') || ''), { label: '徽标' });
  await sleep(600);
  await shot('01-initial.png');
  record('打开录音页', { badge: await page.textContent('#capBadgeText') });

  // —— 第 1 段保留 → v1=[1] ——
  await recordToReview(1, 1100);
  await keep(1);
  await waitFor(async () => (await oralState()).merged?.hasUrl, { label: 'v1 url' });
  await waitPanel('ready');
  await sleep(500);
  await shot('02-v1-seg1.png');
  const dl1 = await download('demo-v1-seg1.wav');
  const a1 = analyzeWavFile(dl1);
  check('第 1 段 v1 为 250Hz 单段', a1.dominantFreq === 250, `dom=${a1.dominantFreq}, dur=${a1.durationSec.toFixed(2)}`);
  record('第 1 段保留，v1 就绪', { badge: (await panel()).badge, file: path.basename(dl1) });

  // —— 第 2 段：保存故障（模拟“第 2 段没存成”）——
  await recordToReview(2, 1100);
  await page.evaluate(() => window.ORAL.armSaveFault());
  await page.click('.seg-card[data-seq="2"] [data-action="keep"]');
  await waitFor(async () => (await oralState()).segments.find((x) => x.seq === 2 && x.status === 'failed'), { label: 'seg2 failed' });
  await page.evaluate(() => window.ORAL.disarmSaveFault());
  await sleep(300);
  await shot('03-seg2-save-failed.png');
  check('第 2 段进入保存失败卡（含重试按钮）', Boolean(await page.$('.seg-card[data-seq="2"] [data-action="retry"]')));
  record('第 2 段保存失败', { reason: await page.textContent('.seg-card[data-seq="2"] .seg-error') });

  // —— 第 3 段保留；武装合成闸门：A=[1,3] 挂起 ——
  await recordToReview(3, 1100);
  await page.evaluate(() => window.ORAL.mergeArm({ hold: true }));
  await keep(3);
  const genA = await jobGen([1, 3]);
  await waitFor(async () => (await oralState()).merge.jobs.find((j) => j.gen === genA)?.status === 'running', { label: 'A running' });

  // —— 马上重试第 2 段 → B=[1,2,3] 挂起 ——
  await page.click('.seg-card[data-seq="2"] [data-action="retry"]');
  await waitFor(async () => (await oralState()).segments.find((x) => x.seq === 2 && x.status === 'saved'), { label: 'seg2 retried' });
  const genB = await jobGen([1, 2, 3]);
  await waitFor(async () => (await oralState()).merge.jobs.find((j) => j.gen === genB)?.status === 'running', { label: 'B running' });
  await waitFor(async () => (await page.evaluate(() => window.ORAL.mergeGates())).length >= 2, { label: '两闸门' });
  await waitPanel('updating');
  await sleep(500);
  await shot('04-updating-old-version-usable.png');
  const during = await panel();
  check('合成期间徽章仍标当前成品段号 1', during.badge === '1', during.badge);
  check('合成期间提示新稿将含 1、2、3 且旧版可用',
    /新稿将包含第 1、2、3 段/.test(during.text) && /仍可正常回听和下载/.test(during.text), during.text.slice(0, 120));
  const dlDuring = await download('demo-during-update-v1.wav');
  const aDuring = analyzeWavFile(dlDuring);
  check('合成期间下载链接可用且得到旧版 v1（250Hz）', aDuring.dominantFreq === 250, `dom=${aDuring.dominantFreq}`);
  record('两次合成在途，旧成品仍可下载', { genA, genB, badge: during.badge });

  // —— 乱序结算：新稿 B 先完成并整体切换 ——
  await page.evaluate((g) => window.ORAL.mergeResolve(g), genB);
  await waitPanel('ready');
  await waitFor(async () => (await oralState()).merge.jobs.find((j) => j.gen === genB)?.status === 'committed', { label: 'B committed' });
  await waitFor(async () => {
    const d = await page.$eval('#mergedPlayer', (p) => (Number.isFinite(p.duration) ? p.duration : null));
    return d && d > 2.5;
  }, { label: '三段时长' });
  await sleep(500);
  await shot('05-new-version-123.png');
  const switched = await panel();
  check('新版就绪：徽章切换为 1、2、3', switched.badge === '1、2、3', switched.badge);
  check('播放器与下载指向同一新 blob', switched.playerSrc === switched.dlHref && /^blob:/.test(switched.dlHref));
  const dlNew = await download('demo-new-123.wav');
  const aNew = analyzeWavFile(dlNew);
  // 按时间轴三分段核对频率轨迹（250→1000→1500），证明三段齐全且顺序正确
  const medianOf = (arr) => {
    const v = arr.map((f) => f.freq).sort((x, y) => x - y);
    return v.length ? v[Math.floor(v.length / 2)] : 0;
  };
  const Tn = aNew.durationSec;
  const m1 = medianOf(aNew.freqTrack.filter((f) => f.t >= 0.08 * Tn && f.t <= 0.30 * Tn));
  const m2 = medianOf(aNew.freqTrack.filter((f) => f.t >= 0.40 * Tn && f.t <= 0.62 * Tn));
  const m3 = medianOf(aNew.freqTrack.filter((f) => f.t >= 0.72 * Tn && f.t <= 0.94 * Tn));
  const tonesOk = aNew.sampleRate === 16000 && m1 > 180 && m1 < 340 && m2 > 700 && m2 < 1300 && m3 > 1100 && m3 < 1900;
  check('新稿按录制顺序含 250/1000/1500 三段（第 2 段已补回）', tonesOk,
    `dur=${Tn.toFixed(2)} medians=${m1.toFixed(0)}/${m2.toFixed(0)}/${m3.toFixed(0)}`);
  record('新稿 B 先完成并切换', { genB, badge: switched.badge, file: path.basename(dlNew), duration: aNew.durationSec.toFixed(3) });

  // —— 旧稿 A 迟到完成：必须被隔离，页面与文件不变 ——
  const urlBefore = switched.dlHref;
  await page.evaluate((g) => window.ORAL.mergeResolve(g), genA);
  await waitFor(async () => (await oralState()).merge.jobs.find((j) => j.gen === genA)?.status === 'stale-success', { label: 'A stale' });
  await sleep(500);
  await shot('06-after-stale-old-arrived.png');
  const after = await panel();
  const view = (await oralState()).merge;
  check('旧稿迟到被计为 staleSuccessDiscarded', view.stats.staleSuccessDiscarded >= 1, JSON.stringify(view.stats));
  check('旧稿迟到后徽章/链接/状态均不变', after.badge === '1、2、3' && after.dlHref === urlBefore && after.state === 'ready',
    JSON.stringify({ badge: after.badge, state: after.state }));
  const dlAfter = await download('demo-after-stale.wav');
  check('旧稿迟到前后下载字节一致', fs.readFileSync(dlNew).equals(fs.readFileSync(dlAfter)),
    `${fs.statSync(dlNew).size} vs ${fs.statSync(dlAfter).size}`);
  record('旧稿 A 迟到被隔离', { stats: view.stats });

  check('全程无页面错误', pageErrors.length === 0, pageErrors.slice(0, 5).join(' | '));
  evidence.pageErrors = pageErrors;
  evidence.summary = {
    checks: evidence.checks.length,
    passed: evidence.checks.filter((c) => c.ok).length,
    screenshots: fs.readdirSync(OUT).filter((f) => f.endsWith('.png')),
    wavs: fs.readdirSync(OUT).filter((f) => f.endsWith('.wav')),
  };
  fs.writeFileSync(path.join(OUT, 'demo-summary.json'), JSON.stringify(evidence, null, 2));
  console.log(`\n[demo] 完成：${evidence.summary.passed}/${evidence.summary.checks} 项断言通过；产物在 ${OUT}`);

  await context.close();
  await browser.close();
  server.kill('SIGTERM');
  await sleep(400);
  const failed = evidence.checks.filter((c) => !c.ok);
  process.exit(failed.length === 0 && pageErrors.length === 0 ? 0 : 1);
} catch (err) {
  console.error('[demo] 失败：', err);
  evidence.fatal = String(err?.stack || err);
  try { fs.writeFileSync(path.join(OUT, 'demo-summary.json'), JSON.stringify(evidence, null, 2)); } catch {}
  if (browser) await browser.close().catch(() => {});
  server.kill('SIGKILL');
  process.exit(1);
}
