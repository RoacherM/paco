# Paco 0.3.10

[← 特性展示](../README.md) · [上下文窗口和压缩](../../guide/configuration.md#上下文窗口和压缩) · [命令行指南](../../guide/cli.md)

## 查看模型的有效窗口

运行 `paco --list-models`，查看 `context` 列。下面是用[离线测试模型](../../../test/fixtures/faux-context-window.mjs)运行的结果。已有的 `old`、新发现的 `new` 和虚拟路由 `router` 都声明了 1M 窗口。Paco 把它们统一限制到 400K。`small` 原生支持 272K，仍显示 272K。

```text
provider     model   context  max-out  thinking  images
paco-window  new     400K     128K     yes       yes
paco-window  old     400K     128K     yes       yes
paco-window  router  400K     0        yes       yes
paco-window  small   272K     128K     yes       yes
```

## 长会话里再发一条消息

假设当前估计用量为 375,000 token，下一条消息会再增加 15,000。400k 窗口默认预留 16,384 token。合计 390,000 已超过触发线 383,616，Paco 会在发送这条追问前尝试压缩历史。普通回答仍使用你选择的思考等级。

如果首次输入就超过整个窗口，没有历史可压缩，Paco 会提示拆分内容或减少附件。原文留在已保存的会话中。直接发一段较短的内容即可继续。

## 从长日志里定位错误

前台 Bash 输出很长时，模型可以同时看到开头的首个错误和末尾的退出状态。需要中间内容时，可以按回执中的临时文件路径检索完整日志。编辑成功后，模型能看到带行号的变更片段，终端里仍可查看完整 diff。读取多张图片时，文字回执会标出各自的文件路径。
