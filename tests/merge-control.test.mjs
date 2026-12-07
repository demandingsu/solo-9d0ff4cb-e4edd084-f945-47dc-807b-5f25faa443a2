// merge-control 自测接缝单测：脚本匹配、闸门按 gen 顺序放行/拒绝、reset 放行。

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mergeControl } from '../app/static/js/merge-control.js';

const real = async () => ({ ok: true });

test('默认无脚本时透传真实合成', async () => {
  mergeControl.reset();
  assert.equal(mergeControl.isArmed(), false);
  const out = await mergeControl.run(1, [1], real);
  assert.deepEqual(out, { ok: true });
});

test('failSeqs 匹配时抛注入错误，不匹配时正常合成', async () => {
  mergeControl.arm({ failSeqs: [1, 2], message: '注入合成失败' });
  await assert.rejects(mergeControl.run(7, [1, 2], real), /注入合成失败/);
  const out = await mergeControl.run(8, [1, 3], real);
  assert.deepEqual(out, { ok: true });
  mergeControl.reset();
});

test('hold 闸门可由测试按任意 gen 顺序结算', async () => {
  mergeControl.arm({ hold: true });
  const pA = mergeControl.run(2, [1, 3], real);
  const pB = mergeControl.run(3, [1, 2, 3], real);
  // 等待两个任务都走到闸门登记
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(mergeControl.gateGens().sort(), [2, 3]);

  // 先放新稿 gen3
  assert.equal(mergeControl.resolve(3), true);
  await assert.doesNotReject(pB);
  // 旧稿 gen2 迟到报错
  assert.equal(mergeControl.reject(2, '旧稿迟到错误'), true);
  await assert.rejects(pA, /旧稿迟到错误/);
  assert.equal(mergeControl.resolve(2), false, '已结算的闸门不能重复放行');
  mergeControl.reset();
});

test('holdSeqs 只挂匹配段号快照；reset 放行全部遗留闸门', async () => {
  mergeControl.arm({ holdSeqs: [[1, 3]] });
  const held = mergeControl.run(2, [1, 3], real);
  const free = await mergeControl.run(3, [1, 2, 3], real);
  assert.deepEqual(free, { ok: true });
  assert.deepEqual(mergeControl.gateGens(), [2]);
  const released = mergeControl.releaseAll();
  assert.deepEqual(released, [2]);
  await assert.doesNotReject(held);
  mergeControl.reset();
});
