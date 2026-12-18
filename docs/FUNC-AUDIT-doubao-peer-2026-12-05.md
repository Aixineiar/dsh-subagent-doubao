# 豆包子代理插件功能审查

审查对象：`$REPO_ROOT`（0.3.0，`link:` 装入 `profiles/desktop`）
审查日期：2026-12-05
审查方式：全部源码通读（`src/` 8 个模块 3 218 行、`mcp/` 454 行）＋ 在运行中的 DSH 里实调 `doubao_send` / `doubao_status`（豆包模型 `person-deepseek-v4-1-flash-261017`，思考档位 `high`，工作目录 `$REPO_ROOT`，豆包 CLI 版本 2.39.1）＋ 单测/契约 104 条与端到端 smoke 42 条。

**修复状态（2026-12-05 19:50 更新）**：本报告的 F1–F14 已逐条处理，改动、对照与验证见 [FIX-2026-12-05-alignment.md](FIX-2026-12-05-alignment.md)。下文保留审查当时的代码事实与行号，作为修复依据，不再代表当前源码。

---

## 1. 结论速览

| # | 核查项 | 判定 | 一句话结论 |
|---|---|---|---|
| 1 | 会话创建与配置 | **支持**（权限为全局配置） | 工作区、模型、思考档位、会话模式、任意 ACP 配置项都能按调用指定；权限只有插件级一档，没有按会话/按调用的粒度 |
| 2 | 消息下发 | **支持** | 主代理随时可发；豆包在跑轮次时消息进队列并靠它自己 `check_messages` 取走；`interrupt: true` 先取消再发 |
| 3 | 提示词注入 | **支持** | 身份章程随首条提示作为第一个文本块发出，之后不再携带；重载的旧会话只在章程版本变化时补一段增量 |
| 4 | 消息回传 | **支持** | 豆包可随时 `message_parent`，可 `ask_parent` 阻塞提问；父代理空闲时被唤醒，忙时插到下一步；收尾只转交最后一条消息，作为收尾回执的那条会被略去 |
| 5 | 状态与异常 | **支持**（展示层有缺口） | 有 `new/idle/running/asking/dead` 五态与排队、待答、最近工具、错误；取消、崩溃、拒绝、截断都会带原因回来；`doubao_status` 的渲染漏掉了会话 id 等字段 |
| 6 | 会话标识复用 | **部分支持** | 插件自动记住并复用豆包会话 id，崩溃后能续接，并发独占也有保护；会话 id 本身对主代理不可见，`close` 之后再发会静默开新会话 |
| 7 | 与原生子代理对比 | 见 §2.7 | 原生子代理在沙箱/审批继承、上下文继承、树内可见、结构化输出、编排能力上更强；本插件在长驻记忆、轮次内递话、中途提问、跨模型执行器上原生做不到 |
| 8 | 提示词约束 | **部分支持** | 身份、收尾、中断、超时、降级五类规则写得完整且分版本；工具名与实际暴露名不一致、返回形状写错、未提豆包自带的 `send_message`、`check_messages` 频度没有上限 |

发现清单摘要：P1 1 条、P2 4 条、P3 7 条，详见 §3。实调与测试均未出现 P0（正常路径失败或数据损坏）。

---

## 2. 逐项核查

### 2.1 会话创建与配置

**判定：支持（权限除外）。**

代码路径：

- `src/tools.mjs:91-158` 声明参数；`src/tools.mjs:231-297` 的 `executeSend` 校验后再交给 `session.submit`。
- `src/peer-session.mjs:350-376` `ensureStarted` 负责建会话：先 `recall()` 取旧 id，再 `assertUsableCwd('doubao','cwd',cwd)` 校验目录（`src/native.mjs:201-204`，宿主有 `@deepseek-ai/dsh-subagent` 时用宿主实现，否则用同语义镜像）。
- `src/peer-session.mjs:388-441` `openSession` 起进程：`AcpClient` 用 `config.doubaoExe` + `['acp','serve',...args]`（`src/acp.mjs:53-61`），`session/new` 里带 `cwd` 与 MCP 声明（`src/index.mjs:236-247`）。
- 模型/档位/模式/config 四条通道：`applyOption`（`src/peer-session.mjs:532-555`）、`applyMode`（564-581）、`applyConfigEntries`（594-614）、`applyConfigured`（625-646）。新建会话时配置项错误只记录不阻断（`strict: false`），显式 `model`/`effort`/`sessionMode`/`config` 传入时是严格的（`submit` 里 `src/peer-session.mjs:940-943` 直接 `await`，错误抛出到调用方）。
- 权限：`Config.permission` 三档（`src/index.mjs:75-78`），请求处理在 `src/peer-session.mjs:1246-1276`，`ask` 档转 `ctx.approval`（`src/approval.mjs:59-77`），后台 `send` 轮次问不出去时按 `approvalFallback` 答并记进 `approvalUnavailable`。

实调证据（18:33）：

- 用不存在的模型名调用，返回 `model "__probe__" is not available; known values: …` 并列全 20 个可选 id（错误来自 `matchOption`，`src/peer-session.mjs:179-189`），说明参数经真实会话选项校验，而不是只写进状态。
- 用 `model: person-deepseek-v4-1-flash-261017`、`effort: high`、`cwd: $REPO_ROOT` 建会话，豆包首答三行里确认“工作目录是 `$REPO_ROOT`”，`doubao_status` 回显 `model person-deepseek-v4-1-flash-261017`。
- `effort` 落到 ACP 的 `thought_level` 类目；豆包 2.39.1 的会话配置项 id 是 `model` 与 `effort`（探针会话 `session/new` 回包），`applyOption('thought_level', …)` 未抛错，说明类目匹配成立。

风险点：

- `permission` 是插件级配置，一次装载只有一档。`cordis.patch.yml` 随包发的是 `args: ['-y']` + `permission: allow`，此时豆包的审批与沙箱都被关掉，父代理拿不到任何拦截点；要按审批服务裁决得改 profile 并接受后台轮次问不出去（见 F10）。
- `cwd` 只对新建会话生效（`src/tools.mjs:272` 取 `args.cwd ?? session.cwd ?? config.cwd ?? 父 cwd`），对已存在会话传入会被静默忽略，返回里也没有提示。

### 2.2 消息下发

**判定：支持。**

代码路径：

- 投递主入口 `src/peer-session.mjs:897-968`。`mode: 'send'` 把条目压进 `queue`，再用 `rememberSteer(text, callId, busy)`（981-998）复制一份进 `steerQueue`，然后 `pump()`，返回 `queued: this.active !== item`。
- 豆包侧取用靠 `check_messages`，实现在 `src/peer-session.mjs:1454-1458` → `takeSteerMessages`（1004-1007，读走即清空）。
- 打断重发：`submit` 里 `interrupt === true` 且状态为 `running`/`asking` 时先 `cancelActive()`（1357-1374，发 `session/cancel`，最多等 15 秒让线上轮次落地），再把新消息作为下一轮发出。
- 待答问题的答案走同一条 `submit`：`pendingAsk` 存在时消息被当作答案写回（920-935），`mode: 'send'` 立刻返回 `accepted`，`await` 则等该轮收尾。

实调证据：

- 空闲时 `send`：返回“Message delivered to doubao (session audit01)”。
- 运行中再发（不加 `interrupt`）：返回“Message queued for doubao (session audit01); it is read when the current turn ends, or with doubao's next check_messages call.”，`doubao_status` 显示 `running · queued 1 · unread mid-turn 1`；约 20 秒后豆包读到了这条（当轮把 15 次循环改成 3 次），`pendingSteer` 归零。
- 运行中 `interrupt: true`：上一轮被取消，收到结算通知“was stopped before it finished”，新消息随即开新一轮并回答“已被打断，循环2尚未开始，当前进度0/15”。

风险点：

- 轮次内消息被投递两次：`steerQueue` 的副本被 `check_messages` 取走一次，队列里的原条目在上一轮结束后还会作为独立一轮再发一次（`pump()`，1118-1167）。实测豆包先按补充指令收尾，随后又把同一段补丁文本当新任务重跑了一遍（见 F1）。
- `interrupt` 只对 `running`/`asking` 生效；进程已死（`dead`）时它不参与，消息先触发重启并按存量 id 续接，续接失败才开新会话。

### 2.3 提示词注入

**判定：支持。**

代码路径：

- 章程正文 `src/charter.mjs:37-94`，版本号 `CHARTER_VERSION = 2`（23 行）；`withCharter` 用 `\n\n---\n\n` 把章程拼在调用方第一条消息前面（143-145）。
- 只在首轮携带：`openSession` 给新会话置 `charterPending: true`（`src/peer-session.mjs:415`），`composePrompt` 只有 `charterPending` 为真时才拼（1106-1112），`pump()` 在 `prompt` 成功后把 `charterPending` 与 `charterUpdatePending` 一起置假（1141-1146）。首轮失败（被拒、崩溃）时标志保持为真，下一条消息继续带章程。
- 重载旧会话：`charterUpdate` 仅当存量 `charterVersion` 与当前版本不同（418-420），补发 `charterUpdateText()`（`src/charter.mjs:100-111`）。

实调证据：

- 首条消息问“有没有一段「# 你的身份与协作方式」章程”，答“有”，并复述“我是外部子代理 `doubao`，由 DeepSeek Harness（DSH）里的代理 `lead` 通过 ACP 协议驱动”，工作目录也一致。
- 同会话第二条消息问同样的问题，答“没有”。说明同会话只在首轮携带。

风险点：

- 章程里的工具名是短名（`message_parent` 等），豆包侧实际暴露成 `mcp__<服务器>__message_parent`（`doubao_status` 的 `lastTool` 实测为 `已使用mcp__acp_3e3bdff2f562407c__message_parent`）。3 次裸名尝试里 2 次被豆包判为“工具集中不存在”，点名 MCP 服务器后都调用成功（见 F5）。
- 章程文本在会话开头一次性给出，之后靠豆包自己的上下文记住；上下文被压缩时无从恢复，插件不会重发。

### 2.4 消息回传

**判定：支持。**

代码路径：

- `message_parent`：`src/peer-session.mjs:1383-1417`。有人正阻塞在本轮时，正文直接成为那次工具调用的返回值（`liveWaiter()`，1036-1038）；没人等时用 `deliver(LEAD_MESSAGE, …)`（1482-1484）经 `push(…, 'steer')`（1523-1550）插进父会话下一步；两者都失败则抛错，让豆包把结果写进收尾（1405-1410）。
- `ask_parent`：1419-1452。挂起期间 `status = 'asking'`，有人等就提前返回 `kind: 'asked'`，无人等就 `steer` 一条提问；超时按 `timeout_seconds` 或 `askTimeoutSeconds`（默认 600 秒）返回 `{ answer: null, timed_out: true }`。
- `check_messages`：1454-1458。
- `submit_result`：1460-1470。轮次在跑时挂到该轮，没轮次时留存给下一轮（`structuredCarry`）。
- 收尾：`finishTurn`（1296-1326）。`closingText()`（778-781）取本轮最后一条完整消息（靠 ACP 的 `messageId` 切分，见 `noteChunk` 727-741），没报 `messageId` 时退回整轮文本。插件不解析内容、不校验这条是不是结论，`closingSource` 只记 `last-message` 或 `whole-turn`。本轮最后一动作是 `message_parent` 时 `omitClosing` 为真，结算正文换成“It sent you a message just before finishing, so its closing message is omitted.”（`src/charter.mjs:232-235`）。
- 通道选择：`deliverSettlement`（1499-1515）先 `followup`，失败再 `inject`，仍失败记入 `undelivered`；`push` 在父代理空闲时用 `followup` 独占一轮，忙时改用 `steer`（1534-1545）。唤醒开关 `wakeParentOnMessage` 为假时，空闲父代理用 `inject` 只排队。

实调证据：

- `message_parent` 在我阻塞等待时直接成为返回值：正文 `PING-FROM-DOUBAO-2` 加 `Structured result: {"probe":true}`，随后收到结算通知“……finished … It sent you a message just before finishing, so its closing message is omitted.”，两次都没有把回执当结论重复给我。
- 我在跑一条 pwsh 命令（父代理处于忙态）时，豆包主动发来 `MID-IDLE-TEST-2`，以“Doubao (external ACP subagent) sent a message:”开头的消息插到我的下一步边界到达。
- `ask_parent` 阻塞：我的 `await` 提前返回“Doubao is blocked waiting for your answer: 验证批号是多少？”；下一条 `doubao_send` 作为答案写入，那一轮继续并按回答收尾。
- 收尾只给最后一条：首轮三行回答只收到一整个最后消息，过程说明没有单独转交。
- 空闲唤醒：我结束一轮把会话留在空闲态，豆包那边先 `Start-Sleep -Seconds 35` 再 `message_parent`，消息以“Doubao (external ACP subagent) sent a message: WAKE-TEST-2026”开了新一轮，会话被真正唤醒，不是排队等我下次调用。
- 打断：`interrupt: true` 时上一轮被 `session/cancel` 取消，结算写“was stopped before it finished”，新消息作为下一轮开出。

四种收尾形态的实测结果（正文取自本会话日志里的 `subagent-settled` 记录）：

| 豆包这一轮怎么收尾 | 父代理收到什么 | 结论是否完整 |
|---|---|---|
| 过程说明与工具调用交替，最后一条只写结论（`b1`） | 只有 `CONCLUSION-AFTER-TOOLS` | 完整，两条过程说明没有跟过来 |
| 结语直接写结论（`t2`，3 273 字符） | 结语全文 | 完整，5 个小节与 `END-OF-CONCLUSION` 都在；前半段是环境盘点，属于过程，也一起转交 |
| 结语把结论、过程、寒暄写进同一条（`b2`） | 结语全文 | 结论在，`执行过程：…` 与“以上，完毕。”也一起进来 |
| 结语里混了过程叙述（`t1` 第 1 轮，315 字符） | 结语全文 | 结论在，过程说明也一起进来了 |
| 中途发过一条进度 `message_parent`，结语写结论（`t1` 第 2 轮） | 只有“进度：已完成一半”加一句省略通知（171 字符） | **结论被整条丢弃**（`FINAL-CONCLUSION-OK` 没送到） |
| `message_parent` 发结论 + 结语写回执（`audit01`、`w1`） | 一条结论 + “closing message is omitted”通知 | 完整，只有一份结论 |

裁剪方面：peer 路径没有字符上限（`src/peer-session.mjs:1298-1324`、`src/charter.mjs:228-257`），3 273 字符的结语原样到达；`src/provider.mjs:25` 的 200 000 字符上限只作用于一次性 provider。语义上只取本轮最后一条消息（`closingText()`，778-781），豆包把结论拆成多条消息时，前面的不会进结语——实测它的结论都是单条消息，这个分支没有触发。

风险点：

- 父代理中止调用时（`AbortSignal`），`awaitWaiter` 会按 `cancelOnAbort` 取消豆包那一轮（1049-1073），消息通道与取消语义共用同一个信号，后台 `send` 启动的轮次则没有这个入口。
- `message_parent` 的去重键是 `sha1(工具名+参数)`（`mcp/doubao-mcp-shim.mjs:278-280`），同一轮里两条完全相同的消息会被合并成一条（见 F7）。

### 2.5 状态与异常

**判定：支持；展示层有缺口。**

代码路径：

- 状态机在 `src/peer-session.mjs`：`new`（构造）→ `idle`（`adopt`，520 行）→ `running`（`pump`，1128 行）→ `asking`（1427 行）→ `dead`（`onProcessExit` 828 行 / `dispose` 1618 行）。
- 快照字段 `snapshot`（318-343）：`state`、`pendingAsk`、`queued`、`pendingSteer`、`steerDropped`、`charterVersion`、`closingSource`、`configMismatch`、`approvalUnavailable`、`undelivered`、`usage`、`lastTool`、`toolCalls`、`planTail`、`lastError`。
- 异常识别：进程退出 `onProcessExit`（819-859）分辨“有轮次在跑”和“空闲退出”，空闲退出走 `announceIdleExit`（868-876，受 `notifyUnexpectedExit` 控制）；取消/拒绝/截断在 `finishTurn` 里按 `settlementStopReason` 落词（`src/charter.mjs:174-182`、`193-211`），并把 `lastError` 写成 `doubao ended the turn as refusal|max-tokens`（1310-1314）。
- 工具结果侧：`renderSendOutcome`（`src/tools.mjs:330-374`）在非正常收尾时追加“（doubao ended this turn as "aborted" after writing the text above.）”，没写正文时改写成一句结论性说明。
- 结算投递失败有兜底：`undelivered` 最多留 10 条并在 `doubao_status` 里报数（1499-1515）。

实调证据：

- 运行态：`audit01: running · … · queued 1 · unread mid-turn 1 · last tool: 继续处理任务中`。
- 待答态：`ask_parent` 挂起时把 `status` 置为 `asking` 并写 `pendingAsk`（`src/peer-session.mjs:1425-1427`），我那次 `await` 提前返回“Doubao is blocked waiting for your answer”；回答后状态回到 `running` 再回 `idle`（1448 行）。
- 打断：结算通知“Background subagent doubao/audit01 was stopped before it finished. It left no closing message.”，`lastError` 同步记录。
- 崩溃：`Stop-Process` 杀掉 `audit02` 的豆包进程后，收到“exited unexpectedly while no turn was running: doubao exited (code 4294967295)”，`doubao_status` 显示 `dead · … · dead: no process, close it to free the name`，并且不占 `maxLiveSessions` 名额（`src/index.mjs:213-216` 只数 `idle/running/asking`）。
- 关闭：`mode: close` 返回“Doubao session audit02 stopped.”，随后指针被清（`forgetStored`，`src/tools.mjs:259-266`）。

风险点：

- `doubao_status` 的渲染（`src/tools.mjs:381-411`）只输出 name/state/cwd/model/queued/pendingSteer/pendingAsk/lastTool/usage/configMismatch/approvalUnavailable/undelivered/lastError/live，`sessionId`、`effort`、`sessionMode`、`charterVersion`、`closingSource`、`toolCalls`、`planTail` 都没有进文本，而 README 第 104 行把这些列为会报的字段（见 F2）。
- 空闲崩溃通知的正文接了“It left no closing message.”，对“没有轮次在跑”的场景没有意义（见 F6）。
- 失败的 `resumeSessionId` 会先在会话表里建一条 `new` 行，调用失败后这行仍在，实测留下 `audit03: new · cwd (unset)`（见 F8）。

### 2.6 会话标识复用

**判定：部分支持。**

代码路径：

- 指针落盘：写成会话事件 `doubao/session`，由投影 `doubaoPeer` 折成当前值（`src/projection.mjs:64-77`、`111-124`；注册在 `src/index.mjs:158-169`）。载荷含 `key`、`sessionId`、`cwd`、`charterVersion`、`owner`、`savedAt`。
- 归属校验：`pointerFor(state, key, owner)` 拒绝 `owner` 不是当前 DSH 会话的指针（98-103），fork 继承日志也拿不到父会话的对话。
- 复用：`ensureStarted` 先 `recall()`（`src/index.mjs:252-265`），有存量就 `session/load`（`src/acp.mjs:314-325`），失败时 `reloadOrForget` 清指针并提示“下一条消息会开新会话”（`src/peer-session.mjs:457-483`）。
- 独占：模块级 `resumeHolders` + `claimResume`（72-98），同一豆包会话 id 被第二个 peer 加载时直接报错并点名持有者。
- 多会话定位：会话键是 `<DSH 会话 id>:<名字>`（`src/tools.mjs:42-44`），`doubao_status` 按前缀过滤并支持按名字只报一条（308-323）。
- 清理：`close` 走 `forgetStored`（`src/tools.mjs:259-266`）；插件卸载、父代理销毁、会话停止时统一 `closeOwnedBy`（`src/index.mjs:319-330`）。

实调证据：

- 杀掉 `audit02` 的豆包进程后，下一次 `doubao_send` 自动重载同一段对话，豆包回答 `MEMORY-OK`（记得之前那句“只回复两个字：收到”），`doubao/session` 事件在会话日志里可读到 `sessionId: 6d75513e-…`。
- 用 `resumeSessionId` 指到正在被 `audit02` 驱动的 id：报错“doubao session 6d75513e-… is already loaded by session "audit02"；close that one, …”。
- 两个会话名并存：`doubao_status` 分别列出 `audit01` 与 `audit02`，各自独立进程。

风险点：

- 会话 id 对主代理不可见：`doubao_send` 的规范值里有 `sessionId`（`src/tools.mjs:161-173`），但 `renderSendOutcome` 只渲染正文与结束原因；`doubao_status` 同理。主代理因此记不住 id，也无法在崩溃后手工传 `resumeSessionId`（见 F2）。
- `close` 是“结束对话”的语义：清指针后再发消息会开新会话，实测回答 `MEMORY-LOST`。把补充信息发在 `close` 之后，上下文会静默丢失（见 §3 风险说明）。
- 传错 `resumeSessionId`（已有持有者、或豆包那边不存在）会留下 `new` 行占名，需要显式 `close` 释放（F8）。

### 2.7 与 dsh 原生子代理对比

原生子代理这一侧的事实来自本安装的 `@deepseek-ai/dsh-subagent` 0.2.2-rc.5（`lib/index.js` 里的 `resolveChildAgentOptions`、`agentPreset` 组合、`subagentDepth`）与本次会话可用的原生工具（`subagent`、`subagent_fork`、`send_message`、`list_agents`、`wait_agent`、`workflow`）。

| 维度 | 原生子代理 | 本插件的豆包 peer |
|---|---|---|
| 运行形态 | 同一 DSH 进程内的 Agent 激活，子会话进 `subagentCatalog` | 独立 `doubao acp serve` 子进程 + 每个会话一个 MCP shim 进程 |
| 可见性 | `list_agents`、会话树、UI 转写都可查 | 不在子代理树里，`list_agents` 看不到；消息来源是一个插件生成的 sender id |
| 上下文 | `subagent_fork` 继承父会话已完成的轮次 | 不继承父上下文，只有章程与本会话历史 |
| 权限/沙箱 | 跟随父代理的 permission preset，子代理每次工具调用都受宿主管辖 | 自带一套权限（`-y` 关审批与沙箱），父代理无法逐次拦截，只能事后看日志 |
| 结构化输出 | provider 能力位 `outputSchema`，本地激活强制校验 | 只有自由形态 JSON 对象（`submit_result` / `message_parent.structured`），无 schema |
| 编排能力 | `agentPreset`、`agentOptions`、`subagentDepth`、`maxActiveSubagents`（本 profile 5）、`workflow` 扇出 | 只有每个 DSH 会话的 `maxLiveSessions`（默认 4），没有深度概念 |
| 续接 | `send_message` 对可续接子代理有效；外部执行拒绝 `NOT_CONTINUABLE` | 跨调用天然续接，进程崩溃后还能 `session/load` 恢复 |
| 轮次内输入 | Steer 到下一步边界（宿主接管） | 队列 + 豆包自己 `check_messages`；`interrupt` 先取消再发 |
| 中途提问 | 无此通道 | `ask_parent` 阻塞提问，超时降级 |
| 主动回话 | 只有结算通知 | `message_parent` 随时发，可唤醒空闲父代理 |
| 取消 | `dispose` / `wait_agent` / 父级中断 | `session/cancel`（`cancelOnAbort`、`interrupt`） |
| 模型 | 创建时按 provider/model/reasoning_effort 选定 | 每次调用可切豆包侧 model/effort/sessionMode/任意 config id |
| 转写与审计 | 落在 DSH 会话日志里，可回放 | 只有最后一条消息、工具名、用量进状态；豆包自己的过程不进 DSH 日志 |

原生能做而本插件做不到的：进子代理树并能被 `send_message`/`wait_agent` 续接与等待；继承父上下文；受父代理沙箱与审批统一管辖；创建时声明结构化输出 schema 并由宿主校验；选择 agent preset 与深度限制；参与 `workflow` 编排；转写可回放审计。

本插件能做而原生做不到的：跨调用、跨重启的长驻记忆；轮次内递话与“先打断再发”；`ask_parent` 中途提问；主动唤醒父代理；接入 DSH 之外的执行器（不同模型族、豆包自带 MCP 生态）；同名多会话并行；图片附件（受豆包能力限制，当前版本不可用，见 F4）。

**结论怎么选：两边同源，插件少了一步复位。** 宿主对原生子代理的“最终答复”没有语义判断，规则写在 `@deepseek-ai/dsh-subagent/lib/types/assistant-output.js:1-56`：取最后一条非空 assistant 消息，整段留下，取不到才退回累计的流式文本；注释里还写明 ACP 内容块走同一条 `pushText` 路径。`createSettlementMessage`（`lib/index.js:457-469`）只保留 text 块，工具调用块被滤掉，过程文字照样转交。

五条“主代理怎么得知子代理消息与状态”的通道（主动发消息、完成自动送达、`wait_agent`、`list_agents`、`interrupt_agent`）逐条对照、以及对齐方案，见同目录的交接记录 [HANDOFF-2026-12-05.md](HANDOFF-2026-12-05.md) §5 与 §8。

两边的差别在“省略结语”的条件上：宿主在子代理给父代理发消息时置 `omitClosingText`（`index.js:1707`），之后遇到 `tool/call` 或子代理领取新消息就复位（`2012`、`2006-2009`）；插件把 `lastAction` 做成只写不清，于是进度消息也能压掉整条结语，这就是 F13。宿主还往子代理的起始提示里写了一段投递说明（`index.js:419-423`）：最终答复会自动送达，要求把结果与证据放进这条答复，并且“最后一步是给父代理发消息时，结算通知会省略你的最终答复”。插件章程的做法相反，要求豆包把结论发走、结语只写回执。

### 2.8 提示词约束

**判定：部分支持。**

写得好的部分（`src/charter.mjs:37-94`）：

- 身份与上游写清：“你是外部子代理 `doubao`，由 … `lead` 通过 ACP 协议驱动”“唯一的上游是 `lead`”，并说明用户看不到它的界面。
- 四个工具各有用途与调用时机；`ask_parent` 明确“能自己查证的不要问”“超时不要重问”。
- 收尾两步写死：先 `message_parent` 发完整结果，再写一句回执；并解释“上游收到回执后结语不再转交，所以结果只能写在第 1 步”。
- 降级路径完整：`message_parent` 报错就等于没送到，把结果写进收尾；两个工具都不可用时同样处理，不反复重试。
- 中断应对：先发“做到哪一步、还差什么”，不要把半成品说成结论。
- 运行环境逐项列出（cwd、权限、模型、思考档位、会话模式），权限句由 `permissionSentence` 按实际策略生成，不只看 `-y` 在不在参数里（125-132），单测 `peer-session-approval.test.mjs` 有一条专门守这个。
- 版本化与增量更新：`CHARTER_VERSION` + `charterUpdateText`，重载旧会话只发差异（23、100-111）。

不够严谨的部分：

- 工具名与实际暴露名不一致（短名 vs `mcp__acp_<id>__*`），也没有一句“若前缀不认识，按后缀匹配”。
- 返回形状写错：章程说 `message_parent` 返回 `{ delivered: true }`、`check_messages` 返回 `{ messages, count }`、`ask_parent` 返回 `{ answer, timed_out }`；shim 实际回的是文本“delivered”“No new messages.”或拼接后的消息正文（`mcp/doubao-mcp-shim.mjs:323-348`）。照章程解析 JSON 的模型会读空。
- 没有提醒豆包别用自带的 `send_message`：实调中豆包第一反应就是“我能看到一个 `send_message`，需要 agent id”，说明这个误用入口确实存在（`src/charter.mjs` 全文未提）。
- `check_messages` 只写“每完成一个阶段性动作调一次”，没有上限。每次调用都是一次 MCP 往返，长任务里会反复打桥接。
- 没有结果字段建议（`structured` 该放什么），也没有“父代理可能长时间不回应、期间不要空转”的说明。
- 中断规则只说“还能发消息就先发一句”，没写“发不出去时把中断状态写进收尾”。

---

### 收尾协议要不要保留“message_parent + 回执”

- 两份结论：不会出现。`lastAction` 只写不清（`1412`、`1428`、`1468`），回合结束时 `1317` 读到 `message_parent` 就把结语整条抑制，所以副本数只有 0 或 1。想让“中途的进度消息”和“结尾的结论”并存，得先把进度与最终结论分开（F13 的修法）。
- 走章程那两步时，`message_parent` 那条就是结论，结语被整条略去；实测 `audit01`、`w1` 收到的是一条结论加一条“closing message is omitted”通知，回执本身不转交。
- 自动发送会不会漏：`send` 模式下每个收尾都会发（`announceEnding`，1340-1351）；`await` 模式下由阻塞方作为工具返回值收下，不再重复发（`liveWaiter`，1036-1038）；两次投递都失败时记进 `undelivered` 并在 `doubao_status` 报数（1499-1515）。唯一不发的场景是空闲时进程自己退出，那走 `announceIdleExit`（868-876）。
- 结论完不完整：没有字符裁剪，3 273 字符的结语原样到达；语义上只取本轮最后一条消息。
- 两步协议的收益与代价：收益是结论能在轮次结束前到达（`await` 早返回、长任务中途交付）。代价有三条——依赖模型找到 MCP 工具（实测 3 次首轮里 1 次报 `Function(message_parent) not found`、1 次直接跳过）；触发 F13 的误判；多一条回执规则要模型记住。
- 改成“只在结语汇报”的可行性：实测成立（`t2` 3 273 字符完整送达，`t3` 模型跳过工具时结论同样完整）。前提是先修 F13，否则豆包自发用 `message_parent` 发进度时结论会被吞。修完之后的推荐形态是：结语默认承载结论，`message_parent` 只用于进度与提问，需要提前交付时由豆包显式带 `final` 标记。

## 3. 发现清单

| 编号 | 级别 | 位置 | 场景与后果 | 建议 |
|---|---|---|---|---|
| F1 | **P1** | `src/peer-session.mjs:946-957`、`981-998` | `mode: "send"` 在轮次进行中发消息时，同一段文本既进 `steerQueue` 又留在 `queue`。豆包用 `check_messages` 读过一次并按新指令收尾，上一轮结束后 `pump()` 又把同一段文本当独立一轮再跑一遍。实测：先回 `STEER-SEEN`，随后又开一轮解释“这条指令上一轮已生效”。重复执行一轮的成本之外，如果原指令是“删除/覆盖某文件”，第二次执行可能是破坏性的。 | 消息在轮次中被 `check_messages` 取走时，把队列里对应的条目一并消费（记 id 关联），或把 `steerOnBusy` 的副本改成“仅提示”并在队列条目上加 `deliveredAsSteer` 标记跳过。补一条单测覆盖“被取走后不再单独成轮”。 |
| F13 | **P1** | `src/peer-session.mjs:1317`、`1412`、`src/charter.mjs:232-235` | `omitClosing` 只看“本轮最后一次工具动作是不是 `message_parent`”。豆包在一轮里发过任何一条 `message_parent`（哪怕只是“进度：已完成一半”），随后把结论写在结语里，结语会被整条丢弃。实测 `t1` 第 2 轮：父代理只收到进度条与一句“closing message is omitted”（171 字符），`FINAL-CONCLUSION-OK` 没有送达。当前章程要求“结论走 `message_parent`、结语只写回执”，这条硬规则正是为了绕开该缺陷，模型一偏离规则就丢结论。 | 照宿主自己的语义补上复位：宿主在子代理给父代理发消息时置 `omitClosingText`，之后遇到 `tool/call` 就复位（`@deepseek-ai/dsh-subagent/lib/index.js:1707`、`2012`），插件把标记做成了只写不清。最小修法是在 `onUpdate` 的 `tool_call` 分支里清 `this.active.lastAction`；更稳的做法是给 `message_parent` 加 `final: true`，只有带标记才省略结语。补两条用例：进度消息 + 工具调用 + 结语结论必须送到；结论消息 + 回执结语必须省略。 |
| F14 | P2 | `src/peer-session.mjs:727-741`、`778-781`、`1317` | 结语按“本轮最后一条 assistant 消息”取，插件不解析内容、不校验它是不是结论。实测：`b1` 里过程说明被工具调用切成前几条消息，结语只转 `CONCLUSION-AFTER-TOOLS`；`b2`、`t2`、`t1` 第 1 轮里过程与结论写进同一条消息，过程一起转交。反向风险是结论之后若还有一条独立短消息，最后一条会顶掉结论（代码层面成立，本轮未复现）。 | 需要“只收结论”就改用显式通道：`submit_result` 或 `message_parent({ final: true })`，由插件按标记取，不按位置猜；只靠章程写“最后一条只写结论”时，效果取决于模型纪律。 |
| F2 | P2 | `src/tools.mjs:381-411`、`330-374`；README:104 | 规范值里有 `sessionId`、`effort`、`sessionMode`、`charterVersion`、`closingSource`、`toolCalls`、`planTail`，渲染层一个都不输出。主代理看不到会话 id，无法在崩溃后手工 `resumeSessionId`，也无法确认思考档位是否生效；README 却把这些列为会报的字段。 | 在 `renderStatus` 每行补 `id <sessionId前 8 位>`、`effort`、`mode`、`charter vN`、`closing <source>`；`renderSendOutcome` 在 `finished` 分支末尾附 `session <name> · id <sessionId>`。同步 README。 |
| F3 | P2 | `src/charter.mjs:58-68` vs `mcp/doubao-mcp-shim.mjs:323-348` | 章程承诺的返回结构是 JSON（`{ delivered: true }` 等），shim 实际回纯文本。豆包按章程解析会读空，`timed_out` 也读不到（它只看到一句“No answer arrived…”）。 | 二选一：把章程改写成实际文本形状；或让 shim 用 JSON 文本、MCP 的 `structuredContent` 回 `{delivered:true}` / `{messages,count}` / `{answer,timed_out}`。改 shim 更稳，机器可读的那几个值也就真能被程序读。 |
| F4 | P2 | `src/peer-session.mjs:789-793`；实调 `promptCapabilities {}` | `images` 参数在 schema 与工具描述里宣称可用，当前豆包 2.39.1 没有声明图片能力，任何带 `images` 的调用都会在发轮次前抛“did not advertise image prompt support”。 | 工具描述改成“仅当豆包声明支持时可用”，或第一次失败后在会话快照里记 `imagesUnavailable`，并在 `doubao_status` 里显示，免得反复尝试。 |
| F5 | P3 | `src/charter.mjs:57-68`；实调三个会话的 `lastTool` | 豆包把 MCP 工具暴露为 `mcp__acp_<16 位 hash>__message_parent`，三个会话分别是 `3e3bdff2f562407c`、`7feeb0a0a056da80`、`fed3fbf6132a8fde`，名字随会话变，写死到章程里不可行。裸名调用 3 次里 2 次被判“工具集中不存在”，点名 MCP 服务器后都调用成功。 | 章程改成按后缀匹配：“工具名形如 `mcp__<provider>__message_parent`，按后缀 `message_parent` 匹配，找不到时搜后缀，不要断言工具不存在。”另可选一处小改动：`onUpdate` 从 `tool_call` 标题里解析出 `mcp__…__` 前缀存进会话，在后续 prompt 前附一行“本会话桥接工具前缀为 X”，从第二轮起免去查找。 |
| F6 | P3 | `src/charter.mjs:236-239` + `src/peer-session.mjs:872-875` | 空闲崩溃通知的正文是“……exited unexpectedly while no turn was running: doubao exited (code 3): …It left no closing message.”，“没有收尾消息”对没有轮次在跑的场景没有信息量。 | `announceIdleExit` 用 `summary` 时跳过 `text` 分支的空文本兜底，或在 `createSettlementNotice` 里加 `omitEmptyClosing` 选项。 |
| F7 | P3 | `mcp/doubao-mcp-shim.mjs:278-280` + `src/peer-session.mjs:1390-1400` | 去重键是 `sha1(工具名+参数)`，`seenCallIds` 每轮清空。同一轮里豆包若有意发两条完全相同的 `message_parent`，第二条被当成重试，回 `{duplicate:true}` 且不投递。 | 去重键加入 shim 进程内的单调序号（`${name}:${seq}:${hash}`），重试沿用同序号，真正的新消息自然不同。 |
| F8 | P3 | `src/index.mjs:204-228`、`src/tools.mjs:258`；实调 `audit03: new` | 失败的 `resumeSessionId`（无权限、已有持有者）会先在表里留下 `new` 行，进程没起来，行也不回收，占着会话名。 | `sessionFor` 失败时回滚表项，或 `executeStatus` 把 `new` 且无 client 超过 N 分钟的行标 `stale` 并允许复用名字。 |
| F9 | P3 | `src/tools.mjs:259-266` vs `src/index.mjs:292-303` | 工具的 `close` 分支只 `dispose()` + `forgetStored()` + `sessions.delete()`，没走 `bridge.forgetSessionTokens()` 与 `tokens.delete()`；生命周期里的 `closeSession` 才做这两步。同名会话重开时沿用旧 token，令牌表随关闭次数增长。 | `close` 分支复用 `closeSession`，或补上两步清理。 |
| F10 | P2（设计/安全） | `src/index.mjs:75-78`、`src/peer-session.mjs:1246-1276`、`cordis.patch.yml` | 随包 patch 是 `-y` + `permission: allow`：豆包全程无审批、无沙箱，父代理没有逐次拦截点；改成 `ask` 后，后台 `send` 轮次里审批问不出去，只能按 `approvalFallback`（默认拒绝）答。也就是说“父代理全程可控”与“后台任务不卡住”这两件事当前不能同时成立。 | 在文档里把这条取舍写成显式选择：`allow` 用于可信任务，`ask` 用于需要人在环的任务并接受后台轮次被拒；另外可在章程里要求豆包在执行破坏性命令前先 `ask_parent` 确认。 |
| F11 | P3 | `src/bridge.mjs:13-19`、`42-44` | 命名管道 token 在 shim 的 argv 里，同一用户下任何程序可读；文档已如实写明信任边界落在用户账户。 | 保持现状即可；若要收紧，可把 token 改成一次性握手后立即作废，并给管道加 ACL。 |
| F12 | P3 | `test/unit/peer-session-steering.test.mjs:15-33` | 单测只验证 `check_messages` 取走后 `pendingSteer` 归零，没有验证“被取走的条目不应再单独成轮”；`doubao_status` 的渲染字段也没有用例守着。 | 两条用例：`F1` 行为、`renderStatus` 含 `sessionId`/`effort`。 |

---

## 4. 实调记录（2026-12-05，主代理 → 豆包）

| 时间 | 动作 | 结果 |
|---|---|---|
| 18:33 | `doubao_send` 传不存在的模型 | 报错并列出 20 个可选模型 id |
| 18:33 | 建 `audit01`（cwd、`person-deepseek-v4-1-flash-261017`、`high`） | 首答确认身份、章程存在、cwd 正确 |
| 18:34 | 同会话第二条消息 | 章程不再出现（“没有”） |
| 18:35 | 裸名调用 `message_parent` | 豆包称工具不存在（MISSING） |
| 18:36 | 点名 `dsh-doubao-bridge` 再调用 | 成功；工具结果提前返回正文与 structured；结算“closing message is omitted” |
| 18:37 | `ask_parent` | 我的调用提前返回待答问题；下一句作为答案写入并继续 |
| 18:38 | `mode: send` 长任务 + 轮次中补发 | `queued: true`、`unread mid-turn 1`；豆包经 `check_messages` 读到并改变行为；随后同一文本又跑了一轮（F1） |
| 18:39 | `interrupt: true` | 上一轮被取消（“was stopped before it finished”），新轮次回答被打断进度 |
| 18:41 | 杀 `audit02` 的豆包进程 | `dead` + “exited unexpectedly”；下次调用 `MEMORY-OK`（会话续接） |
| 18:42 | `resumeSessionId` 指到他人会话 | 报错并点名持有者 |
| 18:42 | 带 `images` 调用 | 报“did not advertise image prompt support” |
| 18:43 | `close` 后再发 | `MEMORY-LOST`（按设计开新会话） |
| 18:43 | 豆包主动回话（我在跑命令） | 收到“Doubao (external ACP subagent) sent a message: MID-IDLE-TEST-2”，插到下一步边界 |

补充探针（不经过插件，直接说 ACP）：用 `session/new` 声明一个假 MCP 服务器，豆包 2.39.1 会拉起它、完成 `server/discover`（回 `-32601`）→ `initialize` → `tools/list`，并把工具暴露给模型调用（收到 `tools/call`）。这条证明桥接协议本身与当前豆包版本兼容，§2.2 的“工具不存在”是模型侧的查找问题，不是通道坏了。

---

## 5. 测试与验证

- `node --test test/unit test/contract`：104 条全过（约 1.4 秒）。
- `node test/smoke.mjs`（真实拉起豆包）：协议 31/31 通过，措辞 10/11；唯一 WARN 是“doubao reports context usage — null”，豆包这一版没报上下文用量。smoke 里“轮次中递话”一节验证了 `check_messages` 能读到消息，没有验证之后会不会再单独成轮，F1 因此漏过。
- 未覆盖的部分：`permission: ask` 的真机路径（本 profile 是 `allow`）、图片轮次、`exposeProvider` 的 `list_agents` 表现。

### 判定口径

- 支持：代码路径完整，且本次实调验证过主路径。
- 部分支持：能力存在但缺一环（如会话 id 不可见、工具名对不上），或只在特定配置下成立。
- 不支持：本次未出现；若后续复核发现 F1 在真实任务中造成重复的破坏性操作，应升级为阻断级。

---

## 6. 与上一轮审计的关系

2026-12-02 的上一轮深度审计（86.8/B → 核验后 98.2/A，0 P0/0 P1）关注的是结构、健壮性与宿主集成；本轮按 8 项功能逐条做实现＋实调核对，新发现的 F1（双投递）与 F2（渲染缺字段）是那次审计未覆盖的功能语义问题，代码层面并不冲突：`steerQueue` 与 `queue` 的双写、`renderStatus` 的字段裁剪都是有意为之的设计，只是在“一次补充指令只执行一次”和“状态可被主代理读到”这两点上留下了缺口。
