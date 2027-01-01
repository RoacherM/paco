# Paco 0.3.11

[← 特性展示](../README.md) · [上下文窗口和压缩](../../guide/configuration.md#上下文窗口和压缩) · [Pi 1.11.0](https://github.com/earendil-works/pi/releases/tag/v1.11.0) · [Pi 1.12.0](https://github.com/earendil-works/pi/releases/tag/v1.12.0)

运行 `paco update` 升级。此版本将八个 Pi SDK 包从 1.10.0 一起升级到 1.12.0。

## 查看新模型的上下文窗口

配置 Anthropic 后，运行 `paco --list-models anthropic`。以下三行摘自 Paco 读取内置目录的离线结果。实际可用的模型取决于账户权限。

```text
provider   model                      context  max-out  thinking  images
anthropic  claude-haiku-4-5           200K     64K      yes       yes
anthropic  claude-opus-5-6            400K     128K     yes       yes
anthropic  claude-sonnet-5-6          400K     128K     yes       yes
```

Opus 5.6 和 Sonnet 5.6 都受 400K 上限约束。Haiku 4.5 继续使用原生的 200K 窗口。400K 窗口默认预留 16,384 token，预计用量超过 383,616 token 时，Paco 会在发送追问前尝试压缩历史。

## 一步恢复粘贴块

把多行文本粘贴到输入框，等它折叠成粘贴块。按退格键删除，再按一次 `Ctrl+-`，整块文本就会恢复。即使 Pi 的撤销记录已经存满 1,000 条，展开和替换粘贴块也都可以一步撤销。

## 工具回执和思考等级

Pi 现在直接在图片回执里写入文件名。读取 `shots/a.png` 时，模型会看到一次 `Read image file shots/a.png [image/png]`。思考等级菜单用推理强度说明各档位，例如 `high` 显示为 `Deep reasoning`，具体 token 用量由模型决定。
