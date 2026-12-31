# 命令行参考

[← 文档索引](README.md)

## 常用命令

```bash
# 查看 Paco 的完整参数
paco --help

# 只解析并校验配置，不启动会话
paco --dry-run

# 在终端里打开交互会话
paco

# 继续当前目录最近的会话，或从列表中选择
paco -c
paco -r

# 发送消息，打印回答后退出
paco -p "解释这个项目的入口"
paco -p -c "继续刚才的检查"
paco -p @README.md "总结安装步骤"
git diff | paco -p "检查这些改动"

# 程序调用
paco --mode json -p "列出测试命令"
paco --mode rpc
```

在终端执行 `paco`、`paco -c` 或 `paco --model provider/id` 后，Paco 等你按 Enter 发送。命令行传入文本、`@file`、管道输入或重定向文本输出时，请用 `-p`（`--print`）。`paco "问题"`、`paco -c "问题"`、`paco @README.md` 和 `echo hi | paco` 都会以退出码 `2` 结束，不打开会话，也不调用模型。要发送以 `-` 开头的文本，可以用 `paco -p -- --help`。

`--mode text` 只选择文本格式。`--mode json` 可独立使用，按行输出 JSON 事件。`--mode rpc` 通过标准输入和输出与客户端通信。`--export`、`--list-models` 和[管理命令](#子命令)保持各自的参数格式。

## 恢复会话

退出交互界面时，Paco 会在终端显示当前已保存会话的 ID 和一条可直接复制的命令。例如退出用 `--session-id demo` 创建的会话后，会看到

```text
Session ID  demo
paco --session demo
```

`paco --session <id>` 精确打开指定会话。`paco -c` 继续当前目录最近的会话，`paco -r` 打开选择器。在会话中切换过 `/new`、`/resume` 或 `/fork` 后，以退出时的会话为准。自定义存储目录会随命令一起显示，单独打开的外部文件会使用绝对路径。

空会话未写入磁盘，使用 `--no-session` 也不会保存。两种情况下都没有恢复提示。`-p` 默认保存会话，可以加 `--no-session` 关闭保存。文本、JSON 和 RPC 的输出都不会附加退出提示。

## 交互界面

打开 Paco 后，可用 `/login`、`/logout` 管理登录，`/model` 选择模型，`/new`、`/resume`、`/compact` 管理会话，`/reload`、`/trust` 管理配置。`!` 执行 Bash 命令。未知的 `/xxx` 会作为普通文字发给模型。按 Esc 中止当前请求，输入 `/quit` 或在空编辑器按 Ctrl+D 退出。

交互启动时，Paco 启动页会直接显示 Paco 身份、Manifest 状态、核心 JSON 配置方法和 `/paco`、`/login` 等入口。Paco 发给模型的是它自己的基础 system prompt；每次 Agent 运行还会把同一份 runtime identity 注入模型上下文，告诉模型它运行在 Paco 中：当前 `PACO_HOME`/`stateDir`、Manifest 来源以及实际加载的 Rules、Skills 和 Extensions 都可核验，没有加载的资源目录不会被当成当前能力。


### 模型选择和思考等级

`/model` 打开模型列表。输入完整的 `provider/id` 或唯一的模型 ID 可直接切换。部分名称、同名模型和找不到的 ID 会打开列表供你确认。按 Enter 切换模型，按 Ctrl+S 同时设为全局默认模型。

`/new` 开始空白对话，沿用当前模型、思考等级和候选列表。`/resume` 恢复目标会话记录的模型和思考等级。`/clone` 和 `/fork` 采用分支位置记录的配置。同一次运行中，未保存的候选列表也会随会话切换。重新启动 Paco 后，只有按 Ctrl+S 保存的列表会继续生效。

使用 `paco --resume --model … --thinking …` 时，启动参数对首次选中的会话生效。只指定 `--models` 时，仍恢复目标会话记录的模型。

如果 `--model` 指定的供应商尚未登录，提交时会提示缺少凭据并保留草稿。可以用 `/login` 登录或用 `/model` 改选。传入 `--api-key` 时，必须同时用 `--model` 或 `--models` 明确指定目标。单靠已保存的默认模型或轮换列表无法使用这把密钥。密钥仅用于启动时选定的供应商，即使其他供应商有同名模型，也不会沿用这把密钥。

`/scoped-models` 管理轮换列表。暂时不可用的完整 ID 标为 `[unavailable]`，订阅恢复后会重新参与选择。要移除停用的订阅，先输入订阅名筛选，检查匹配结果，再按 Ctrl+X 清除筛选出的条目、Ctrl+S 保存。只清理失效项时，原有通配符和思考等级会保留。修改通配符展开后的具体选择时，Paco 会保存选中的模型 ID。

当前模型下线后，Paco 只会切回你设置的默认模型，即使它不在轮换列表里。默认模型未设置或不可用时，Paco 会提示原因并等待你用 `/model` 选择。`-p` 和 JSON 模式会停止执行并返回退出码 1，可以用 `--model provider/id` 指定本次模型。Paco 保留原有设置和轮换列表。RPC 替换会话时也遵循这一规则。没有可用的默认模型时，`prompt` 会失败，客户端可用 `set_model` 选择模型后再提交。

`--verbose` 可查看每个失效 ID，命令行显式传入的 `--models` 会直接报告匹配问题。

支持推理的模型默认使用 `high`，实际等级取决于模型支持范围。`--thinking low` 或 `--model provider/id:low` 可以指定本次等级，前者优先。`/thinking` 可切换或保存全局默认等级，`/settings` 中的 `Default thinking level per model` 可为单个模型设定等级。恢复会话时沿用已记录的等级，子任务默认继承父会话的模型和等级。

### 看工具块的完整输出

对话区里的工具块会截短：`read` 只显示头尾几行，`bash` 显示前 2 行和后 3 行，`grep`/`find`/`ls` 显示前 10 行，`write` 显示前 10 行。按 `Ctrl+O` 展开以后，单击 `… N more lines`（`bash` 是 `… +N lines`、`edit` 是 `… N unchanged lines`）这一行，会在屏幕中间打开一个悬浮窗显示全部内容。`!cmd` 的输出也一样。

| 键 | 作用 |
|---|---|
| `j` / `k`（可带数字）、`Ctrl+D` / `Ctrl+U`、空格 / `b`、滚轮 | 滚动 |
| `gg` / `G`、数字加 `G` | 到头 / 到尾、到第 N 行（`read` 按文件里的行号） |
| `/` 文字，回车；`n` / `N` | 搜索；下一个、上一个 |
| `:` 行号，回车 | 跳到这一行 |
| `w` | 自动换行开关 |
| `y` | 复制全部内容 |
| `q`、Esc、单击右上角 `[× Esc]` | 关闭（在 `/`、`:` 输入时 Esc 只退出输入） |

悬浮窗显示的是这次工具调用返回的内容。`read` 工具一次最多返回 2000 行或 50KB，超出的部分在 agent 下一次 `read` 的块里打开；标题里会写 `lines 1–955 of 1098 · 50.0KB limit`。换会话（`/new`、`/resume`、`/reload`）时悬浮窗自动关闭。只读，不能编辑。

模型收到的工具回执也会控制长度。

- 前台 `bash` 折叠同一行的进度刷新。正文超过 12,000 字符时，最前面约留 4,000 字符，末尾约留 8,000 字符，另附完整日志的临时文件路径和失败时的退出状态。优先使用 Pi 已保存的日志。保存失败时沿用原回执。后台任务和实时输出沿用原来的处理方式。
- `edit` 成功后，模型能看到最多 800 字符的带行号变更片段。终端仍可展开完整 diff。
- `read` 返回图片时，文字说明附上所读路径，便于区分多张图片。

### 工具耗时

对话区排在一列里：工具调用行、失败行和你的消息条，都和回复正文在同一个右边界结束（设计见 [tui-one-column-design.md](https://github.com/RoacherM/paco/blob/v0.3.1/docs/tui-one-column-design.md)）。每次工具调用的耗时是这条边界上的一个 4 格小条，每格代表一个数量级：

| 条 | 耗时 |
|---|---|
| `▏···` 到 `█···` | 10ms 以内到 100ms |
| `██··` | 约 1s |
| `███·` | 约 10s |
| `████ 2m20s` | 100s 以上，满格后补上具体时间 |

运行中条会随时间变长。按 `Ctrl+O` 展开时，条后面显示确切耗时；`/trace` 里也有每一步的精确耗时。时间只用 h、m、s 三个单位（`1h5m12s`）。长命令会在这一列内截断，完整命令可以展开或单击打开全文悬浮窗查看。

### Mermaid 图表

回复里的 ```` ```mermaid ```` 代码块会直接画成框线图（设计见 [mermaid-design.md](https://github.com/RoacherM/paco/blob/v0.3.1/docs/mermaid-design.md)）。支持 flowchart/graph、sequence、state、class、ER、pie、mindmap、timeline 和 gitGraph。只改显示：模型看到的、复制出来的仍是 Mermaid 源码。

- 代码块闭合以后才画，输出过程中先显示源码。
- 流程图横着放不下时，自动换成竖排，标签写 `mermaid · re-laid out top-down`。
- 画不出来（不支持的图、语法错误、太宽）时显示源码，标签写明原因，例如 `mermaid · gantt is not supported: showing source`。
- 嵌在列表或引用里的 mermaid 代码块不画，照常显示源码。

## 参数

`paco --help` 打印 Paco 自己维护的完整参数表（`src/args.ts` 的 `PACO_FLAG_TABLE`，同一张表驱动解析、校验和帮助文本），不附带任何其他命令行的帮助。已声明 Extension 通过扩展 API 的 `registerFlag` 注册的长参数也受支持，并列在帮助的 `Extension options` 中；无人注册的长参数在扩展加载后报错，未知短参数直接报错。资源加载参数仍受下面的 Manifest 限制。

Paco 配置相关的参数：

| 参数 | 行为 |
|---|---|
| `--dry-run` | 校验完整装配并输出无 secret 的 JSON；不启动 |
| `--no-project` | 完全禁用项目 `.paco` 发现 |
| `-a, --approve` | 本次运行信任最近的项目 `.paco/paco.json`。Paco 读取哪些配置见 [配置 · 配置隔离](configuration.md#配置隔离) |
| `-na, --no-approve` | 本次运行忽略项目配置 |
| `-v, --version` | 输出 Paco 版本 |
| `-h, --help` | 只打印 Paco 自己的帮助 |

其余模型、Session、工具、输出参数（`--provider`、`--model`、`--thinking`、`-c/--continue`、`--session*`、`-p/--print`、`--mode`、`--list-models`、`--export`、`--offline`、`--verbose` 等）的完整说明见 `paco --help`。`--verbose` 在交互界面里把启动信息（已加载的 Rules/Skills/Extensions 数量、当前模型、当前 Session）显示成对话区提示。`-p` 和 JSON 模式下，`@file` 将文本内容或图片附件放进第一条消息。文件不存在会报错退出。`--session-dir` 没给时依次看 `PACO_SESSION_DIR` 环境变量、`~/.paco/state/settings.json` 里的 `sessionDir`。Paco 只读取 `PACO_*` 环境变量，不读取其他工具的环境变量；其他可用的变量有 `PACO_HOME`、`PACO_OFFLINE`、`PACO_DISABLE_UPDATE_CHECK`、`PACO_CACHE_RETENTION`、`PACO_OAUTH_CALLBACK_HOST`、`PACO_HYPERLINKS`、`PACO_IMAGE_PROTOCOL`、`PACO_TRUE_COLOR`、`PACO_TUI_ESC_TIMEOUT`、`PACO_CLIPBOARD_OSC52`、`PACO_CODEMODE_MAX_WORKERS`、`PACO_DISPATCH_INBOX`。

以下参数**不提供**：`--use-theme`、`--tui-mode`（界面已经是 grok 风格的单一全屏主题，由 Paco 管理）；`--extension`/`-e`、`--skill`、`--prompt-template`、`--theme`、`--system-prompt`、`--append-system-prompt` 及其 `--no-*` 形式（Rules/Extensions 只能通过 Manifest 声明；Skills 除 Manifest 声明外还会从固定目录自动发现，见 [配置](configuration.md#manifest)；这些 flag 都不提供，直接传入会报错并提示改用 `paco install`/编辑 Manifest）。

如需隔离配置，设置绝对路径：

```bash
PACO_HOME=/absolute/path/to/paco-home paco --dry-run
```

## 子命令

```bash
paco update [--self|--extensions|--models|--all] [<source>]      # 更新 paco 本身/扩展包缓存/模型目录
paco install <source> [-l] [--approve|--no-approve]              # 把 npm:/git:/本地路径写进 Manifest 的 extensions
paco remove <source> [-l] [--approve|--no-approve]               # 从 Manifest 删除
paco uninstall <source> [-l] [--approve|--no-approve]            # remove 的别名
paco list                                                        # 列出全局与项目 Manifest 里的 Rules/Skills/Extensions
paco config [-l] [--approve|--no-approve]                        # 用 $VISUAL/$EDITOR 编辑 Manifest，保存后立即校验
paco auth print-api-key|print-bearer-token|check                # 打印或检查 provider 凭证（读写 ~/.paco/state）
paco mcp add|remove|list|login|logout                            # 配置、检查 MCP 服务，OAuth 登录/登出
```

`-l`（或 `--local`）把 `install`/`remove`/`config` 的目标从全局 `~/.paco/paco.json` 换成当前目录的 `.paco/paco.json`；目标项目未被信任时三者都会拒绝，报同一句 "not trusted" 提示，除非带 `--approve`（仅本次生效）。`paco install` 写入前会校验来源是否真实存在：`npm:` 用 `npm view <spec> version` 确认包（和版本）能解析，`git:` 用 `git ls-remote` 确认仓库可达（10 秒超时；命令缺失或返回非零都会带上原始报错说明原因；`--offline` 和 `PACO_OFFLINE` 一样跳过这项检查），本地路径确认文件存在；`git:` 只接受扩展加载器能识别的形状（host/path、显式协议 URL、scp 语法，可选 `@ref`），校验失败不写入，并说明原因。写入后需要重启 `paco` 才生效；扩展包本身不会在写入时预先下载——它们和其它 Manifest 声明的 Extension 一样，在下次 `paco` 启动时按 `--extension npm:x`/`git:x` 的方式加载，缓存在 `~/.paco/state/tmp/extensions` 下；`paco update --extensions` 清空这份缓存，让声明的来源在下次启动时重新拉取。`paco config` 的编辑结果如果校验失败，会保留编辑前的文件内容并报错。

## 升级

安装、升级（`paco update`）和 npm 安装见 [安装与升级](install.md)。
