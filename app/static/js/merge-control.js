// 整场合成的自测接缝（与 idb-store.js 的 storageFault 同一思路）。
//
// 默认不 arm：run() 直接透传真实合成，真实使用路径零影响。
// E2E / 单测通过 window.ORAL.mergeArm(...) 注入确定性的：
//   - delayMs：每个合成任务先等待（放大竞态窗口）；
//   - failSeqs：段号快照完全匹配的任务在真实合成前后抛错（模拟合成失败）；
//   - hold / holdSeqs：合成完成后挂在一个闸门 Promise 上，
//     由测试按任意顺序 mergeResolve(gen) / mergeReject(gen)，
//     从而精确制造“新稿先完成、旧稿迟到（文件或报错）”与“旧合成永久卡住”。
//
// 闸门按协调器分配的 gen 登记；gen 由 MergeCoordinator 单调分配，
// 测试从 ORAL.state().merge.jobs 读取每个任务的 gen 与段号。

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function sameSeqSet(a, b) {
  return Array.isArray(a) && Array.isArray(b)
    && a.length === b.length
    && a.every((value, index) => value === b[index]);
}

/** @type {null | {delayMs?:number, failSeqs?:number[], message?:string, hold?:boolean, holdSeqs?:number[][]}} */
let script = null;
/** gen -> { resolve, reject } 挂起的合成闸门 */
const gates = new Map();
/** 最近事件流水（调试/断言用） */
const events = [];
const MAX_EVENTS = 200;

function record(event) {
  events.push({ at: Date.now(), ...event });
  if (events.length > MAX_EVENTS) events.shift();
}

export const mergeControl = {
  /** 武装脚本。会清空旧闸门与事件流水（不影响页面上已在飞行的协调器任务）。 */
  arm(config = {}) {
    script = { ...config };
    gates.clear();
    events.length = 0;
    return true;
  },

  /** 解除脚本并放行所有仍挂起的闸门（按成功放行，避免遗留 pending Promise）。 */
  reset() {
    for (const [gen, gate] of gates) {
      try { gate.resolve(); } catch { /* noop */ }
      gates.delete(gen);
    }
    script = null;
    events.length = 0;
  },

  isArmed() {
    return script !== null;
  },

  gateGens() {
    return [...gates.keys()];
  },

  events() {
    return events.slice();
  },

  /** 放行指定 gen 的挂起合成（旧稿迟到的“文件”在此刻才结算）。 */
  resolve(gen) {
    const key = Number(gen);
    const gate = gates.get(key);
    if (!gate) return false;
    gates.delete(key);
    record({ phase: 'gate-resolve', gen: key });
    gate.resolve();
    return true;
  },

  /** 让指定 gen 的挂起合成以报错结算（旧稿迟到的“报错”）。 */
  reject(gen, message) {
    const key = Number(gen);
    const gate = gates.get(key);
    if (!gate) return false;
    gates.delete(key);
    record({ phase: 'gate-reject', gen: key, message: message || null });
    gate.reject(new Error(message || `旧合成迟到报错（自测注入，gen=${key}）`));
    return true;
  },

  /** 按登记顺序放行全部闸门，返回被放行的 gen 列表。 */
  releaseAll() {
    const gens = [...gates.keys()];
    for (const gen of gens) this.resolve(gen);
    return gens;
  },

  /**
   * 包装真实合成。协调器的 runMerge 调用它；返回值/异常即该代任务的结算。
   * @param {number} gen 协调器代际号
   * @param {number[]} seqs 本任务快照段号
   * @param {() => Promise<unknown>} realMerge 真实合成（concat + 统计）
   */
  async run(gen, seqs, realMerge) {
    record({ phase: 'start', gen, seqs: [...seqs] });
    const cfg = script;
    if (!cfg) {
      return realMerge();
    }

    if (typeof cfg.delayMs === 'number' && cfg.delayMs > 0) {
      await sleep(cfg.delayMs);
    }

    if (cfg.failSeqs && sameSeqSet(cfg.failSeqs, seqs)) {
      record({ phase: 'fail-injected', gen, seqs: [...seqs] });
      throw new Error(cfg.message || `已注入的整场合成故障（gen=${gen}，段号 ${seqs.join('、')}）`);
    }

    const result = await realMerge();

    const shouldHold = cfg.hold === true
      || (Array.isArray(cfg.holdSeqs)
        && cfg.holdSeqs.some((held) => sameSeqSet(held, seqs)));

    if (shouldHold) {
      record({ phase: 'held', gen, seqs: [...seqs] });
      await new Promise((resolve, reject) => {
        gates.set(Number(gen), { resolve, reject });
      });
      record({ phase: 'released', gen, seqs: [...seqs] });
    }

    return result;
  },
};
