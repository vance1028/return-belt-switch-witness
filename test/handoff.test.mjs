import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import { createHandoffService } from '../lib/handoff.mjs';

const fixture = JSON.parse(await readFile(new URL('../fixtures/scenario.json', import.meta.url)));

function service() {
  return createHandoffService(fixture.parameters);
}

test('闸未确认时槽位保持占用，physical 收货才产生存证', () => {
  const app = service();
  app.ingest({ device: 'actuator', at: 15, boot: 5, seq: 1, kind: 'gate',
    body: { target: 'secondary', actual: null } });
  const pending = app.ingest({ device: 'counter', at: 20, boot: 6, seq: 1, kind: 'delivery',
    body: { hopper: 'A', claim: 'cb7', physical: false } });
  assert.equal(pending.effect.state, 'occupied-pending');
  assert.equal(app.report().deliveries.some((d) => d.state === 'received'), false);

  const received = app.ingest({ device: 'counter', at: 24, boot: 6, seq: 2, kind: 'delivery',
    body: { hopper: 'B', claim: 'prior-B', physical: true, portion: 's19' } });
  assert.equal(received.effect.state, 'received');
  assert.equal(app.identity.getBatch('prior-B').remaining, 1);
  assert.equal(app.identity.getSegment('s19').status, 'delivered');
});

test('受理给出两条分流建议，并按移动读带架窗口判定可行性', () => {
  const app = service();
  app.ingest({ device: 'sensor', at: 23, boot: 4, seq: 2, kind: 'quality',
    body: { segment: 's21', uncertain: [[7, 11]], requires: 'actual-resample' } });
  const intake = app.openIntake({ openedAt: 24, batch: 'cb7' });
  const suggestion = app.suggest(intake.id, { segment: 's21', at: 24 });
  const paths = Object.fromEntries(suggestion.options.map((o) => [o.path, o]));
  // 24 刻仍有 38 的剩余窗口，两条路径都可行；但 38 已过 cutoff 35，赶不上下一次取料。
  assert.equal(paths['full-quarantine'].feasible, true);
  assert.equal(paths['full-quarantine'].withinCutoff, false);
  assert.equal(paths['detail-sampling'].feasible, true);
  assert.equal(paths['detail-sampling'].withinCutoff, false);

  // 超过最后窗口后两条路径都不可行。
  const late = app.openIntake({ openedAt: 39, batch: 'cb9' });
  const lateSuggestion = app.suggest(late.id, { segment: 's21', at: 39 });
  assert.ok(lateSuggestion.options.every((o) => o.feasible === false));
});

test('完整装箱隔离保留取证，带箱可调出；在带复验剩余疑段须等过闸', () => {
  const app = service();
  app.ingest({ device: 'sensor', at: 23, boot: 4, seq: 2, kind: 'quality',
    body: { segment: 's21', uncertain: [[7, 11]], requires: 'actual-resample' } });
  const intake = app.openIntake({ openedAt: 24, batch: 'cb7' });
  app.suggest(intake.id, { segment: 's21', at: 24 });
  app.choosePlan(intake.id, { path: 'full-quarantine', at: 24 });
  const box = app.quarantineSegment(intake.id, { segment: 's21', at: 25, reason: 'resample' });
  assert.equal(box.sealed, true);
  const transfer = app.transferBox({ box: box.id, at: 26, destination: 'lab', reason: '晚到返工' });
  assert.equal(transfer.contents[0].segment, 's21');

  const release = app.releaseOnBelt(intake.id, { segment: 's21', released: [[2, 5]], at: 27 });
  assert.deepEqual(release.released, [[2, 5]]);
  assert.ok(release.reinspectableOnlyAfterGate.length >= 1);
});

test('独立材料另支送下游只挂补领，兑现前槽端无已接受记录', () => {
  const app = service();
  const intake = app.openIntake({ openedAt: 27, batch: 'cb8' });
  const back = app.sendIndependent(intake.id, { segment: 's21', hopper: 'B', at: 28, quantity: 8 });
  assert.equal(back.state, 'promised');
  assert.equal(app.identity.getBatch(back.claim), null);
  const fulfilled = app.fulfillBackClaim(back.claim, { at: 30 });
  assert.equal(fulfilled.state, 'fulfilled');
  assert.equal(app.identity.getBatch(back.claim).remaining, 8);
});

test('恢复对账：已过闸、占用中、未知批号与下一次去向同屏可见', () => {
  const app = service();
  app.ingest({ device: 'actuator', at: 15, boot: 5, seq: 1, kind: 'gate',
    body: { target: 'secondary', actual: 'secondary' } });
  app.ingest({ device: 'counter', at: 20, boot: 6, seq: 1, kind: 'delivery',
    body: { hopper: 'A', claim: 'cb7', physical: false } });
  app.ingest({ device: 'counter', at: 24, boot: 6, seq: 2, kind: 'delivery',
    body: { hopper: 'B', claim: 'new-batch', physical: true, portion: 's30' } });

  const recovery = app.recover({ at: 25, knownClaims: ['prior-B'] });
  assert.equal(recovery.passedGate.length, 1);
  assert.equal(recovery.occupiedPending[0].claim, 'cb7');
  assert.equal(recovery.admittedUnknownBatches[0].claim, 'new-batch');
  assert.equal(recovery.admittedUnknownBatches[0].remaining, 1);
  assert.deepEqual(recovery.nextAllowed.rackWindows, [38]);
  assert.deepEqual(recovery.nextAllowed.hoppers.find((h) => h.hopper === 'A').occupiedBy, ['cb7']);
});

test('闸位 actual 为 null 不算实际过闸，恢复报告不列入 passedGate', () => {
  const app = service();
  app.ingest({ device: 'actuator', at: 15, boot: 5, seq: 1, kind: 'gate',
    body: { target: 'secondary', actual: null } });
  const recovery = app.recover({ at: 16 });
  assert.deepEqual(recovery.passedGate, []);
  assert.equal(app.report().gates[0].confirmed, false);
});

test('先前退回实物按当时来源与去向存证', () => {
  const app = service();
  const entry = app.recordReturn({ segment: 's19', at: 3, source: 'hopper-B', destination: 'return-belt' });
  assert.equal(entry.kind, 'return');
  assert.equal(app.identity.getSegment('s19').status, 'returned');
  assert.ok(app.report().ledger.some((e) => e.kind === 'prior-return' && e.segment === 's19'));
});
