// 实物身份登记。
//
// 段（segment）是皮带上的物理对象，身份由新控制器缝标与材料标识确定；
// 设备重启后 seq 从头计数，但同一 segment 再次出现只是 repeat，不能创建
// 新实物。批（batch/claim）是槽端交接单位，箱（box）是隔离容器。
//
// 旧资料里从未出现过的批号先记 unknown，等有真实过闸材料再承认，
// 不允许凭一条 claim 消息直接入册。

export function createIdentityRegistry() {
  const segments = new Map();
  const batches = new Map();
  const boxes = new Map();
  const unknownBatches = new Map(); // 通知里出现但尚无实物佐证

  function registerSegment({ segment, spool = 'g1', firstSeenAt, mark }) {
    const existing = segments.get(segment);
    if (existing) {
      existing.sightings.push({ at: firstSeenAt, spool, mark, repeat: true });
      return { record: existing, created: false };
    }
    const record = {
      id: segment,
      spool,
      firstSeenAt,
      sightings: [{ at: firstSeenAt, spool, mark, repeat: false }],
      status: 'on-belt', // on-belt | held | quarantined | delivered | returned
      batch: null,
      evidence: [],
    };
    segments.set(segment, record);
    return { record, created: true };
  }

  function noteSighting(segment, entry) {
    const record = segments.get(segment);
    if (!record) return null;
    record.sightings.push({ ...entry, repeat: true });
    return record;
  }

  // 通知里出现的批号：没有实物过闸前只登记为未知。
  function noticeBatch(claim, { at, source } = {}) {
    if (batches.has(claim)) return batches.get(claim);
    if (!unknownBatches.has(claim)) {
      unknownBatches.set(claim, { claim, notices: [], admitted: false });
    }
    unknownBatches.get(claim).notices.push({ at, source });
    return unknownBatches.get(claim);
  }

  // 真实过闸后承认批号，按实际剩余量入账。
  function admitBatch(claim, { at, quantity, hopper, source }) {
    const unknown = unknownBatches.get(claim);
    if (unknown) unknown.admitted = true;
    const record = batches.get(claim) ?? {
      claim,
      hopper,
      admittedAt: at,
      remaining: 0,
      delivered: 0,
      held: 0,
      movements: [],
    };
    record.remaining += quantity;
    record.movements.push({ at, type: 'admit', quantity, hopper, source });
    batches.set(claim, record);
    return record;
  }

  function registerBox(box, { capacity, stand, at }) {
    if (boxes.has(box)) return boxes.get(box);
    const record = { id: box, capacity, stand, openedAt: at, contents: [], sealed: false };
    boxes.set(box, record);
    return record;
  }

  function packBox(box, segment, { at, source, reason }) {
    const record = boxes.get(box);
    if (!record) throw new Error(`隔离箱 ${box} 不存在`);
    if (record.sealed) throw new Error(`隔离箱 ${box} 已封箱`);
    if (record.contents.reduce((n, item) => n + item.quantity, 0) >= record.capacity) {
      throw new Error(`隔离箱 ${box} 容量不足`);
    }
    record.contents.push({ segment, at, source, reason, quantity: 1 });
    const seg = segments.get(segment);
    if (seg) {
      seg.status = 'quarantined';
      seg.evidence.push({ at, type: 'packed', box, source, reason });
    }
    return record;
  }

  function sealBox(box, { at }) {
    const record = boxes.get(box);
    if (!record) throw new Error(`隔离箱 ${box} 不存在`);
    record.sealed = true;
    record.sealedAt = at;
    return record;
  }

  function setStatus(segment, status, evidence) {
    const record = segments.get(segment);
    if (!record) return null;
    record.status = status;
    if (evidence) record.evidence.push(evidence);
    return record;
  }

  function attachBatch(segment, claim) {
    const record = segments.get(segment);
    if (record) record.batch = claim;
    return record;
  }

  return {
    registerSegment,
    noteSighting,
    noticeBatch,
    admitBatch,
    registerBox,
    packBox,
    sealBox,
    setStatus,
    attachBatch,
    getSegment: (id) => segments.get(id) ?? null,
    getBatch: (id) => batches.get(id) ?? null,
    getBox: (id) => boxes.get(id) ?? null,
    listSegments: () => [...segments.values()],
    listBatches: () => [...batches.values()],
    listBoxes: () => [...boxes.values()],
    listUnknownBatches: () => [...unknownBatches.values()],
  };
}
