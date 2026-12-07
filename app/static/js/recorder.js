// 单段录音采集器。
//
// 隔离原则（对应“旧段晚到的收音数据不能串进新段”）：
// 1. 每一段都 new 一个独立的 SegmentCapture：独立的 MediaStream、AudioContext、
//    ScriptProcessor 节点和只属于本段的 chunks 数组；不存在跨段共享的当前缓冲。
// 2. 音频回调是闭包，永远只写自己这一个 capture 的 chunks。
// 3. stop() 先把 dead 置 true 再断开节点/停止轨道/关闭上下文；之后若仍有
//    排队晚到的 audioprocess 事件，只会计入 lateChunksAfterStop 并丢弃，
//    绝不会进入任何 WAV，更不可能写入下一段。
// 4. 控制器另有递增的录制代号与 currentCapture 引用校验，UI 电平回调也带归属检查。

import { resampleToTarget, encodeWavPcm16, TARGET_SAMPLE_RATE } from './wav.js';

export class SegmentCapture {
  constructor(options = {}) {
    this.targetRate = options.targetRate ?? TARGET_SAMPLE_RATE;
    this.id = (globalThis.crypto?.randomUUID?.() ?? `cap-${Date.now()}-${Math.random().toString(16).slice(2)}`);

    /** @type {Float32Array[]} 本段原始 PCM 分块（上下文采样率、已下混单声道） */
    this.chunks = [];
    this.totalSamples = 0;
    this.chunkCount = 0;
    this.lateChunksAfterStop = 0;

    this.stream = null;
    this.ctx = null;
    this.source = null;
    this.processor = null;
    this.muteGain = null;

    this.contextRate = null;
    this.startedAt = null;
    this.endedAt = null;
    this.dead = false;
    this.startPromise = null;

    this.onLevel = null;
  }

  /** 音频线程事件在主线程的回调；绑定到本实例，不访问任何“全局当前段”。 */
  handleAudioProcess(event) {
    this.chunkCount += 1;
    if (this.dead) {
      // 停止后才到达的旧段数据：计数并丢弃
      this.lateChunksAfterStop += 1;
      return;
    }

    const input = event?.inputBuffer;
    if (!input) return;
    const channelCount = input.numberOfChannels || 1;
    const length = input.length || 0;
    const mixed = new Float32Array(length);
    for (let c = 0; c < channelCount; c += 1) {
      const data = input.getChannelData(c);
      for (let i = 0; i < length; i += 1) {
        mixed[i] += data[i] / channelCount;
      }
    }
    this.chunks.push(mixed);
    this.totalSamples += length;

    // 电平表（RMS），供 UI 使用
    let sumSq = 0;
    for (let i = 0; i < length; i += 1) sumSq += mixed[i] * mixed[i];
    const rms = length ? Math.sqrt(sumSq / length) : 0;
    if (typeof this.onLevel === 'function') {
      try { this.onLevel(rms); } catch { /* 电平回调异常不影响录音 */ }
    }
  }

  start() {
    this.startPromise = this._start();
    return this.startPromise;
  }

  async _start() {
    this.startedAt = Date.now();

    if (!navigator.mediaDevices?.getUserMedia) {
      throw new Error('当前浏览器不支持麦克风采集（navigator.mediaDevices.getUserMedia 不可用）');
    }

    this.stream = await navigator.mediaDevices.getUserMedia({
      audio: {
        channelCount: { ideal: 1 },
        sampleRate: { ideal: this.targetRate },
        echoCancellation: false,
        noiseSuppression: false,
        autoGainControl: false,
      },
      video: false,
    });

    const AudioCtx = globalThis.AudioContext || globalThis.webkitAudioContext;
    if (!AudioCtx) throw new Error('当前浏览器不支持 Web Audio API');
    try {
      this.ctx = new AudioCtx({ sampleRate: this.targetRate });
    } catch {
      this.ctx = new AudioCtx();
    }
    this.contextRate = this.ctx.sampleRate;
    if (this.ctx.state === 'suspended') {
      try { await this.ctx.resume(); } catch { /* 首次点击手势内通常可恢复 */ }
    }

    this.source = this.ctx.createMediaStreamSource(this.stream);

    // ScriptProcessor 已废弃但在所有目标浏览器仍可用，且分块边界/回调归属最直观；
    // 4096 帧一块。输入 1 声道（浏览器会把多声道输入下混），输出 1 声道。
    this.processor = this.ctx.createScriptProcessor(4096, 1, 1);
    this.processor.onaudioprocess = (event) => this.handleAudioProcess(event);

    // 处理器必须连到目的地才会持续触发 onaudioprocess；
    // 经零增益节点连接，避免麦克风外放产生啸叫/监听。
    this.muteGain = this.ctx.createGain();
    this.muteGain.gain.value = 0;

    this.source.connect(this.processor);
    this.processor.connect(this.muteGain);
    this.muteGain.connect(this.ctx.destination);
  }

  /**
   * 停止采集并释放设备。可在权限弹窗尚未返回时调用：会等待 start 完成/失败。
   * 幂等。
   */
  async stop() {
    if (this.stopCalled) return;
    this.stopCalled = true;

    // 若 start 仍在等待权限，先等它落定；失败则没有节点需要清理
    if (this.startPromise) {
      try { await this.startPromise; } catch { /* 启动失败由调用方处理 */ }
    }

    // 关键：先封死回调入口，再拆图、停轨、关上下文
    this.dead = true;
    this.endedAt = Date.now();

    try { this.processor?.disconnect(); } catch { /* noop */ }
    try { this.source?.disconnect(); } catch { /* noop */ }
    try { this.muteGain?.disconnect(); } catch { /* noop */ }
    try {
      this.stream?.getTracks().forEach((track) => {
        try { track.stop(); } catch { /* noop */ }
      });
    } catch { /* noop */ }
    try { await this.ctx?.close(); } catch { /* noop */ }
  }

  /** 合并分块 → 重采样到 16k 单声道 → 编码 WAV Blob。 */
  encodeWav() {
    const raw = new Float32Array(this.totalSamples);
    let offset = 0;
    for (const chunk of this.chunks) {
      raw.set(chunk, offset);
      offset += chunk.length;
    }
    const mono = resampleToTarget(raw, this.contextRate || this.targetRate, this.targetRate);
    return encodeWavPcm16(mono, this.targetRate);
  }

  /** 释放已编码/已弃用段的原始分块内存（统计信息已快照）。 */
  releaseBuffers() {
    this.chunks = [];
    this.totalSamples = 0;
  }

  snapshotStats() {
    return {
      chunkCount: this.chunkCount,
      lateChunksAfterStop: this.lateChunksAfterStop,
      rawSamples: this.totalSamples,
      contextRate: this.contextRate,
      targetRate: this.targetRate,
      capturedMs: this.contextRate ? Math.round((this.totalSamples / this.contextRate) * 1000) : null,
    };
  }

  /** 自测用：直接投递一个伪造的晚到音频事件，验证 dead 守卫与归属隔离。 */
  injectLateEvent(value = 1) {
    const length = 64;
    const channel = new Float32Array(length).fill(value);
    const fakeEvent = {
      inputBuffer: {
        numberOfChannels: 1,
        length,
        getChannelData: () => channel,
      },
    };
    this.handleAudioProcess(fakeEvent);
  }

  get elapsedMs() {
    return (this.endedAt ?? Date.now()) - (this.startedAt ?? Date.now());
  }
}
