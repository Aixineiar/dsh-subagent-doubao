# 豆包子代理插件完善计划

- 目标：`dsh-subagent-doubao`（v0.3.0），把八项功能补齐到“支持”，组件与接口优先复用 DeepSeek Harness 原生实现。
- 依据：2026-12-02 的只读代码审查（`src/`、`mcp/`、`test/`、`README.md`，对照 `@deepseek-ai/dsh-subagent`、`dsh-tool-subagent`、`dsh-tool-subagent-control`、`dsh-agent-loop`、`dsh-user-approval`、`dsh-session-projection` 与 ACP SDK 的 `schema.json`）。本文中的代码位置均指本次审查时的版本。
- 状态：已执行。P0–P6 全部落地，F1–F13 与 6.1–6.12 逐项实现，验收结果见第十三节。

> 2026-12-05 追记：6.6「结语纯化」的判定条件已换掉。本文写的是"记录每轮最后一次动作，最后动作是 `message_parent` 时省略结语"，而那个标记当时只写不清，进度消息会把结论一起吞掉 —— 这正是功能审查里的 F13。现行做法照宿主：发消息时置 `omitClosingText`，**下一个非桥接工具调用到达就复位**，再加一道"结语与刚发的消息逐字相同则算重复"的兜底；章程也从"两步 + 回执"改成"最终答复自动送达"。

> 另，6.9 那套「`doubao/session` 事件 + `doubaoPeer` 投影」的落盘方式已取消：该事件类型不在宿主的已知列表里，`Session.append` 又无法标 `ignorable`，写进去会让整份会话日志被拒读。现在指针只写存储域的 `doubao_peer` 表，投影只用于读旧日志。详见 `FIX-2026-12-05-session-log.md`。

## 一、审查结论摘要

| # | 核查项 | 当前判定 | 目标 |
|---|--------|---------|------|
| 1 | 会话创建与配置 | 部分支持 | 完整可配：cwd、模型、思考强度、会话模式、通用配置项、权限三档 |
| 2 | 消息下发 | 部分支持 | 主动发送、排队、递话、打断、去重、空消息拒绝、投递状态准确 |
| 3 | 提示词注入 | 支持（有隐患） | 首轮携带、版本化更新、失败重试不丢、事实与运行一致 |
| 4 | 消息回传 | 部分支持 | 双向即时、结算必达、结语纯化、结构化结果 |
| 5 | 状态与异常 | 部分支持 | 五种状态、崩溃必告警、停止原因可见、用量与进度、中止即取消 |
| 6 | 会话标识复用 | 部分支持 | 投影持久化、归属校验、fork 策略、重复加载拒绝、旧数据迁移 |
| 7 | 与原生子代理对比 | 部分支持 | 可选 provider 层补齐一次性委派；文档写清能力差集 |
| 8 | 提示词约束 | 部分支持 | 补中断、超时、递话、工具缺失四类规则；权限行按实际策略 |

## 二、架构前提与取舍

两条协议事实决定了架构，绕不开。

第一，ACP 没有轮次内输入通道。`session/prompt` 一次承载一整轮，并发提示会被豆包以 `session_busy` 拒绝（`src/acp.mjs:71-75` 的判别函数就是证据），唯一的中断手段是 `session/cancel`，ACP 规范强制被取消方回 `cancelled` 停止原因。

第二，原生子代理 provider 的外部执行是一次性的。`ctx.subagents.startExternal` 拿到 `SubagentRun` 后，`send_message` 走到 `requireLocalActivation` 会直接抛 `NOT_CONTINUABLE`（`@deepseek-ai/dsh-subagent/lib/index.js` 中该函数对 `external` 分支的实现），`list_agents` 又把非 `continuable` 行过滤掉（`dsh-tool-subagent-control/lib/index.js:11-24`）。把豆包改写成原生 provider 会丢掉多轮记忆与 `ask_parent`。

据此确定两层结构：主路径保留“工具驱动的常驻对等会话”（`doubao_send`/`doubao_status`），内部逐项换成宿主原生接口；可选层另注册一个轻量 provider，让豆包也能以原生子代理身份接一次性委派，默认关闭。

原生优先的落点集中在四处：会话指针改走 `ctx.sessionProjections`，权限请求接 `ctx.approval`，生命周期接 `agent/disposed` 与 `workspace/session-stop`，cwd 校验用 `dsh-subagent` 已导出的 `assertUsableCwd`；其余四处（MCP 服务端 shim、命名管道反向通道、ACP 客户端封装、轮次内递话队列）在宿主里没有对应实现，只能自研，其中 MCP 侧可复用的只有 `@modelcontextprotocol/core` 的 schema。

## 三、需确认的接口决策

| 决策 | 建议默认 | 理由 |
|------|---------|------|
| 运行中发消息 | `steer`（入队并尝试中途递话），失败回落到下一轮 | 最接近原生 `send_message` 的体验，且不丢消息 |
| `interrupt` 语义 | 取消当前轮，把已产出文本作为“进度”随新消息带上 | 整轮作废的代价变小 |
| 权限默认 | `ask`（接审批服务），保留 `allow`/`reject` | 与宿主审批策略一致，`-y` 不再是唯一出路 |
| fork 是否继承豆包会话 | 否 | 两个会话同时 `session/load` 同一对话会互相污染 |
| 原生 provider 层 | 实现，默认关闭（`exposeProvider: false`） | 不改变现有调用方式 |
| 会话名规则 | `[a-z0-9][a-z0-9_-]{0,31}`，空串归 `default` | 消除尾随冒号键与 `doubao/` 显示名 |
| 空闲崩溃通知 | 开 | 现在是静默的（`src/peer-session.mjs:474-479,772`） |
| 结语去重 | 最后动作是 `message_parent` 时省略结语正文，改用原生文案 | 对齐原生 `omitClosingText`（`dsh-subagent/lib/index.js:466-468`） |
| 递话上限 | 每会话 20 条，按调用 id 去重 | 防止无界排队与重复投递 |

## 四、原生复用矩阵

| 组件/能力 | 原生入口 | 现状 | 计划 |
|-----------|---------|------|------|
| 工具定义与参数校验 | `@deepseek-ai/dsh-tools` 的 `defineTool` | 已用 | 保持，补结构化输出 |
| 子进程与进程梯 | `ctx.subprocess.spawn`、`scrubbedParentEnv` | 已用 | 补 `assertUsableCwd` |
| 定时器 | `ctx.timer` | 已用 | 保持 |
| 工作目录 | `ctx.workingDirectory.ensure` | 已用 | 保持 |
| 消息构造 | `dsh-llm` 的 `createUserMessage`、`boundContextSummary` | 已用 | 保持 |
| 结算通知语义 | `dsh-subagent` 的 `createSettlementMessage`（未导出；`src/` 是 TS，Node 不能直接导入） | 本地镜像 | 镜像 + 对拍测试，同时向上游申请公开导出 |
| 投递边界 | `agent.steer` / `followup` / `inject` | 已用 | 保持 |
| 会话指针持久化 | `ctx.sessionProjections.register` + session 事件 | 用 `ctx.storageDomain` 旁表 | 改投影，保留一次性迁移 |
| 权限审批 | `ctx.approval.request`、`ctx.permissionPresets.current` | 自动 allow/reject | 接入 |
| 生命周期 | `agent/disposed`、`workspace/session-stop`、`exec.signal` | 未接 | 接入取消与清理 |
| 子代理注册 | `ctx.subagents.registerProvider` + `NO_START_CAPABILITIES`/`settleRunResult`/`subprocessRunHandle` | 未接 | 可选层 |
| MCP 服务端 | 无（core 只有 schema） | 手写 shim | 保留，schema 校验用 core |
| ACP 客户端 | `@agentclientprotocol/sdk` | 已用 | 补 `setMode`、异步 `requestPermission` |
| 系统提示 | 父侧 `ctx.systemPrompt.context`；ACP 无子侧通道 | 父侧已用，子侧靠章程 | 章程版本化 |
| 结构化结果 | `defineTool` 输出 schema；provider 的 `SubagentResult.structured` | 未用 | 增加可选 structured |
| 输出呈现 | `presentCall`、`output.render` | 已用 | 保持 |
| 日志与追踪 | `ctx.logger`、现有 trace | 已用 | 保持 |

## 五、缺陷修复清单

| 编号 | 问题 | 做法 | 涉及文件 |
|------|------|------|---------|
| F1 | 首轮 `session_busy` 重试丢章程 | `charterPending` 从会话级改为条目级（`item.charter`），发送成功后才清 | `peer-session.mjs:651-652,684-698` |
| F2 | 有文本时隐去停止原因 | 渲染层在 `stopReason` 非 `completed`/`end_turn` 时追加一行“以 cancelled 结束” | `tools.mjs:258-287` |
| F3 | `asking` 下 `interrupt` 被忽略 | 判断条件放宽到 `running` 或 `asking`，先取消再处理消息 | `peer-session.mjs:517,519-534` |
| F4 | 父调用中止不取消豆包轮次 | `awaitWaiter` 的 abort 分支调用 `cancelActive`，配置 `cancelOnAbort`（默认开） | `peer-session.mjs:591-612` |
| F5 | 结算投递失败静默 | `deliverSettlement` 检查 `push` 返回值，失败改 `inject` 重试一次，仍失败记 `undelivered` 供状态读取 | `peer-session.mjs:881-888,896-919` |
| F6 | 空闲崩溃无通知 | 无活动轮次时也发 `error` 结算通知，配置 `notifyUnexpectedExit`（默认开） | `peer-session.mjs:456-486,771-781` |
| F7 | 配置模型 + 空 `configOptions` 卡死会话 | `openSession` 阶段缺类目只记 `configMismatch` 并继续；调用级显式请求仍报错 | `peer-session.mjs:255-299,377-393` |
| F8 | `maxLiveSessions` 全局计数 | 改为按 DSH 会话计，只统计 `idle/running/asking` | `index.mjs:137-143` |
| F9 | 空会话名与非法名 | 空串归 `default`，非法字符直接拒绝 | `tools.mjs:38-40` |
| F10 | `send` 文案说已投递 | 有活动轮次回“queued”，真正上线回“delivered” | `tools.mjs:278-279` |
| F11 | `send` 允许空消息 | 统一拒绝空文本 | `peer-session.mjs:506` |
| F12 | 同一 `resumeSessionId` 被两个会话加载 | 进程内登记持有者，第二次加载报错并给出持有会话名 | `peer-session.mjs:241,513` |
| F13 | 忙重试期间进程消失导致队列停滞 | `pump` 发现无 client 时以 `error` 结算，不用等超时 | `peer-session.mjs:639-675,684-698` |

## 六、缺失能力设计

### 6.1 轮次内递话

豆包侧的 MCP shim 增加 `check_messages` 工具，返回父代理经 `mode: "send"` 投递、尚未被本轮读取的消息。插件在 `PeerSession` 里维护每会话 `steerQueue`（上限 20 条、按调用 id 去重）。`send` 在 `running` 时同时入两条路径：队列（下一轮）与 `steerQueue`（本轮下一个检查点）。章程补一条硬规则：“每完成一个阶段性动作调用 `check_messages`；有消息就按新指示调整，不要结束本轮”。`doubao_status` 增加 `pendingSteer` 字段。

这条路把“整轮作废”的比例压下来，又不违反 ACP 协议。失败模式清楚：豆包一直不检查，消息仍在队列里等下一轮，不会丢。

### 6.2 用量、成本、工具进度、计划

`onUpdate` 目前只处理三类通知（`peer-session.mjs:402-427`）。ACP 还提供 `usage_update`（`used`/`size`/`cost`）、`tool_call`/`tool_call_update`、`plan`。计划全部接入：状态里给 `usage`、`lastTool`、`toolCalls`、`planTail`；新增配置 `progress: "off"|"status"|"relay"`，`relay` 时把工具进度按每 10 秒最多一条的方式经 `steer` 送给父代理。这一项同时解除 README 里“看不到豆包内部的工具调用”那条限制，因为这条限制来自代码没有读这些通知。

### 6.3 会话模式与通用配置项

新增 `sessionMode` 参数与配置，调用 ACP 的 `session/set_mode`（现在只读 `current_mode_update`）。新增 `config: Record<string, string|boolean>`，按 `configId` 写入通用配置项；未知项报错并列出候选。模型与思考强度继续走现有类目匹配。

### 6.4 附件

新增 `images: string[]`（绝对路径），读成 base64 后作为 ACP 图像内容块随 prompt 发送，限制单张 8 MiB、总量 20 MiB，按扩展名判 MIME。这条补的是“只能发纯文本”的空白。

### 6.5 结构化结果

新增 MCP 工具 `submit_result({ structured })`，或允许 `message_parent` 携带 `structured` 字段。工具结果与结算通知各带一份（结算里按原生格式写 `Structured result: {...}`）。provider 层直接映射到 `SubagentResult.structured`。校验只做“必须是 JSON 对象”，不引入 JSON Schema 校验器。

### 6.6 结语纯化

记录每轮最后一次动作。最后动作是 `message_parent` 时，结算正文改为原生文案“It sent you a message just before finishing, so its closing message is omitted.”，不再把回执当结论送进父上下文。`messageId` 缺失时保留整轮回退，但状态里标 `closingSource: "whole-turn"`，让父代理知道这次结语含过程。

### 6.7 章程版本化

把章程文本与版本号一起写进会话投影。重载会话时若版本不同，注入一条短更新说明（只写变更点），不重发全文。这样 F1 的丢章程问题与规范演进都能覆盖。

### 6.8 生命周期与取消

挂 `agent/disposed` 与会话停止事件（与 `dsh-jobs/lib/index.js:33` 的做法一致），父会话结束或代理销毁时取消在跑轮次、按配置关闭进程。工具调用的 `exec.signal` 中止时同样取消（F4）。

### 6.9 会话指针投影化

定义 `doubao/session` 事件与投影 `doubaoPeer`（`key`、`sessionId`、`cwd`、`charterVersion`、`owner`）。读取时校验 `owner` 等于当前 DSH 会话 id，fork 默认不继承。旧 `doubao_peer` 表只在首次读取时迁移一次，之后停用。

### 6.10 原生子代理层（可选）

`src/provider.mjs` 导出 `createDoubaoProvider()`，形状对齐 `SubagentProvider`：

- `name: "doubao"`，`capabilities` 用 `NO_START_CAPABILITIES`（外部进程不能兑现 `agentOptions`/`agentPreset`/`outputSchema`/`depthLimit`），`inheritsParentContext: false`。
- `start(request)` 拉起或复用豆包进程，发一轮 prompt，返回 `{ id, result, dispose }`；结果用 `settleRunResult` 收敛，句柄用 `subprocessRunHandle`。
- 明确限制写进文档：不可续（`send_message` 抛 `NOT_CONTINUABLE`）、`list_agents` 不显示、结语总带 closing（外部激活不走 `omitClosingText`）。

上游若已存在 `dsh-subagent-acp` 一类包（`dsh-subagent` 的 out-of-process 注释里就举了这个名字），改为依赖它，本层只留适配代码。

### 6.11 安全与去重

命名管道现在一个 token 服务全部会话，且 `handleFrame` 允许帧里改写 `session`（`src/bridge.mjs:176-185`）。改为每会话独立 token，帧里的 `session` 必须与握手时一致，认证加 10 秒超时。`message_parent` 增加调用 id 去重，避免 shim 超时重发导致重复投递。

### 6.12 权限接入

`permission` 从两档扩成三档：`ask`、`allow`、`reject`。`ask` 时把 ACP 的 `session/request_permission` 转成 `ctx.approval.request({ agent: parent, toolName: "doubao", reason, signal })`，取 `allowed-once` 时选区 `allow_once` 选项，其余结果回 `cancelled`。审批服务要求父代理处在开启的轮次里（`dsh-user-approval/lib/index.js:155`），后台 `send` 触发的权限请求拿不到这个条件，此时回退到配置策略，并在状态里记 `approvalUnavailable`。章程里的权限行改为按实际策略与命令参数共同生成（现在只看 `args.includes('-y')`，`src/peer-session.mjs:712-714`）。

## 七、分阶段实施

| 阶段 | 内容 | 产出 | 工作量 | 依赖 |
|------|------|------|--------|------|
| P0 基线 | 原生适配层（集中导入与版本兜底）、事件类型命名、契约测试骨架 | `src/native.mjs`、`test/contract/` | 1 人日 | — |
| P1 正确性 | F1–F13 | 单测 13 条 | 3–4 人日 | P0 |
| P2 原生集成 | 6.8、6.9、6.12、cwd 校验 | 投影模块、审批适配 | 3–4 人日 | P1 |
| P3 能力补齐 | 6.1 递话、6.2 进度、6.3 配置、6.4 附件、6.5 结构化、6.6 结语、6.7 章程版本 | bridge/shim/peer-session/charter/tools/acp 改动 | 6–8 人日 | P2 |
| P4 provider 层 | 6.10 | `src/provider.mjs`、示例配置 | 2–3 人日 | P2 |
| P5 安全 | 6.11 | bridge 改造、对拍测试 | 1 人日 | P1 |
| P6 文档与回归 | README 重写、smoke 扩充、迁移测试 | 文档、测试 | 2 人日 | 全部 |

优先级按“先修正确性、再接原生、后补能力”排。P4 可以延后或砍掉，P0/P1/P2 是必做项。合计约 18–22 人日。

## 八、测试矩阵

| 层 | 现有 | 新增 | 验收 |
|----|------|------|------|
| 单元 | 9 个文件覆盖提交、等待者、崩溃、重试、收尾文案、存储、桥认证 | 每项修复一条：F1–F13 与 6.1–6.12 中可单测的部分 | `node --test test/unit` 全绿 |
| 契约 | 无 | 结算消息与原生字段对拍；provider 对象形状；投影事件回放 | 新增 `test/contract/*.mjs` |
| 端到端 | `test/smoke.mjs` 23 项 | 递话、用量、空闲崩溃通知、审批回退、结语去重、投影重载、一次性 provider | `node test/smoke.mjs` 全绿 |
| 迁移 | 无 | 旧 `doubao_peer` 表 → 投影事件 | 迁移后首次调用接回旧会话 |

每条验收都写成可判定的断言，避免“看起来正常”。

## 九、风险与回退

| 风险 | 影响 | 回退 |
|------|------|------|
| 豆包不发 `messageId` / `usage_update` / `tool_call` | 结语纯度与进度功能退化 | 代码留回退分支；状态里标 `closingSource`、`usage: null` |
| 自定义 session 事件在格式迁移中被丢 | 会话指针失效 | 迁移前先跑回放测试；保留 storageDomain 旁表一个版本 |
| 审批服务要求开启轮次 | 后台 `send` 轮次的权限请求无法上送 | 回退到配置策略，状态里记 `approvalUnavailable` |
| provider 层与原生预期不符 | 一次性委派不可用 | 默认关闭，独立开关 |
| 递话依赖豆包主动检查 | 效果不确定 | 队列保底，不丢消息 |

## 十、审查项到计划项的映射

| 审查项 | 目标状态 | 对应计划项 |
|--------|---------|-----------|
| 1 会话创建与配置 | 完整可配：cwd、模型、思考强度、会话模式、通用配置项、权限三档 | F7、F8、F9、6.3、6.12、P2 的 cwd 校验 |
| 2 消息下发 | 主动发送、排队、递话、打断、去重、空消息拒绝、文案准确 | F1、F3、F10、F11、6.1、6.11 |
| 3 提示词注入 | 首轮携带、版本化更新、失败重试不丢、事实与运行一致 | F1、6.7 |
| 4 消息回传 | 双向即时、结算必达、结语纯化、结构化结果 | F5、6.5、6.6 |
| 5 状态与异常 | 五种状态、崩溃必告警、停止原因可见、用量与进度、中止即取消 | F2、F4、F6、F13、6.2、6.8 |
| 6 会话标识复用 | 投影持久化、归属校验、fork 策略、重复加载拒绝、迁移 | F12、6.9 |
| 7 原生对比 | 可选 provider 层补齐一次性委派；文档写清差集 | 6.10、P6 |
| 8 提示词约束 | 补中断、超时、递话、工具缺失四类规则；权限行按实际策略 | 6.6、6.7、P6 |

## 十一、不做的事

- 不改宿主源码。需要宿主配合的两处（导出结算消息构造、公开 ACP 子代理 provider）以 issue/PR 形式提出，插件侧保留本地镜像与适配层。
- 不把豆包包装成 LLM provider。ACP 的对端是完整代理，映射成模型调用会产生两层工具循环。
- 不引入中间代理层。父代理与豆包的对话保持直连，避免多一层上下文转换。
- 不做跨 DSH 会话的会话共享。例外是显式传 `resumeSessionId`，并且加唯一性校验（F12）。

## 十二、变更记录

| 日期 | 版本 | 说明 |
|------|------|------|
| 2026-12-02 | 0.1 | 首版计划，基于当日只读审查 |
| 2026-12-02 | 0.2 | 按本计划完成实现，补第十三节的落地结果表 |

## 十三、落地结果

P0–P6 全部完成，`npm test`（单元 90 + 契约 14）与 `node test/smoke.mjs` 均通过。逐项对应如下。

| 计划项 | 落点 | 验证 |
|--------|------|------|
| P0 原生适配层 | `src/native.mjs`：动态加载 `@deepseek-ai/dsh-subagent` 并留本地等价实现；事件名 `doubao/session`、投影名 `doubaoPeer`、版本号集中在此 | `test/contract/projection-replay.test.mjs`；`doubao_status` 与日志写明用的是 host 还是 mirror |
| P1 F1 | 章程挂在队列条目上（`item.charter`），发送成功后才清 | `peer-session-charter-carriage.test.mjs`（3 条） |
| P1 F2 | 渲染层按 `settlementStopReason` 归一，正文之后另起一行写结束原因 | `tools-rendering.test.mjs` |
| P1 F3 | 判断条件放宽到 `running \| asking`，先取消再处理消息 | `peer-session-interrupt.test.mjs` |
| P1 F4 | `awaitWaiter` 的 abort 分支调 `cancelActive`，`cancelOnAbort` 可关 | `peer-session-abort.test.mjs`（3 条） |
| P1 F5 | `deliverSettlement` 失败改走 `inject` 重试一次，仍失败记 `undelivered` | `peer-session-settlement.test.mjs` |
| P1 F6 | 无活动轮次时也发 `error` 结算通知，`notifyUnexpectedExit` 可关 | 同上 |
| P1 F7 | `openSession` 阶段缺类目只记 `configMismatch` 并继续；调用级显式请求仍报错 | `peer-session-options.test.mjs` |
| P1 F8 | `maxLiveSessions` 按 DSH 会话计，只统计 `idle`/`running`/`asking` | `src/index.mjs` 的 `sessionFor` |
| P1 F9 | `normalizeSessionName`：空串归 `default`，非法字符拒绝 | `tools-rendering.test.mjs` |
| P1 F10 | `accepted` 带 `queued` 标志，文案随之分为「排队」与「已投递」 | `tools-rendering.test.mjs` |
| P1 F11 | 空消息统一拒绝（有图片时按图片放行） | `peer-session-interrupt.test.mjs` |
| P1 F12 | 进程内 `resumeHolders` 登记持有者，第二次加载报错并给出持有会话名 | `peer-session-interrupt.test.mjs` |
| P1 F13 | `pump` 发现无 client 时 `failQueued`，`onProcessExit` 也清空队列 | `src/peer-session.mjs`；`peer-session-settlement.test.mjs` 的空闲崩溃用例覆盖到 |
| P2 6.8 | `agent/disposed`、`workspace/session-stop` → `disposeWithParent` | `src/index.mjs` |
| P2 6.9 | `src/projection.mjs`：`doubao/session` 事件 + `doubaoPeer` 投影，owner 校验挡住 fork；旧表首次读取迁移一次 | `projection-replay.test.mjs`、`test/smoke.mjs` 第 10 节 |
| P2 6.12 | `src/approval.mjs` + `PeerSession.handlePermissionRequest`，三档策略与 `approvalFallback` | `peer-session-approval.test.mjs`（6 条） |
| P2 cwd 校验 | `ensureStarted` 调 `assertUsableCwd` | `peer-session-options.test.mjs` 与全部会话用例 |
| P3 6.1 | `check_messages` 工具 + `steerQueue` + `pendingSteer` | `peer-session-steering.test.mjs`、smoke 第 7 节 |
| P3 6.2 | `usage_update` / `tool_call` / `plan` 进状态，`progress: "relay"` 按 10 秒节流中继 | `peer-session-steering.test.mjs`、smoke 第 8 节 |
| P3 6.3 | `sessionMode` 走 `set_mode`；`config` 按 id 写通用配置项 | `peer-session-options.test.mjs` |
| P3 6.4 | `images` 读成 base64 图像块，单张 8 MiB、合计 20 MiB，先看能力位 | `peer-session-options.test.mjs` |
| P3 6.5 | `message_parent({ structured })` 与 `submit_result`，工具结果与结算通知各带一份 | `peer-session-steering.test.mjs` |
| P3 6.6 | 最后动作是 `message_parent` 时改用原生「closing message is omitted」文案，状态记 `closingSource` | `peer-session-settlement.test.mjs`、smoke 第 3 节 |
| P3 6.7 | `CHARTER_VERSION` 与 `charterUpdateText`，重载时版本不同只发增量 | `settlement-shape.test.mjs` |
| P4 6.10 | `src/provider.mjs`：`name`/`capabilities`/`inheritsParentContext`/`start`，默认关闭 | `provider-shape.test.mjs`（4 条）、smoke 第 11 节 |
| P5 6.11 | 每会话 token、帧内 session 固定、10 秒认证超时、`callId` 去重 | `bridge-session-pinning.test.mjs`（3 条） |
| P6 文档与回归 | README 重写；smoke 扩到 42 条断言（31 条协议事实 + 11 条措辞观察）；`npm test` 覆盖单元与契约 | 本文与 README「测试」一节 |

未做的两处，与第十一节的约定一致：宿主源码未改（结算消息构造与 ACP provider 仍为本地镜像/适配），豆包未包装成 LLM provider。第十三节记录的是代码与本机可验证的事实；「真的在 DSH 里调一次」属于部署验证，不在本轮范围内。
