// 本地设备摄取与隔离交接的应用服务（纯本地合成演练，不驱动真实设备）。
//
// 关键纪律：
//  - 闸本地已接收但未确认（gate.actual === null）时，应到的槽记“占用中”，
//    不能写成已送达；只有 physical=true 的 delivery 才产生收货存证。
//  - 一次序号重置不创建新实物，段身份以新控制器缝标为准。
//  - 先前退回或已收的实物按当时来源/去向存证。
//  - 两条处置路径共用同一个移动读带架的剩余时间。

import { createBeltTracker } from './belt.mjs';
import { createIdentityRegistry } from './identity.mjs';
import { createQualityLog } from './quality.mjs';

export function createHandoffService(parameters) {
  const {
    available = [],
    stand = {},
    cutoff = Infinity,
    portion = {},
    route = {},
    speedBands = {},
    review = {},
    prior = {},
  } = parameters;

  const belt = createBeltTracker({ speedBands });
  const identity = createIdentityRegistry();
  const quality = createQualityLog(review);
  const intakes = new Map();
  const gates = []; // 闸位事件（含 actual=null 的未确认态）
  const deliveries = [];
  const ledger = []; // 来源/去向存证
  const backClaims = []; // 迟后可兑现的补领
  const rackJobs = []; // 移动读带架占用记录
  let nextIntakeSeq = 1;
  let nextJobSeq = 1;

  // 先前退回/已收实物按当时来源去向存证（夹具 prior）。
  if (prior.returned) {
    ledger.push({
      at: 0,
      kind: 'prior-return',
      segment: prior.returned,
      source: 'return-belt',
      destination: null,
      window: prior.window ? [...prior.window] : null,
      note: '上一批已退回实物的历史存证',
    });
  }

  // ---- 来件摄取 -------------------------------------------------------------

  function ingest(observation) {
    const { device, at, boot, seq, kind, body } = observation;
    const trace = { device, at, boot, seq, kind, accepted: true, effect: null };

    if (kind === 'belt') {
      trace.effect = belt.ingestBelt(at, body);
    } else if (kind === 'mark') {
      const mark = belt.ingestMark(at, body);
      const { created } = identity.registerSegment({
        segment: body.segment, spool: body.spool, firstSeenAt: at, mark,
      });
      // 同一缝标再次出现只是 sighting；序号重置不会造出第二段实物。
      trace.effect = { ...mark, segmentCreated: created };
    } else if (kind === 'quality') {
      trace.effect = quality.observe(at, body);
    } else if (kind === 'gate') {
      const event = {
        at, device, target: body.target, actual: body.actual ?? null,
        confirmed: body.actual != null,
      };
      gates.push(event);
      trace.effect = event;
    } else if (kind === 'delivery') {
      trace.effect = acceptDelivery(at, body, { device });
    } else {
      trace.accepted = false;
      trace.effect = '未识别的来件类型';
    }
    return trace;
  }

  // delivery: { hopper, claim, physical, portion? }
  function acceptDelivery(at, body, { device } = {}) {
    const { hopper, claim, physical, portion: segment } = body;
    identity.noticeBatch(claim, { at, source: device });

    if (!physical) {
      // 闸本地接收但未确认：槽位保持占用，绝不能记成已送达。
      const hold = {
        at, hopper, claim, segment: segment ?? null, state: 'occupied-pending',
        note: '已到闸但未取得物理确认，槽位保持占用',
      };
      deliveries.push(hold);
      ledger.push({ at, kind: 'hold', hopper, claim, segment: hold.segment, source: device, destination: hopper });
      return hold;
    }

    // 真正收货：补齐归属，承认批号并按实际量入账。
    const quantity = 1;
    identity.admitBatch(claim, { at, quantity, hopper, source: device });
    if (segment) {
      identity.registerSegment({ segment, firstSeenAt: at, mark: null });
      identity.attachBatch(segment, claim);
      identity.setStatus(segment, 'delivered', { at, type: 'delivered', hopper, claim });
    }
    const receipt = {
      at, hopper, claim, segment: segment ?? null, state: 'received', quantity,
    };
    deliveries.push(receipt);
    ledger.push({
      at, kind: 'receipt', hopper, claim, segment: receipt.segment,
      source: device, destination: hopper, quantity,
    });
    return receipt;
  }

  // ---- 受理与分流建议 -------------------------------------------------------

  function openIntake({ openedAt, batch, note }) {
    const id = `INT-${String(nextIntakeSeq++).padStart(3, '0')}`;
    const record = {
      id, openedAt, batch: batch ?? null, note: note ?? null,
      suggestions: [], plan: null, status: 'open',
    };
    intakes.set(id, record);
    return record;
  }

  // 按实际位置下分流建议；quality 给出待查/独立判定，belt 给出当前位置走廊。
  function suggest(intakeId, { segment, at }) {
    const intake = requireIntake(intakeId);
    const verdict = quality.classify(segment);
    const position = belt.snapshot();
    const suggestion = {
      at,
      segment,
      verdict: verdict.status,
      held: verdict.held.map((h) => ({ ...h })),
      independent: verdict.independent.map((h) => ({ ...h })),
      requires: verdict.requires ?? null,
      position: position ? { ranges: position.ranges, uncertain: position.uncertain } : null,
      options: buildOptions(segment, verdict, at),
    };
    intake.suggestions.push(suggestion);
    return suggestion;
  }

  function buildOptions(segment, verdict, at) {
    const options = [];
    const earliestWindow = available.find((slot) => slot >= at) ?? null;
    // 路径一：最后一个隔离箱承接整个待查段，保护下一批两个槽继续接收独立段。
    const boxId = stand.fullQuarantine;
    const box = identity.getBox(boxId) ??
      identity.registerBox(boxId, { capacity: portion.quarantine ?? Infinity, stand: 'fullQuarantine', at });
    const used = box.contents.length;
    const fullFeasible = verdict.held.length > 0 &&
      used + (portion.suspected?.length ?? verdict.held.length) <= box.capacity &&
      rackFeasible(at);
    options.push({
      path: 'full-quarantine',
      route: route.one,
      box: boxId,
      feasible: fullFeasible,
      earliestWindow,
      withinCutoff: earliestWindow !== null && earliestWindow <= cutoff,
      reason: fullFeasible ? undefined : '移动读带架已无剩余窗口或箱容不足，专项复验需重新铺带',
      effect: '整个待查段带箱隔离，独立段仍可进两个槽；专项复验需重新铺带',
    });

    // 路径二：现场取样缩小影响范围，独立材料经另一支先送下游，疑段不写已接受。
    const detailFeasible = rackFeasible(at);
    options.push({
      path: 'detail-sampling',
      route: route.two,
      stand: stand.detail,
      feasible: detailFeasible,
      earliestWindow,
      withinCutoff: earliestWindow !== null && earliestWindow <= cutoff,
      independentPortion: portion.independent ?? verdict.independent.reduce((n, h) => n + (h.mass ?? 0), 0),
      reason: detailFeasible ? undefined : '移动读带架已无剩余窗口',
      effect: '当班独立材料先送下游；疑段保留补领，查明前不得写作某槽已接受',
    });
    return options;
  }

  // 移动读带架是否还有不早于 at 的剩余窗口；是否赶在 cutoff 前由调用方标注。
  function rackFeasible(at) {
    return available.some((slot) => slot >= at);
  }

  function choosePlan(intakeId, { path, at }) {
    const intake = requireIntake(intakeId);
    const last = intake.suggestions[intake.suggestions.length - 1];
    if (!last) throw new Error('该受理尚无分流建议');
    const option = last.options.find((o) => o.path === path);
    if (!option || !option.feasible) throw new Error('所选路径当前不可行');
    const job = {
      jobId: `JOB-${String(nextJobSeq++).padStart(3, '0')}`,
      intakeId, at, path, segment: last.segment,
      window: available.find((slot) => slot >= at),
      status: 'scheduled',
    };
    rackJobs.push(job);
    intake.plan = job;
    return { job, option };
  }

  // ---- 实办：隔离 / 放行 / 收货 --------------------------------------------

  function quarantineSegment(intakeId, { segment, at, reason }) {
    const boxId = stand.fullQuarantine;
    const box = identity.getBox(boxId) ??
      identity.registerBox(boxId, { capacity: portion.quarantine ?? Infinity, stand: 'fullQuarantine', at });
    identity.packBox(boxId, segment, { at, source: intakeId, reason });
    identity.sealBox(boxId, { at }); // 完整装箱保留异常段取证连续性
    ledger.push({ at, kind: 'quarantine', segment, source: intakeId, destination: `box:${boxId}`, reason });
    const job = rackJobs.find((j) => j.intakeId === intakeId && j.status === 'scheduled');
    if (job) job.status = 'done';
    return identity.getBox(boxId);
  }

  // 晚到的返工要求可带箱调出原段。
  function transferBox({ box, at, destination, reason }) {
    const record = identity.getBox(box);
    if (!record || !record.sealed) throw new Error('只能调出已封箱的隔离箱');
    ledger.push({ at, kind: 'box-transfer', box, destination, reason, contents: record.contents.map((c) => c.segment) });
    return record;
  }

  // 在带复验释放一部分；剩余疑段可能已分离，仅登记待核实。
  function releaseOnBelt(intakeId, { segment, released, at }) {
    const verdict = quality.classify(segment);
    const stillSuspect = verdict.held.filter((h) =>
      !released.some(([from, to]) => from <= h.from && h.to <= to));
    ledger.push({
      at, kind: 'belt-release', segment, intakeId,
      released: released.map((r) => [...r]),
      remainingSuspect: stillSuspect.map((h) => ({ ...h })),
      note: '剩余疑段可能已分离，须凭实际过闸拼出仍可复验范围',
    });
    return {
      released: released.map((r) => [...r]),
      reinspectableOnlyAfterGate: stillSuspect.map((h) => ({ ...h })),
    };
  }

  // 现场独立材料经另一支送到下游；未物理确认前只挂补领，不写槽端已接受。
  function sendIndependent(intakeId, { segment, hopper, at, quantity }) {
    const claim = `back-${intakeId}-${backClaims.length + 1}`;
    const entry = {
      at, intakeId, segment, hopper, claim,
      quantity: quantity ?? portion.independent ?? 0,
      state: 'promised', // promised（占用/补领）| fulfilled（真实过闸后兑现）
    };
    backClaims.push(entry);
    ledger.push({ at, kind: 'back-claim', segment, source: intakeId, destination: hopper, claim });
    return entry;
  }

  // 真实过闸后兑现补领。
  function fulfillBackClaim(claim, { at }) {
    const entry = backClaims.find((b) => b.claim === claim);
    if (!entry) throw new Error(`补领 ${claim} 不存在`);
    entry.state = 'fulfilled';
    entry.fulfilledAt = at;
    identity.admitBatch(claim, {
      at, quantity: entry.quantity, hopper: entry.hopper, source: 'back-claim',
    });
    ledger.push({ at, kind: 'back-claim-fulfilled', claim, destination: entry.hopper });
    return entry;
  }

  // 操作工跟进收货端所见的模拟材料。
  function recordReturn({ segment, at, source, destination, reason }) {
    identity.registerSegment({ segment, firstSeenAt: at, mark: null });
    identity.setStatus(segment, 'returned', { at, type: 'return', source, destination });
    const entry = { at, kind: 'return', segment, source, destination, reason: reason ?? null };
    ledger.push(entry);
    return entry;
  }

  // ---- 恢复与对账 -----------------------------------------------------------

  // 局部断线后：报告已实际过闸的片、补齐归属；核对从未在旧资料出现的批号，
  // 能在下一笔通知里按实际剩余量继续使用。
  function recover({ at, knownClaims = [] } = {}) {
    const passedGate = gates.filter((g) => g.confirmed);
    const physicallyReceived = deliveries.filter((d) => d.state === 'received');
    const occupied = deliveries.filter((d) => d.state === 'occupied-pending');

    const unknown = [];
    for (const batch of identity.listBatches()) {
      if (!knownClaims.includes(batch.claim)) {
        unknown.push({
          claim: batch.claim,
          remaining: batch.remaining,
          hopper: batch.hopper,
          note: '旧资料中从未出现，按实际过闸量承认，可在下一笔通知继续使用',
        });
      }
    }
    const stillUnknown = identity.listUnknownBatches()
      .filter((b) => !identity.getBatch(b.claim))
      .map((b) => ({ claim: b.claim, notices: b.notices.length, state: '无实物佐证，暂不入账' }));

    return {
      at,
      passedGate: passedGate.map((g) => ({ ...g })),
      received: physicallyReceived.map((d) => ({ ...d })),
      occupiedPending: occupied.map((d) => ({ ...d })),
      backClaims: backClaims.map((b) => ({ ...b })),
      admittedUnknownBatches: unknown,
      unsubstantiatedClaims: stillUnknown,
      nextAllowed: nextAllowedDestinations(at),
    };
  }

  // 恢复后同一申请须看到：真正接受的批、没到箱先保持占用的部分、下一次允许的去向。
  function nextAllowedDestinations(at) {
    const slots = available.filter((slot) => slot >= at);
    return {
      rackWindows: slots,
      cutoff,
      hoppers: ['A', 'B'].map((hopper) => ({
        hopper,
        mayReceiveIndependent: slots.length > 0,
        occupiedBy: deliveries
          .filter((d) => d.state === 'occupied-pending' && d.hopper === hopper)
          .map((d) => d.claim),
      })),
    };
  }

  function requireIntake(id) {
    const intake = intakes.get(id);
    if (!intake) throw new Error(`受理 ${id} 不存在`);
    return intake;
  }

  function report() {
    return {
      belt: belt.snapshot(),
      quality: quality.list(),
      segments: identity.listSegments().map((s) => ({ ...s })),
      batches: identity.listBatches().map((b) => ({ ...b })),
      unknownBatches: identity.listUnknownBatches().map((b) => ({ ...b })),
      boxes: identity.listBoxes().map((b) => ({ ...b })),
      intakes: [...intakes.values()].map((i) => ({ ...i })),
      gates: gates.map((g) => ({ ...g })),
      deliveries: deliveries.map((d) => ({ ...d })),
      backClaims: backClaims.map((b) => ({ ...b })),
      rackJobs: rackJobs.map((j) => ({ ...j })),
      ledger: ledger.map((e) => ({ ...e })),
    };
  }

  return {
    ingest,
    acceptDelivery,
    openIntake,
    suggest,
    choosePlan,
    quarantineSegment,
    transferBox,
    releaseOnBelt,
    sendIndependent,
    fulfillBackClaim,
    recordReturn,
    recover,
    report,
    belt,
    identity,
    quality,
  };
}
