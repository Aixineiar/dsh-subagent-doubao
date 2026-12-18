# 变更记录：`doubao_models`、状态并发上限与章程 v5

日期：2026-12-06
对象：`dsh-subagent-doubao`（`$REPO_ROOT`）
提交：`3f44ee5 feat: add doubao_models and bump the charter to v5`
范围：只改豆包插件与其文档，没有改 profile 的其它插件或预设。

---

## 1. 本次目标

| 目标 | 结果 |
|---|---|
| 新增只读工具 `doubao_models` | 已注册；列出 ACP 会话报告的模型 id、显示名与推理档位；给 `session` 时只报该会话当前模型 |
| 让主代理看见并发上限 | `doubao_status` 首行输出 `live N/4`；每个会话固定输出 `session mode …` |
| 章程升级 | `CHARTER_VERSION` 从 4 升到 5；交付改大白话，`check_messages` 改为最终回复前一次 |
| 文档补协作约定 | README 补模型 id 规则、通道差异、两级发送、分阶段落盘、git 规则 |

## 2. `doubao_models` 与模型清单的真实来源

新增 `src/models.mjs`，工具定义与执行体在 `src/tools.mjs`。参数只有一个可选的 `session`：

- 不给 `session`：列出全部可用模型，每行 `id — 显示名`，再附一行推理档位。
- 给了 `session`：只报这条会话当前用的模型与显示名，不列整张表。

清单的真实来源是 ACP `session/new` 响应：

1. 首选 `models.availableModels`，每项含 `modelId` 与 `name`；
2. 旧形状回退到 `configOptions` 里 `category` 为 `model` 的选择项；
3. 推理档位来自 `configOptions` 里 `category` 为 `thought_level` 的选项。

`initialize` 响应里没有模型表，插件配置里也只有默认模型，因此清单不能从这两处取。真机探测返回 19 个模型，例如：

```text
person-deepseek-v4-1-flash-261017 — DeepSeek V4.1 Flash
person-qwen4-max — Qwen 4 Max
person-kimi-k3-1-pro-261111 — Kimi K3.1 Pro
```

推理档位为 `low`、`high`、`xhigh`。这些 id 可以原样填进 `doubao_send` 的 `model`。

没有活会话时，工具会起一个临时豆包进程，发一次 `session/new` 读清单，然后立刻关掉。临时会话不进插件会话表，也不占 `maxLiveSessions` 名额。并行名额已经用满时，工具不另起进程，直接报错并让调用方先关一条。读不到清单时返回 `models: []` 与 `error`，不会编造 id。

## 3. 状态与并发上限

`doubao_status` 的返回值增加 `live` 与 `maxLiveSessions`，渲染时第一行固定为：

```text
live 1/4 (idle/running/asking hold a slot; a dead process frees it)
```

- `idle`、`running`、`asking` 占名额；`new` 还没起进程，`dead` 已经释放进程，两者都不计入。
- 按 `session` 过滤时，列出的行只剩目标会话，`live` 仍统计本 DSH 会话的全部活跃进程。
- 每个会话的配置行固定输出 `session mode …`，没有值时写 `(unset)`。

真机验证的计数路径为 `0/4 → 1/4 → 2/4 → 0/4`；过滤到其中一条会话时仍显示 `live 2/4`，且只列一行。

## 4. 章程 v5

`src/charter.mjs` 的 `CHARTER_VERSION` 改为 5，主要变化如下。

### 4.1 交付口径

- 交付一律大白话：说清做了什么、结果是什么、产物在哪个路径。
- `message_parent` 只发文字，不再提供 `structured` 参数路径。
- `submit_result` 只在上游明确要求 JSON 对象时使用。
- 删除了“`submit_result` 与 `message_parent` 的 `structured` 等价”这条表述。

### 4.2 收尾检查

`check_messages` 从“每完成一个阶段性动作调一次”改为“给出最终回复之前调用一次”。章程同时写明排队可行的依据：豆包做完上一个任务、准备回复时会读到上游排队的消息，因此不需要中途反复催问，也不需要周期性轮询。

### 4.3 增量说明

`charterUpdateText()` 增加 v5 delta，已开着的老会话重载后能读到：

- 交付改大白话；
- `message_parent` 只发文字，`submit_result` 只在明确要求 JSON 时用；
- `check_messages` 改为最终回复前一次；
- 长任务分阶段落盘；
- 子代理不提交 git，必须提交时只写 `git commit --only <路径>`。

### 4.4 长任务与 git

章程新增“长任务与 git”一节：长任务每做完一段就把进度、结论和下一步写进工作目录里的文件，被打断后按文件续跑；子代理只改文件，不提交 git，确实需要提交时只写 `git commit --only <路径>`，禁止 `git add -A` 与 `git commit -a`。

## 5. README 与协作约定

`README.md` 补充了以下内容：

- 工具列表加入 `doubao_models`，并说明清单来源、临时探测和返回值。
- `doubao_status` 说明 `live N/4` 与 `session mode`。
- 新增“并发上限”一节：每个 DSH 会话最多 4 个并行豆包进程，`idle`/`running`/`asking` 占名额，`dead` 不占；要开新的先关闭或复用。
- 新增“协作约定”一节，含模型 id 规则与已验证示例、通道差异、两级发送、长任务分阶段落盘、git 规则。
- 章程说明同步改成 v5。

模型 id 规则写成 `person-<厂商>-<型号>-<日期>`，并给出已验证例子：

```text
deepseek-v4.1-flash 被拒，正确值是 person-deepseek-v4-1-flash-261017
```

通道差异写明：给豆包派活时要求它用 `message_parent` 回话，不要写 `send_message`；桥接工具显示为 `mcp__<服务名>__<工具名>`，按后缀认。

两级发送写明：急事或不惜作废当前轮就默认打断；不急用 `interrupt: false` 加 `mode: "send"`，`mode` 不能省；`mode: "await"` 加 `interrupt: false` 不进中途队列。

## 6. 验证

### 6.1 单元与契约测试

全量单元与契约测试共 187 个，全部通过。新增 `test/unit/tools-models.test.mjs`，覆盖：

- `models.availableModels` 优先、`configOptions.model` 回退；
- 分组与平铺选择项都能展开；
- 活会话复用、不另起进程；
- 带 `session` 只报当前模型；
- 无活会话时临时探测并关闭；
- 握手失败与空清单都如实报错；
- 不存在的会话被拒绝，不会创建；
- 渲染文本带出可原样使用的 id。

`test/support/fake-acp.mjs` 增加了 `models` 返回面，`test/unit/plugin-wiring.test.mjs` 与 `test/unit/tools-status-rendering.test.mjs` 增加了新工具、`live N/4`、过滤计数的断言，`test/contract/settlement-shape.test.mjs` 增加了 v5 章程文本的断言。

### 6.2 真机验收

- `doubao_models` 列出 19 个模型。
- 用 `person-deepseek-v4-1-flash-261017` 调 `doubao_send` 建会话成功，豆包回复 `ok`。
- 传非法短名 `deepseek-v4.1-flash` 的报错与改动前一致，仍列出全部 known values。
- `doubao_status` 显示 `live 0/4`、`1/4`、`2/4`，会话模式显示 `bypass_permissions`，章程显示 `charter v5`。
- 过滤单条会话时 `live` 仍为全会话总数。

## 7. 生效方式

DSH 主进程没有重启。用插件管理器对 `include:doubao-peer` 触发 HMR 热重载，返回 `application: "applied"`、`changed: false`；运行中的 GUI 已能调用 `doubao_models`，并看到 `live N/4` 与章程 v5。插件管理器只重载了本插件，没有改 profile 的其它插件或预设。

如果要做主进程冷启动，重启一次 DSH 即可；代码已经在磁盘上。

## 8. 未核实与限制

- 临时探测只关闭临时进程，没有调用 ACP 的 `session/close`（客户端未实现）。豆包侧是否保留这个空会话，尚未核实。
- 本机 `node_modules` 的七个宿主包链接仍指向旧的 `resources\app\dsh`，直接 `npm test` 会解析失败。测试是用 Electron 自带 node 加 asar 加载钩子跑的，187 个用例全部通过。这是环境问题，与插件代码无关。

## 9. 改动文件

```text
README.md
src/acp.mjs
src/charter.mjs
src/index.mjs
src/models.mjs                 新增
src/peer-session.mjs
src/tools.mjs
test/contract/settlement-shape.test.mjs
test/support/fake-acp.mjs
test/unit/plugin-wiring.test.mjs
test/unit/tools-models.test.mjs 新增
test/unit/tools-status-rendering.test.mjs
```

提交：`3f44ee5 feat: add doubao_models and bump the charter to v5`。
