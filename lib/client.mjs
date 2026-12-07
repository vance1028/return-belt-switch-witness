// 本地合成设备通讯客户端。
//
// 三种传输共用 tools/device.mjs 的编码：
//   line   —— UTF-8 JSON + 换行（TCP）
//   binary —— 两字节大端长度 + UTF-8 JSON（TCP）
//   udp    —— 每个数据报一条 UTF-8 JSON，先 listen 登记接收地址
//
// 非查询请求带业务 id；台架对同一 id 回放同一张 received 回执，
// 因此断线后可安全重发。read 可带 boot/after，代次不一致会得到 gap。

import { createConnection } from 'node:net';
import { createSocket } from 'node:dgram';
import { decoder, encode } from '../tools/device.mjs';

const host = '127.0.0.1';

export function createDeviceClient(
  { id, mode, port },
  { onObservation, onClose, handshake = true, correlateById = true } = {},
) {
  let socket;
  let hello = null;
  let closed = false;
  const pending = new Map(); // 按 id 关联（设备端回显 id）
  const ordered = []; // 按发送顺序关联（控制端不回显 id）
  let seqCounter = 0;

  function push(message) {
    // 设备端回执带业务 id，按 id 匹配待决请求。
    if (correlateById) {
      if (message.id && pending.has(message.id)) {
        const { resolve, timer } = pending.get(message.id);
        clearTimeout(timer);
        pending.delete(message.id);
        resolve(message);
        return;
      }
      if (message.id) {
        // 迟到的重放回执（请求已超时），忽略。
        return;
      }
    } else if (message.type && ordered.length) {
      // 控制端回执不回显 id，按请求顺序兑现。
      const entry = ordered.shift();
      clearTimeout(entry.timer);
      entry.resolve(message);
      return;
    }
    // 其余无 id 消息是设备主动播出的观测（device/at/boot/seq/kind/body）。
    onObservation?.(message);
  }

  async function connect() {
    if (mode === 'udp') {
      socket = createSocket('udp4');
      const decode = decoder('udp', push);
      socket.on('message', decode);
      await new Promise((resolve, reject) => {
        socket.bind(0, host, resolve);
        socket.once('error', reject);
      });
      if (handshake) {
        hello = await request({ op: 'listen', id: `listen-${id}-${Date.now()}` }, 2000);
      }
      return hello;
    }
    socket = createConnection({ host, port });
    const decode = decoder(mode, push);
    socket.on('data', decode);
    socket.on('error', () => {});
    socket.on('close', () => {
      if (!closed) {
        for (const { reject, timer } of pending.values()) {
          clearTimeout(timer);
          reject(new Error(`设备 ${id} 连接中断`));
        }
        pending.clear();
        for (const entry of ordered) {
          clearTimeout(entry.timer);
          entry.reject(new Error(`控制端连接中断`));
        }
        ordered.length = 0;
        onClose?.();
      }
    });
    await new Promise((resolve, reject) => {
      socket.once('connect', resolve);
      socket.once('error', reject);
    });
    if (handshake) {
      hello = await request({ op: 'hello', id: `hello-${id}-${Date.now()}` }, 2000);
    }
    return hello;
  }

  function rawSend(message) {
    const bytes = encode(mode, message);
    if (mode === 'udp') socket.send(bytes, port, host);
    else socket.write(bytes);
  }

  function request(payload, timeoutMs = 3000, retries = 1) {
    const requestId = payload.id ?? `req-${id}-${++seqCounter}`;
    const message = { ...payload, id: requestId };
    return new Promise((resolve, reject) => {
      if (!correlateById) {
        // 控制端不回显 id：按顺序关联，不做断线重发。
        const timer = setTimeout(() => {
          const index = ordered.findIndex((entry) => entry.timer === timer);
          if (index >= 0) ordered.splice(index, 1);
          reject(new Error(`控制端请求 ${requestId} 超时`));
        }, timeoutMs);
        ordered.push({ resolve, reject, timer });
        try { rawSend(message); } catch (error) { clearTimeout(timer); ordered.pop(); reject(error); }
        return;
      }
      let attempts = 0;
      const timer = setTimeout(function tick() {
        if (attempts >= retries) {
          pending.delete(requestId);
          reject(new Error(`设备 ${id} 请求 ${requestId} 超时`));
          return;
        }
        attempts += 1;
        try { rawSend(message); } catch (error) { pending.delete(requestId); reject(error); return; }
        pending.get(requestId).timer = setTimeout(tick, timeoutMs);
      }, timeoutMs);
      pending.set(requestId, { resolve, reject, timer, payload: message });
      try { rawSend(message); } catch (error) { clearTimeout(timer); pending.delete(requestId); reject(error); }
    });
  }

  // 按代次回读；gap=true 说明经历过重启或缓存缺口，调用方不得把缺口当空。
  async function readAfter({ boot, after = 0 } = {}) {
    const response = await request({ op: 'read', boot, after });
    if (response.type !== 'read') throw new Error(`设备 ${id} 回读异常：${response.type}`);
    return response;
  }

  // 业务请求：断线安全重发，台架按 id 幂等回执。
  async function business(op, body = {}, timeoutMs = 3000) {
    const response = await request({ op, ...body }, timeoutMs, 2);
    if (response.type === 'invalid') throw new Error(`设备 ${id} 拒收请求 ${op}`);
    return response;
  }

  async function reconnect() {
    close();
    closed = false;
    return connect();
  }

  function close() {
    closed = true;
    for (const { timer } of pending.values()) clearTimeout(timer);
    pending.clear();
    for (const { timer } of ordered) clearTimeout(timer);
    ordered.length = 0;
    if (socket) {
      try { socket.destroy?.(); socket.close?.(); } catch { /* 已关闭 */ }
    }
  }

  return {
    connect,
    request,
    readAfter,
    business,
    reconnect,
    close,
    get mode() { return mode; },
    get deviceId() { return id; },
    get hello() { return hello; },
  };
}
