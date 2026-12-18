# 行为变更：发送消息默认打断

日期：2026-12-05
对象：`dsh-subagent-doubao`（`$REPO_ROOT`）
起因：ACP 没有轮次内输入通道，主代理要"立刻说话"只有打断一条路；而插件原来默认排队，等于把"现在发"实现成了"等这一轮跑完再说"。

---

## 1. 改了什么

`interrupt` 的默认值从 `false` 翻成 `true`。

| 情形 | 改前 | 改后 |
|---|---|---|
| 豆包在跑一轮，主代理发消息（不传 `interrupt`） | 排队，等这一轮结束 | **打断**：`session/cancel` → 旧轮剩余工作丢弃 → 新消息当新一轮 |
| 传 `interrupt: false` | 与默认相同 | 排队；`mode: "send"` 时同时进 `check_messages` 队列 |
| 传 `interrupt: true` | 打断 | 打断（不变） |
| 豆包卡在 `ask_parent`，主代理发消息（不传 `interrupt`） | 当成回答 | 当成回答（不变） |
| 豆包卡在 `ask_parent`，显式 `interrupt: true` | 打断，问题作废 | 打断，问题作废（不变） |
| 什么也没在跑 | 无动作 | 无动作 |

两处判断都收在 `submit` 开头（`src/peer-session.mjs:1030-1037`）：

```js
const interrupt = request.interrupt ?? (this.pendingAsks.length > 0 ? false : this.config.interruptByDefault !== false)
const wasRunning = this.status === 'running' || this.status === 'asking'
const interrupted = interrupt === true && wasRunning
if (interrupted) await this.cancelActive()
```

提问优先于打断这条不能反：若默认打断也作用在 `asking` 上，回答 `ask_parent` 的每条消息都会先把提问它的那一轮取消，问答往返整体失效。

`interrupted` 会随返回值上报（`kind: "accepted"` 与 `await` 两种路径都带），渲染成「Doubao dropped the turn it was running and took this message … that turn's remaining work is gone.」。

新增配置 `interruptByDefault`（默认 `true`），给需要恢复旧行为的环境一个开关；调用里的 `interrupt` 永远覆盖它。

## 2. 为什么不给"中途插入"另造通道

ACP 的 `session/prompt` 是请求-响应，一轮在跑时同一会话只接受 `session/cancel`。宿主没有、豆包也没有提供中途注入。现有两条替代通道都已用上：

- 拉：排队 + 豆包自己调 `check_messages`（`interrupt: false` 时生效，`steerOnBusy: true` 才复制）；
- 推：`session/cancel` 之后另起一轮（本次改成默认）。

## 3. 提示词同步（四处）

| 位置 | 改动 |
|---|---|
| `src/index.mjs` 系统片段 | 原文「A message … cannot interrupt … so pass `interrupt`」改成「default it interrupts … pass `interrupt: false` to queue … messages already queued still run before yours」 |
| `doubao_send` 描述 | 删除「cannot interrupt the turn」，改为默认打断、排队需显式退出 |
| `interrupt` 参数说明 | 写明默认 `true`、代价是那一轮剩余工作、排队不插队、提问例外 |
| 豆包章程（第 3 版 → 第 4 版） | 新增两条：上游无法中途插话，要转向只能打断且这一轮剩余工作丢弃；`check_messages` 因此不是可选动作。工具条目补一句「这是它中途改方向的唯一通道」 |
| `charterUpdateText` | 同步成第 4 版的增量说明 |

## 4. 验证

`npm test` 146 条全过，新增 `test/unit/peer-session-interrupt-default.test.mjs` 六条：

| 用例 | 守住什么 |
|---|---|
| 默认打断并回报 `interrupted: true` | 新默认生效，取消确实发出 |
| `mode: "send"` 同样报 `interrupted` | 后台轮次也照此办理 |
| `interrupt: false` 排队且不取消 | 显式退出可用 |
| 回答提问不取消 | 问答往返不被新默认击穿 |
| `interruptByDefault: false` | 配置能整体退回排队优先 |
| 显式 `interrupt: true` 优先于提问例外 | 放弃那一轮仍然做得到 |

既有的轮次内递话、去重、结算用例都改成显式 `interrupt: false`（原本测的就是排队路径），行为断言一条没松。

## 5. 对调用方的影响

任何依赖"发消息只排队、不动这一轮"的脚本或提示，要改成 `interrupt: false`。插件自己的章程与工具描述已经改口，模型看不到旧说法。
