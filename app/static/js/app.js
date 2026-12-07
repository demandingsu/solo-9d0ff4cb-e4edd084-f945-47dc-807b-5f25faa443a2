// 录音台前端控制器：状态机、页面渲染、IndexedDB 恢复与整场 WAV 合并。

import { SegmentCapture } from './recorder.js';
import {
  putSegment,
  getAllSegments,
  storageFault,
  describeStorageError,
} from './idb-store.js';
import { MergeCoordinator } from './merge-coordinator.js';
import { mergeControl } from './merge-control.js';
import {
  concatWavBlobs,
  inspectWavBlob,
  formatDuration,
  formatBytes,
  timestampStamp,
} from './wav.js';

const $ = (id) => document.getElementById(id);

const STATUS_TEXT = {
  recording: '录制中',
  review: '待试听确认',
  saving: '正在保存…',
  saved: '已保存到本机',
  failed: '保存失败',
  discarded: '已弃用',
};

class RecorderApp {
  constructor() {
    /** @type {Array<object>} 全部段落记录（含 review/failed/discarded/saved），按 seq 排列 */
    this.segments = [];
    /** 单调递增的录制尝试序号（弃用也占号，保证顺序可追溯） */
    this.attemptSeq = 0;
    /** @type {{rec: object, capture: SegmentCapture}|null} */
    this.live = null;
    /** seq -> SegmentCapture，保留用于调试/晚到数据断言 */
    this.captures = new Map();

    this.uiBusy = false;
    this.busyText = '正在处理…';
    this.timerHandle = null;

    /**
     * 整场 WAV 代际调度器：每次保存/重试触发一个合成代际，
     * 只有最新一代的成功结果能提交；旧稿迟到的文件/报错一律隔离。
     */
    this.merge = new MergeCoordinator({
      runMerge: (job) => this.runSessionMerge(job),
      onCommit: (version) => this.commitMergedVersion(version),
      onChange: () => this.renderMergePanel(),
    });
    /** 当前已提交成品的 ObjectURL（播放器与下载锚共用；切换时才释放旧 URL） */
    this.readyUrl = null;

    this.capability = { ok: false, perm: 'unknown', problems: [], audioInputCount: null };
    this.toastHandle = null;

    this.els = {
      capBadge: $('capBadge'),
      capBadgeText: $('capBadgeText'),
      capDetail: $('capDetail'),
      recStage: $('recStage'),
      recState: $('recState'),
      timer: $('timer'),
      meterFill: $('meterFill'),
      btnStart: $('btnStart'),
      btnStopKeep: $('btnStopKeep'),
      btnStopDiscard: $('btnStopDiscard'),
      recBusy: $('recBusy'),
      recBusyText: $('recBusyText'),
      recError: $('recError'),
      restoreBanner: $('restoreBanner'),
      storageWarning: $('storageWarning'),
      sessionStats: $('sessionStats'),
      btnClearDiscarded: $('btnClearDiscarded'),
      playerBox: $('playerBox'),
      mergedPlayer: $('mergedPlayer'),
      btnDownload: $('btnDownload'),
      mergeSegBadge: $('mergeSegBadge'),
      mergeSegNumbers: $('mergeSegNumbers'),
      mergeVersion: $('mergeVersion'),
      mergeStatusLine: $('mergeStatusLine'),
      mergeSpinner: $('mergeSpinner'),
      mergeStatusText: $('mergeStatusText'),
      btnMergeRetry: $('btnMergeRetry'),
      mergeInfo: $('mergeInfo'),
      segmentList: $('segmentList'),
      emptyList: $('emptyList'),
      toast: $('toast'),
    };
  }

  async init() {
    this.bindEvents();
    await this.checkCapabilities();
    await this.restoreFromBrowser();
    this.render();
    this.renderMergePanel();
    // 首场合成在后台进行，不阻塞 ORAL 句柄暴露与页面交互
    this.requestMerge();

    // 暴露最小调试/自测句柄（默认不影响任何真实流程）
    window.ORAL = {
      version: '1.1.0',
      state: () => this.debugState(),
      armSaveFault: () => storageFault.arm(true),
      disarmSaveFault: () => storageFault.arm(false),
      // 整场合成乱序/失败注入接缝（详见 merge-control.js）
      mergeArm: (cfg) => mergeControl.arm(cfg),
      mergeReset: () => mergeControl.reset(),
      mergeResolve: (gen) => mergeControl.resolve(gen),
      mergeReject: (gen, message) => mergeControl.reject(gen, message),
      mergeReleaseAll: () => mergeControl.releaseAll(),
      mergeGates: () => mergeControl.gateGens(),
      mergeEvents: () => mergeControl.events(),
      mergeRetry: () => this.requestMerge(),
      fireLateCallback: (seq) => {
        const cap = this.captures.get(Number(seq));
        if (!cap) return null;
        cap.injectLateEvent(1);
        return cap.snapshotStats();
      },
      // 自测用：返回当前已保存各段的 WAV 时长/大小，用于核对“合并时长=各段之和”
      segmentWavInfo: async () => {
        const saved = this.segments
          .filter((s) => s.status === 'saved' && s.wav)
          .sort((a, b) => a.seq - b.seq);
        return Promise.all(saved.map(async (s) => {
          const info = await inspectWavBlob(s.wav);
          return { seq: s.seq, size: s.wav.size, durationSec: info.durationSec, restored: Boolean(s.restored) };
        }));
      },
    };
  }

  // ---------------------------------------------------------------- 能力检测

  async checkCapabilities() {
    const problems = [];
    let perm = 'unknown';
    let audioInputCount = null;

    if (!window.isSecureContext) {
      problems.push('当前页面不是安全上下文（通过局域网 IP 或 http 访问），浏览器禁止麦克风。请在本机用 <strong>http://localhost:8000</strong> 打开，或使用 HTTPS。');
    }
    if (!navigator.mediaDevices || typeof navigator.mediaDevices.getUserMedia !== 'function') {
      problems.push('当前浏览器不支持麦克风采集接口 getUserMedia，请使用最新版 Chrome / Edge / Firefox。');
    }
    try {
      if (navigator.permissions?.query) {
        const status = await navigator.permissions.query({ name: 'microphone' });
        perm = status.state;
        status.onchange = () => { this.checkCapabilities().then(() => this.renderControls()); };
      }
    } catch {
      perm = 'unknown';
    }
    if (perm === 'denied') {
      problems.push('麦克风权限已被拒绝。请点击地址栏左侧的锁形/调音图标，把麦克风改为“允许”，然后刷新本页。');
    }
    try {
      if (navigator.mediaDevices?.enumerateDevices) {
        const devices = await navigator.mediaDevices.enumerateDevices();
        audioInputCount = devices.filter((d) => d.kind === 'audioinput').length;
      }
    } catch { /* 枚举失败不阻断 */ }

    this.capability = { ok: problems.length === 0, perm, problems, audioInputCount };
    this.renderCapability();
    this.renderControls();
  }

  renderCapability() {
    const { capBadge, capBadgeText, capDetail } = this.els;
    const { ok, perm, problems, audioInputCount } = this.capability;
    capBadge.classList.remove('cap-checking', 'cap-ok', 'cap-denied');
    if (!ok) {
      capBadge.classList.add('cap-denied');
      capBadgeText.textContent = '当前不能开录';
    } else if (perm === 'granted') {
      capBadge.classList.add('cap-ok');
      capBadgeText.textContent = '可以开录（麦克风权限已授予）';
    } else {
      capBadge.classList.add('cap-ok');
      capBadgeText.textContent = '可以开录（首次开始时会请求麦克风权限）';
    }

    const lines = [];
    if (ok) {
      lines.push(`<li class="cap-ok-line">录音环境就绪：浏览器支持麦克风采集${audioInputCount !== null ? `，检测到 ${audioInputCount} 个音频输入设备` : ''}。</li>`);
    }
    for (const p of problems) lines.push(`<li class="cap-bad-line">${p}</li>`);
    if (perm === 'prompt' && ok) {
      lines.push('<li>点击「开始录制」后，浏览器会弹出麦克风授权，请选择“允许”。</li>');
    }
    capDetail.innerHTML = `<ul>${lines.join('')}</ul>`;
  }

  // ---------------------------------------------------------------- 事件绑定

  bindEvents() {
    this.els.btnStart.addEventListener('click', () => this.onStart());
    this.els.btnStopKeep.addEventListener('click', () => this.onStopToReview());
    this.els.btnStopDiscard.addEventListener('click', () => this.onStopAndDiscard());
    this.els.btnClearDiscarded.addEventListener('click', () => this.clearDiscarded());
    this.els.btnMergeRetry.addEventListener('click', () => {
      this.toast('正在重新合成整场 WAV…');
      this.requestMerge();
    });

    // 下载锚的 href 始终指向“当前已提交版本”的 Blob URL（在 commitMergedVersion 切换）；
    // 这里仅做无成品时的防御，文件名在版本切换时按版本时间戳写好。
    this.els.btnDownload.addEventListener('click', (event) => {
      if (!this.merge.current || !this.readyUrl) {
        event.preventDefault();
        this.toast('首场整场 WAV 尚未生成成功，请稍候或查看合成状态', 'error');
      }
    });

    this.els.segmentList.addEventListener('click', (event) => {
      const button = event.target.closest('button[data-action]');
      if (!button) return;
      const id = button.dataset.id;
      const rec = this.segments.find((s) => s.id === id);
      if (!rec) return;
      switch (button.dataset.action) {
        case 'keep': this.keepSegment(rec); break;
        case 'discard-review': this.discardReview(rec); break;
        case 'retry': this.retrySave(rec); break;
        case 'discard-failed': this.discardFailed(rec); break;
        default: break;
      }
    });

    window.addEventListener('devicechange', () => { this.checkCapabilities(); });
    window.addEventListener('beforeunload', (event) => {
      if (this.live) {
        event.preventDefault();
        event.returnValue = '';
      }
    });
  }

  // ---------------------------------------------------------------- 录制流程

  canStart() {
    return (
      this.capability.ok
      && !this.live
      && !this.uiBusy
      && !this.segments.some((s) => s.status === 'review')
    );
  }

  async onStart() {
    if (!this.canStart()) {
      if (this.segments.some((s) => s.status === 'review')) {
        this.toast('请先在右侧卡片试听并「保留」或「弃用」当前段落', 'error');
        const card = this.els.segmentList.querySelector('[data-status="review"]');
        card?.scrollIntoView({ behavior: 'smooth', block: 'center' });
      }
      return;
    }
    this.clearRecError();
    this.els.btnStart.disabled = true;

    const seq = (this.attemptSeq += 1);
    const rec = {
      id: (globalThis.crypto?.randomUUID?.() ?? `seg-${Date.now()}-${seq}`),
      seq,
      status: 'recording',
      startedAt: Date.now(),
      endedAt: null,
      durationMs: 0,
      wav: null,
      wavUrl: null,
      size: null,
      error: null,
      restored: false,
      captureStats: null,
    };
    const capture = new SegmentCapture();
    capture.onLevel = (rms) => {
      if (this.live && this.live.capture === capture) this.updateMeter(rms);
    };

    this.segments.push(rec);
    this.captures.set(seq, capture);
    this.live = { rec, capture };
    this.render();
    this.startTimer(rec);

    try {
      await capture.start();
      // 启动期间用户可能已经点了停止（等待权限）；stop 流程会接管
      if (!this.live || this.live.capture !== capture) return;
      this.renderControls();
    } catch (err) {
      this.stopTimer();
      this.resetMeter();
      this.live = null;
      this.captures.delete(seq);
      this.segments = this.segments.filter((s) => s !== rec);
      this.showRecError(this.describeMicError(err));
      this.render();
      await this.checkCapabilities();
    }
  }

  describeMicError(err) {
    const name = err?.name || '';
    if (name === 'NotAllowedError' || name === 'PermissionDeniedError') {
      return '麦克风权限被拒绝，无法开录。请在浏览器地址栏允许麦克风后重试。';
    }
    if (name === 'NotFoundError' || name === 'DevicesNotFoundError') {
      return '没有检测到麦克风设备，请连接麦克风后重试。';
    }
    if (name === 'NotReadableError' || name === 'TrackStartError') {
      return '麦克风被其他应用占用或无法读取，请关闭其他录音/会议软件后重试。';
    }
    return `无法启动麦克风：${err?.message || String(err)}。可重试。`;
  }

  async onStopToReview() {
    const live = this.live;
    if (!live || this.uiBusy) return;
    this.setBusy(true, '正在结束收音并生成 WAV…');
    this.stopTimer();
    this.resetMeter();

    const { rec, capture } = live;
    try {
      await capture.stop();
      const wav = capture.encodeWav();
      rec.endedAt = capture.endedAt;
      rec.durationMs = rec.endedAt - rec.startedAt;
      rec.wav = wav;
      rec.size = wav.size;
      rec.wavUrl = URL.createObjectURL(wav);
      rec.status = 'review';
      rec.captureStats = capture.snapshotStats();
      capture.releaseBuffers();
      this.live = null;
      this.setBusy(false);
      this.els.timer.textContent = '00:00.0';
      this.render();
      const card = this.els.segmentList.querySelector(`[data-id="${cssEscape(rec.id)}"]`);
      card?.scrollIntoView({ behavior: 'smooth', block: 'center' });
      card?.classList.add('card-flash');
      this.toast(`第 ${rec.seq} 段收音完成，请试听后保留或弃用`);
    } catch (err) {
      // 编码等异常：回到可重试状态，保留现场
      this.live = null;
      this.setBusy(false);
      rec.status = 'failed';
      rec.error = `生成 WAV 失败：${err?.message || String(err)}`;
      rec.captureStats = capture.snapshotStats();
      this.render();
    }
  }

  async onStopAndDiscard() {
    const live = this.live;
    if (!live || this.uiBusy) return;
    this.setBusy(true, '正在丢弃本段…');
    this.stopTimer();
    this.resetMeter();

    const { rec, capture } = live;
    await capture.stop();
    rec.endedAt = capture.endedAt;
    rec.durationMs = rec.endedAt - rec.startedAt;
    rec.status = 'discarded';
    rec.captureStats = capture.snapshotStats();
    capture.releaseBuffers();
    this.live = null;
    this.setBusy(false);
    this.els.timer.textContent = '00:00.0';
    this.render();
    this.toast(`已弃用第 ${rec.seq} 段（含可能晚到的数据已隔离），可以继续录制下一段`);
  }

  // ---------------------------------------------------------------- 确认 / 保存

  async keepSegment(rec) {
    if (rec.status !== 'review') return;
    rec.status = 'saving';
    rec.error = null;
    this.render();

    try {
      await putSegment({
        id: rec.id,
        seq: rec.seq,
        startedAt: rec.startedAt,
        endedAt: rec.endedAt,
        durationMs: rec.durationMs,
        sampleRate: 16000,
        channels: 1,
        encoding: 'pcm-s16le',
        size: rec.size,
        wav: rec.wav,
        savedAt: Date.now(),
      });
      rec.status = 'saved';
      rec.savedAt = Date.now();
      rec.restored = false;
      this.render();
      // 合成在后台按代际调度：不等待、不阻塞访员继续录音/保留/重试
      this.requestMerge();
      this.toast(`第 ${rec.seq} 段已确认并保存到本机浏览器，整场 WAV 正在更新`);
    } catch (err) {
      rec.status = 'failed';
      rec.error = describeStorageError(err);
      this.render();
      this.renderStorageWarning();
      this.toast('段落保存失败，未进入整场回听，可在卡片上重试', 'error');
    }
  }

  async retrySave(rec) {
    if (rec.status !== 'failed') return;
    rec.status = 'saving';
    rec.error = null;
    this.render();
    try {
      // 极端情况下此前 WAV 生成失败：从仍保留的采集分块重新编码
      if (!rec.wav) {
        const cap = this.captures.get(rec.seq);
        if (!cap) throw new Error('本段音频数据已不可用，请弃用后重新录制');
        rec.wav = cap.encodeWav();
        rec.size = rec.wav.size;
        rec.wavUrl = URL.createObjectURL(rec.wav);
        cap.releaseBuffers();
      }
      await putSegment({
        id: rec.id,
        seq: rec.seq,
        startedAt: rec.startedAt,
        endedAt: rec.endedAt,
        durationMs: rec.durationMs,
        sampleRate: 16000,
        channels: 1,
        encoding: 'pcm-s16le',
        size: rec.size,
        wav: rec.wav,
        savedAt: Date.now(),
      });
      rec.status = 'saved';
      rec.savedAt = Date.now();
      this.render();
      this.renderStorageWarning();
      this.requestMerge();
      this.toast(`第 ${rec.seq} 段重试保存成功，已触发含全部已保存段落的整场合成`);
    } catch (err) {
      rec.status = 'failed';
      rec.error = describeStorageError(err);
      this.render();
      this.renderStorageWarning();
      this.toast('重试仍失败，可再次重试或弃用该段', 'error');
    }
  }

  discardReview(rec) {
    if (rec.wavUrl) {
      URL.revokeObjectURL(rec.wavUrl);
      rec.wavUrl = null;
    }
    rec.wav = null;
    rec.status = 'discarded';
    this.render();
    this.toast(`第 ${rec.seq} 段已弃用，可继续录制`);
  }

  discardFailed(rec) {
    if (rec.wavUrl) {
      URL.revokeObjectURL(rec.wavUrl);
      rec.wavUrl = null;
    }
    rec.wav = null;
    rec.status = 'discarded';
    this.renderStorageWarning();
    this.render();
    this.toast(`已弃用保存失败的第 ${rec.seq} 段`);
  }

  clearDiscarded() {
    const removed = this.segments.filter((s) => s.status === 'discarded');
    for (const rec of removed) {
      if (rec.wavUrl) URL.revokeObjectURL(rec.wavUrl);
    }
    this.segments = this.segments.filter((s) => s.status !== 'discarded');
    this.render();
    this.toast(`已清空 ${removed.length} 条弃用记录`);
  }

  // ---------------------------------------------------------------- 刷新恢复

  async restoreFromBrowser() {
    try {
      const records = await getAllSegments();
      records.sort((a, b) => (a.seq ?? 0) - (b.seq ?? 0));
      for (const stored of records) {
        const wav = stored.wav instanceof Blob ? stored.wav : new Blob([stored.wav], { type: 'audio/wav' });
        const rec = {
          id: stored.id,
          seq: stored.seq ?? this.attemptSeq + 1,
          status: 'saved',
          startedAt: stored.startedAt ?? null,
          endedAt: stored.endedAt ?? null,
          durationMs: stored.durationMs ?? 0,
          wav,
          size: stored.size ?? wav.size,
          wavUrl: URL.createObjectURL(wav),
          error: null,
          restored: true,
          captureStats: null,
        };
        this.attemptSeq = Math.max(this.attemptSeq, rec.seq);
        this.segments.push(rec);
      }
      if (records.length > 0) {
        this.els.restoreBanner.hidden = false;
        this.els.restoreBanner.textContent =
          `刷新后已从本机浏览器恢复 ${records.length} 个“已确认且保存成功”的段落，按录制顺序连续排列；未保存/已弃用的段落不会恢复。`;
      }
    } catch (err) {
      this.els.storageWarning.hidden = false;
      this.els.storageWarning.textContent =
        `无法读取本机浏览器存储，刷新前已保存的段落可能无法恢复：${err?.message || String(err)}`;
    }
  }

  // ---------------------------------------------------------------- 保存警示

  /** 按当前 failed 段落数量刷新顶部保存警示条（失败段不进整场）。 */
  renderStorageWarning() {
    const failed = this.segments.filter((s) => s.status === 'failed');
    if (failed.length === 0) {
      this.els.storageWarning.hidden = true;
      this.els.storageWarning.textContent = '';
      return;
    }
    const seqs = failed.map((s) => s.seq).join('、');
    this.els.storageWarning.hidden = false;
    this.els.storageWarning.textContent =
      `有 ${failed.length} 个段落保存失败（第 ${seqs} 段）：它们不会进入整场回听与下载，`
      + '请在对应卡片上「重试保存」或「弃用本段」；其他已保存段落的整场成品仍可使用。';
  }

  // ---------------------------------------------------------------- 整场合并（代际调度）

  /** 当前已保存段落（按录制顺序）。快照在发起请求时固定，避免异步期间状态变化串稿。 */
  savedSegmentsForMerge() {
    return this.segments
      .filter((s) => s.status === 'saved' && s.wav)
      .sort((a, b) => a.seq - b.seq);
  }

  /**
   * 发起一次整场合成（立即返回，不阻塞录音/保留/重试）。
   * 快速连续调用会产生多个代际任务；MergeCoordinator 保证只有最新一代提交，
   * 旧稿迟到的成功文件或失败报错都不能改动当前成品与状态。
   */
  requestMerge() {
    const saved = this.savedSegmentsForMerge();
    if (saved.length === 0) {
      this.renderMergePanel();
      return null;
    }
    return this.merge.request({
      seqs: saved.map((s) => s.seq),
      blobs: saved.map((s) => s.wav),
      segments: saved,
    });
  }

  /** 协调器调用的实际合成：格式校验 + PCM 无缝拼接 + 时长统计；外层包自测接缝。 */
  async runSessionMerge(job) {
    const { gen, seqs, snapshot } = job;
    const segments = Array.isArray(snapshot.segments) ? snapshot.segments : [];
    return mergeControl.run(gen, seqs, async () => {
      const merged = await concatWavBlobs(snapshot.blobs);
      const infos = await Promise.all(segments.map((s) => inspectWavBlob(s.wav)));
      const totalSec = infos.reduce((acc, info) => acc + info.durationSec, 0);
      return {
        blob: merged,
        size: merged.size,
        totalSec,
        detail: infos.map((info, i) => ({
          seq: segments[i]?.seq ?? null,
          durationSec: info.durationSec,
        })),
      };
    });
  }

  /**
   * 新一代成品就绪的唯一提交点：播放器 src、下载 href、段号徽章、统计信息
   * 在同一回调内一起切换到新版本；新 URL 全部挂载后才释放上一版 URL，
   * 因此合成期间旧成品的下载链接始终可打开。
   */
  commitMergedVersion(version) {
    const { mergedPlayer: player, btnDownload: download } = this.els;
    const url = URL.createObjectURL(version.blob);
    const oldUrl = this.readyUrl;

    player.src = url;
    player.hidden = false;
    try {
      player.load();
    } catch { /* 赋值 src 后浏览器通常已自动开始加载 */ }

    download.href = url;
    download.hidden = false;
    download.setAttribute('download', `口述访谈整场_${timestampStamp(new Date(version.createdAt))}.wav`);

    this.readyUrl = url;
    this.renderMergePanel();

    if (oldUrl && oldUrl !== url) {
      // 新引用（播放器 + 下载锚）均已切换，旧 Blob URL 方可释放
      URL.revokeObjectURL(oldUrl);
    }
  }

  /** 渲染整场面板：当前成品段号 + 生成中/更新中/失败/就绪状态与中文提示。 */
  renderMergePanel() {
    const els = this.els;
    const box = els.playerBox;
    const player = els.mergedPlayer;
    const download = els.btnDownload;

    const current = this.merge.current;
    const latestJob = this.merge.jobs.get(this.merge.latestGen);
    const latestRunning = Boolean(latestJob && latestJob.status === 'running');
    const error = this.merge.lastError;

    // —— 段号徽章标注的是“当前这份可回听/下载的 WAV”实际包含的段号 ——
    if (current) {
      els.mergeSegBadge.hidden = false;
      els.mergeSegNumbers.textContent = current.seqs.map((n) => String(n)).join('、');
      els.mergeVersion.textContent = `合成版本 v${current.gen}`;
      player.hidden = false;
      download.hidden = false;
      els.mergeInfo.textContent =
        `${current.seqs.length} 段 · 总时长 ${formatDuration((current.totalSec ?? 0) * 1000)} · `
        + `${formatBytes(current.size)} · 16 kHz 单声道 PCM · 段间无静音`;
    } else {
      els.mergeSegBadge.hidden = true;
      els.mergeSegNumbers.textContent = '—';
      els.mergeVersion.textContent = '';
      els.mergeInfo.textContent = '';
      // 首次生成成功前，整场回听与下载暂不可用
      player.hidden = true;
      download.hidden = true;
    }

    els.mergeSpinner.hidden = !latestRunning;
    els.btnMergeRetry.hidden = !error;
    els.mergeStatusLine.classList.toggle('is-error', Boolean(error));

    let state;
    let text;
    if (!current) {
      if (error) {
        state = 'error';
        text = `首场整场 WAV 合成失败：${error.message}。首次合成成功前，整场回听与下载暂不可用；`
          + '可点「重新合成整场」重试（已保存的段落都在本机，不会丢失）。';
      } else if (latestRunning) {
        state = 'generating';
        text = `正在首次合成整场 WAV（按录制顺序拼接第 ${latestJob.seqs.join('、')} 段），`
          + '完成后播放器与下载会自动可用…';
      } else {
        state = 'empty';
        text = '还没有已保存段落：在左侧录制并「保留本段」后，这里会自动按录制顺序合成整场 WAV。';
      }
    } else if (error) {
      state = 'error';
      text = `整场更新失败：${error.message}。当前可回听/下载的仍是包含第 ${current.seqs.join('、')} 段的 `
        + `v${current.gen} 成品，不受本次失败影响；可点「重新合成整场」再试。`;
    } else if (latestRunning) {
      state = 'updating';
      text = `正在按最新已保存段落重新合成（新稿将包含第 ${latestJob.seqs.join('、')} 段）。`
        + `合成期间当前 v${current.gen}（包含第 ${current.seqs.join('、')} 段）仍可正常回听和下载；`
        + '新版就绪后，播放器、下载链接与段号会一起切换。';
    } else {
      state = 'ready';
      text = `整场 WAV 已是最新（v${current.gen}，包含第 ${current.seqs.join('、')} 段），回听与下载指向同一份文件。`;
    }
    box.dataset.mergeState = state;
    els.mergeStatusText.textContent = text;
  }

  renderStats() {
    const saved = this.segments.filter((s) => s.status === 'saved');
    const failed = this.segments.filter((s) => s.status === 'failed');
    const review = this.segments.filter((s) => s.status === 'review');
    if (this.segments.length === 0) {
      this.els.sessionStats.textContent = '尚无段落';
      return;
    }
    const parts = [`已保存 ${saved.length} 段`];
    if (review.length) parts.push(`待确认 ${review.length} 段`);
    if (failed.length) parts.push(`保存失败 ${failed.length} 段（未计入整场）`);
    const discarded = this.segments.filter((s) => s.status === 'discarded').length;
    if (discarded) parts.push(`已弃用 ${discarded} 段`);
    this.els.sessionStats.textContent = parts.join(' · ');
  }

  // ---------------------------------------------------------------- 渲染

  setBusy(value, text) {
    this.uiBusy = value;
    if (text) this.busyText = text;
    this.els.recBusy.hidden = !value;
    this.els.recBusyText.textContent = this.busyText;
    this.renderControls();
  }

  render() {
    this.renderControls();
    this.renderList();
    this.renderStats();
    this.renderMergePanel();
    this.els.btnClearDiscarded.hidden = !this.segments.some((s) => s.status === 'discarded');
    this.els.emptyList.hidden = this.segments.length > 0;
  }

  renderControls() {
    const { btnStart, btnStopKeep, btnStopDiscard, recStage, recState } = this.els;
    const recording = !!this.live;
    const busy = this.uiBusy;

    btnStart.hidden = recording;
    btnStopKeep.hidden = !recording;
    btnStopDiscard.hidden = !recording;

    btnStart.disabled = !this.canStart();
    btnStopKeep.disabled = busy;
    btnStopDiscard.disabled = busy;

    if (recording) {
      recStage.dataset.state = busy ? 'processing' : 'recording';
      recState.textContent = busy ? '正在结束处理…' : '正在录制…';
    } else {
      recStage.dataset.state = busy ? 'processing' : 'idle';
      recState.textContent = busy ? this.busyText : '待机';
    }
  }

  renderList() {
    const list = this.els.segmentList;
    list.replaceChildren();
    const ordered = [...this.segments].sort((a, b) => a.seq - b.seq);

    for (const rec of ordered) {
      list.appendChild(this.renderCard(rec));
    }
  }

  renderCard(rec) {
    const card = document.createElement('li');
    card.className = `seg-card`;
    card.dataset.id = rec.id;
    card.dataset.seq = String(rec.seq);
    card.dataset.status = rec.status;

    const head = document.createElement('div');
    head.className = 'seg-head';

    const seqChip = document.createElement('span');
    seqChip.className = 'seg-seq';
    seqChip.textContent = `第 ${rec.seq} 段`;
    head.appendChild(seqChip);

    const title = document.createElement('span');
    title.className = 'seg-title';
    title.textContent = this.cardTitle(rec);
    head.appendChild(title);

    if (rec.restored) {
      const mark = document.createElement('span');
      mark.className = 'restored-mark';
      mark.textContent = '刷新恢复';
      head.appendChild(mark);
    }

    const tag = document.createElement('span');
    tag.className = `seg-status-tag tag-${rec.status}`;
    tag.textContent = STATUS_TEXT[rec.status] || rec.status;
    head.appendChild(tag);
    card.appendChild(head);

    const meta = document.createElement('div');
    meta.className = 'seg-meta';
    meta.textContent = this.cardMeta(rec);
    card.appendChild(meta);

    if (rec.wavUrl && (rec.status === 'review' || rec.status === 'saved' || rec.status === 'failed')) {
      const audio = document.createElement('audio');
      audio.className = 'seg-audio';
      audio.controls = true;
      audio.preload = 'none';
      audio.src = rec.wavUrl;
      card.appendChild(audio);
    }

    if (rec.status === 'failed' && rec.error) {
      const err = document.createElement('div');
      err.className = 'seg-error';
      err.textContent = rec.error;
      card.appendChild(err);
    }

    const actions = document.createElement('div');
    actions.className = 'seg-actions';
    if (rec.status === 'review') {
      actions.appendChild(this.actionButton('keep', rec, '保留本段（保存到本机）', 'btn-ok'));
      actions.appendChild(this.actionButton('discard-review', rec, '弃用本段', 'btn-ghost-danger'));
      const note = document.createElement('span');
      note.className = 'seg-note';
      note.textContent = '试听满意再保留；保留后才会写入本机存储并进入整场 WAV。';
      card.appendChild(actions);
      card.appendChild(note);
    } else if (rec.status === 'saving') {
      const note = document.createElement('span');
      note.className = 'seg-note';
      note.textContent = '正在写入浏览器 IndexedDB…';
      card.appendChild(actions);
      card.appendChild(note);
    } else if (rec.status === 'failed') {
      actions.appendChild(this.actionButton('retry', rec, '重试保存', 'btn-primary'));
      actions.appendChild(this.actionButton('discard-failed', rec, '弃用本段', 'btn-ghost-danger'));
      card.appendChild(actions);
    } else if (rec.status === 'discarded') {
      const note = document.createElement('span');
      note.className = 'seg-note';
      note.textContent = '该段未保存，不进入整场回听与下载；刷新后也不会恢复。';
      card.appendChild(note);
    }
    return card;
  }

  cardTitle(rec) {
    switch (rec.status) {
      case 'recording': return '正在采集麦克风…';
      case 'review': return '收音完成，等待试听确认';
      case 'saving': return '正在保存段落';
      case 'saved': return rec.restored ? '已保存段落（来自刷新前的本机存储）' : '已确认保留的段落';
      case 'failed': return '保存失败的段落';
      case 'discarded': return '已弃用段落';
      default: return '段落';
    }
  }

  cardMeta(rec) {
    const parts = [];
    if (rec.durationMs > 0) parts.push(`时长 ${formatDuration(rec.durationMs)}`);
    if (rec.size) parts.push(formatBytes(rec.size));
    if (rec.startedAt) {
      const d = new Date(rec.startedAt);
      parts.push(`${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}:${String(d.getSeconds()).padStart(2, '0')} 开始`);
    }
    if (rec.captureStats && rec.captureStats.lateChunksAfterStop > 0) {
      parts.push(`晚到丢弃块 ${rec.captureStats.lateChunksAfterStop}`);
    }
    return parts.join(' · ') || '—';
  }

  actionButton(action, rec, label, cls) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = `btn ${cls}`;
    btn.dataset.action = action;
    btn.dataset.id = rec.id;
    btn.textContent = label;
    if (rec.status === 'saving') btn.disabled = true;
    return btn;
  }

  // ---------------------------------------------------------------- 计时器/电平

  startTimer(rec) {
    this.stopTimer();
    const tick = () => {
      const end = this.live?.rec === rec ? Date.now() : rec.endedAt ?? Date.now();
      this.els.timer.textContent = formatDuration(end - rec.startedAt);
    };
    tick();
    this.timerHandle = setInterval(tick, 100);
  }

  stopTimer() {
    if (this.timerHandle) {
      clearInterval(this.timerHandle);
      this.timerHandle = null;
    }
    if (this.live?.rec) {
      this.els.timer.textContent = formatDuration(this.live.rec.endedAt
        ? this.live.rec.endedAt - this.live.rec.startedAt
        : Date.now() - this.live.rec.startedAt);
    }
  }

  updateMeter(rms) {
    // 语音常见 RMS 约 0.02~0.3；做一点增益并封顶
    const pct = Math.max(0, Math.min(100, Math.round(rms * 320)));
    this.els.meterFill.style.width = `${pct}%`;
  }

  resetMeter() {
    this.els.meterFill.style.width = '0%';
  }

  // ---------------------------------------------------------------- 提示

  showRecError(message) {
    this.els.recError.textContent = message;
    this.els.recError.hidden = false;
  }

  clearRecError() {
    this.els.recError.textContent = '';
    this.els.recError.hidden = true;
  }

  toast(message, kind = 'info') {
    const el = this.els.toast;
    el.textContent = message;
    el.classList.toggle('toast-error', kind === 'error');
    el.hidden = false;
    requestAnimationFrame(() => el.classList.add('show'));
    if (this.toastHandle) clearTimeout(this.toastHandle);
    this.toastHandle = setTimeout(() => {
      el.classList.remove('show');
      setTimeout(() => { el.hidden = true; }, 250);
    }, 3200);
  }

  // ---------------------------------------------------------------- 调试快照

  debugState() {
    return {
      capability: { ...this.capability, problems: [...this.capability.problems] },
      attemptSeq: this.attemptSeq,
      liveSeq: this.live?.rec?.seq ?? null,
      uiBusy: this.uiBusy,
      storageFault: storageFault.isArmed(),
      segments: this.segments.map((s) => ({
        id: s.id,
        seq: s.seq,
        status: s.status,
        durationMs: s.durationMs,
        size: s.size ?? (s.wav ? s.wav.size : null),
        restored: Boolean(s.restored),
        error: s.error ?? null,
        captureStats: s.captureStats ?? null,
      })),
      // 兼容旧自测：merged 描述“当前已提交成品”
      merged: this.merge.current
        ? {
            gen: this.merge.current.gen,
            seqs: [...this.merge.current.seqs],
            size: this.merge.current.size,
            hasUrl: Boolean(this.readyUrl),
            playerDuration: this.els.mergedPlayer.duration ?? null,
          }
        : null,
      // 代际调度完整视图（任务/状态/统计），供乱序与失败实测断言
      merge: this.merge.view(),
      panelState: this.els.playerBox?.dataset.mergeState ?? null,
    };
  }
}

function cssEscape(value) {
  return globalThis.CSS?.escape ? CSS.escape(value) : String(value).replace(/["\\]/g, '\\$&');
}

const app = new RecorderApp();
app.init().catch((err) => {
  // 初始化失败也要在页面上可见
  const badge = document.getElementById('capBadgeText');
  if (badge) badge.textContent = '页面初始化失败：' + (err?.message || String(err));
  console.error('[oral-recorder] init failed', err);
});
