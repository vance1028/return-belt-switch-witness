import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import { openBench } from '../tools/device.mjs';
import { createIngestor } from '../lib/ingestor.mjs';
import { createDeviceClient } from '../lib/client.mjs';

const fixture = JSON.parse(await readFile(new URL('../fixtures/scenario.json', import.meta.url)));

test('端到端：三种传输的来件全部摄取，同段两次经过只立一个实物', async () => {
  const bench = await openBench(fixture);
  const ingestor = createIngestor(fixture.parameters, bench.addresses);
  const control = createDeviceClient(
    { id: 'controller', mode: 'line', port: bench.addresses.controller },
    { handshake: false, correlateById: false },
  );
  try {
    await ingestor.start();
    await control.connect();
    await control.business('advance', { to: 24 });
    // 广播只送达当时在线的监听者；连接前已播出的缝标按代次回读补齐。
    await ingestor.catchUpAll();

    const report = ingestor.service.report();
    // 旧控制器三段 belt，含一次反转。
    assert.equal(ingestor.service.belt.snapshot().reversals, 1);
    // 新控制器两次缝标都是 s21：只注册一个段、两条 sighting。
    const s21 = ingestor.service.identity.getSegment('s21');
    assert.ok(s21);
    assert.equal(s21.sightings.length, 2);
    assert.equal(ingestor.service.identity.listSegments().filter((s) => s.id === 's21').length, 1);
    // 质量晚到结果两条，后者取代前者并留痕。
    assert.equal(report.quality.length, 2);
    // 闸位未确认。
    assert.equal(report.gates[0].confirmed, false);
    // cb7 只占用未送达；prior-B 物理收货。
    assert.equal(report.deliveries.find((d) => d.claim === 'cb7').state, 'occupied-pending');
    assert.equal(report.deliveries.find((d) => d.claim === 'prior-B').state, 'received');
  } finally {
    await control.close();
    await ingestor.stop();
    await bench.close();
  }
});

test('设备重启改变代次：回读得到 gap，序号重置不造新实物', async () => {
  const bench = await openBench(fixture);
  const ingestor = createIngestor(fixture.parameters, bench.addresses);
  const control = createDeviceClient(
    { id: 'controller', mode: 'line', port: bench.addresses.controller },
    { handshake: false, correlateById: false },
  );
  try {
    await ingestor.start();
    await control.connect();
    await control.business('advance', { to: 18 });

    const bootBefore = ingestor.watermarks().get('new').boot;
    await control.business('restart', { device: 'new' });
    const backlog = await ingestor.recoverDevice('new');
    assert.equal(backlog.backlog.gap, true);
    assert.equal(backlog.backlog.boot, bootBefore + 1);
    // 新代次回读为空属正常，旧代次缺口已如实标记，不产生任何段。
    assert.deepEqual(backlog.backlog.missed, []);
    assert.equal(ingestor.service.identity.getSegment('s21').sightings.length, 2);
  } finally {
    await control.close();
    await ingestor.stop();
    await bench.close();
  }
});

test('丢 ack 后重连同 id 重发为幂等，台架只记一次动作', async () => {
  const bench = await openBench(fixture);
  const ingestor = createIngestor(fixture.parameters, bench.addresses);
  const control = createDeviceClient(
    { id: 'controller', mode: 'line', port: bench.addresses.controller },
    { handshake: false, correlateById: false },
  );
  try {
    await ingestor.start();
    await control.connect();
    await control.business('drop-ack', { device: 'counter' });

    const counter = ingestor.clients.get('counter');
    await assert.rejects(counter.request({ id: 'witness-1', op: 'witness', body: { at: 1 } }),
      /连接中断/);
    await counter.reconnect();
    const replay = await counter.request({ id: 'witness-1', op: 'witness', body: { at: 1 } });
    assert.equal(replay.type, 'received');

    const log = await control.request({ id: 'cmd-1', op: 'commands' });
    const hits = log.commands.filter((entry) => entry.request.id === 'witness-1');
    assert.equal(hits.length, 1);
  } finally {
    await control.close();
    await ingestor.stop();
    await bench.close();
  }
});

test('恢复对账：实际过闸、占用中、旧资料没有的批号与下次去向同屏', async () => {
  const bench = await openBench(fixture);
  const ingestor = createIngestor(fixture.parameters, bench.addresses);
  const control = createDeviceClient(
    { id: 'controller', mode: 'line', port: bench.addresses.controller },
    { handshake: false, correlateById: false },
  );
  try {
    await ingestor.start();
    await control.connect();
    await control.business('advance', { to: 24 });
    // 一条旧资料中不存在的物理收货，断线后按实际剩余量承认。
    await control.business('inject', {
      device: 'counter', kind: 'delivery',
      body: { hopper: 'A', claim: 'field-only-9', physical: true, portion: 's40' },
    });

    const recovery = ingestor.service.recover({ at: 25, knownClaims: ['prior-B'] });
    assert.equal(recovery.received.some((d) => d.claim === 'field-only-9'), true);
    assert.equal(recovery.occupiedPending[0].claim, 'cb7');
    const found = recovery.admittedUnknownBatches.find((b) => b.claim === 'field-only-9');
    assert.equal(found.remaining, 1);
    // cb7 只有通知没有物理确认：仍属无佐证，不能入账。
    assert.ok(recovery.unsubstantiatedClaims.some((b) => b.claim === 'cb7'));
    assert.deepEqual(recovery.nextAllowed.rackWindows, [38]);
    assert.deepEqual(
      recovery.nextAllowed.hoppers.find((h) => h.hopper === 'A').occupiedBy,
      ['cb7'],
    );
  } finally {
    await control.close();
    await ingestor.stop();
    await bench.close();
  }
});
