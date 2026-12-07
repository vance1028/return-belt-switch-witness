import assert from 'node:assert/strict';
import test from 'node:test';
import { createIdentityRegistry } from '../lib/identity.mjs';
import { createQualityLog } from '../lib/quality.mjs';

test('序号重置式重复缝标只增加 sighting，不创建第二段实物', () => {
  const reg = createIdentityRegistry();
  const first = reg.registerSegment({ segment: 's21', firstSeenAt: 16, mark: 11 });
  const second = reg.registerSegment({ segment: 's21', firstSeenAt: 18, mark: 2 });
  assert.equal(first.created, true);
  assert.equal(second.created, false);
  assert.equal(reg.listSegments().length, 1);
  assert.equal(reg.getSegment('s21').sightings.length, 2);
});

test('通知批号先记未知，真实过闸后才承认并按剩余量入账', () => {
  const reg = createIdentityRegistry();
  reg.noticeBatch('cb7', { at: 20, source: 'counter' });
  assert.equal(reg.getBatch('cb7'), null);
  assert.equal(reg.listUnknownBatches()[0].claim, 'cb7');

  reg.admitBatch('cb7', { at: 24, quantity: 3, hopper: 'A', source: 'counter' });
  const batch = reg.getBatch('cb7');
  assert.equal(batch.remaining, 3);
  assert.equal(reg.listUnknownBatches()[0].admitted, true);
});

test('隔离箱容量与封箱约束，晚到返工可带箱调出', () => {
  const reg = createIdentityRegistry();
  reg.registerBox('box-14', { capacity: 1, stand: 14, at: 25 });
  reg.registerSegment({ segment: 's21', firstSeenAt: 16 });
  reg.packBox('box-14', 's21', { at: 25, source: 'INT-001', reason: 'resample' });
  reg.sealBox('box-14', { at: 25 });
  assert.throws(() => reg.packBox('box-14', 's22', { at: 26, source: 'x', reason: 'x' }), /封箱/);
  assert.equal(reg.getSegment('s21').status, 'quarantined');
});

test('晚到质量观察按可疑区间保守切分待查段与独立合格段', () => {
  const quality = createQualityLog({
    frameSpan: [2, 11],
    repeatableOpticalMarks: [2, 5, 7, 11],
    segmentMasses: [[2, 5, 3], [5, 7, 2], [7, 11, 4]],
  });
  quality.observe(9, { segment: 's21', uncertain: [[7, 12]] });
  const first = quality.classify('s21');
  // [5,7] 与可疑区间在点 7 相切，按保守策略也算待查；[2,5] 独立。
  assert.deepEqual(first.held.map((h) => [h.from, h.to]), [[5, 7], [7, 11]]);
  assert.equal(first.independent.length, 1);
  assert.deepEqual(first.independent.map((h) => [h.from, h.to]), [[2, 5]]);

  // 更晚的结果缩小到 [7,11]：切点 7 仍把 [5,7] 留在待查侧。
  quality.observe(23, { segment: 's21', uncertain: [[7, 11]], requires: 'actual-resample' });
  const updated = quality.classify('s21');
  assert.deepEqual(updated.held.map((h) => [h.from, h.to]), [[5, 7], [7, 11]]);
  assert.equal(updated.requires, 'actual-resample');
  assert.equal(quality.list()[0].supersedes.length, 0);
  assert.deepEqual(quality.list()[1].supersedes, [9]);
});
