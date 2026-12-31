# 配置

[← 文档索引](README.md)

## 配置隔离

Paco 只读取自己的配置：`~/.paco`（运行状态在 `~/.paco/state`）、项目 `.paco/` 和 `PACO_*` 环境变量，不读取其他工具的配置。Rules 与 Extensions 由 Paco Manifest 显式声明；Skills 还会从三个固定目录自动发现（见下面的 [Manifest](#manifest)）。Paco 不自动加载项目 `.agents/`、`AGENTS.md` 或 `CLAUDE.md`。

## 配置布局

全局配置默认位于：

```text
~/.paco/
├── paco.json             # 全局 Manifest
├── RULES.md             # 示例 Rule，由 Manifest 显式声明
├── skills/              # 自动发现（也可额外被 Manifest 显式声明）
├── agents/*.md          # paco:task 与 agent Hook 使用的 Agent profile
├── mcp.json             # paco:mcp 配置
├── hooks.json           # paco:hooks 配置
├── web.json             # paco:web 检索源（只有全局，没有项目级）
├── web-auth.json        # paco:web 检索源的 API key（0600，和模型服务商的 key 分开）
└── state/               # 运行状态：auth、settings、models、sessions、trust 等
```

项目配置使用最近的祖先目录：

```text
<repo>/.paco/
├── paco.json
├── skills/              # 自动发现，仅在项目可信时读取
├── agents/*.md
├── mcp.json
└── hooks.json
```

项目文件只有在统一 Project Trust 决策为可信后才会读取。`--approve` 与 `--no-approve` 是本次运行覆盖。交互模式下第一次进入带 `.paco/paco.json` 且还没决定过的项目会弹出选择（信任 / 信任父目录 / 仅本次信任 / 不信任 / 仅本次不信任）；随时也可以在 `paco` 里用 `/trust` 改。两者都保存到同一个信任记录，重启后生效（Extensions 不能热加载）。`--no-project` 连发现都禁用；非交互模式（`-p`、`--mode json/rpc` 等）不会弹这个选择。先执行 `paco --dry-run` 可核对 `projectDiscovery`、`trusted`、`loaded` 与每项资源的 provenance。

## Manifest

`~/.paco/paco.json` 与 `<repo>/.paco/paco.json` 使用同一 schema：

```json
{
  "version": 1,
  "rules": ["./RULES.md"],
  "skills": ["./skills"],
  "extensions": [
    "./extensions/local-extension.ts",
    "npm:some-paco-extension@1.2.3"
  ],
  "disable": ["paco:hooks"]
}
```

规则：

- 只允许 `version`、`rules`、`skills`、`extensions`、`disable`；未知字段直接失败。
- 相对文件路径相对声明它的 Manifest 解析，并转换为 canonical absolute path。
- Global 资源先装配，可信 Project 资源后装配；相同 canonical path 去重。
- 内建能力只有 `paco:task`、`paco:mcp`、`paco:hooks`、`paco:web`，**默认开启**（没有 `paco.json` 或 Manifest 为空也一样）。要关掉某个，把它写进 `disable`；关掉的能力不读它的配置文件（`mcp.json`、`hooks.json`、`agents/`、`web.json`），也不启动子进程，工具和 handler 都不存在。
- `disable` 只接受这四个名字，其他值是配置错误（报出是哪个文件）。全局和可信项目的 `disable` 取并集：任一文件关掉就是关掉，即使另一个文件在 `extensions` 里列了它（例如全局列了 `paco:task`、项目 `disable` 了它，结果是关）。未信任的项目不会被读取，它的 `disable` 也不生效。
- 在 `extensions` 里列内建能力仍然有效（旧配置不用改），只是多余；同一个文件里既在 `extensions` 又在 `disable` 列同一个名字是配置错误。
- 默认开启的能力没有配置时没有可见变化：没有 `mcp.json`（或一个服务都没有）时 `paco:mcp` 不给模型加任何工具或提示词；没有 `hooks.json` 时 `paco:hooks` 什么都不做；没有配置检索源的 key 时 `paco:web` 不给模型加工具（只有 system prompt 里内建能力的列表多一个名字）。`paco:task` 会给模型加上 `task`、`task_status` 等工具。
- 内建能力开启时，它的配置文件写错会让启动失败（状态码 `2`），报错会说明可以改正文件，或用 `disable` 关掉这个能力。
- 外部 Extension 可使用本地路径、`npm:` 或 `git:` source；没有声明的 Extension 不会被自动加载。

Rules 按装配顺序拼接到 Paco 的 system prompt。Skills 使用 `SKILL.md` 格式，并通过绝对路径显式加载。

除 Manifest 声明的 Skill 路径外，Paco 还会自动发现三个固定目录（缺失时跳过，不报错）：

- 全局 `~/.agents/skills`（跨 Agent 通用约定目录）；
- Paco 自己的全局 `<PACO_HOME>/skills`（默认 `~/.paco/skills`，和 `paco.json` 同级）；
- 被信任项目的 `.paco/skills`（信任规则与 `.paco/paco.json` 一致——项目如果没有 `.paco/paco.json`，就不算 Paco 项目，其 `.paco/skills` 也不会被发现，`--approve` 也不例外）。

不读取项目的 `.agents/skills`（不是用户为 Paco 选定的目录）。`<PACO_HOME>/state` 是 Paco 存放运行状态（登录凭据、会话、模型目录、设置）的目录，不是 Skill 目录；三个自动发现的目录解析符号链接后，如果落在它里面、或者是它的上级目录，本次运行直接报配置错误。自动发现的目录和 Manifest 声明的目录一样，以显式绝对路径加载；canonical path 与已声明的 Skill 相同时去重，声明的一方保留其 source/declaredIn。`paco --dry-run`、`/paco`、启动页和 `paco list` 都会标注每个自动发现 skill root 的来源（`discovered: agents` / `discovered: paco` / `discovered: project`）。

Manifest 修改后：

- `/reload` 会重新解析并严格校验 Manifest，然后在当前进程中重新加载 Rules 与 Skills；即使启动时尚未创建 `paco.json`，创建后执行 `/reload` 也会生效。
- Extension 的选择在进程启动时装配；修改 Manifest 的 `extensions`、`disable`、Hooks 配置或 Task Agent profile 后必须重启 Paco。
- 已启用 `paco:mcp` 时，修改 `mcp.json` 后可用 `/reload` 重新读取配置并重建连接；关掉或重新打开 `paco:mcp` 仍需重启。
- `/paco` 显示当前实际生效的资源清单：开启的内建能力在 `inlineExtensions`（默认开启的标 `"source": "default"`，没有 `declaredIn`），被关掉的在 `disabledExtensions`（带关掉它的文件）。`paco --dry-run` 和 `paco list`（"Built-in capabilities:" 一段）也显示同样的信息。Manifest 输入字段只有 `version`、`rules`、`skills`、`extensions`、`disable`；`skillRoots`、`declaredResources` 等仅为运行时报告字段。

## 内置模型 provider

Paco 自带 `magpie` provider，默认连接本机 `http://127.0.0.1:3425`，自动发现模型并按模型选择协议。它不需要 Manifest 扩展声明，也不是 `disable` 中的第四个能力。唯一的配置是 API key，用 `/login` → Sign in with an API key → Magpie 保存；详见 [Magpie](magpie.md)。模型列表保存在 `~/.paco/state/models-store.json`。

## 上下文窗口和压缩

Paco 给主会话和子任务统一设置 400,000 token 的上下文上限。新模型、切换后的模型、恢复的会话和虚拟路由实际选中的模型都适用。窗口较小的模型保留原生限制。终端顶部和 `paco --list-models` 显示有效窗口，模型目录缓存保留原生数值。

| 模型原生窗口 | 有效窗口 | 默认预留 | 超过此值时尝试压缩 |
|---:|---:|---:|---:|
| 1,000,000 | 400,000 | 16,384 | 383,616 |
| 400,000 | 400,000 | 16,384 | 383,616 |
| 272,000 | 272,000 | 16,384 | 255,616 |

Pi 用已报告的用量和新增消息的估算值判断是否需要压缩。Paco 在新追问发出前也运行这项检查。旧的 `compaction.modelOverrides` 会按原生窗口换算。例如 1M 模型预留 616,384，对应有效窗口预留 16,384。无需给新增模型补规则。主会话可用 `compaction.enabled: false` 关闭自动压缩，子任务始终启用。

发送前还会按 Pi 的请求估算检查剩余空间。超出有效窗口且无法回收足够历史时，本次请求停止，提示拆分输入或减少附件。Paco 在会话里保留原文，用 Pi 的 `context_edit` 排除被本地拦下且尚未发送的输入，这样下一条可以直接发送较小的片段。模型服务商的实际分词可能和估算不同，仍可能发生上游拒绝。切换到小窗口模型时，单条超过整个窗口的无签名纯文本历史回复只发送首尾，并标记省略位置。

生成压缩摘要时，`xhigh` 和 `max` 会降到模型支持的最高可用档位（优先 `high` 及以下）。普通回答沿用所选档位。Pi 用尽重试后，同一轮暂停再次自动压缩，下次提交恢复检查。保存的会话里可查找 `paco:compaction-failed`，记录触发原因、模型、失败阶段和类别、耗时、重试次数及触发线。该条诊断不保存原始报错或对话正文。

## 配置检查与故障定位

```bash
# 查看最终资源来源；不输出 Rule 正文或 secret
paco --dry-run

# 明确忽略项目配置
paco --no-project --dry-run

# 仅本次信任最近项目配置
paco --approve --dry-run

# 仅本次拒绝项目配置
paco --no-approve --dry-run

# 构建与契约测试
npm test
```

配置错误在 Session 创建前退出，状态码为 `2`。运行时 Task/Hook/MCP 错误通过对应 tool result 或界面通知返回；Paco 不做静默 fallback。
