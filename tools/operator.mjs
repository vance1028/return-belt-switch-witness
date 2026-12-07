#!/usr/bin/env node
// 操作工终端（本地合成演练）。
//
// 用法：
//   node tools/operator.mjs --demo [fixture]
//       启动台架并自动演完整个场景，打印交接报告。
//   node tools/operator.mjs --addresses <json> [--fixture <file>]
//       接入已在运行的台架，进入 REPL。
//
// REPL 命令：
//   advance <to>                 推进合成时钟，播出截至该刻的来件
//   intake <batch>               新建受理
//   suggest <intakeId> <segment> 按实际位置下分流建议
//   plan <intakeId> <path>       选定路径（full-quarantine | detail-sampling）
//   quarantine <intakeId> <seg>  实办隔离装箱
//   independent <intakeId> <seg> <hopper>  独立材料另支送下游（挂补领）
//   fulfill <claim>              真实过闸后兑现补领
//   return <seg> <src> <dest>    登记退回/收货所见
//   recover                      断线恢复与批号核对
//   report                       打印当前交接状态
//   help

import { createInterface } from 'node:readline/promises';
import { readFile } from 'node:fs/promises';
import { stdin as input, stdout as output } from 'node:process';
import { openBench } from './device.mjs';
import { createIngestor } from '../lib/ingestor.mjs';
import { createDeviceClient } from '../lib/client.mjs';

async function loadFixture(path) {
  return JSON.parse(await readFile(path, 'utf8'));
}

function print(value) {
  output.write(`${JSON.stringify(value, null, 2)}\n`);
}

async function runDemo(fixturePath) {
  const fixture = await loadFixture(fixturePath);
  const bench = await openBench(fixture);
  print({ addresses: bench.addresses, note: '台架已启动，开始端到端合成演练' });

  const ingestor = createIngestor(fixture.parameters, bench.addresses);
  await ingestor.start();
  const control = createDeviceClient(
    { id: 'controller', mode: 'line', port: bench.addresses.controller },
    { handshake: false, correlateById: false },
  );
  await control.connect();

  const clock = async (to) => {
    const ack = await control.business('advance', { to });
    output.write(`-- 时钟推进到 ${to}（${ack.type}）\n`);
  };

  try {
    await clock(12); // 旧控制器三段 belt：回绕 + 反带
    await clock(18); // 新控制器两次缝标：同一段两次经过读头
    await clock(24); // 闸位未确认、两条 delivery（含 physical）

    const service = ingestor.service;
    print({ belt: service.belt.snapshot(), note: '正反运动后保留的不确定走带位置' });

    // 晚到的质量结果：s21 一段不宜混入下一轮。
    const intake = service.openIntake({ openedAt: 24, batch: 'cb7', note: '返料皮带隔离受理' });
    const suggestion = service.suggest(intake.id, { segment: 's21', at: 24 });
    print({ intake: intake.id, suggestion, note: '按实际位置给出的两条分流建议' });

    // 路径一：最后一个隔离箱承接整个待查段。
    const plan = service.choosePlan(intake.id, { path: 'full-quarantine', at: 24 });
    const box = service.quarantineSegment(intake.id, {
      segment: 's21', at: 25, reason: '质量观察要求 actual-resample',
    });
    print({ plan, box, note: '完整装箱保留取证连续性，晚到返工可带箱调出' });

    // 在带复验先释放一部分，剩余疑段须凭实际过闸拼范围。
    const release = service.releaseOnBelt(intake.id, {
      segment: 's21', released: [[2, 5]], at: 26,
    });
    print(release);

    // 路径二并行能力演示：独立材料另支送下游，先挂补领。
    const intake2 = service.openIntake({ openedAt: 27, batch: 'cb8', note: '现场取样路径' });
    service.suggest(intake2.id, { segment: 's21', at: 27 });
    service.choosePlan(intake2.id, { path: 'detail-sampling', at: 27 });
    const back = service.sendIndependent(intake2.id, {
      segment: 's21', hopper: 'B', at: 28, quantity: fixture.parameters.portion.independent,
    });
    print({ backClaim: back, note: '疑段查明前不写作槽端已接受' });

    // 恢复：核对从未出现在旧资料中的批号，按实际剩余量继续。
    const recovery = service.recover({ at: 29, knownClaims: ['prior-B'] });
    print(recovery);
    print(service.report());
  } finally {
    await control.close();
    await ingestor.stop();
    await bench.close();
  }
}

async function runRepl(addressesPath, fixturePath) {
  const addresses = JSON.parse(await readFile(addressesPath, 'utf8'));
  const fixture = fixturePath ? await loadFixture(fixturePath) : { parameters: {} };
  const ingestor = createIngestor(fixture.parameters ?? {}, addresses);
  await ingestor.start();
  const control = createDeviceClient(
    { id: 'controller', mode: 'line', port: addresses.controller },
    { handshake: false, correlateById: false },
  );
  await control.connect();
  const rl = createInterface({ input, output });
  const service = ingestor.service;

  output.write('已接入台架。输入 help 查看命令。\n');
  // eslint-disable-next-line no-constant-condition
  while (true) {
    const line = (await rl.question('> ')).trim();
    if (!line) continue;
    const [op, ...args] = line.split(/\s+/);
    try {
      if (op === 'help') {
        output.write('advance/intake/suggest/plan/quarantine/independent/fulfill/return/recover/report/exit\n');
      } else if (op === 'exit' || op === 'quit') {
        break;
      } else if (op === 'advance') {
        print(await control.business('advance', { to: Number(args[0]) }));
      } else if (op === 'intake') {
        print(service.openIntake({ openedAt: Date.now(), batch: args[0] }));
      } else if (op === 'suggest') {
        print(service.suggest(args[0], { segment: args[1], at: Date.now() }));
      } else if (op === 'plan') {
        print(service.choosePlan(args[0], { path: args[1], at: Date.now() }));
      } else if (op === 'quarantine') {
        print(service.quarantineSegment(args[0], { segment: args[1], at: Date.now(), reason: 'REPL' }));
      } else if (op === 'independent') {
        print(service.sendIndependent(args[0], { segment: args[1], hopper: args[2], at: Date.now() }));
      } else if (op === 'fulfill') {
        print(service.fulfillBackClaim(args[0], { at: Date.now() }));
      } else if (op === 'return') {
        print(service.recordReturn({ segment: args[0], at: Date.now(), source: args[1], destination: args[2] }));
      } else if (op === 'recover') {
        print(await ingestor.recoverDevice('sensor', { knownClaims: ['prior-B'] }));
      } else if (op === 'report') {
        print(service.report());
      } else {
        output.write(`未知命令：${op}\n`);
      }
    } catch (error) {
      output.write(`错误：${error.message}\n`);
    }
  }
  rl.close();
  await control.close();
  await ingestor.stop();
}

const demoIndex = process.argv.indexOf('--demo');
const addressesIndex = process.argv.indexOf('--addresses');
const fixtureFlag = process.argv.indexOf('--fixture');
const defaultFixture = new URL('../fixtures/scenario.json', import.meta.url);

if (demoIndex >= 0) {
  const fixturePath = process.argv[demoIndex + 1] ??
    (fixtureFlag >= 0 ? process.argv[fixtureFlag + 1] : defaultFixture);
  await runDemo(fixturePath);
} else if (addressesIndex >= 0) {
  await runRepl(
    process.argv[addressesIndex + 1],
    fixtureFlag >= 0 ? process.argv[fixtureFlag + 1] : defaultFixture,
  );
} else {
  output.write('用法：node tools/operator.mjs --demo [fixture] | --addresses <json> [--fixture <file>]\n');
  process.exitCode = 1;
}
