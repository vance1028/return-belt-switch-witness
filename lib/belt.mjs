// 走带位置重建。
//
// 旧控制器只报累计 tick（4096 回绕）和方向；正反倒带排堵时同一位置可能被
// 读头经过两次，单凭旧计数无法断定真实带面坐标。新控制器独立回出分段缝标
// 与观察到的带面刻度，可在不确定走廊内锚定位置。
//
// 本模块对每条带（spool）始终保留一个可能位置的闭区间走廊 [lo, hi]，
// 读数只用于收窄或平移走廊，绝不把单次回绕读数当成确定坐标。
// 一次序号重置（设备重启）不会在这里创建新实物：段身份由新控制器的
// 缝标与材料标识承担，见 identity.mjs。

export const WRAP = 4096;

// 把回绕后的 tick 展开为参考中心附近两圈内的候选绝对刻度，避免走廊
// 贴近回绕边界时把合法的下一圈读数漏掉。
function unwrapCandidates(tick, center) {
  const base = Math.round((center - tick) / WRAP) * WRAP;
  return [-3, -2, -1, 0, 1, 2, 3].map((k) => base + k * WRAP + tick);
}

function mergeRanges(ranges) {
  const sorted = ranges.map((r) => ({ ...r })).sort((a, b) => a.lo - b.lo);
  const merged = [];
  for (const range of sorted) {
    const last = merged[merged.length - 1];
    if (last && range.lo <= last.hi + 1) {
      last.hi = Math.max(last.hi, range.hi);
      last.loose = last.loose || range.loose;
    } else {
      merged.push(range);
    }
  }
  return merged;
}

// speedBands: { spool: [minTickPerUnit, maxTickPerUnit] }
export function createBeltTracker({ speedBands = {} } = {}) {
  const spools = new Map();

  function getSpool(id) {
    if (!spools.has(id)) {
      spools.set(id, {
        id,
        at: null,
        ranges: [],
        lastTick: null,
        lastDirection: null,
        marks: [],
        reversals: 0,
        note: null,
      });
    }
    return spools.get(id);
  }

  // 旧控制器 belt 来件：{ epoch, tick, direction, period? }
  function ingestBelt(at, body) {
    const { spool: spoolId = 'g1', epoch, tick, direction, period = 1 } = body;
    const state = getSpool(spoolId);
    const band = speedBands[spoolId];
    const event = { at, spool: spoolId, epoch, tick, direction, period };

    if (state.at === null) {
      state.at = at;
      state.lastTick = tick;
      state.lastDirection = direction;
      // 首读：圈数未知，只能记下回绕后的刻度，走廊保持开放。
      state.ranges = [{ lo: tick, hi: tick, loose: true }];
      return { ...event, anchored: false, ranges: state.ranges.map((r) => ({ ...r })) };
    }

    const elapsed = Math.max(0, at - state.at) * period;
    if (direction !== state.lastDirection) state.reversals += 1;

    // 按参考速度档把走廊向运动方向生长；无速度档时走廊只松不收。
    const grown = state.ranges.map((range) => {
      if (direction === 'back') {
        const travel = band ? elapsed * band[1] : elapsed;
        return { lo: range.lo - travel, hi: range.hi, loose: range.loose || !band };
      }
      const travel = band ? elapsed * band[1] : elapsed;
      return { lo: range.lo, hi: range.hi + travel, loose: range.loose || !band };
    });

    // 回绕读数在绝对刻度上有整圈歧义：把每个展开候选与走廊比较，
    // 只要候选落在走廊内、或与走廊任一端的环上距离不超过半圈，就作为
    // 一条可能假设保留。跨回绕点的两个合法位置因此同时进入走廊，
    // 不会被私自收敛成单一坐标。
    const center = grown.reduce((sum, r) => sum + (r.lo + r.hi) / 2, 0) / grown.length;
    const candidates = unwrapCandidates(tick, center);
    const matched = [];
    for (const range of grown) {
      for (const value of candidates) {
        const inside = value >= range.lo && value <= range.hi;
        const nearest = inside ? 0
          : Math.min(Math.abs(value - range.lo), Math.abs(value - range.hi));
        if (inside || nearest <= WRAP / 2) {
          matched.push({
            lo: Math.min(range.lo, value),
            hi: Math.max(range.hi, value),
            loose: range.loose,
          });
        }
      }
    }
    state.ranges = mergeRanges(matched.length ? matched : grown);
    state.at = at;
    state.lastTick = tick;
    state.lastDirection = direction;
    return { ...event, anchored: false, ranges: state.ranges.map((r) => ({ ...r })) };
  }

  // 新控制器 mark 来件：{ spool, segment, observedTick }。
  // 缝标是独立测量：同一段再次经过读头时 repeat=true，但不会产生新实物。
  function ingestMark(at, body) {
    const { spool: spoolId = 'g1', segment, observedTick } = body;
    const state = getSpool(spoolId);
    const prior = state.marks.find((m) => m.segment === segment);
    const mark = { at, spool: spoolId, segment, observedTick, repeat: Boolean(prior) };
    state.marks.push(mark);

    const inside = state.ranges.some((r) => observedTick >= r.lo && observedTick <= r.hi);
    if (!state.ranges.length) {
      state.ranges = [{ lo: observedTick, hi: observedTick, loose: false }];
      state.note = null;
    } else if (inside) {
      // 独立缝标落在走廊内：锚定为确定点，走廊收窄。
      state.ranges = [{ lo: observedTick, hi: observedTick, loose: false }];
      state.note = null;
    } else {
      // 缝标落在参考走廊外（倒带超速等）：记录异常，保留原不确定区间。
      state.note = `缝标 ${segment}@${observedTick} 超出参考走廊，位置维持不确定`;
    }
    return { ...mark, anchored: state.note === null, note: state.note };
  }

  function snapshot(id = 'g1') {
    const state = spools.get(id);
    if (!state) return null;
    return {
      spool: state.id,
      at: state.at,
      lastDirection: state.lastDirection,
      reversals: state.reversals,
      ranges: state.ranges.map((r) => ({ ...r })),
      marks: state.marks.map((m) => ({ ...m })),
      note: state.note,
      uncertain: state.ranges.some((r) => r.loose || r.hi !== r.lo),
    };
  }

  return { ingestBelt, ingestMark, snapshot };
}
