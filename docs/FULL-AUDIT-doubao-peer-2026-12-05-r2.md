# 豆包子代理插件全面审查报告

- 日期：2026-12-05
- 项目目录：`$REPO_ROOT`
- 审查对象：`dsh-subagent-doubao` 0.3.0，通过 `link:` 装入 `$DSH_HOME\profiles\desktop`
- 对照的宿主源码：`$DSH_INSTALL\resources\app\dsh\node_modules\@deepseek-ai\` 下的 `dsh-subagent`、`dsh-tool-subagent`、`dsh-tool-subagent-control`、`dsh-tools`、`dsh-user-approval`、`dsh-workspace`、`dsh-workflow-ptc`、`dsh-session-projection`、`dsh-storage-domain`、`dsh-subprocess`
- 同目录的既有文档：`FUNC-AUDIT-doubao-peer-2026-12-05.md` 是上一轮功能审查，`FIX-2026-12-05-*.md` 三份是修复记录，`HANDOFF-2026-12-05.md` 与 `PLAN-completion.md` 是交接与计划

## 1. 结论

插件的八项功能在主路径上都成立。既有文档列出的十四条修复有十二条在代码里兑现，另外两条的兑现程度低于文档的说法。本轮另发现四条阻断级缺陷与四条重要缺陷，其中两条集中在可选的一次性 provider 层：它按宿主的接口形状写，却从未被宿主真正调用过，所以两处形状错误一直没暴露。

| 级别 | 数量 | 编号 |
|---|---|---|
| 阻断（正常路径出错或结论丢失） | 4 | N1–N4 |
| 重要（特定条件下触发） | 4 | N5–N8 |
| 提示层 | 2 | N9–N10 |

## 2. 审查方式与验收结果

本轮读了 `src/` 九个模块、`mcp/` 两个模块、`tools/session-log.mjs` 和 `test/` 全部文件，再对照上面列的宿主包源码逐条核对机制。核对文档时把每条"已修"落到具体行号，再判断它与宿主语义的差距。行为存疑的地方写了临时探针，直接驱动 `PeerSession` 与 `createDoubaoProvider` 取证，探针跑完已删除，`tmp/` 里只剩两份会话日志备份。

| 命令 | 结果 |
|---|---|
| `npm test` | 146 条全过，约 1.4 秒 |
| `node test/smoke.mjs` | 协议 31/31，措辞 10/11，退出码 0 |
| `node tools/session-log.mjs --check` | 扫描 166 份日志，0 处待补标记，0 份不可读，退出码 0 |
| `npm run preflight` | 七个宿主包的链接全部解析成功 |

冒烟测试有两条 WARN。豆包 2.39.1 这一版不报上下文用量，所以"状态里能读到用量"只验到 `null`。临时工作目录在进程退出前删不掉，报 EPERM。

既有文档记的是 169 份日志，本次扫到 166 份，差额的来源未核实。

## 3. 文档修复条目的兑现情况

| 文档条目 | 声称 | 核对结果 |
|---|---|---|
| F13 省结语标记复位 | 已按宿主语义修好 | 部分兑现：复位条件排除了全部桥接工具，见 N1 |
| F13 结语内容去重 | 已修 | 兑现（`src/peer-session.mjs:1520`） |
| F1 轮次内消息双投递 | 已修 | 兑现（`takeSteerMessages` 标记已送达，`pump` 跳过） |
| F2 状态渲染补字段 | 已修 | 兑现（`src/tools.mjs:534` 的两行渲染） |
| F3 桥接工具回 JSON | 已修 | 兑现（`mcp/payload.mjs`） |
| F4 图片不可用原因 | 已修 | 兑现（`src/peer-session.mjs:901`） |
| F5 桥接工具名前缀 | 已修 | 兑现（章程按后缀认，另学一次前缀） |
| F6 空闲崩溃通知 | 已修 | 兑现（`omitEmptyClosing`） |
| F7 去重加时间窗 | 已修 | 未兑现：时间窗对内容哈希无效，见 N6 |
| F8 首启失败回滚表项 | 已修 | 兑现（`src/tools.mjs:352`） |
| F9 `close` 清令牌 | 已修 | 兑现（`dropSession` 加 `forgetStored`） |
| 并行 `ask_parent` 改队列 | 已修 | 兑现（`pendingAsks` 先进先出） |
| `doubao_wait` 与 `doubao_interrupt` | 新增 | 兑现 |
| 会话日志只读 | 已修 | 兑现：源码级契约测试守住，166 份日志 0 处待修 |

另有三处文档与代码不一致：

- `README.md:217` 的配置表把 `interrupt` 写成"ACP 权限请求的答复策略"，那是 `permission` 的说明。schema 里没有 `interrupt` 这个键，真正的键是 `interruptByDefault`（`src/index.mjs:89`），下一行才写对。
- `README.md:281` 写"单元 + 契约，140 条"，实际 146 条。140 是会话日志修复那一轮的数字（`FIX-2026-12-05-session-log.md` §7），后来新增的 6 条默认打断用例没有同步。
- `.gitignore` 新加了 `docs/`，六份审查文档不再进版本库；`git status` 里 `HANDOFF-2026-12-05.md` 与 `PLAN-completion.md` 已被暂存删除。审查依据本身没有进仓库，下一轮复核会缺上下文。

## 4. 本轮发现的缺陷

### N1　`check_messages` 之后的结论丢失（阻断）

`src/peer-session.mjs:774` 在收到工具调用通知时复位"省略结语"标记，条件是这次调用不是桥接工具。宿主的条件只有一条：收到任何 `tool/call` 就复位（`dsh-subagent/src/manager.ts:912`）。插件把四个桥接工具全部排除，于是豆包发完进度再调一次 `check_messages` 之后写下的结论仍然被整条丢掉。

探针实测（进度消息 → `check_messages` → 结语写结论）：

```
closingSource = omitted
notice = Background subagent doubao finished and will do no further work unless you send it more.
It sent you a message just before finishing, so its closing message is omitted.
```

后果是父代理只收到一条进度和一句"结语已省略"，结论一个字都没有。上一轮审查的 F13 就是这个缺陷，`HANDOFF-2026-12-05.md` §1 写它"已按宿主语义修好"。

单测 `test/unit/peer-session-delivery-rule.test.mjs:31` 只覆盖了"进度 + 非桥接工具 + 结论"这一种组合，所以漏过。

修法是去掉 `namesBridgeTool(update) === false` 这个条件，任何 `tool_call` 通知都复位。桥接工具自己的通知先于投递到达，`handleToolCall` 随后会把标记重新置位；`tool_call_update` 分支本来就不复位，所以不会抹掉刚写的标记。

### N2　`interrupted` 字段在工具层被丢弃（阻断）

`src/peer-session.mjs:1084` 在打断后返回 `interrupted: true`，`src/tools.mjs:358` 的 `compact(...)` 白名单里没有这个字段，工具值里它被丢掉。探针实测：

```
tool value = {"session":"default","kind":"accepted","queued":false}
has interrupted = false
```

后果是 `src/tools.mjs:510` 那句「Doubao dropped the turn it was running and took this message…that turn's remaining work is gone」永远不会出现。默认打断会丢弃豆包正在做的那一轮，模型收不到任何提示。`README.md:96` 写"返回 `interrupted: true`，正文写…"，与代码不符。

修法是给 `compact` 的入参补 `interrupted: outcome.interrupted`。

### N3　provider 输出形状与宿主契约不符（阻断）

宿主的契约是 `output: readonly ContentBlock[]`（`dsh-subagent/src/types.ts:267`），结算消息对它做 `terminal.output.flatMap(block => block.type === 'text' …)`（`dsh-subagent/lib/index.js:459`）。`src/provider.mjs:165` 返回 `output: collector.text()`，这是一个字符串。探针实测：

```
result.output = string "ok"
flatMap on it = TypeError: result.output.flatMap is not a function
```

后果是 `exposeProvider: true` 时，任何经原生子代理路径收豆包结果的调用都会在这一行抛错。单测与冒烟都直接调 `provider.start()`，没有走宿主接缝，所以没暴露。

修法是返回 `[{ type: 'text', text: collector.text() }]`，文本为空时返回 `[]`。

### N4　provider 提示词拼接把内容块转成字符串（阻断）

宿主给 provider 的 `prompt` 永远是 `ContentBlock[]`（`dsh-tool-subagent/src/index.ts:319`、`dsh-workflow-ptc/src/host.ts:209`）。`src/provider.mjs:162` 写 `withCharter(..., request.prompt ?? '')`，数组被隐式转成字符串。探针实测的提示词尾部：

```
_本次委派的章程版本：4_

---

[object Object]
```

后果是章程后面的任务正文变成 `[object Object]`，豆包拿不到任务。单元测试传的是字符串，所以通过。

修法是先按内容块取文本（拼起 `block.type === 'text'` 的那些），再交给 `withCharter`。

### N5　`permission: ask` 的审批通道（重要）

审批服务要求 `req.agent.session` 处在开启的轮次里，否则直接抛错（`dsh-user-approval/src/index.ts:244`）。插件把父代理传过去（`src/peer-session.mjs:452`），而父代理的轮次只在它自己跑工具时开着。豆包卡在 `ask_parent` 上、或由后台 `mode: "send"` 起的轮次，正是父代理空闲的场景。

后果是 `ask` 档在真实宿主里总是落到 `approvalFallback`。冒烟第 9 节测的是"插件没接审批服务"这条假路径（`test/smoke.mjs:300`），记下的原因是 `no approval service is wired into this plugin`；`test/unit/peer-session-approval.test.mjs` 用的是假 requester。随包 patch 发的是 `permission: allow`，所以 `ask` 档的真机路径从未跑通过。

修法是让 `ask` 档把审批送到父代理能回答的通道上，最直接的做法是把请求转成一条 `steer` 消息交给父代理，由它在下一轮回答，这条要改协议形状。如果不打算改，就保持随包 patch 里的 `allow`，并把 README 的权限一节写成"当前配置下父代理没有逐次拦截点"。

### N6　桥接调用去重键（重要）

`mcp/doubao-mcp-shim.mjs:280` 的调用 id 是 `sha1(工具名 + 参数)`，与调用次数无关。`src/peer-session.mjs:1600` 用 30 秒时间窗判断重发。同一轮里豆包有意发两条逐字相同的 `message_parent`，第二条的 id 与第一条相同，落在窗内，被判成重发并返回 `{delivered:true, duplicate:true}`，内容不投递。

后果是 `FIX-2026-12-05-alignment.md` §2 的 F7 写"去重加时间窗"解决了"同一轮两条一样的消息被并成一条"，实际只是把误判窗口从整轮缩到 30 秒。

修法是给调用 id 加 shim 进程内的单调序号，重试沿用同序号。shim 重发同一帧时序号不变，真正的新消息序号递增。

### N7　四个工具的并发声明（重要）

宿主的调度器把没有 `isConcurrencySafe` 的工具按 `exclusive` 排（`dsh-tools/src/pipeline.ts:108`）。原生 `subagent`（`dsh-tool-subagent/src/index.ts:273`）与 `list_agents`（`dsh-tool-subagent-control/src/list-agents.ts:58`）都声明了 `isConcurrencySafe: () => true`。插件的四个工具在 `src/` 里没有任何一处声明。

后果是 `doubao_status`、`doubao_wait`、`doubao_interrupt` 这三个只读或幂等的调用本可以与别的调用并行，现在父代理想"发消息给豆包，同时查状态"会被串成两次往返。

修法是给这三个工具加上 `isConcurrencySafe: () => true`。`doubao_send` 保持缺省。

### N8　归档准入的 activity 缺口（重要）

宿主每个 provider 都回答 `workspace/session-activity`（waterfall），会话还有活儿在跑时归档会被拒绝（`dsh-subagent/src/archive-admission.ts:33`、`dsh-agent/src/archive-admission.ts:27`）。插件只挂了 `workspace/session-stop`（`src/index.mjs:328`），没有 activity 那一半。

后果是豆包正在跑一轮时归档会话，宿主问不到活动，直接归档；豆包进程继续跑，之后它发来的消息落到已归档的会话上。

修法是在 `src/index.mjs` 里补一个 `workspace/session-activity` 监听，报告这个 DSH 会话名下状态为 `running` 或 `asking` 的豆包会话。活动种类的键由各 provider 自行合并进宿主留空的 `SessionActivityKindMap`，插件要声明自己的键。

### N9　章程对豆包自带 `send_message` 的提醒（提示）

上一轮审查 §2.8 记过这条：实调中豆包的第一反应是"我能看到一个 `send_message`，需要 agent id"。章程里只有一句标题写着"DSH 通过 MCP 提供，不是豆包自带的"（`src/charter.mjs:77`），没有点名。

修法是工具一节补一句：工具集里若有豆包自带的 `send_message`，不要用它，向上游说话只能用这四个桥接工具。

### N10　`check_messages` 的频次上限（提示）

章程要求"每完成一个阶段性动作调一次"，又说"不要连着重复调用"（`src/charter.mjs:91`）。两条都靠模型自律。冒烟里豆包在一轮里调了 4 次，每次都是一次 MCP 往返加一次命名管道往返。

修法是章程写明一个具体上限，并说明长任务按阶段检查，不按工具调用检查。

## 5. 与原生子代理的机制对比

| 机制 | 原生做法 | 插件现状 | 建议 |
|---|---|---|---|
| 省结语标记复位 | 任一 `tool/call` 复位（`dsh-subagent/src/manager.ts:912`） | 排除全部桥接工具（`src/peer-session.mjs:774`） | 改成任一 `tool/call`（N1） |
| 结果投递说明 | `withResultDeliveryGuidance` 追加在任务后（`dsh-subagent/src/continuation-messages.ts:83`） | 章程在任务前，是整份身份说明 | 位置无碍；可把"最终答复自动送达"三句摘成任务后的追加块 |
| 权限范围声明 | 每个子代理注入 `SUBAGENT_DELEGATION_CONTEXT`（`dsh-subagent/src/child-agent.ts:171`） | 章程只有一行权限描述 | 借鉴：被拒的操作不要重试，在答复里说明限制 |
| 结构化输出 | 宿主强制工具调用、schema 校验、捕获后关闭输入（`dsh-subagent/src/structured.ts`） | `submit_result` 只校验"是 JSON 对象" | 加 JSON Schema 子集校验 |
| 深度限制 | `maxDepth` 写进会话 meta，持久可恢复（`dsh-subagent/src/child-agent.ts:153`） | 只有 `maxLiveSessions` | 豆包自己不能委派，不适用 |
| 等待 | `wait_agent` 等调用者自己的收件箱，同一 tool call 内已报告过的输入不再结束等待（`dsh-tool-subagent-control/src/wait-agent.ts:50`） | `doubao_wait` 每次事件都唤醒 | 借鉴"已报告过的不重复唤醒" |
| 列表 | `list_agents` 只报 `running` 与 `inactive`，不暴露是否已加载（`dsh-tool-subagent-control/src/list-agents.ts:22`） | `doubao_status` 五态加整行配置 | 状态已足够；配置行可只在需要时展开 |
| 打断 | `interrupt_agent` 发出即返回（`dsh-tool-subagent-control/src/index.ts:119`） | `doubao_interrupt` 等到轮次落地，最多 15 秒 | 借鉴"发出即返回" |
| 消息来源 | `senderSessionId` 是子代理真实会话 id（`dsh-subagent/src/continuation-messages.ts:53`） | 插件生成的随机 uuid（`src/peer-session.mjs:280`） | 改成豆包会话 id，让转写可归因 |
| 归档准入 | 每个 provider 回答 activity 与 stop | 只挂 stop | 补 activity（N8） |
| 工具并发 | 只读工具声明 `isConcurrencySafe` | 全部缺省 exclusive | 补声明（N7） |

这张表里前十一行有三条已经对应到本轮的缺陷（N1、N7、N8），其余八条是提示层与设计层的改进。

## 6. 建议的修复顺序

1. N1、N2、N3、N4。前两条各一处改动；provider 两条要把 `output` 包成内容块数组、`prompt` 按内容块取文本。
2. N5、N6、N8。
3. N7、N9、N10，以及 README 的三处不一致。

改动只落在 `src/`、`mcp/` 和 `README.md`，改完要重启 DSH 才生效，因为主机进程按模块 URL 缓存已加载的插件。

## 7. 本轮未验证的部分

- 宿主路径：测试在 DSH 之外跑，进程与定时器来自 `test/runtime.mjs` 的 node 适配器。`ctx.subprocess` 与 `ctx.timer` 那条路只有真的在 DSH 里调一次才算验过，本轮没有做。
- `exposeProvider: true` 在真实宿主里的表现，包括 `list_agents` 是否显示、`send_message` 是否报 `NOT_CONTINUABLE`。N3 与 N4 是按宿主源码与探针判定的，在宿主里跑一次可以确认。
- `permission: ask` 的真机路径，本 profile 是 `allow`。
- 图片轮次：豆包 2.39.1 不声明图片输入，带 `images` 的调用在发轮次之前就报错。
- 归档准入补上之后的实际行为。
