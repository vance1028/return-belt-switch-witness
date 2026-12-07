// 摄取编排：把现场设备客户端接到交接服务。
//
// 职责：
//  - 按 devices 配置建立 line/binary/udp 客户端，登记 hello/listen。
//  - 设备主动播出的观测直接送入交接服务；记录每个设备当前代次与水位。
//  - 设备重启后 seq 从头开始：靠 boot 变化识别代次切换，回读得到 gap 时
//    只补齐当代次缺口，绝不把序号重置解释为新实物。
//  - 局部断线后重连，按 after 水位回读，去重后补摄取。

import { createDeviceClient } from './client.mjs';
import { createHandoffService } from './handoff.mjs';

export function createIngestor(parameters, addresses) {
  const service = createHandoffService(parameters);
  const clients = new Map();
  const watermarks = new Map(); // device -> { boot, seq, gap }
  const seenObservation = new Set(); // 去重键 device:boot:seq

  function keyOf(event) {
    return `${event.device}:${event.boot}:${event.seq}`;
  }

  function take(observation) {
    if (!observation || observation.type) return null; // 回执类消息不进摄取
    const key = keyOf(observation);
    if (seenObservation.has(key)) return null;
    seenObservation.add(key);

    const mark = watermarks.get(observation.device);
    if (mark && observation.boot !== mark.boot) {
      // 代次切换：保留 gap 标记，水位从新代次重新计。
      watermarks.set(observation.device, { boot: observation.boot, seq: observation.seq, gap: true });
    } else if (!mark) {
      watermarks.set(observation.device, { boot: observation.boot, seq: observation.seq, gap: false });
    } else {
      mark.seq = Math.max(mark.seq, observation.seq);
    }
    return service.ingest(observation);
  }

  async function start() {
    for (const [id, endpoint] of Object.entries(addresses.devices)) {
      const client = createDeviceClient(
        { id, mode: endpoint.mode, port: endpoint.port },
        { onObservation: take },
      );
      const hello = await client.connect();
      watermarks.set(id, { boot: hello.boot, seq: 0, gap: false });
      clients.set(id, client);
    }
  }

  // 按设备回读当代次观测；gap=true 时如实上报，不假装缺口为空。
  async function catchUp(deviceId) {
    const client = clients.get(deviceId);
    if (!client) throw new Error(`设备 ${deviceId} 未连接`);
    const mark = watermarks.get(deviceId);
    const response = await client.readAfter({ boot: mark?.boot, after: mark?.seq ?? 0 });
    const missed = [];
    if (!response.gap) {
      for (const event of response.observations) {
        const trace = take(event);
        if (trace) missed.push(trace);
      }
    }
    return {
      device: deviceId,
      gap: response.gap,
      boot: response.boot,
      missed,
      receipts: response.receipts,
    };
  }

  // 对所有设备回读当代次观测；广播只送达当时在线的监听者，连接前播出的
  // 事件靠这里按水位补齐。gap=true 时如实返回，不把缺口当空。
  async function catchUpAll() {
    const results = [];
    for (const deviceId of clients.keys()) {
      results.push(await catchUp(deviceId));
    }
    return results;
  }

  // 局部断线恢复：重连、回读、报告实际过闸与批号核对结果。
  async function recoverDevice(deviceId, { knownClaims = [] } = {}) {
    const client = clients.get(deviceId);
    await client.reconnect();
    const water = watermarks.get(deviceId);
    if (water) water.gap = true;
    const backlog = await catchUp(deviceId);
    const report = service.recover({ at: Date.now(), knownClaims });
    return { backlog, report };
  }

  async function stop() {
    await Promise.all([...clients.values()].map((c) => c.close()));
    clients.clear();
  }

  return {
    start,
    take,
    catchUp,
    catchUpAll,
    recoverDevice,
    stop,
    service,
    clients,
    watermarks: () => new Map(watermarks),
  };
}
