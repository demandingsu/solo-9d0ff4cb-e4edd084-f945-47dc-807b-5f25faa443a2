// WAV / PCM 工具：所有段落统一为 16 kHz、单声道、16-bit 小端 PCM。
// 整场 WAV 由各段 PCM 数据首尾直接拼接，不插入任何静音。

export const TARGET_SAMPLE_RATE = 16000;
export const PCM_BITS = 16;
export const PCM_CHANNELS = 1;

/**
 * 线性重采样到目标采样率（单声道）。
 * 录音上下文可能运行在 44.1k/48k，统一在编码前降采样，
 * 保证每段 WAV 格式完全一致、可以直接拼接 data 块。
 */
export function resampleToTarget(input, inputRate, targetRate = TARGET_SAMPLE_RATE) {
  if (!input || input.length === 0) return new Float32Array(0);
  if (!inputRate || inputRate === targetRate) return input;
  const ratio = inputRate / targetRate;
  const outLength = Math.max(1, Math.floor(input.length / ratio));
  const out = new Float32Array(outLength);
  for (let i = 0; i < outLength; i += 1) {
    const pos = i * ratio;
    const i0 = Math.floor(pos);
    const frac = pos - i0;
    const a = input[i0] ?? 0;
    const b = input[i0 + 1] ?? a;
    out[i] = a + (b - a) * frac;
  }
  return out;
}

function writeAscii(view, offset, text) {
  for (let i = 0; i < text.length; i += 1) {
    view.setUint8(offset + i, text.charCodeAt(i));
  }
}

/** 由 Float32 采样（[-1,1]）编码为 16-bit PCM WAV Blob。 */
export function encodeWavPcm16(samples, sampleRate = TARGET_SAMPLE_RATE) {
  const bytesPerSample = PCM_BITS / 8;
  const blockAlign = PCM_CHANNELS * bytesPerSample;
  const dataSize = samples.length * blockAlign;
  const buffer = new ArrayBuffer(44 + dataSize);
  const view = new DataView(buffer);

  writeAscii(view, 0, 'RIFF');
  view.setUint32(4, 36 + dataSize, true);
  writeAscii(view, 8, 'WAVE');
  writeAscii(view, 12, 'fmt ');
  view.setUint32(16, 16, true); // fmt 块长度（PCM）
  view.setUint16(20, 1, true); // audio format = PCM
  view.setUint16(22, PCM_CHANNELS, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * blockAlign, true); // byte rate
  view.setUint16(32, blockAlign, true);
  view.setUint16(34, PCM_BITS, true);
  writeAscii(view, 36, 'data');
  view.setUint32(40, dataSize, true);

  let offset = 44;
  for (let i = 0; i < samples.length; i += 1) {
    let s = samples[i];
    if (s > 1) s = 1;
    else if (s < -1) s = -1;
    // 负数映射到 -32768，正数映射到 32767
    view.setInt16(offset, s < 0 ? Math.round(s * 0x8000) : Math.round(s * 0x7fff), true);
    offset += 2;
  }
  return new Blob([buffer], { type: 'audio/wav' });
}

/** 解析 WAV 容器，遍历 chunk，返回 fmt 信息与 data 区间。 */
export function parseWav(arrayBuffer) {
  const view = new DataView(arrayBuffer);
  if (arrayBuffer.byteLength < 44) throw new Error('WAV 数据过短');
  const riff = String.fromCharCode(...new Uint8Array(arrayBuffer, 0, 4));
  const wave = String.fromCharCode(...new Uint8Array(arrayBuffer, 8, 4));
  if (riff !== 'RIFF' || wave !== 'WAVE') throw new Error('不是 RIFF/WAVE 文件');

  let offset = 12;
  let fmt = null;
  let dataOffset = -1;
  let dataSize = 0;

  while (offset + 8 <= arrayBuffer.byteLength) {
    const chunkId = String.fromCharCode(
      view.getUint8(offset),
      view.getUint8(offset + 1),
      view.getUint8(offset + 2),
      view.getUint8(offset + 3),
    );
    const chunkSize = view.getUint32(offset + 4, true);
    const bodyStart = offset + 8;
    if (chunkId === 'fmt ') {
      fmt = {
        audioFormat: view.getUint16(bodyStart, true),
        channels: view.getUint16(bodyStart + 2, true),
        sampleRate: view.getUint32(bodyStart + 4, true),
        byteRate: view.getUint32(bodyStart + 8, true),
        blockAlign: view.getUint16(bodyStart + 12, true),
        bitsPerSample: view.getUint16(bodyStart + 14, true),
      };
    } else if (chunkId === 'data') {
      dataOffset = bodyStart;
      dataSize = chunkSize;
      break; // 我们自己写出的文件 data 是最后一个块
    }
    // chunk 按字对齐
    offset = bodyStart + chunkSize + (chunkSize % 2);
  }

  if (!fmt || dataOffset < 0) throw new Error('WAV 缺少 fmt/data 块');
  // 某些读取场景下 RIFF 长度与实际略有出入，以实际缓冲区为准
  dataSize = Math.min(dataSize, arrayBuffer.byteLength - dataOffset);
  return { fmt, dataOffset, dataSize };
}

/** 构造 44 字节标准 PCM WAV 头。 */
export function buildWavHeader(dataSize, sampleRate = TARGET_SAMPLE_RATE, channels = PCM_CHANNELS, bitsPerSample = PCM_BITS) {
  const buffer = new ArrayBuffer(44);
  const view = new DataView(buffer);
  const blockAlign = channels * (bitsPerSample / 8);
  writeAscii(view, 0, 'RIFF');
  view.setUint32(4, 36 + dataSize, true);
  writeAscii(view, 8, 'WAVE');
  writeAscii(view, 12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, channels, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * blockAlign, true);
  view.setUint16(32, blockAlign, true);
  view.setUint16(34, bitsPerSample, true);
  writeAscii(view, 36, 'data');
  view.setUint32(40, dataSize, true);
  return buffer;
}

/**
 * 把多段同格式 WAV 按给定顺序拼成一份 WAV。
 * 段与段之间只做 PCM 字节拼接，绝不补静音。
 */
export async function concatWavBlobs(wavBlobs) {
  if (!wavBlobs.length) throw new Error('没有可合并的段落');
  const dataParts = [];
  let totalDataSize = 0;
  let expected = null;

  for (const blob of wavBlobs) {
    const buf = await blob.arrayBuffer();
    const info = parseWav(buf);
    const { fmt } = info;
    if (
      fmt.audioFormat !== 1 ||
      fmt.channels !== PCM_CHANNELS ||
      fmt.bitsPerSample !== PCM_BITS ||
      fmt.sampleRate !== TARGET_SAMPLE_RATE
    ) {
      throw new Error(
        `段落格式不一致，无法无损拼接：${fmt.channels}ch/${fmt.sampleRate}Hz/${fmt.bitsPerSample}bit`,
      );
    }
    if (!expected) expected = fmt;
    // 直接取 data 区间的视图；Blob 拼接时按视图的 byteOffset/length 处理
    dataParts.push(new Uint8Array(buf, info.dataOffset, info.dataSize));
    totalDataSize += info.dataSize;
  }

  const header = buildWavHeader(totalDataSize, expected.sampleRate, expected.channels, expected.bitsPerSample);
  return new Blob([header, ...dataParts], { type: 'audio/wav' });
}

/** 依据 WAV data 大小估算时长（秒）。 */
export function wavDurationSec(blobOrInfo, maybeInfo) {
  const info = maybeInfo ?? blobOrInfo;
  const { fmt, dataSize } = info;
  const bytesPerSecond = fmt.sampleRate * fmt.channels * (fmt.bitsPerSample / 8);
  return dataSize / bytesPerSecond;
}

/** 读取 Blob 的 WAV 信息（时长/格式），不做解码播放。 */
export async function inspectWavBlob(blob) {
  const info = parseWav(await blob.arrayBuffer());
  return { ...info, durationSec: wavDurationSec(info) };
}

/** 生成下载文件名用的时间戳，例如 20261207-183015。 */
export function timestampStamp(date = new Date()) {
  const p = (n) => String(n).padStart(2, '0');
  return `${date.getFullYear()}${p(date.getMonth() + 1)}${p(date.getDate())}-${p(date.getHours())}${p(date.getMinutes())}${p(date.getSeconds())}`;
}

export function formatDuration(ms) {
  const tenths = Math.max(0, Math.round(ms / 100));
  const minutes = Math.floor(tenths / 600);
  const seconds = (tenths - minutes * 600) / 10;
  return `${String(minutes).padStart(2, '0')}:${seconds.toFixed(1).padStart(4, '0')}`;
}

export function formatBytes(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}
