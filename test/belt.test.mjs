import assert from 'node:assert/strict';
import test from 'node:test';
import { createBeltTracker, WRAP } from '../lib/belt.mjs';

test('旧计数回绕与反带保留不确定走廊，不私自选定圈数', () => {
  const tracker = createBeltTracker({ speedBands: { g1: [1, 2] } });
  tracker.ingestBelt(2, { spool: 'g1', epoch: 1, tick: 4090, direction: 'front' });
  const back = tracker.ingestBelt(6, { spool: 'g1', epoch: 1, tick: 6, direction: 'back' });
  // 4090 -> 6 跨过回绕点：展开后 6 等价于 4102，走廊必须同时容纳
  // 回绕前的 4090 与回绕后的 4102 两个候选，而不是只选定一个圈数。
  const lo = Math.min(...back.ranges.map((r) => r.lo));
  const hi = Math.max(...back.ranges.map((r) => r.hi));
  assert.ok(lo <= WRAP - 6, `走廊下界 ${lo} 应覆盖回绕前的 4090`);
  assert.ok(hi >= WRAP + 6, `走廊上界 ${hi} 应覆盖展开后的 4102`);

  const zero = tracker.ingestBelt(12, { spool: 'g1', epoch: 1, tick: 0, direction: 'back' });
  assert.equal(zero.direction, 'back');
  const snap = tracker.snapshot();
  assert.equal(snap.uncertain, true);
  assert.equal(snap.reversals, 1);
});

test('新控制器缝标在走廊内时锚定为确定点，重复经过不造新事实', () => {
  const tracker = createBeltTracker({ speedBands: { g1: [1, 2] } });
  tracker.ingestBelt(2, { epoch: 1, tick: 8, direction: 'front' });
  tracker.ingestBelt(6, { epoch: 1, tick: 10, direction: 'front' });
  const first = tracker.ingestMark(16, { spool: 'g1', segment: 's21', observedTick: 11 });
  assert.equal(first.anchored, true);
  assert.equal(tracker.snapshot().uncertain, false);

  const second = tracker.ingestMark(18, { spool: 'g1', segment: 's21', observedTick: 2 });
  assert.equal(second.repeat, true);
  // 同一缝标再次经过读头：位置走廊仍由独立测量锚定，身份层不会另立实物。
  assert.equal(second.segment, 's21');
});

test('缝标超出参考走廊时保留原不确定区间并留痕', () => {
  const tracker = createBeltTracker({ speedBands: { g1: [1, 2] } });
  tracker.ingestBelt(2, { epoch: 1, tick: 100, direction: 'front' });
  const mark = tracker.ingestMark(4, { spool: 'g1', segment: 's99', observedTick: 999 });
  assert.equal(mark.anchored, false);
  assert.match(mark.note, /超出参考走廊/);
  assert.equal(tracker.snapshot().uncertain, true);
});
