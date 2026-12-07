# 返料皮带的段界实证与质量隔离

供运带实段重建使用的本机合成台架。从 [终端通讯](docs/terminals.md) 可以查来件格式、操作端，以及现有材料各自的作用；应用层的摄取、隔离交接与操作工终端见 [本地设备摄取与隔离交接](docs/app.md)。

使用 Node.js 22.14.0，无第三方依赖。运行 `npm test` 检查本机端口和设备通信。`npm run demo` 启动台架并自动演完整个隔离交接场景；`npm run fixture` 仅启动终端并在首行公布各端口，可用 `node tools/operator.mjs --addresses <json>` 接入进 REPL。用 Ctrl+C 停止。`fixtures/scenario.json` 描述现场配置和原始来件。
