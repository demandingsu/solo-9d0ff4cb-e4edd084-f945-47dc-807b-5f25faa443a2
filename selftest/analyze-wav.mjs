// 极简 WAV 分析：解析本项目产出的 16k/mono/s16 WAV，
// 给出时长、Goertzel 目标频率能量比、以及窗口 RMS 静音间隙检测。
import fs from 'node:fs';
import { parseWav } from '../app/static/js/wav.js';

export function analyzeWavFile(filePath) {
  const buf = fs.readFileSync(filePath);
  const ab = buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
  const info = parseWav(ab);
  const view = new DataView(ab, info.dataOffset, info.dataSize);
  const n = Math.floor(info.dataSize / 2);
  const samples = new Float64Array(n);
  for (let i = 0; i < n; i += 1) samples[i] = view.getInt16(i * 2, true) / 32768;
  const rate = info.fmt.sampleRate;

  const goertzelPower = (freq) => {
    // Goertzel 算法求指定频率在整段信号上的相对功率
    const k = Math.round((freq / rate) * n);
    const w = (2 * Math.PI * k) / n;
    const coeff = 2 * Math.cos(w);
    let sPrev = 0;
    let sPrev2 = 0;
    for (let i = 0; i < n; i += 1) {
      const s = samples[i] + coeff * sPrev - sPrev2;
      sPrev2 = sPrev;
      sPrev = s;
    }
    return sPrev2 * sPrev2 + sPrev * sPrev - coeff * sPrev * sPrev2;
  };

  // 20ms 窗口 RMS，检测是否存在 >= 60ms 的近静音间隙（段间补静音会在这里暴露）
  const win = Math.floor(rate * 0.02);
  const rmsWindows = [];
  for (let off = 0; off < n; off += win) {
    let sumSq = 0;
    let count = 0;
    for (let i = off; i < Math.min(off + win, n); i += 1) {
      sumSq += samples[i] * samples[i];
      count += 1;
    }
    rmsWindows.push(Math.sqrt(sumSq / Math.max(1, count)));
  }
  const silenceWindowThreshold = 0.01; //  Fake 正弦幅度 0.9，RMS ~0.64
  let maxSilenceMs = 0;
  let run = 0;
  let runStart = 0;
  const silenceRuns = [];
  for (let i = 0; i < rmsWindows.length; i += 1) {
    const rms = rmsWindows[i];
    if (rms < silenceWindowThreshold) {
      if (run === 0) runStart = i;
      run += 1;
      maxSilenceMs = Math.max(maxSilenceMs, run * 20);
    } else if (run > 0) {
      silenceRuns.push({ startMs: runStart * 20, endMs: i * 20, lenMs: run * 20 });
      run = 0;
    }
  }
  if (run > 0) {
    silenceRuns.push({ startMs: runStart * 20, endMs: rmsWindows.length * 20, lenMs: run * 20 });
  }

  // 找主频（在候选集合里挑功率最大的）
  const candidates = [200, 250, 440, 600, 800, 900, 1000, 1200, 1500];
  const powers = Object.fromEntries(candidates.map((f) => [f, goertzelPower(f)]));
  const dominant = candidates.reduce((best, f) => (powers[f] > powers[best] ? f : best), candidates[0]);

  // 粗定位频率切换边界：用 100ms 窗估计瞬时过零率对应频率
  const hop = Math.floor(rate * 0.05);
  const frame = Math.floor(rate * 0.1);
  const freqTrack = [];
  for (let off = 0; off + frame < n; off += hop) {
    let crossings = 0;
    for (let i = off + 1; i < off + frame; i += 1) {
      if ((samples[i - 1] <= 0 && samples[i] > 0) || (samples[i - 1] >= 0 && samples[i] < 0)) crossings += 1;
    }
    // 双向过零次数约为 2*f*dur
    const estFreq = (crossings / 2) / (frame / rate);
    freqTrack.push({ t: off / rate, freq: estFreq });
  }

  return {
    file: filePath,
    bytes: buf.length,
    sampleRate: rate,
    channels: info.fmt.channels,
    bitsPerSample: info.fmt.bitsPerSample,
    sampleCount: n,
    durationSec: n / rate,
    dominantFreq: dominant,
    goertzel: powers,
    maxSilenceMs,
    silenceRuns,
    freqTrack,
  };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const report = analyzeWavFile(process.argv[2]);
  console.log(JSON.stringify({
    ...report,
    freqTrack: report.freqTrack.filter((_, i) => i % 4 === 0),
  }, null, 2));
}
