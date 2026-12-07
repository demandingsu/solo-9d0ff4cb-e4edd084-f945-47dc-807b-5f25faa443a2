// WAV 编码 / 解析 / 无缝拼接的单元测试：node --test tests/wav.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  TARGET_SAMPLE_RATE,
  encodeWavPcm16,
  parseWav,
  concatWavBlobs,
  resampleToTarget,
  inspectWavBlob,
} from '../app/static/js/wav.js';

function sineSamples(freq, seconds, rate = TARGET_SAMPLE_RATE) {
  const n = Math.floor(seconds * rate);
  const out = new Float32Array(n);
  for (let i = 0; i < n; i += 1) out[i] = Math.sin(2 * Math.PI * freq * (i / rate));
  return out;
}

function readPcm16(blob) {
  return blob.arrayBuffer().then((buf) => {
    const info = parseWav(buf);
    const view = new DataView(buf, info.dataOffset, info.dataSize);
    const samples = new Int16Array(info.dataSize / 2);
    for (let i = 0; i < samples.length; i += 1) samples[i] = view.getInt16(i * 2, true);
    return { info, samples };
  });
}

test('encodeWavPcm16 写出正确的 44 字节头与 16k 单声道 PCM', async () => {
  const samples = sineSamples(440, 1);
  const blob = encodeWavPcm16(samples, TARGET_SAMPLE_RATE);
  assert.equal(blob.type, 'audio/wav');
  assert.equal(blob.size, 44 + samples.length * 2);

  const buf = await blob.arrayBuffer();
  const info = parseWav(buf);
  assert.equal(info.fmt.audioFormat, 1);
  assert.equal(info.fmt.channels, 1);
  assert.equal(info.fmt.sampleRate, 16000);
  assert.equal(info.fmt.bitsPerSample, 16);
  assert.equal(info.dataSize, samples.length * 2);
});

test('resampleToTarget 把 48k 降到 16k，长度约为 1/3', () => {
  const input = sineSamples(1000, 1, 48000);
  const out = resampleToTarget(input, 48000, 16000);
  assert.ok(Math.abs(out.length - 16000) <= 1, `length=${out.length}`);
  // 重采样后仍应是同频率正弦（粗略过零率检查）
  let crossings = 0;
  for (let i = 1; i < out.length; i += 1) {
    if ((out[i - 1] <= 0 && out[i] > 0)) crossings += 1;
  }
  assert.ok(crossings > 900 && crossings < 1100, `crossings=${crossings}`);
});

test('concatWavBlobs 首尾相接且段间不补任何静音', async () => {
  // A：前 0.5s 全为 +满幅直流；B：后 0.5s 全为 -满幅直流
  const a = new Float32Array(8000).fill(0.9);
  const b = new Float32Array(8000).fill(-0.9);
  const wavA = encodeWavPcm16(a);
  const wavB = encodeWavPcm16(b);

  const merged = await concatWavBlobs([wavA, wavB]);
  const { info, samples } = await readPcm16(merged);
  assert.equal(info.fmt.sampleRate, 16000);
  assert.equal(samples.length, 16000); // 正好 1 秒，没有多出一个采样
  assert.equal(info.dataSize, 32000);
  assert.equal(merged.size, 44 + 32000);

  // 分界点必须在第 8000 个采样处直接翻转，中间没有 0（静音）采样
  assert.ok(samples[7999] > 0, `a last=${samples[7999]}`);
  assert.ok(samples[8000] < 0, `b first=${samples[8000]}`);
  let zeros = 0;
  for (const s of samples) if (s === 0) zeros += 1;
  assert.equal(zeros, 0, '拼接处/波形中不应有补静音产生的零采样（直流信号本身无过零）');

  const inspected = await inspectWavBlob(merged);
  assert.ok(Math.abs(inspected.durationSec - 1) < 1e-6);
});

test('concatWavBlobs 保持录制顺序，三段顺序可辨', async () => {
  const seg = (value, n = 1600) => encodeWavPcm16(new Float32Array(n).fill(value));
  const merged = await concatWavBlobs([seg(0.8), seg(0.2), seg(-0.8)]);
  const { samples } = await readPcm16(merged);
  assert.equal(samples.length, 4800);
  // 每段内部恒定，边界依次出现
  assert.ok(samples[1599] > 20000);
  assert.ok(samples[1600] > 0 && samples[1600] < 10000);
  assert.ok(samples[3199] > 0 && samples[3199] < 10000);
  assert.ok(samples[3200] < -20000);
});

test('格式不一致的段落会被拒绝拼接', async () => {
  const bad = encodeWavPcm16(sineSamples(440, 0.1), 44100);
  const good = encodeWavPcm16(sineSamples(440, 0.1), 16000);
  await assert.rejects(() => concatWavBlobs([good, bad]), /格式不一致/);
});
