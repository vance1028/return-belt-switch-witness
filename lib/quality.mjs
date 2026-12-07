// 质量异常观察与下游分段判定。
//
// 筛检器结果可能晚到：它只指出某段上的可疑刻度区间，不知道这些片现在
// 走在哪一路。本模块把可疑区间与“原先经过的区间”（评审框 frameSpan、
// 分段质量 segmentMasses）对照，判定下游当前哪些段必须等复验、哪些独立
// 合格。边界采用保守策略：与可疑区间相切即视为待查。

function overlap(a, b) {
  return a[0] <= b[1] && b[0] <= a[1];
}

export function createQualityLog({ frameSpan, segmentMasses = [], repeatableOpticalMarks = [] } = {}) {
  const observations = [];

  function observe(at, { segment, uncertain, requires }) {
    // 同一段的新结果取代旧结果（晚到的返工要求以最新为准，旧值留痕）。
    const prior = observations.filter((o) => o.segment === segment);
    const record = {
      at,
      segment,
      uncertain: [...uncertain],
      requires: requires ?? null,
      supersedes: prior.map((o) => o.at),
    };
    observations.push(record);
    return record;
  }

  function latest(segment) {
    const all = observations.filter((o) => o.segment === segment);
    return all.length ? all[all.length - 1] : null;
  }

  // 判定一组下游段（[from, to, mass]）当前的处置。
  // held：与可疑区间相切，须等复验；independent：独立合格，可继续送槽。
  function classify(segment) {
    const observation = latest(segment);
    if (!observation) {
      return {
        segment,
        status: 'independent',
        held: [],
        independent: segmentMasses.map(([from, to]) => ({ from, to })),
        basis: '无质量异常观察',
      };
    }
    const held = [];
    const independent = [];
    for (const [from, to, mass] of segmentMasses) {
      const hit = observation.uncertain.some((range) =>
        Array.isArray(range) ? overlap([from, to], range) : from <= range && range <= to);
      if (hit) held.push({ from, to, mass });
      else independent.push({ from, to, mass });
    }
    return {
      segment,
      status: held.length ? 'held' : 'independent',
      uncertain: observation.uncertain,
      requires: observation.requires,
      held,
      independent,
      basis: `基于 ${observation.at} 时刻的质量观察`,
    };
  }

  // 质量观察检索到的“原先经过的区间”：评审框与可重复光学标。
  function priorWindow(segment) {
    const observation = latest(segment);
    return {
      segment,
      frameSpan: frameSpan ? [...frameSpan] : null,
      marks: [...repeatableOpticalMarks],
      observedAt: observation?.at ?? null,
      uncertain: observation?.uncertain ?? null,
    };
  }

  return { observe, latest, classify, priorWindow, list: () => observations.map((o) => ({ ...o })) };
}
