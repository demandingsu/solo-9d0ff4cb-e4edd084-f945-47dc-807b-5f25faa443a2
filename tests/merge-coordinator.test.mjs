// MergeCoordinator 代际裁决单测：乱序完成、旧稿迟到文件/报错、旧任务卡住、
// 最新一代失败保留当前成品、新请求清除错误。全部用可控 deferred，无需浏览器。

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MergeCoordinator } from '../app/static/js/merge-coordinator.js';

const tick = () => new Promise((r) => setTimeout(r, 0));

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/** 构造一个 runMerge：每次请求登记一个 deferred，由测试按顺序结算。 */
function makeHarness() {
  const gates = new Map();
  const commits = [];
  const changes = [];
  const coordinator = new MergeCoordinator({
    runMerge: async (job) => {
      const gate = deferred();
      gates.set(job.gen, gate);
      const payload = await gate.promise;
      return { blob: { name: `wav-gen-${job.gen}`, ...(payload || {}) }, size: 1000 + job.gen, totalSec: job.seqs.length };
    },
    onCommit: (version) => commits.push(version),
    onChange: (view) => changes.push(view),
  });
  return {
    coordinator,
    gates,
    commits,
    changes,
    settle: async (gen, value) => {
      gates.get(gen)?.resolve(value);
      await tick();
      await tick();
    },
    fail: async (gen, message) => {
      gates.get(gen)?.reject(new Error(message));
      await tick();
      await tick();
    },
  };
}

test('乱序完成：新稿先提交，旧稿迟到的成功结果被丢弃且不触发第二次提交', async () => {
  const h = makeHarness();
  h.coordinator.request({ seqs: [1] });
  await h.settle(1);
  assert.equal(h.coordinator.current?.seqs.join(','), '1');
  assert.equal(h.commits.length, 1);

  // A：保留第 3 段触发的旧快照 [1,3]；B：重试第 2 段触发的新快照 [1,2,3]
  const genA = h.coordinator.request({ seqs: [1, 3] });
  const genB = h.coordinator.request({ seqs: [1, 2, 3] });
  assert.equal(genA, 2);
  assert.equal(genB, 3);
  assert.equal(h.gates.size, 3);

  // 新稿 B 先完成 → 提交 [1,2,3]
  await h.settle(genB);
  assert.equal(h.coordinator.current.gen, genB);
  assert.deepEqual(h.coordinator.current.seqs, [1, 2, 3]);
  assert.equal(h.commits.length, 2);
  assert.equal(h.commits.at(-1).blob.name, 'wav-gen-3');

  // 旧稿 A 迟到完成 → 必须判为 stale-success
  await h.settle(genA);
  const jobA = h.coordinator.jobs.get(genA);
  assert.equal(jobA.status, 'stale-success');
  assert.equal(h.coordinator.stats.staleSuccessDiscarded, 1);
  assert.equal(h.commits.length, 2, '旧稿迟到文件不得触发提交');
  assert.equal(h.coordinator.current.gen, genB, '当前成品仍是新稿');
  assert.deepEqual(h.coordinator.current.seqs, [1, 2, 3]);
});

test('旧稿迟到的报错不能改动新版成品或错误状态', async () => {
  const h = makeHarness();
  h.coordinator.request({ seqs: [1] });
  await h.settle(1);

  const genA = h.coordinator.request({ seqs: [1, 3] });
  const genB = h.coordinator.request({ seqs: [1, 2, 3] });
  await h.settle(genB);
  const currentBefore = h.coordinator.current;

  await h.fail(genA, '旧合成迟到的注入错误');
  const jobA = h.coordinator.jobs.get(genA);
  assert.equal(jobA.status, 'stale-error');
  assert.equal(h.coordinator.stats.staleErrorIgnored, 1);
  assert.equal(h.coordinator.lastError, null, '旧代报错不得成为当前错误');
  assert.equal(h.coordinator.current, currentBefore, 'current 对象不被替换');
  assert.equal(h.commits.length, 2);

  const view = h.coordinator.view();
  assert.equal(view.error, null);
  assert.equal(view.current.gen, genB);
});

test('旧合成永久卡住时，新一代仍能完成并切换', async () => {
  const h = makeHarness();
  h.coordinator.request({ seqs: [1] });
  await h.settle(1);

  const stuckGen = h.coordinator.request({ seqs: [1, 3] }); // 永不结算
  const newGen = h.coordinator.request({ seqs: [1, 2, 3] });
  await h.settle(newGen);

  assert.equal(h.coordinator.jobs.get(stuckGen).status, 'running');
  assert.equal(h.coordinator.current.gen, newGen);
  assert.deepEqual(h.coordinator.current.seqs, [1, 2, 3]);
  const view = h.coordinator.view();
  assert.equal(view.pending, null, '最新一代已提交，不应显示更新中');
  assert.ok(view.jobs.some((j) => j.gen === stuckGen && j.status === 'running'));
});

test('最新一代失败：记录原因但保留上一版成品；新请求清除错误', async () => {
  const h = makeHarness();
  h.coordinator.request({ seqs: [1] });
  await h.settle(1);
  const goodVersion = h.coordinator.current;

  const badGen = h.coordinator.request({ seqs: [1, 2] });
  await h.fail(badGen, '格式不一致：1ch/44100Hz/16bit');

  assert.equal(h.coordinator.jobs.get(badGen).status, 'failed');
  assert.equal(h.coordinator.stats.latestFailed, 1);
  assert.ok(h.coordinator.lastError);
  assert.match(h.coordinator.lastError.message, /格式不一致/);
  assert.deepEqual(h.coordinator.lastError.seqs, [1, 2]);
  // 已有成品仍在
  assert.equal(h.coordinator.current, goodVersion);
  assert.equal(h.coordinator.current.seqs.join(','), '1');
  assert.equal(h.commits.length, 1);

  // 重新合成（新代）成功 → 错误清除并切换
  const retryGen = h.coordinator.request({ seqs: [1, 2] });
  assert.equal(h.coordinator.lastError, null, '新请求应清除旧失败提示');
  await h.settle(retryGen);
  assert.equal(h.coordinator.lastError, null);
  assert.equal(h.coordinator.current.gen, retryGen);
  assert.deepEqual(h.coordinator.current.seqs, [1, 2]);
  assert.equal(h.commits.length, 2);
});

test('首次生成失败时 current 为 null 且错误可见（页面据此禁用回听/下载）', async () => {
  const h = makeHarness();
  const gen = h.coordinator.request({ seqs: [1] });
  await h.fail(gen, '没有可合并的段落');
  assert.equal(h.coordinator.current, null);
  const view = h.coordinator.view();
  assert.equal(view.hasCurrent, false);
  assert.match(view.error.message, /没有可合并/);
  assert.equal(h.commits.length, 0);

  const retry = h.coordinator.request({ seqs: [1] });
  await h.settle(retry);
  assert.equal(h.coordinator.current?.gen, retry);
  assert.equal(h.coordinator.lastError, null);
});

test('view() 暴露完整任务代际与统计供自测断言', async () => {
  const h = makeHarness();
  const g1 = h.coordinator.request({ seqs: [1] });
  await h.settle(g1);
  const g2 = h.coordinator.request({ seqs: [1, 2] });
  await h.fail(g2, 'boom');
  const v = h.coordinator.view();
  assert.equal(v.latestGen, 2);
  assert.equal(v.jobs.length, 2);
  assert.deepEqual(v.jobs.map((j) => [j.gen, j.status]), [[1, 'committed'], [2, 'failed']]);
  assert.deepEqual(v.stats, {
    requested: 2,
    committed: 1,
    staleSuccessDiscarded: 0,
    staleErrorIgnored: 0,
    latestFailed: 1,
  });
});
