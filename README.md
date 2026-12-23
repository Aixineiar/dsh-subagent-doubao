# dsh-subagent-doubao

把豆包 CLI（`doubao`）接成 DeepSeek Harness（DSH）里一个常驻的对等代理：一个长期运行的进程、一段跨调用保留的会话，主代理与豆包可以随时双向说话。

插件通过 ACP 驱动豆包，并把四个桥接工具经 MCP 注入豆包的会话；主代理侧则得到五个 `doubao_*` 工具。同一段 ACP 会话跨多次调用保留，豆包记得之前聊过什么。

## 功能亮点

- **常驻会话**：同一个 `session` 名在多次调用间复用同一豆包进程与 ACP 会话；`newSession: true` 丢弃原对话另起，`mode: "close"` 关闭进程并释放会话名。
- **双向通信**：主代理可随时发送指令、查看状态、等待消息或打断；豆包可在轮次中主动发消息、阻塞提问、取排队消息、提交结构化结果。
- **打断与排队**：豆包正在跑一轮时，新消息默认会先取消当前轮次、确认停止后再作为新一轮发送；传 `interrupt: false` 并把 `mode` 设为 `"send"` 可排队，并可被豆包在轮次中通过 `check_messages` 取走。豆包卡在 `ask_parent` 上时，下一条消息默认作为回答。
- **会话恢复**：保留豆包会话 id，进程退出后可自动执行 `session/load` 接回（是否需要登录、是否只能开新会话会如实报告）。启动前检查豆包共享服务，避免关闭一个会话时带走其它会话。
- **模型发现**：`doubao_models` 从 ACP 的 `models.availableModels` 读取可用模型与推理档位；取得的 id 可直接传给 `doubao_send.model`。
- **并发上限**：每个 DSH 会话默认最多 4 个活跃豆包进程（`maxLiveSessions`）；状态行会显示当前用量与上限。
- **可选一次性 provider**：`exposeProvider: true` 可另注册名为 `doubao` 的一次性子代理 provider，用于一次委派；常驻、可续谈的仍是 `doubao_*` 工具。

## 环境与兼容性

- **系统**：仅 Windows（`os: ["win32"]`）。
- **Node.js**：`>=24.0.0`。
- **DeepSeek Harness**：`^0.4.0-alpha.1`（当前验证基线：`0.4.0-alpha.1`）。仍在使用 DSH 0.2.x / 0.3.x 时请安装上一版本 `0.3.2`。
- **豆包 CLI**：需要本机安装并登录（在终端执行 `doubao login`），且支持 `doubao acp serve` 等命令。默认可执行文件位于 `%LOCALAPPDATA%\doubao_cli\app\current\doubao.exe`，可用环境变量 `DOUBAO_EXE` 或配置项 `doubaoExe` 覆盖。
- 运行所需包列在 `peerDependencies` 中（`@agentclientprotocol/sdk`、DSH 的 LLM / 存储域 / 子进程 / 工具包、`schemastery`、`zod`），由宿主提供。

## 安装与启用

**从 npm 安装（推荐）**：在 DSH 侧栏的 **插件（Plugins）** 页点 **添加插件（Add plugin）**，输入包名 `@aixineiar/dsh-subagent-doubao`（可带版本，如 `@aixineiar/dsh-subagent-doubao@0.4.0`），确认后安装。或使用 DSH CLI：

```sh
dsh plugin --profile <profile> add @aixineiar/dsh-subagent-doubao
```

`package.json` 声明了 `dsh.bundle`，随包的 `cordis.patch.yml` 会自动插入并启用 `doubao-peer` 行。安装后确认本机 `doubao` CLI 已安装并登录（`doubao login`），然后重新加载或重启 DSH；主代理即可调用 `doubao_*` 工具，可用 `doubao_status` 检查连接、活跃数与恢复信息。

**从源码 / 本地 `link:` 安装（开发）**：克隆本仓库后，在 **添加插件** 中选择本仓库目录，或执行 `dsh plugin --profile <profile> add <本仓库路径>`。本地 `link:` 安装时 pnpm 不会代装运行所需的 peer 依赖，需要在仓库根目录再执行：

```sh
npm run deps:sync
```

脚本会借助 `DSH_NODE_EXECUTABLE` / `DSH_INSTALL_DIR` 从当前 DSH 安装中读取所需包，复制到 `.deps/<label>/node_modules`，并建立插件可解析的链接；若已有可用的 `node_modules` 树，也可以用 `node tools/sync-deps.mjs --from <依赖目录> --label <标签>`。升级 DSH 后重新运行 `npm run deps:sync`；执行过 `npm ci` 后也需要重跑。该步骤仅用于本地 `link:` 安装，不需要给 npm 安装流程执行。

## 使用方式

### 主代理可用的工具

| 工具 | 作用 |
|---|---|
| `doubao_send` | 向指定 `session`（默认 `default`）发送消息。`mode` 取 `await`（默认，等到本轮结束或收到中途消息/提问）、`send`（立即返回 `accepted`）、`close`（关闭进程、删除会话指针并释放会话名）。 |
| `doubao_status` | 查看活跃进程数 / 上限、状态（`new` / `idle` / `running` / `asking` / `dead`）、豆包会话 id、排队数、最近工具调用、上下文用量、退出原因、恢复状态等。 |
| `doubao_wait` | 等待豆包发消息、提问或本轮结束；也可超时返回。只回答「有没有动静」，不消费消息。 |
| `doubao_interrupt` | 只请求停止当前轮次，不发送新消息；返回是否已确认停止。 |
| `doubao_models` | 只读：列出当前 ACP 可用模型与推理档位，或查看某会话的当前模型。 |

`doubao_send` 还接受 `model`、`effort`、`sessionMode`、`config`、`cwd`（只影响新会话）、`images`、`resumeSessionId`、`waitSeconds` 等参数。`mode: "await"` 加 `interrupt: false` 会等到这条消息自己的那一轮结束，期间不进入 `check_messages` 的中途队列；中途排队请用 `mode: "send"` 加 `interrupt: false`。

### 豆包侧可用的桥接工具

| 工具 | 作用 |
|---|---|
| `message_parent({ text })` | 立刻把文字送给主代理，不阻塞；短时间内的同一重发会去重。 |
| `ask_parent({ question, timeout_seconds? })` | 阻塞提问，直到主代理回答或超时。 |
| `check_messages()` | 取主代理在轮次进行中发来的排队消息，取走即清空。 |
| `submit_result({ structured })` | 仅在明确要求 JSON 对象时使用，提交结构化结果。 |

在豆包那边，这些工具显示为 `mcp__<服务名>__<工具名>`，按工具名后缀识别即可。豆包主动发来的消息会在主代理空闲时唤醒主代理（`wakeParentOnMessage` 默认 `true`）；设为 `false` 后只排队，等主代理下次调用时再读到。`waitSeconds` 的默认等待上限是 900 秒。

## 配置

> **权限提示**：仓库随包的 `cordis.patch.yml` 把 `args` 设为 `['-y']`、`permission` 设为 `allow`、`exposeProvider` 设为 `true`，并预设了一个 `model` 值。`-y` 是豆包 CLI 的最高权限档（关闭审批与沙箱）；`permission: allow` 表示插件直接放行豆包发来的 ACP 权限请求。若想把权限请求交给 DSH 审批，请把 `permission` 改为 `ask`，并按需调整 `args`。

配置写在 `cordis.patch.yml` 对应行的 `config` 中；随包行 id 为 `doubao-peer`。常见键的 schema 默认值（除非随包 patch 已覆盖）如下：

| 键 | 默认 | 说明 |
|---|---|---|
| `doubaoExe` | `%LOCALAPPDATA%\doubao_cli\app\current\doubao.exe` | 豆包 CLI 可执行文件；`DOUBAO_EXE` 环境变量可覆盖。 |
| `args` | `['-y']` | 追加在 `doubao acp serve` 之后的参数。 |
| `permission` | `ask`（随包 patch 为 `allow`） | ACP 权限请求策略：`ask` 交 DSH 审批；`allow` 直接放行；`reject` 一律拒绝。`approvalFallback` 默认 `reject`，用于 `ask` 时问不到审批服务的回退。 |
| `model` / `effort` / `sessionMode` / `config` | 空 | 新建会话的默认档位与附加 ACP 配置；调用参数可覆盖。 |
| `waitSeconds` / `askTimeoutSeconds` | `900` / `600` | `await` 的等待预算；`ask_parent` 的兜底超时（秒）。 |
| `wakeParentOnMessage` | `true` | 主代理空闲时，豆包发来的消息是否唤醒它。 |
| `interruptByDefault` | `true` | 豆包正在跑一轮时，新消息是否默认打断；`doubao_send` 的 `interrupt` 可覆盖。 |
| `maxLiveSessions` | `4` | 每个 DSH 会话并行保留的豆包进程上限。 |
| `exposeProvider` | `false`（随包 patch 为 `true`） | 是否注册一次性 `doubao` provider。 |
| `serviceCheck` | `true` | 启动 ACP 子进程前是否确认豆包共享服务在运行。 |
| `startupRetries` | `3` | 启动阶段 `shared-service-lost` 的重试次数。 |
| `trace` | `false` | 是否把 MCP 帧写入 `%LOCALAPPDATA%\dsh-doubao\mcp` 下的本地日志。 |

其余可用键还包括 `cwd`、`approvalFallback`、`steerOnBusy`、`steerQueueLimit`、`queueLimit`、`bridgeDedupeSeconds`、`progress`、`notifyUnexpectedExit`、`cancelOnAbort`、`disposeWithParent`、`serviceStatusTimeoutMs`、`serviceStartTimeoutMs`、`disposeGraceMs`、`mcpShimPath`。完整说明见源码 `src/index.mjs` 的 `Config` schema。

### 可选：一次性 `doubao` provider

`exposeProvider: true` 时插件另注册一个一次性 provider；要让它在会话里成为可调用工具，在 profile 的 `cordis.patch.yml` 中另挂一个 `@deepseek-ai/dsh-tool-subagent` 实例：

```yaml
- insert:
    - id: tool-subagent-doubao
      name: '@deepseek-ai/dsh-tool-subagent'
      config:
        provider: doubao
        toolName: subagent_doubao
        maxDepth: provider-managed
```

不要给这个实例配置 `agentOptions`、`modelSelection` 或 `agentPreset`。一次性通道外部执行不可续、不会出现在 `list_agents` 中，也不带 MCP 桥接工具，只适合一次性委派；用 `doubao_status` 的 `One-shot provider` 行确认注册结果。

## 隐私与数据存储

- **本地进程通信**：插件通过 stdio 驱动本机豆包 CLI 的 ACP 子进程，并用每会话 token 保护的本机命名管道接入 MCP 桥接。管道对同一 Windows 用户账户下的程序可读，信任边界是用户账户；token 是进程内随机生成、不持久化。
- **会话指针**：插件不写 DSH 会话日志；它把「DSH 会话 id : 会话名 → 豆包会话 id」以及工作目录、章程版本等恢复信息写入宿主的存储域 `doubao_peer`（表 `conversations`）。落盘形态由宿主存储后端决定（JSON 后端通常位于 `$DSH_HOME/storages/doubao_peer/`）。`mode: "close"` 会删除对应指针。
- **对话内容**：消息经本机豆包 CLI 处理，也会交给豆包 CLI 所配置的模型服务（适用豆包侧规则）；插件本身不做遥测或远程上报。豆包登录由 CLI 管理，插件不保存登录凭据。
- **诊断日志默认关闭**：`trace: true` 时，插件会把 MCP 帧写到 `%LOCALAPPDATA%\dsh-doubao\mcp` 下的本地日志（每个进程一份、1 MiB 封顶）；帧可能含消息正文，开启前请评估。
- **子进程环境**：交给豆包和 MCP 子进程的环境变量经宿主白名单过滤，并补充 `ELECTRON_RUN_AS_NODE` 与必要的 Windows 系统变量。

## 已知限制

- 仅支持 Windows；必须已有可用的豆包 CLI 登录。
- 同一个豆包会话 id 同时只能由一个 peer 加载；使用 `resumeSessionId` 指向已被占用的会话会报错并给出持有者。
- 一轮的 prompt 已经发出后进程若退出，插件返回带 `sessionId` 的错误，不自动重放该消息。`stop_unconfirmed` 后原会话只能作为历史，需要 `newSession: true` 开新会话。
- 轮次中排队依赖豆包按章程调用 `check_messages`；它不调用时消息留在队列中，等下一轮再读。
- 图片附件受豆包模型能力限制：模型不声明图片输入时，带 `images` 的调用在发轮次前报错。
- `list_agents` 看不到常驻豆包（它不在 DSH 的子代理树里）；一次性 provider 的外部执行不可续，也不出现在 `list_agents` 中。
- 每个 DSH 会话的活跃豆包进程受 `maxLiveSessions`（默认 4）限制；达到上限需先 `close` 一条或复用已有会话。

## 许可

本项目采用 MIT 许可，详见 [LICENSE](LICENSE)。

## 相关插件

同系列 DSH 插件（GitHub / Aixineiar）：

| 仓库 | 用途 |
|---|---|
| [dsh-session-archive](https://github.com/Aixineiar/dsh-session-archive) | 在 DSH 设置里集中管理归档、删除与清理会话 |
| [dsh-usage-quota](https://github.com/Aixineiar/dsh-usage-quota) | 按模型与会话统计 token 用量，按分时价格估算金额 |
| [math-lecture-panel](https://github.com/Aixineiar/math-lecture-panel) | 高数讲义阅读、题目汇总与学习记录面板 |
