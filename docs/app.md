# 本地设备摄取与隔离交接

应用层在台架（`tools/device.mjs`）之上，全部为本地合成演练，不驱动真实设备。

## 模块划分

| 文件 | 职责 |
| --- | --- |
| `lib/belt.mjs` | 走带位置重建。旧控制器只给 4096 回绕 tick 与方向，正反运动后保留可能位置走廊；新控制器缝标在走廊内锚定，超出则留痕不强行平滑。 |
| `lib/identity.mjs` | 实物身份登记。段身份以缝标为准，序号重置只增加 sighting 不造新实物；批号先记未知，真实过闸才承认；隔离箱容量与封箱约束。 |
| `lib/quality.mjs` | 晚到质量观察。把可疑区间与原先经过的分段区间对照，相切即保守判待查，输出 held 与 independent。 |
| `lib/handoff.mjs` | 交接服务。受理、分流建议、实办隔离/放行/收货、补领、恢复对账与来源去向存证。 |
| `lib/client.mjs` | 三传输设备客户端。line/binary 走 TCP，udp 先 listen；设备端按 id 幂等关联并支持断线重发，控制端按顺序关联。 |
| `lib/ingestor.mjs` | 摄取编排。跟踪每设备代次与水位，按 boot/after 回读补齐，gap 如实上报。 |
| `tools/operator.mjs` | 操作工终端：`--demo` 自动演练，或 `--addresses` 接入运行中的台架进 REPL。 |

## 关键纪律

- **不确定位置不收敛**：回绕读数在环上的多个候选全部保留，缝标独立锚定；一次序号重置不会创建新实物。
- **未确认不等于送达**：`gate.actual=null` 或 `delivery.physical=false` 只记 `occupied-pending` 槽位占用；只有 `physical=true` 才产生收货存证并承认批号。
- **两条处置路径共用一个移动读带架**：`full-quarantine` 用最后一个隔离箱承接整个待查段（专项复验需重新铺带）；`detail-sampling` 先送独立材料、疑段挂补领，查明前不写槽端已接受。`withinCutoff` 标注是否赶得上下一次取料。
- **取证连续性**：完整装箱后封箱，晚到返工可带箱调出；在带复验释放一部分后，剩余疑段须凭实际过闸拼出仍可复验范围。
- **恢复对账**：报告真正过闸的片、占用中未确认部分、旧资料中从未出现但已按实际量承认的批号，以及下一次允许的去向。

## 运行

```bash
npm test          # 19 个测试：单元 + 真实台架端到端
npm run demo      # 自动启动台架并演完整个场景
npm run fixture   # 只启动台架，首行公布各端口
```

REPL（先在另一个终端 `npm run fixture`，把首行 JSON 存成文件）：

```bash
node tools/operator.mjs --addresses addresses.json
```

命令：`advance <to>`、`intake <batch>`、`suggest <intakeId> <segment>`、
`plan <intakeId> <full-quarantine|detail-sampling>`、`quarantine`、
`independent`、`fulfill <claim>`、`return`、`recover`、`report`。
