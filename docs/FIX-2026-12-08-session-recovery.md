# 修复记录：会话恢复、停止确认与启动稳定性（2026-12-08）

- 对象：`dsh-subagent-doubao` 0.3.0（`$REPO_ROOT`）
- 运行环境：DSH 0.2.3-alpha.4 + doubao CLI 2.39.1
- 起因：豆包插件问题记录（2026-12-07 版）
- 提交：`8ed2d17`（会话身份与错误分类）、`0f6f925`（启动重试与握手闸门）、`6aa229a`（确认传播与清尾）
- 测试：基线 223 例升到 **263 例全绿**；`npm run lint` 从 2 warnings 降到 **0 errors / 0 warnings**

## 一、事故形态

问题记录里攒了 12 起事故，按现象分四类。A、B、C 三类的错误串都由豆包 CLI 发出，插件源码里没有这些串。真正决定故障后果有多严重的是插件自己的会话身份、错误分类和状态机，它们把豆包侧的一次断连放大成了不可恢复。

| 类 | 次数 | 现象 |
|---|---|---|
| A | 8 | 任务运行到一半，进程以退出码 3 结束，报告 `auth_unavailable: 运行时与共享服务断开连接` |
| B | 2 | 会话被标成 history-only（豆包把这种会话降级成只能看历史、不能再对话），之后任何 `resumeSessionId` 都加载失败 |
| C | 1 | 进程以退出码 4 结束，`Authentication required: Run doubao login` |
| D | 1 | `PI_AI_ERROR`，属 agent2api 通道，与本插件无关 |

A 类最要命的地方是断连时机不受控：W11 派发后只跑了 4 个工具就断，W13 已经写完 RESULTS、正在收尾时断。两次都没留下可用的会话 id，`resumeSessionId` 用不上，只能弃会话重派。

## 二、根因

### 2.1 豆包侧

**A 类：本地执行环境与共享后台服务断开。** W11 的豆包轨迹在进程退出前出现两次 `执行环境 client:1072024:3867398653145836 已离线，本次操作结果未确认`，随后 ACP 进程才以退出码 3 退出。断连先发生在本地执行环境，进程退出是后续结果。`auth_unavailable` 这一族字符串只出现在 `doubao.exe` 里，插件源码没有。

**B 类：停止确认超时。** 豆包路由 `entry-cli-router/main.js` 的 2160 号模块用 `stop_unconfirmed` 和固定文案构造 internal error，停止操作超过 5 秒没有确认就抛出（模块内 `s=5e3`）。插件默认 `interrupt: true`，向运行中会话送裁决时会先发 `session/cancel`，这是两次 B 类事件的共同触发点。会话被打成 history-only 之后，那段历史在豆包侧已经不可加载，换个新进程再 load 也是同一个错误。

**C 类：登录态失效。** 豆包路由把 `login_required` 映射成退出码 4（`"login_required"===e?4:...`），`Authentication required` 由 `authRequired` 生成。

**一个被推翻的判断。** 问题记录把 `doubao_status` 的 `Bridge: listening · connections 0` 读成共享认证桥断开。这个 bridge 是插件与豆包拉起的 MCP 工具进程之间的本机命名管道，`connections` 只数完成 token 握手的工具进程。豆包进程一死，工具进程跟着消失，此时 0 属正常读数，拿它当断连证据会指错方向。

### 2.2 插件侧

七处缺陷直接决定了故障后果的严重程度。

| 编号 | 位置（修复前） | 问题 | 后果 |
|---|---|---|---|
| P-01 | `src/tools/send.mjs`、`src/peer-session.mjs` | `mode: "send"` 的 accepted 结果不带 `sessionId`，进程启动后 id 已经存在，返回时没带出 | 派发后拿不到 id，进程早逝就无法 resume |
| P-02 | `src/peer-session.mjs` | 进程退出时清空 `sessionId`，快照只读 `sessionId`，不读仍保留的 `resumeSessionId` | dead 状态不显示 id，与 README 的说明不符 |
| P-03 | `src/peer-session.mjs` | `reloadOrForget` 把任何 `session/load` 失败都当成「会话不存在」，清 id 并删存储指针 | 登录失效这类临时失败会永久丢指针，重新登录也接不回 |
| P-04 | `src/peer-session.mjs`、`src/settlement.mjs` | `stop_unconfirmed` 被当普通轮次错误：不写 `lastError`，状态回 idle，队列继续推进 | 假 idle，坏会话继续占 `maxLiveSessions` 名额 |
| P-05 | `src/acp.mjs`、`src/peer-session.mjs` | `session/cancel` 发出后不确认结果，`interruptTurn` 只看调用前是否 running 就报 `interrupted: true` | 停止失败也显示「已停下」，调用方误判会话可用 |
| P-07 | `src/peer-session.mjs` | `newSession: true` 与 `resumeSessionId` 同时给时，实际执行 `session/load` | 想开新会话的调用方被带回旧会话 |
| P-09 | `src/peer-session.mjs` | stderr 为空时错误文本以冒号结尾，如 `doubao exited (code 4): ` | 可读性差，且没把退出码 4 翻译成「需要登录」 |

P-06（`close` 会删存储指针）留在文档层面处理：README 不再把「close + resume」写成恢复第一步。

## 三、改动

### 3.1 会话身份可见（`8ed2d17`）

派发、崩溃、超时、close 四条出口都能拿到 `resumeSessionId`。做法是让 id 在退出时先留档再清空。

- `PeerSession` 增加 `lastExit`、`lastSessionId`。`onProcessExit` 先写这两个字段，再清 `sessionId`（`src/peer-session.mjs:722`）。
- 快照增加 `resumeSessionId`、`lastExit`、`loginRequired`、`unusable`（`:287-290`）。
- `submit` 的 accepted 结果带 `sessionId: this.sessionId ?? this.resumeSessionId`（`:902`），`await` 路径同样带（`:936`）。
- `close` 在 `forgetStored()` 之前读 id 并随返回值给出。
- `doubao_status` 的 dead 行显示 `id <resumeSessionId>`，id 只渲染一次。

### 3.2 错误分类（`8ed2d17`）

新增 `src/errors.mjs`，把退出、load、prompt 三条路径的失败归到一套词汇。

| 函数 | 输入 | 输出 |
|---|---|---|
| `classifyExit` | code / signal / stderr | `login-required`、`shared-service-lost`、`stopped`、`crashed` |
| `classifyLoadError` | `session/load` 的拒绝 | `login-required`、`session-missing`、`stop-unconfirmed`、`other` |
| `classifyPromptError` | `session/prompt` 的拒绝 | `stop-unconfirmed`、`session-busy`、`other` |

判定以退出码和 `data.reason` 为主，字符串只做兜底，因为字符串最容易随豆包版本变。`exitErrorText` 生成下一步提示：退出码 4 说「登录已过期，运行 `doubao login` 后用同一 id 重试」，退出码 3 说「本地运行时或共享服务断开，可以重试，id 已保留」。stderr 为空时不再留悬空冒号。

`reloadOrForget` 改成按分类处理：只有 `session-missing` 才清 id 和存储指针；`login-required` 保留指针并抛带 `doubao login` 的错误；`stop-unconfirmed` 标记会话不可用，指引 `newSession`；其他错误一律保留。

### 3.3 停止确认状态机（`8ed2d17`）

`stop_unconfirmed` 不再留下假 idle。

- `failStopUnconfirmed` 先置 `status = 'dead'`，再写 `lastError`、清 steer 队列、`failQueued` 把队列里的轮次以「需要 `newSession`」结束，最后回收子进程。dead 放在最前，后面的记账就不会把它写回活状态。
- 首行加 `if (this.active !== item) return`。旧轮次的迟到拒绝如果在新会话 adopt 之后才到，不得杀死新会话。
- `submit` 对 unusable 会话直接拒绝，要求显式 `newSession: true`（`:858`）。

### 3.4 打断确认（`8ed2d17`）

- `AcpClient.cancelAndWait` 发 `session/cancel` 后等轮次 settle，预算 6 秒（`src/acp.mjs:39`），比豆包的 5 秒停止预算长 1 秒。
- `cancelActive` 返回 `{ confirmed, state }`：预算内以取消或中止结束才算确认；超时或带 `stop_unconfirmed` 结束记未确认。
- `interruptTurn` 返回 `{ interrupted, confirmed, state }`，渲染分三种：已停止、未确认停止、本来没在跑。
- `submit` 在 `interrupt: true` 且未确认时抛错，消息不入队也不发送。
- 没有活动轮次时传 `until: undefined`。原来传已 resolve 的 promise 会被读成立即超时，把健康会话误报成未确认。

### 3.5 启动重试（`0f6f925`）

`ensureStarted` 对启动失败重试，默认 3 次，退避 500ms / 1s / 2s，走注入的 runtime 计时器，测试可用 `timeScale` 压缩。重试条件是 `shared-service-lost` 且**尚未发送 prompt**。握手被拒、模型拒绝、登录失效、会话缺失都立即抛出，不重试。

`pump` 在调用 `client.prompt` 前一行置 `item.promptSent = true`。prompt 已经发出后进程死亡，轮次以「未重放」错误释放，只报错并保留 id，避免重复工具调用。

重试耗尽后的错误写明尝试次数和保留的 id：

```
doubao could not be started after 4 attempts (doubao exited (code 3): ... safe to retry ...);
... retry once it recovers; the conversation id <id> is preserved
```

### 3.6 握手闸门（`0f6f925`）

新增 `createStartGate`（`src/index.mjs:191`），每个插件实例一个，经 `buildState` 下发到三处：`PeerSession.openSession`、`doubao_models` 的 `probeModelCatalog`、`provider.mjs` 的一次性 run。闸门只包 `start()` 与 `newSession()`，prompt 和后续读取留在闸外，所以握手串行、轮次仍并行。

闸门用 tail 链实现，任务抛错时链仍前进，异常路径不会把后续启动卡死。`maxLiveSessions` 默认值保持 4。

### 3.7 文档与恢复 smoke（`0f6f925`）

README 的恢复章节改成三步：先直接发一条消息，插件用保留的 id 自动重载；出现 `login required` 时运行 `doubao login`，不要 close；出现 `stop_unconfirmed` 时用 `newSession: true`，不要反复 resume 坏 id。

新增 `npm run smoke:recovery`（`test/smoke-recovery.mjs`），用假通道跑三条恢复路径并输出 PASS/FAIL 汇总。真实通道要 `DOUBAO_RECOVERY_REAL=1` 才启用，不可用时标 SKIPPED，不计为通过。

### 3.8 清尾（`6aa229a`）

- `doubao_send` 在 interrupted 时传播 `confirmed`，schema 里的字段从死字段变成可达字段。「未确认时不发送」的语义没动。
- `doubao_status` 的 `resume` 从三态扩到四态，新增 `unusable`，判定顺序 `unusable → login required → available / unavailable`。stop_unconfirmed 之后 id 只留档，不再显示 available 误导调用方。
- `mcp-shim-trace` 偶发空读：`appendFileSync` 在系统层是 open → write → close，文件名在 open 阶段就出现，测试看到文件名后立刻读，偶尔落在 write 之前读到 0 字节。修复只改测试的等待条件，要求读到非空完整行。
- 两条基线 lint warning 清掉，`npm run lint` 变成 0 errors / 0 warnings。

## 四、验证

| 项 | 结果 |
|---|---|
| `npm test` | 263 / 263 通过，连续 3 轮一致，0 skipped、0 todo |
| 恢复契约用例 | 17 / 17 通过（`test/unit/peer-session-recovery-contract.test.mjs`） |
| `npm run smoke:recovery` | PASS 3 / FAIL 0 / SKIPPED 1 |
| `npm run lint` | 0 errors / 0 warnings |
| `npm run preflight` | 7 / 7 |
| `mcp-shim-trace` 单文件 | 60 次连跑全过；修复前同条件压测复现率 0.2% |

契约用例在修复前是 15 红 1 绿，修复后全绿。每一条对应一个具体出口：派发带 id、崩溃 await 带 id、dead 行显示 id、close 返回 id、退出码 4 保留 id、退出码 3 保留 id、`Authentication required` 不清指针、`Resource not found` 清 id、`stop_unconfirmed` 置 dead 并清队列、打断成功 confirmed、打断超时未发送、`newSession` 冲突报错。

### 4.1 真机验证

| 项 | 判定 | 依据 |
|---|---|---|
| 正常派发返回 id | PASS | 接受即返回 `d214e638-…` |
| 运行中杀共享服务 | PASS | 退出码 3 分类正确、id 保留、下次发送自动 load 回同一 id |
| 登录失效 | BLOCKED | 登录态由共享服务持有，触发真实退出码 4 需要 logout 并人工扫码，代价大于收益；由假通道与单测佐证 |
| 长任务打断 | PASS | confirmed 分支文案正确，轮次停在工具 103，会话仍可用 |
| `stop_unconfirmed` | BLOCKED | 两次真实尝试都在 6 秒内确认（豆包用 TerminateProcess 杀工具），竞争不自然发生；由假通道与单测佐证 |

### 4.2 启动参数 A/B

对比 `-y` 与 `--permission-mode bypass_permissions`，共 94 次试验。顺序冷启动各 12 次，两臂都是 12/12 成功、0 次退出码 3、中位耗时约 900ms。并发冷竞争两轮合计 `-y` 30/35、`bypass_permissions` 35/35，两臂退出码 3 都是 0；唯一失败是一轮里 5 个 initialize 挂起 60 秒，属并发竞争而非退出码 3，后续 4 轮未复现。

结论：就启动稳定性而言，证据不足以支持切换默认参数。并发挂起应由握手闸门串行化解决，与启动参数无机制关联。

## 五、未做项

1. 不修豆包 CLI 的内部服务。插件只做分类、重试和恢复。
2. 轮次执行过工具之后不自动重放 prompt。重放可能重复副作用。
3. 不改默认权限策略和 `-y` 参数。A/B 实验只观测，结论是不切换。
4. 登录失效不用 `newSession` 兜底。需要用户执行 `doubao login`。
5. `close` 的默认 `forgetStored` 行为未改，只增加返回值。`preserveResume` 可选参数留后续。

## 六、对调用方的影响

| 变化 | 影响 |
|---|---|
| accepted / error / timeout 结果带 id | 派发后即可保存 id，进程早逝也能 resume |
| `doubao_status` 新增 `lastExit`、`loginRequired`、`unusable`，`resume` 四态 | 依赖旧三态字符串的脚本要补 `unusable` 分支 |
| `interrupt` 未确认时抛错、消息不发送 | 原来会「报成功但没发出去」的调用现在直接失败，可按错误信息重试或改用 `newSession` |
| 启动失败最多重试 3 次 | 单次派发最坏多等 3.5 秒；`startupRetries: 0` 可关掉 |
| `newSession: true` 与 `resumeSessionId` 同时给会报错 | 两种意图互斥，原来静默走 load 的行为取消 |
| 握手串行 | 多会话同时启动时排队握手，prompt 阶段仍并行 |

## 七、上游问题

给豆包方的三份最小复现已另行提供（上游问题报告），覆盖共享服务断开、停止确认超时、登录失效三个主题。三份都基于已有轨迹与二进制证据，重跑步骤标注约束，没有伪造日志。

要豆包方回答的三个问题：退出码 3 的可重试语义与会话 id 保留；停止确认失败时能否保留会话可加载；ACP 层能否返回结构化 `login_required`，让调用方不必只靠空 stderr 加退出码去猜。
