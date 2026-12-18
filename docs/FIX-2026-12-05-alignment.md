# 对齐修复记录：豆包子代理插件

日期：2026-12-05
对象：`dsh-subagent-doubao` 0.3.0（`$REPO_ROOT`）
依据：`FUNC-AUDIT-doubao-peer-2026-12-05.md`（F1–F14）、`HANDOFF-2026-12-05.md` §8
原则：凡是原生宿主已有的做法，一律照抄（`@deepseek-ai/dsh-subagent` 0.2.2-rc.5）；只在 ACP 的传输限制下另行处理，并在代码里写明为什么。

---

## 1. 一句话结果

F13（进度消息吞结论）与 F1（轮次内消息跑两遍）已修，章程从「两步 + 回执」改成与宿主 `withResultDeliveryGuidance` 同向的「最终答复自动送达」；另补 `doubao_wait` / `doubao_interrupt` 对齐 `wait_agent` / `interrupt_agent`，状态渲染补全 F2，`ask_parent` 由单槽改成队列（并行提问不再互相顶掉）。单测 132 条全过。

## 2. 逐条对照

| 编号 | 原问题 | 改法 | 位置 | 对照原生 |
|---|---|---|---|---|
| F13 | 本轮调用过任何 `message_parent` 就整条丢弃结语，`lastAction` 只写不清 | 换成宿主同名的 `omitClosingText`：发消息时置位，**之后任一非桥接工具调用复位**，结语不再被进度消息吞掉 | `src/peer-session.mjs:774`（复位）、`:1619`（置位）、`:1507`（判定） | `index.js:1707` 置位、`index.js:2012` 遇 `tool/call` 复位 |
| F14 | 结语按位置取，不校验是不是结论；回执与结论可能各送一份 | 保留「最后一条消息」的选法（宿主 `assistant-output.js:1-56` 同款），加一道按文字的判断：结语与刚发出的消息逐字相同（忽略空白）算重复，`closingSource` 写 `duplicate`，只送一次 | `:1511`、`sameWords()` | 宿主只有位置规则；此处差异是因为 ACP 的工具调用与完成通知顺序不保证 |
| F1 | `mode: "send"` 在轮次中把同一段文本既进递话队列又留在轮次队列，`check_messages` 读过之后又当新任务跑一遍 | 一条消息一个 id：`check_messages` 取走时把队列里同 id 的条目标为已送达，`pump` 跳过；某轮排到它自己时，它那份递话副本同时撤掉，`check_messages` 不会把正在执行的指令还给它 | `:1144`（标记）、`:1285`（跳过）、`:1131`（撤副本） | 无对应物（原生是同一收件箱，不存在两份） |
| F2 | 状态渲染漏 `sessionId`/`effort`/`sessionMode`/`charterVersion`/`closingSource`/`toolCalls`/`planTail`；`doubao_send` 的错误不报 id | 每条会话两行：第一行动态（含完整会话 id，崩溃后要用它 resume），第二行配置与问题（含 `effort`、`mode`、`charter vN`、`closing`、桥接前缀、图片不可用原因），有计划时再附一行；`timeout` 与 `error` 两种结局在正文后附会话 id | `src/tools.mjs:526`（状态）、`:472`（id 行） | `list_agents` 的字段面 |
| F3 | 章程承诺 JSON 返回，shim 回纯文本，`timed_out` 读不到 | shim 统一回 JSON 文本，形状与章程一字不差；不为 MCP `structuredContent`（这四个工具没声明 `outputSchema`） | `mcp/payload.mjs`、`mcp/doubao-mcp-shim.mjs:toContent` | 无对应物 |
| F4 | `images` 在豆包 2.39.1 必失败，且每次都要重新踩一遍 | 拒绝时把原因记进 `imagesUnavailable`，`doubao_status` 直接报；工具描述改口为「只在这版豆包声明图片输入时可用」 | `src/peer-session.mjs:901`、`src/tools.mjs` 参数表 | 无对应物 |
| F5 | 章程写死短名 `message_parent`，实际是 `mcp__<服务名>__message_parent`，服务名每会话不同 | 章程改成按后缀认；另从第一次工具调用标题里学出前缀，下一轮提示前单独附一行，只发一次 | `src/charter.mjs` 工具一节、`src/peer-session.mjs:853`、`:1270` | 无对应物 |
| F6 | 空闲崩溃通知末尾挂「It left no closing message.」，对没有轮次的场景没信息量 | `createSettlementNotice` 新增 `omitEmptyClosing`，空闲退出走这一支 | `src/charter.mjs:263`、`src/peer-session.mjs:announceIdleExit` | 无对应物 |
| F7 | 去重键是参数哈希，同一轮里两条一模一样的消息被并成一条 | 去重加时间窗（`bridgeDedupeSeconds`，默认 30 秒）：重发是几秒内的事，重复指令通常隔着实际工作 | `src/peer-session.mjs:handleToolCall` 开头、`src/index.mjs:93` | 无对应物 |
| F8 | 失败的首次启动留下 `new` 行占名 | `executeSend` 捕获到「会话仍是 `new`」的失败时回滚表项与 token | `src/tools.mjs:350`、`src/index.mjs:297` | 无对应物 |
| F9 | `close` 绕开插件自己的关闭路径，令牌表不清 | `close` 改走 `closeSession`；它现在由 `dropSession`（删行 + 清桥接 token）加 `forgetStored` 组成 | `src/tools.mjs:305`、`src/index.mjs:311` | 无对应物 |
| 新增 | 单槽 `pendingAsk`：并行两次 `ask_parent` 时后一条顶掉前一条，前一个调用要等满超时 | 改成 FIFO 队列，一条消息答最早那一问；取消轮次或进程退出时一次性放掉所有待答 | `src/peer-session.mjs` `pendingAsks`、`forgetAsk()` | 无对应物 |
| 新增 | 缺 `wait_agent` / `interrupt_agent` 的对应物 | `doubao_wait`（等下一次可读事件，不消费任何消息）、`doubao_interrupt`（只停当前轮，队列保留） | `src/tools.mjs:406`、`:435`、`:676`、`:700` | `dsh-tool-subagent-control/src/wait-agent.ts`、`ctx.subagents.interrupt()` |

## 3. 章程重写（第 2 版 → 第 3 版）

原来那句「先 `message_parent` 发结论，再写一句回执」是绕缺陷的补丁：它把结语判成了回执，所以必须让结论走工具。缺陷修好后按宿主的交代重写（`index.js:419-423`）：

- 最终答复自动转交，结果与证据写进这条答复；
- 最后一步若是 `message_parent`，结算通知会省略最终答复，这时结果写在那条消息里；
- 收尾二选一，别把结论写两遍；
- 工具按 `mcp__<服务名>__<工具名>` 的后缀认，返回是 JSON 文本（`{"delivered":true}`、`{"answer":"…","timed_out":false}`、`{"messages":[…],"count":1}`、`{"accepted":true,"deferred":false}`）。

`CHARTER_VERSION` 2 → 3，`charterUpdateText` 同步成增量说明，已在旧会话上生效一次。

## 4. 验证

```powershell
cd $REPO_ROOT
node --test test/unit test/contract   # 132 条全过
node test/smoke.mjs                   # 真机：协议 31/31，措辞 10/11（唯一未中项是豆包这一版不报上下文用量）
```

真机冒烟的历史：改完首轮跑到 `answer resumes the turn` 失败（`ask_parent` 的回答没回到豆包，它把同一个问题又问了一遍）。`ask_parent` 当时仍是单槽，并行提问会互相顶掉；改成队列后同一节重跑通过（`你给的数字是 88。`）。同一节在 `structuredContent` 打开与关闭两种返回形状下都单独验过一次，结论是返回形状不是原因，单槽才是。

新增用例覆盖的行为：

| 用例 | 守住什么 |
|---|---|
| `peer-session-delivery-rule.test.mjs` | 进度消息 + 后续工具调用 + 结语结论必须送达；消息是最后一步时省略；逐字重复只送一份；`check_messages` 取走的消息不再成轮；一轮不吃回自己的指令；前缀只附一次 |
| `peer-session-wait-interrupt.test.mjs` | 等待被消息/结算唤醒、超时不动会话、打断只停当前轮、空闲打断是 no-op、工具层两种结局的措辞 |
| `peer-session-parallel-asks.test.mjs` | 并行两问按顺序各得一条回答；取消轮次放掉全部待答 |
| `tools-status-rendering.test.mjs` | 状态行含 id/effort/mode/章程版本/结语来源/桥接前缀/图片原因/计划尾部；失败正文带 id |
| `mcp-payload.test.mjs` | 四个桥接工具的返回形状，与章程一字不差 |
| `tools-send-lifecycle.test.mjs` | `close` 走关闭路径且不建会话；首启失败回滚；已开会话失败不回滚 |

## 5. 保留未改的部分

- `list_agents` 里仍看不到常驻豆包：它不在 DSH 的子代理树里，注册进 catalog 需要宿主没有开放的接口。感知面用 `doubao_status` + `doubao_wait` 补。
- `-y` + `permission: allow` 的默认姿态（F10）未改：这是「后台轮次不卡审批」的取舍，已写在 README 的权限一节。
- 命名管道 token 在 argv 里（F11）：信任边界落在用户账户，文档已如实写明。
- 结语仍按位置取（最后一条消息），插件不做语义判断；要与位置无关地只收结论，得让豆包显式用 `submit_result` 或把结论单独写成一条消息。
