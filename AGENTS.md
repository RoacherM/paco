# Paco contributor entrypoint

Paco 基于锁定版 Pi SDK，负责 CLI、TUI、显式装配和内置扩展。Agent 循环、会话与基础工具归 Pi 内核，不 fork。

```sh
npm test            # 构建 + 离线单测
npm run precheck    # 合并前门禁：构建、lint、沙箱内全套测试（默认比对 main..HEAD）
```

- 调付费真实模型、运行 `scripts/dev/local-ci.sh --release` 之前先问用户。
- 界面、交互或流程设计先交 `scripts/probes/<名字>-prototype.html`，用户试过并同意后才改 `src/`。
- TUI 符号前缀优先用绿色和紫色，便于扫读。
- 没在真实终端或真实模型上跑过的改动，写明「尚未在目标环境验证」。
- 模型或订阅下线时，只切回用户设的默认模型。未设置或不可用时提示用户选择，禁止自动改用其他模型。
