// 端到端自测：真实 Chromium + 伪造麦克风（按段注入不同频率正弦），
// 验证：能力提示、弃段后续录、旧段晚到数据隔离、保存失败重试/弃用、
// 刷新恢复、顺序无缝合并、刷新前后导出 WAV 字节一致。
//
// 运行（本环境）：node selftest/e2e.mjs
// 依赖：Python+Flask/gunicorn（见 README）、Playwright Chromium、
//       可用 CHROME_BIN 指定浏览器，PLAYWRIGHT_MODULE 指定 playwright 入口。

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { analyzeWavFile } from './analyze-wav.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const ART = path.join(__dirname, 'artifacts');
fs.mkdirSync(ART, { recursive: true });

const PORT = process.env.E2E_PORT || '8123';
const BASE = `http://127.0.0.1:${PORT}`;
const ROOT_PYTHONPATH = process.env.PYTHONPATH || `${path.join(ROOT, '')}:/tmp/pyuser/lib/python3.11/site-packages`;

// 本机沙箱里 Playwright 装在 /tmp/pwtools、浏览器在 /tmp/pw-browsers；
// 标准环境（npm i playwright && npx playwright install chromium）下直接用裸包即可。
const LOCAL_PW_MODULE = '/tmp/pwtools/node_modules/playwright/index.mjs';
const LOCAL_CHROME = '/tmp/pw-browsers/chromium_headless_shell-1148/chrome-linux/headless_shell';
const HAS_LOCAL_TOOLCHAIN = fs.existsSync(LOCAL_CHROME);

async function loadPlaywright() {
  if (process.env.PLAYWRIGHT_MODULE) return import(process.env.PLAYWRIGHT_MODULE);
  try {
    return await import('playwright');
  } catch {
    if (fs.existsSync(LOCAL_PW_MODULE)) return import(LOCAL_PW_MODULE);
    throw new Error('找不到 playwright：请在项目根目录 npm install playwright，或设置 PLAYWRIGHT_MODULE');
  }
}
const { chromium } = await loadPlaywright();
const CHROME_BIN = process.env.CHROME_BIN || (HAS_LOCAL_TOOLCHAIN ? LOCAL_CHROME : undefined);

// ---------------------------------------------------------------- 测试框架
const results = [];
function check(name, cond, detail = '') {
  const ok = Boolean(cond);
  results.push({ name, ok, detail: detail === '' ? '' : String(detail) });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  :: ${detail}` : ''}`);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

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

async function oralState(page) {
  return page.evaluate(() => window.ORAL.state());
}
async function waitSegment(page, seq, status, opts) {
  return waitFor(async () => {
    const s = await oralState(page);
    return s.segments.find((x) => x.seq === seq && x.status === status) ? s : null;
  }, { label: `seg${seq}=${status}`, ...opts });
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

// 按调用次序返回不同频率的“麦克风”，便于用频谱证明段落内容没有串段
function toneStubInit() {
  return () => {
    const freqs = [250, 1000, 1500, 600, 900, 1200];
    let call = 0;
    window.__toneStub = { calls: 0, freqs: [], events: [] };
    Object.defineProperty(navigator.mediaDevices, 'getUserMedia', {
      configurable: true,
      value: async function getUserMedia() {
        const n = (call += 1);
        const freq = freqs[(n - 1) % freqs.length];
        window.__toneStub.calls = n;
        window.__toneStub.freqs.push(freq);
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
        const stream = dest.stream;
        const track = stream.getAudioTracks()[0];
        if (track) {
          track.addEventListener('ended', () => {
            try { osc.stop(); } catch { /* noop */ }
            try { actx.close(); } catch { /* noop */ }
          });
        }
        window.__toneStub.events.push({ n, freq });
        return stream;
      },
    });
  };
}

function deniedMicInit() {
  return () => {
    Object.defineProperty(navigator, 'permissions', {
      configurable: true,
      value: { query: async () => ({ state: 'denied', onchange: null }) },
    });
    Object.defineProperty(navigator.mediaDevices, 'getUserMedia', {
      configurable: true,
      value: async () => {
        const err = new Error('permission denied');
        err.name = 'NotAllowedError';
        throw err;
      },
    });
  };
}

// ---------------------------------------------------------------- 启动服务器
console.log(`[e2e] 启动 gunicorn: ${BASE} (cwd=${ROOT})`);
const serverEnv = { ...process.env, PYTHONPATH: ROOT_PYTHONPATH };
if (fs.existsSync('/tmp/pyuser')) serverEnv.PYTHONUSERBASE = '/tmp/pyuser';
const server = spawn('python3', ['-m', 'gunicorn', 'app.server:app', '-b', `127.0.0.1:${PORT}`, '--workers', '1', '--threads', '4', '--timeout', '60', '--access-logfile', '-', '--error-logfile', '-'], {
  cwd: ROOT,
  env: serverEnv,
});
server.stdout.on('data', (d) => process.stdout.write(`[gunicorn] ${d}`));
server.stderr.on('data', (d) => process.stderr.write(`[gunicorn] ${d}`));
let serverExited = null;
server.on('exit', (code, signal) => { serverExited = { code, signal }; });

async function waitServer() {
  const deadline = Date.now() + 30000;
  while (Date.now() < deadline) {
    if (serverExited) throw new Error(`gunicorn 提前退出：${JSON.stringify(serverExited)}`);
    try {
      const r = await fetch(`${BASE}/healthz`);
      if (r.ok) return;
    } catch { /* 继续等 */ }
    await sleep(300);
  }
  throw new Error('gunicorn 健康检查超时');
}

const libDirs = collectLibDirs();
console.log(`[e2e] Chromium=${CHROME_BIN || '(Playwright 自带浏览器)'}`);
if (libDirs.length) console.log(`[e2e] LD_LIBRARY_PATH=${libDirs.join(':')}`);

let browser;
const pageErrors = [];
try {
  await waitServer();

  const launchEnv = { ...process.env };
  const launchOptions = {
    headless: true,
    args: [
      '--no-sandbox',
      '--disable-dev-shm-usage',
      '--disable-gpu',
      '--disable-breakpad',
      '--autoplay-policy=no-user-gesture-required',
    ],
    env: launchEnv,
  };
  if (CHROME_BIN) launchOptions.executablePath = CHROME_BIN;
  if (libDirs.length) launchEnv.LD_LIBRARY_PATH = libDirs.join(':');
  if (HAS_LOCAL_TOOLCHAIN) {
    fs.mkdirSync('/tmp/fakehome', { recursive: true });
    fs.mkdirSync('/tmp/xdg-cache', { recursive: true });
    launchEnv.HOME = '/tmp/fakehome';
    launchEnv.XDG_CACHE_HOME = '/tmp/xdg-cache';
    if (fs.existsSync('/tmp/pwlibs/usr/share')) launchEnv.XDG_DATA_HOME = '/tmp/pwlibs/usr/share';
  }
  browser = await chromium.launch(launchOptions);

  async function newPageWithStub(initFn) {
    const context = await browser.newContext({ viewport: { width: 1360, height: 940 } });
    if (initFn) await context.addInitScript(initFn);
    await context.grantPermissions(['microphone'], { origin: BASE }).catch(() => {});
    const page = await context.newPage();
    page.on('pageerror', (err) => pageErrors.push(`pageerror: ${err.message}`));
    page.on('console', (msg) => {
      if (msg.type() === 'error') pageErrors.push(`console.error: ${msg.text()}`);
    });
    await page.goto(BASE + '/', { waitUntil: 'domcontentloaded' });
    await waitFor(async () => page.evaluate(() => Boolean(window.ORAL)), { label: 'ORAL 句柄' });
    await waitFor(async () => {
      const t = await page.textContent('#capBadgeText');
      return /可以开录|不能开录/.test(t || '') ? t : null;
    }, { label: '能力徽标' });
    return { context, page };
  }

  async function recordAndStop(page, seqExpected, durationMs, mode) {
    const startDisabled = await page.$eval('#btnStart', (b) => b.disabled);
    check(`[场景] 开始按钮在录制前可用 (seq=${seqExpected})`, startDisabled === false, `disabled=${startDisabled}`);
    await page.click('#btnStart');
    await waitFor(async () => (await oralState(page)).liveSeq === seqExpected, { label: `live seq ${seqExpected}` });
    await sleep(durationMs);
    if (mode === 'discard') {
      await page.click('#btnStopDiscard');
      await waitSegment(page, seqExpected, 'discarded');
    } else {
      await page.click('#btnStopKeep');
      await waitSegment(page, seqExpected, 'review');
    }
  }

  async function saveAndWait(page, seq, action = 'keep') {
    await page.click(`.seg-card[data-seq="${seq}"] [data-action="${action}"]`);
    await waitSegment(page, seq, 'saved');
  }

  async function downloadMerged(page, outName) {
    const outPath = path.join(ART, outName);
    const [download] = await Promise.all([
      page.waitForEvent('download', { timeout: 15000 }),
      page.click('#btnDownload'),
    ]);
    await download.saveAs(outPath);
    return { outPath, suggested: download.suggestedFilename() };
  }

  async function waitMergedReady(page) {
    await waitFor(async () => (await oralState(page)).merged?.hasUrl, { label: 'merged url' });
    await waitFor(async () => {
      const d = await page.$eval('#mergedPlayer', (p) => (Number.isFinite(p.duration) ? p.duration : null));
      return d && d > 0.5 ? d : null;
    }, { label: 'merged duration metadata' });
  }

  // ================================================================ 场景 1
  console.log('\n=== 场景 1：弃段后续录 + 旧段晚到数据隔离 ===');
  {
    const { context, page } = await newPageWithStub(toneStubInit());
    try {
      const badge = await page.textContent('#capBadgeText');
      check('页面显示可以开录', /可以开录/.test(badge), badge);
      const callsBefore = await page.evaluate(() => window.__toneStub.calls);
      check('能力检测阶段不提前占用麦克风', callsBefore === 0, `calls=${callsBefore}`);

      await recordAndStop(page, 1, 1500, 'discard');
      const stubFreq1 = await page.evaluate(() => window.__toneStub.freqs[0]);
      check('第 1 段使用第 1 个麦克风音源（250Hz 标记音）', stubFreq1 === 250, `freq=${stubFreq1}`);

      const startEnabledAfterDiscard = await page.$eval('#btnStart', (b) => !b.disabled && !b.hidden);
      check('弃用后开始按钮恢复可用（可接着录）', startEnabledAfterDiscard);

      await sleep(400);
      const late1 = await page.evaluate((seq) => window.ORAL.fireLateCallback(seq), 1);
      check('向已弃用的旧段投递晚到音频块被 dead 守卫计数丢弃', late1.lateChunksAfterStop >= 1,
        JSON.stringify(late1));
      const stats1 = (await oralState(page)).segments.find((s) => s.seq === 1).captureStats;
      check('旧段确实采集到了真实音频块（chunks>0）', stats1.chunkCount >= 2, JSON.stringify(stats1));

      await recordAndStop(page, 2, 1500, 'review');
      // 新段录制期间，再向旧段投递晚到数据
      const late1DuringNew = await page.evaluate((seq) => window.ORAL.fireLateCallback(seq), 1);
      check('新段录制中旧段晚到块仍只进入旧段死缓冲', late1DuringNew.lateChunksAfterStop >= 2,
        `late=${late1DuringNew.lateChunksAfterStop}`);
      const liveSeqNow = (await oralState(page)).liveSeq;
      check('晚到数据没有改变当前录制归属', liveSeqNow === null || liveSeqNow === 2, `live=${liveSeqNow}`);

      await saveAndWait(page, 2, 'keep');
      await waitMergedReady(page);
      const dl = await downloadMerged(page, 's1-kept-seg2.wav');
      check('整场 WAV 下载成功', fs.existsSync(dl.outPath) && fs.statSync(dl.outPath).size > 40000,
        `${dl.suggested} -> ${dl.outPath}`);

      const a = analyzeWavFile(dl.outPath);
      console.log(`[s1] 分析: ${a.sampleCount} samples, ${a.durationSec.toFixed(2)}s, dominant=${a.dominantFreq}Hz, maxSilence=${a.maxSilenceMs}ms`);
      check('导出 WAV 为 16kHz/mono/16bit', a.sampleRate === 16000 && a.channels === 1 && a.bitsPerSample === 16);
      check('保留段时长与录制时长相符（约 1.2~2.2s）', a.durationSec > 1.1 && a.durationSec < 2.3, `dur=${a.durationSec.toFixed(2)}s`);
      const ratio1000vs250 = a.goertzel[1000] / Math.max(1e-9, a.goertzel[250]);
      check('保留的第 2 段只含 1000Hz 音源，无第 1 段 250Hz 串音',
        a.dominantFreq === 1000 && ratio1000vs250 > 50,
        `dominant=${a.dominantFreq}, P1000/P250=${ratio1000vs250.toFixed(1)}`);
      check('导出 WAV 无异常长静音（仅允许采集启动前缀，回归阈值 120ms）',
        a.maxSilenceMs <= 120, `maxSilence=${a.maxSilenceMs}ms runs=${JSON.stringify(a.silenceRuns)}`);

      const state = await oralState(page);
      const s1 = state.segments.find((s) => s.seq === 1);
      const s2 = state.segments.find((s) => s.seq === 2);
      check('状态机：seq1=discarded, seq2=saved', s1.status === 'discarded' && s2.status === 'saved',
        `${s1.status}/${s2.status}`);
    } finally {
      await context.close();
    }
  }

  // ================================================================ 场景 2
  console.log('\n=== 场景 2：保存失败不进整场，重试成功 / 失败段可弃用 ===');
  {
    const { context, page } = await newPageWithStub(toneStubInit());
    try {
      await recordAndStop(page, 1, 1200, 'review');
      await page.evaluate(() => window.ORAL.armSaveFault());
      await page.click('.seg-card[data-seq="1"] [data-action="keep"]');
      await waitSegment(page, 1, 'failed');
      const failedErr = await page.textContent('.seg-card[data-seq="1"] .seg-error');
      check('保存失败卡片显示中文原因', /保存失败|故障|存储/.test(failedErr || ''), failedErr);
      const mergedHidden = await page.$eval('#mergedPlayer', (p) => p.hidden);
      const dlHidden = await page.$eval('#btnDownload', (a) => a.hidden);
      check('保存失败段落不进整场回听/下载', mergedHidden && dlHidden, `playerHidden=${mergedHidden}, dlHidden=${dlHidden}`);
      const warnShown = await page.$eval('#storageWarning', (b) => !b.hidden);
      check('页面显示保存失败警示条', warnShown);

      await page.evaluate(() => window.ORAL.disarmSaveFault());
      await page.click('.seg-card[data-seq="1"] [data-action="retry"]');
      await waitSegment(page, 1, 'saved');
      await waitMergedReady(page);
      const dl1 = await downloadMerged(page, 's2-seq1-retry.wav');
      const a1 = analyzeWavFile(dl1.outPath);
      check('重试保存后进入整场且内容为第 1 段 250Hz', a1.dominantFreq === 250 && a1.durationSec > 0.9,
        `dom=${a1.dominantFreq}, dur=${a1.durationSec.toFixed(2)}`);

      const mergedSizeAfter1 = (await oralState(page)).merged.size;

      await recordAndStop(page, 2, 1000, 'review');
      await page.evaluate(() => window.ORAL.armSaveFault());
      await page.click('.seg-card[data-seq="2"] [data-action="keep"]');
      await waitSegment(page, 2, 'failed');
      await page.click('.seg-card[data-seq="2"] [data-action="discard-failed"]');
      await waitFor(async () => (await oralState(page)).segments.find((s) => s.seq === 2).status === 'discarded');
      const state2 = await oralState(page);
      check('失败段可在当前页弃用', state2.segments.find((s) => s.seq === 2).status === 'discarded');
      check('弃用失败段后整场仍只含重试成功的 seq1',
        state2.segments.filter((s) => s.status === 'saved').map((s) => s.seq).join(',') === '1'
        && state2.merged.size === mergedSizeAfter1,
        `mergedSize ${mergedSizeAfter1} -> ${state2.merged.size}`);
      const warnHidden = await page.$eval('#storageWarning', (b) => b.hidden);
      check('最后一个失败段弃用后警示条消失', warnHidden);
      await page.evaluate(() => window.ORAL.disarmSaveFault());
    } finally {
      await context.close();
    }
  }

  // ================================================================ 场景 3
  console.log('\n=== 场景 3：刷新恢复 + 连续回听 + 刷新前后导出同一份 WAV ===');
  {
    const { context, page } = await newPageWithStub(toneStubInit());
    try {
      await recordAndStop(page, 1, 1200, 'review');
      await saveAndWait(page, 1);
      await recordAndStop(page, 2, 1200, 'review');
      await saveAndWait(page, 2);
      await waitMergedReady(page);

      const durBefore = await page.$eval('#mergedPlayer', (p) => p.duration);
      const infoBefore = await page.evaluate(() => window.ORAL.segmentWavInfo());
      const sumBefore = infoBefore.reduce((acc, x) => acc + x.durationSec, 0);
      const before = await downloadMerged(page, 'before-refresh.wav');
      const aBefore = analyzeWavFile(before.outPath);
      check('刷新前合并 WAV 含两段且时长为两段之和（拼接不补样）',
        infoBefore.length === 2 && Math.abs(aBefore.durationSec - sumBefore) < 0.002,
        `wav=${aBefore.durationSec.toFixed(3)}s, sumSeg=${sumBefore.toFixed(3)}s, segLens=[${infoBefore.map((x) => x.durationSec.toFixed(3)).join(',')}]`);
      check('刷新前播放器时长与合并 WAV 一致', Math.abs(durBefore - aBefore.durationSec) < 0.05,
        `player=${durBefore.toFixed(3)}, wav=${aBefore.durationSec.toFixed(3)}`);

      await page.reload({ waitUntil: 'domcontentloaded' });
      await waitFor(async () => page.evaluate(() => Boolean(window.ORAL)), { label: '重载后 ORAL' });
      await waitFor(async () => {
        const t = await page.textContent('#restoreBanner');
        return /恢复 2 个/.test(t || '') ? t : null;
      }, { label: '恢复横幅' });
      const restored = await waitFor(async () => {
        const s = await oralState(page);
        const saved = s.segments.filter((x) => x.status === 'saved');
        return saved.length === 2 && saved.every((x) => x.restored) && saved.map((x) => x.seq).join(',') === '1,2' ? s : null;
      }, { label: '恢复 2 段且顺序为 1,2' });
      check('刷新后仅恢复 2 个已保存段落且顺序为 1→2', Boolean(restored));
      await waitMergedReady(page);

      const durAfter = await page.$eval('#mergedPlayer', (p) => p.duration);
      const after = await downloadMerged(page, 'after-refresh.wav');
      const bufBefore = fs.readFileSync(before.outPath);
      const bufAfter = fs.readFileSync(after.outPath);
      check('刷新前后下载的是字节相同的同一份 WAV', bufBefore.equals(bufAfter),
        `${bufBefore.length} vs ${bufAfter.length} bytes`);

      const aAfter = analyzeWavFile(after.outPath);
      const p250 = aAfter.goertzel[250];
      const p1000 = aAfter.goertzel[1000];
      const share250 = p250 / (p250 + p1000);
      const infoAfter = await page.evaluate(() => window.ORAL.segmentWavInfo());
      const sumAfter = infoAfter.reduce((acc, x) => acc + x.durationSec, 0);
      check('刷新后 WAV 同时包含第 1 段 250Hz 与第 2 段 1000Hz（两段能量均显著）',
        share250 > 0.25 && share250 < 0.75,
        `P250/Ptotal=${share250.toFixed(2)}, P1000/Ptotal=${(1 - share250).toFixed(2)}`);
      check('刷新后导出时长 = 刷新恢复各段时长之和，且与刷新前文件等长',
        Math.abs(aAfter.durationSec - sumAfter) < 0.002
        && Math.abs(aAfter.durationSec - aBefore.durationSec) < 1e-6
        && aAfter.maxSilenceMs <= 120,
        `wav=${aAfter.durationSec.toFixed(3)}s, sumRestored=${sumAfter.toFixed(3)}s, before=${aBefore.durationSec.toFixed(3)}s, maxSilence=${aAfter.maxSilenceMs}ms runs=${JSON.stringify(aAfter.silenceRuns)}`);

      // 频率切换边界应落在约第 1 段结束处（~1.2s），而不是在两段之间插入静音
      const early = aAfter.freqTrack.filter((f) => f.t >= 0.15 && f.t <= 0.9);
      const late = aAfter.freqTrack.filter((f) => f.t >= 1.5 && f.t <= 2.3);
      const med = (arr) => {
        const v = arr.map((f) => f.freq).sort((x, y) => x - y);
        return v[Math.floor(v.length / 2)] || 0;
      };
      const medEarly = med(early);
      const medLate = med(late);
      check('拼接顺序正确：前段≈250Hz、后段≈1000Hz',
        medEarly > 180 && medEarly < 340 && medLate > 700 && medLate < 1300,
        `median early=${medEarly.toFixed(0)}Hz, late=${medLate.toFixed(0)}Hz`);

      // 播放器实际可连续播放
      const playResult = await page.evaluate(async () => {
        const p = document.getElementById('mergedPlayer');
        p.muted = true;
        try {
          await p.play();
          await new Promise((r) => setTimeout(r, 900));
          const out = { currentTime: p.currentTime, duration: p.duration, paused: p.paused, readyState: p.readyState };
          p.pause();
          return out;
        } catch (e) {
          return { error: String(e) };
        }
      });
      check('整场 audio 元素可连续播放且 currentTime 前进',
        Number.isFinite(playResult.currentTime) && playResult.currentTime > 0.3 && !playResult.error,
        JSON.stringify(playResult));

      console.log(`[s3] 下载文件名：刷新前=${before.suggested}，刷新后=${after.suggested}`);
    } finally {
      await context.close();
    }
  }

  // ================================================================ 场景 4
  console.log('\n=== 场景 4：麦克风不可用/权限拒绝时明确显示不能开录 ===');
  {
    const { context, page } = await newPageWithStub(deniedMicInit());
    try {
      await waitFor(async () => {
        const t = await page.textContent('#capBadgeText');
        return /当前不能开录/.test(t || '') ? t : null;
      }, { label: '拒绝态徽标' });
      const btnDisabled = await page.$eval('#btnStart', (b) => b.disabled);
      const detail = await page.textContent('#capDetail');
      check('权限拒绝时开始按钮禁用', btnDisabled);
      check('能力说明给出权限拒绝原因与恢复方法', /拒绝|允许/.test(detail || ''), detail.slice(0, 120));
    } finally {
      await context.close();
    }
  }

  // ================================================================ 场景 5
  console.log('\n=== 场景 5：刷新不恢复待确认段与保存失败段 ===');
  {
    const { context, page } = await newPageWithStub(toneStubInit());
    try {
      // 5a：停在 review 未保留就刷新
      await recordAndStop(page, 1, 900, 'review');
      await page.reload({ waitUntil: 'domcontentloaded' });
      await waitFor(async () => page.evaluate(() => Boolean(window.ORAL)), { label: '重载 ORAL' });
      await sleep(500);
      let s = await oralState(page);
      check('未点“保留”的试听段刷新后不恢复', s.segments.length === 0, `segments=${s.segments.length}`);
      const bannerHidden = await page.$eval('#restoreBanner', (b) => b.hidden);
      const emptyShown = await page.$eval('#emptyList', (el) => !el.hidden);
      check('无恢复横幅且显示空列表提示', bannerHidden && emptyShown);

      // 5b：保留时注入保存故障 → failed；再次刷新，IDB 中没有任何记录
      await recordAndStop(page, 1, 900, 'review');
      await page.evaluate(() => window.ORAL.armSaveFault());
      await page.click('.seg-card[data-seq="1"] [data-action="keep"]');
      await waitSegment(page, 1, 'failed');
      await page.reload({ waitUntil: 'domcontentloaded' });
      await waitFor(async () => page.evaluate(() => Boolean(window.ORAL)), { label: '二次重载 ORAL' });
      await sleep(800);
      s = await oralState(page);
      check('保存失败的段落刷新后不恢复（IDB 无记录）', s.segments.length === 0, `segments=${s.segments.length}`);
      const bannerHidden2 = await page.$eval('#restoreBanner', (b) => b.hidden);
      check('保存失败后刷新不出现恢复横幅', bannerHidden2);
    } finally {
      await context.close();
    }
  }
} finally {
  if (browser) await browser.close().catch(() => {});
  server.kill('SIGTERM');
  await sleep(500);
  if (!serverExited) server.kill('SIGKILL');
}

// ---------------------------------------------------------------- 汇总
const failedChecks = results.filter((r) => !r.ok);
console.log(`\n[e2e] 浏览器/页面错误计数：${pageErrors.length}`);
for (const e of pageErrors.slice(0, 20)) console.log(`[page-error] ${e}`);

const summary = {
  total: results.length,
  passed: results.length - failedChecks.length,
  failed: failedChecks.length,
  pageErrors,
  results,
  artifacts: fs.readdirSync(ART).filter((f) => f.endsWith('.wav')).map((f) => ({
    file: f,
    bytes: fs.statSync(path.join(ART, f)).size,
  })),
};
fs.writeFileSync(path.join(ART, 'e2e-summary.json'), JSON.stringify(summary, null, 2));
console.log(`\n[e2e] 结果：${summary.passed}/${summary.total} 通过，${summary.failed} 失败`);
console.log(`[e2e] 明细已写入 ${path.join(ART, 'e2e-summary.json')}`);
process.exit(failedChecks.length === 0 && pageErrors.length === 0 ? 0 : 1);
