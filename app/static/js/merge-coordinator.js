// 整场 WAV 合成的代际调度器（框架无关，可在 Node 单测中直接导入）。
//
// 要解决的竞态（任务场景）：
//   第 2 段保存失败 → 访员保留第 3 段（触发合成 A，快照含第 1、3 段）
//   → 立刻重试第 2 段保存成功（触发合成 B，快照含第 1、2、3 段）。
// 两次合成异步完成顺序不确定。朴素实现里：
//   1) 旧稿 A 若晚于新稿 B 完成，会用只含 [1,3] 的旧 WAV 覆盖播放器/下载链接，
//      整场漏掉第 2 段；
//   2) 每次合成开始就 revoke 旧 ObjectURL 并清空当前 Blob，合成期间下载链接打不开、
//      播放器指向已失效 URL；
//   3) 旧合成迟到的 reject 会把“合并失败”状态盖到新版上。
//
// 本调度器用单调递增的 gen 作为代际令牌，保证四条不变量：
//   I1. 只有“最新一代请求”的成功结果可以提交为 current（页面唯一成品）；
//   I2. 旧代迟到的成功结果直接丢弃：不创建 URL、不触发 onCommit、不改状态；
//   I3. 旧代迟到的失败只计入统计，绝不写入 lastError / current；
//   I4. 最新一代失败只更新错误提示，current 保持上一版已提交成品（其 URL 仍有效）。
// 另外请求之间没有互斥/排队：旧代任务即使永远卡住（Promise 不结算），
// 新一代也能正常执行并提交切换。

/**
 * @typedef {Object} MergeSnapshot
 * @property {number[]} seqs 本次合成包含的段号（录制顺序）
 * @property {Blob[]} [blobs] 各段 WAV Blob
 * @property {unknown} [segments] 调用方附带的段落记录（供合成器取时长等）
 */

/**
 * @typedef {Object} MergeResult
 * @property {Blob} blob 合成出的整场 WAV
 * @property {number} [size]
 * @property {number} [totalSec]
 * @property {unknown} [detail]
 */

/**
 * @typedef {Object} CommittedVersion
 * @property {number} gen
 * @property {number[]} seqs
 * @property {Blob|null} blob
 * @property {number} size
 * @property {number|null} totalSec
 * @property {unknown} detail
 * @property {number} createdAt
 */

export class MergeCoordinator {
  /**
   * @param {Object} opts
   * @param {(job: MergeJob) => Promise<MergeResult>} opts.runMerge 实际合成函数
   * @param {(version: CommittedVersion, job: MergeJob) => void} [opts.onCommit]
   *        最新一代成功提交时回调（UI 在此原子切换播放器/下载/段号）
   * @param {(view: CoordinatorView) => void} [opts.onChange] 任意调度状态变化回调
   */
  constructor({ runMerge, onCommit, onChange } = {}) {
    if (typeof runMerge !== 'function') {
      throw new Error('MergeCoordinator 需要 runMerge 函数');
    }
    this.runMerge = runMerge;
    this.onCommit = typeof onCommit === 'function' ? onCommit : null;
    this.onChange = typeof onChange === 'function' ? onChange : null;

    /** 最新已请求的代际号（单调递增） */
    this.latestGen = 0;
    /** @type {Map<number, MergeJob>} 全部任务（含仍在飞行的旧代） */
    this.jobs = new Map();
    /** 唯一已提交成品；null 表示首次生成尚未成功 */
    /** @type {CommittedVersion|null} */
    this.current = null;
    /** 最新一代请求的失败信息（最新请求失败且尚无更新请求/成功提交时存在） */
    /** @type {{gen:number,message:string,at:number,seqs:number[]}|null} */
    this.lastError = null;
    this.stats = {
      requested: 0,
      committed: 0,
      staleSuccessDiscarded: 0,
      staleErrorIgnored: 0,
      latestFailed: 0,
    };
  }

  /**
   * 请求一次合成。立即返回 gen；合成在后台进行，结算时按代际裁决。
   * @param {MergeSnapshot} snapshot
   * @returns {number} gen
   */
  request(snapshot) {
    const gen = (this.latestGen += 1);
    this.stats.requested += 1;
    const job = {
      gen,
      seqs: Array.isArray(snapshot?.seqs) ? [...snapshot.seqs] : [],
      snapshot,
      status: 'running', // running | committed | stale-success | failed | stale-error
      startedAt: Date.now(),
      settledAt: null,
      result: null,
      error: null,
    };
    this.jobs.set(gen, job);
    // 新请求是一次新的尝试：清除上一轮“最新失败”提示。
    // 仍在飞行的旧任务结算时由 gen 守卫处理，不会复活这个错误。
    this.lastError = null;
    this.emitChange();
    // 不 await：调用方（保存流程/初始化）不能被合成耗时阻塞
    void this.execute(job);
    return gen;
  }

  /** @param {MergeJob} job */
  async execute(job) {
    try {
      const result = await this.runMerge(job);
      job.result = result ?? null;
      job.settledAt = Date.now();

      if (job.gen !== this.latestGen) {
        // I2：旧代迟到的文件——丢弃，绝不提交，也不能触碰当前成品 / DOM。
        // 合成出的 Blob 从未交给页面（没有 ObjectURL），立即释放引用，避免长会话累积。
        job.status = 'stale-success';
        job.result = null;
        this.stats.staleSuccessDiscarded += 1;
        this.emitChange();
        return;
      }

      // 最新一代成功：提交为唯一成品
      job.status = 'committed';
      const version = {
        gen: job.gen,
        seqs: [...job.seqs],
        blob: result?.blob ?? null,
        size: Number.isFinite(result?.size)
          ? /** @type {number} */ (result.size)
          : (result?.blob?.size ?? 0),
        totalSec: Number.isFinite(result?.totalSec) ? /** @type {number} */ (result.totalSec) : null,
        detail: result?.detail ?? null,
        createdAt: Date.now(),
      };
      this.current = version;
      // Blob 生命周期交给已提交版本与 DOM 层创建的 ObjectURL；任务表不再长期持有结果。
      job.result = null;
      this.stats.committed += 1;
      this.lastError = null;
      if (this.onCommit) {
        try {
          this.onCommit(version, job);
        } catch (err) {
          // DOM 切换回调异常不应回滚调度状态；记录但不影响代际裁决
          console.error('[merge-coordinator] onCommit 回调异常：', err);
        }
      }
      this.emitChange();
    } catch (err) {
      job.settledAt = Date.now();
      job.error = err;
      const message = err?.message ? String(err.message) : String(err);

      if (job.gen !== this.latestGen) {
        // I3：旧代迟到的报错——吞掉，不能改动新版的文件或状态
        job.status = 'stale-error';
        this.stats.staleErrorIgnored += 1;
        this.emitChange();
        return;
      }

      // I4：最新一代失败：提示原因，但保留 current 上一版成品
      job.status = 'failed';
      this.stats.latestFailed += 1;
      this.lastError = { gen: job.gen, message, at: Date.now(), seqs: [...job.seqs] };
      this.emitChange();
    }
  }

  /** 供 UI / 自测读取的视图模型（不含 Blob 本体）。 */
  view() {
    const latestJob = this.jobs.get(this.latestGen) || null;
    const pending = latestJob && latestJob.status === 'running'
      ? { gen: latestJob.gen, seqs: [...latestJob.seqs], startedAt: latestJob.startedAt }
      : null;
    return {
      latestGen: this.latestGen,
      hasCurrent: Boolean(this.current),
      current: this.current
        ? {
            gen: this.current.gen,
            seqs: [...this.current.seqs],
            size: this.current.size,
            totalSec: this.current.totalSec,
            createdAt: this.current.createdAt,
          }
        : null,
      pending,
      error: this.lastError ? { ...this.lastError, seqs: [...this.lastError.seqs] } : null,
      stats: { ...this.stats },
      jobs: [...this.jobs.values()].map((j) => ({
        gen: j.gen,
        seqs: [...j.seqs],
        status: j.status,
        startedAt: j.startedAt,
        settledAt: j.settledAt,
        error: j.error?.message ? String(j.error.message) : null,
      })),
    };
  }

  /** 测试/极端场景：清空全部代际与成品。页面正常生命周期不调用。 */
  reset() {
    this.latestGen = 0;
    this.jobs.clear();
    this.current = null;
    this.lastError = null;
    this.stats = {
      requested: 0,
      committed: 0,
      staleSuccessDiscarded: 0,
      staleErrorIgnored: 0,
      latestFailed: 0,
    };
    this.emitChange();
  }

  emitChange() {
    if (!this.onChange) return;
    try {
      this.onChange(this.view());
    } catch {
      /* 渲染异常不得影响调度 */
    }
  }
}

/** @typedef {Object} MergeJob
 * @property {number} gen
 * @property {number[]} seqs
 * @property {MergeSnapshot} snapshot
 * @property {'running'|'committed'|'stale-success'|'failed'|'stale-error'} status
 * @property {number} startedAt
 * @property {number|null} settledAt
 * @property {MergeResult|null} result
 * @property {unknown} error
 */

/** @typedef {Object} CoordinatorView
 * @property {number} latestGen
 * @property {boolean} hasCurrent
 * @property {{gen:number,seqs:number[],size:number,totalSec:number|null,createdAt:number}|null} current
 * @property {{gen:number,seqs:number[],startedAt:number}|null} pending
 * @property {{gen:number,message:string,at:number,seqs:number[]}|null} error
 * @property {{requested:number,committed:number,staleSuccessDiscarded:number,staleErrorIgnored:number,latestFailed:number}} stats
 * @property {Array<{gen:number,seqs:number[],status:string,startedAt:number,settledAt:number|null,error:string|null}>} jobs
 */
