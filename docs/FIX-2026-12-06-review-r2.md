# 修复记录：第二轮全面审查（2026-12-06）

- 依据：第二轮全面审查任务单（33 条 TK）及对应的审查报告、复核记录
- 审计基线：`3f44ee5`（本轮所有改动都在此基线上，未提交）
- 范围：仅本插件仓库（`src/`、`mcp/`、`tools/`、`test/`、`README.md`、`package.json`、`.gitignore`、`cordis.patch.yml`、`docs/`）
- 结论：**26 条缺陷类 TK 全部修复并落地回归测试**；TK-32（残余覆盖）就地补齐；TK-27~31（需产品决策的新功能）与 TK-33（真机 ACP 全链路）未动，理由见 §6。
  测试从基线 187 例（审查轮口径）/ 194 例（本机实跑口径）升到 **228 例全绿**。

## 1. 验证快照（修复后实测）

| 项 | 修复前 | 修复后 | 命令 |
|----|--------|--------|------|
| 测试 | 187 pass / 0 fail（审查轮）；本机 194 pass | **230 pass / 0 fail / 0 cancelled**（含 §6 热修新增 2 例） | `node --test` |
| 静态分析 | 未执行（无配置） | **2 warnings / 0 errors**，退出码 0 | `npm run lint` |
| 依赖审计 | 未执行（无 lockfile） | **found 0 vulnerabilities** | `npm run audit` |
| 宿主依赖解析 | 本机 junction 失效 | 7 项全部 OK | `npm run preflight` |
| `src/peer-session.mjs` | 1886 总行 / 1257 非空行 | **1194 总行 / 1121 非空行** | `(Get-Content src\peer-session.mjs).Count` |
| `src/index.mjs` 的 `apply()` | 344 行 | **11 行**（+5 个注册函数，单个 ≤150 行） | 行 600–610 |
| `src/tools.mjs` | 972 行 | **16 行 barrel** + `src/tools/*` 六个模块 | — |
| 孤儿导出（仅本文件引用） | 11 | **0**（79 个 `.mjs` 全扫） | 一次性统计脚本 |
| 产品文件 / 非空行 | 16 / 4300 | 30 / 6744（拆分带来的模块与注释增加） | — |

两条 lint warning 保留未改，属故意写法：`src/index.mjs:372` 与 `src/bridge.mjs:283` 的 `[...map.keys()]` 是在遍历中删除键的快照，去掉展开会在迭代期间改变集合语义；oxlint 的 `no-useless-spread` 在此不适用。

## 2. 逐条改动

### 批次 2 — 优化（TK-1~7、TK-16）

| TK | 发现 | 改动 | 证据 |
|----|------|------|------|
| TK-1 | D9-#3 启动失败不释放 resume 占有 | `openSession()` 失败 catch 内补 `releaseResume(this)`，与 close/crash/dispose 同一释放点 | `releaseResume(` 命中 4 处（原 3） |
| TK-2 | 缺复现测试 | `peer-session-lifecycle.test.mjs` 新增「a failed start that claimed a remembered conversation releases that claim」 | 在 `3f44ee5` 副本上跑：**红**（`already loaded by session "default"`），修复后 **绿** |
| TK-3 | D7-#9 崩溃后轮中队列残留 | `onProcessExit()` 清 `steerQueue`/`steerSeen`，丢弃条数累加进 `steerDropped` | `this.steerQueue = []` 在 :572（退出）与 :1174（dispose）各一次 |
| TK-4 | 缺复现测试 | `peer-session-crash-reporting.test.mjs` 新增「steer messages queued before a crash are dropped, not replayed after exit」 | 基线副本跑：**红**（`count` 为 2），修复后 **绿** |
| TK-5 | D3-#8 `message_parent.structured` 双路径 | 方案 a（收窄）：shim 的 `message_parent` inputSchema 删掉 `structured`、`required` 只留 `text`；服务端对仍传 `structured` 的调用抛 `message_parent does not accept \`structured\`; use submit_result for machine-readable results`。`submit_result({structured})` 保持不变——它是章程 :98 与 README:194 声明的唯一结构化通道 | shim 里 `Optional machine-readable result` 0 命中；`requireStructured` 仅 `bridge-tools.mjs` 的 `submit_result` 分支使用 |
| TK-6 | D1-#2 11 个冗余导出 | 去掉 `src/projection.mjs`(2)、`test/support/*`(5)、`tools/session-log.mjs`(4) 的孤儿导出 | 重扫 79 文件：孤儿导出 **11 → 0** |
| TK-7 | D4b-#1 无 lint/format 配置 | 新增 `.oxlintrc.json`、`.editorconfig`；`devDependencies.oxlint ^1.96.0`；脚本 `lint` / `lint:fix` / `audit`；补 `package-lock.json`（不入 `files`） | `npm run lint` = 2 warnings/0 errors/退出 0；`npm run audit` = 0 vulnerabilities |
| TK-16 | D4a-#1/#2、D4d-#1 模块粒度 | ① `peer-session.mjs` 抽出 `bridge-tools.mjs`、`settlement.mjs`、`turn-queue.mjs`、`session-config.mjs`、`session-updates.mjs`、`permission.mjs`、`deferred.mjs`、`transcript.mjs`（纯函数 + peer 句柄，协议层未动）；② `apply()` 拆成 `buildState` / `registerLifecycle` / `registerTools` / `registerOptionalProvider` / `registerGuidance`；③ `tools.mjs` 按工具拆到 `src/tools/{shared,send,status,wait,interrupt,models}.mjs`，barrel 统一出口 | 行数见 §1；228 例全绿且无对外 import 路径变化 |

### 批次 3 — 风格、卫生与项目组织（TK-8~15、TK-17、TK-18）

| TK | 改动 | 证据 |
|----|------|------|
| TK-8 | `bridge.mjs` 导出 `MAX_PENDING_FRAME_BYTES`(1 MiB)，shim 的 stdin 累积缓冲复用同一上限，超限记日志 + `process.exit(1)` | 用例「an oversized unterminated stdin line terminates the shim instead of accumulating」（写 4 MiB 无换行 → exit 1） |
| TK-9 | `models.mjs` 的 `probeModelCatalog` 与 `acp.mjs` 的 `AcpClient` 贯通 `signal`：abort 走与 `dispose` 相同的收尾阶梯，`guard()` 与 signal 竞态 | 用例「an aborted temporary probe reaps its child instead of waiting out the guards」 |
| TK-10 | `bridge.mjs` 认证后收到非 `call` 帧时记 failure（含 `frame.t`）并回 `error` 帧 | 用例「an unexpected frame after authentication is recorded as a failure and answered with an error frame」 |
| TK-11 | `check_messages` 描述改为「最终回复前调用一次」 | `after each finished step` 命中 **0** |
| TK-12 | 9 处 `bridge-auth.test.mjs` 头注 + 7 处 peer 测试头注改为行为说明；shim 顶部工具计数改「four」 | `test/**/*.mjs` 中 `D\d+-#\d+` / `TK-\d+` 命中 **0** |
| TK-13 | 抽 `createTranscriptCollector()`（`src/transcript.mjs`），provider 的 `OutputCollector` 与 peer 侧 `noteChunk/closeMessage/closingText` 共用 | `createTranscriptCollector` 命中：定义 1 + 使用 2 |
| TK-14 | 镜像补齐宿主三处字段级偏差：diagnostic 4096 字节截断（按字节切，剔除半截 UTF-8）、非 Windows 分支 `accessSync(X_OK)`、错误带 `INVALID_CWD` code 与文案；并把过强的「same two rules」宣称改成如实的差异说明（残留差异：宿主抛 `SubagentError` 类型） | 用例「the mirror trims a long failure diagnostic to the 4096 byte cap」「a directory without a traverse bit is rejected on POSIX」 |
| TK-15 | README 四处：分发包清单补 `tools`；落盘位置改为与后端无关（domain `doubao_peer` / 表 `conversations`）；结构段补 `src/version.mjs`；bundle patch 片段注明 `exposeProvider: true` | `package.json.files` 与 README 逐项相等；`cordis.patch.yml:22` 与 README 片段一致 |
| TK-17 | `.gitignore` 取消忽略 `docs/`，`git add -N docs`（未提交） | `git ls-files docs` = 8 个文件；`git check-ignore docs/...` 不再命中 |
| TK-18 | `.gitignore` 增 `out/`；删 `tmp/*.bak` 两个 | `git check-ignore -v out/stats.txt` → `.gitignore:3`；全仓 `.bak` 剩 0 |

### 批次 5a — 测试补齐（TK-19~26）

| TK | 新增/改动 | 证据 |
|----|-----------|------|
| TK-19 | `native.mjs` 的模块解析做成可注入接缝（`subagentNative({ resolve })` + `resetNativeCache()`）；新建 `test/unit/native-mirror.test.mjs` 13 例：host/mirror/pending 三态、cwd 两条规则、结算拒绝/取消、句柄幂等、诊断截断 | 13/13 绿 |
| TK-20 | 新建 `test/unit/approval.test.mjs` 5 例，直接 import `src/approval.mjs`：服务缺失→`unavailable`、允许/拒绝映射、抛错不挂轮次、signal 转发（+决策映射） | 5/5 绿 |
| TK-21 | `index.mjs` 导出 `mcpEnv`；`plugin-wiring.test.mjs` 补三条：关会话丢 token 且重开换新 token、`agent/disposed` 与 `session-stop` 都停子进程、`mcpEnv` 白名单直测；`smoke.mjs` 删掉自镜像的 `mcpEnv` 副本 | 三条用例名见测试文件；smoke 改为 import 真实实现 |
| TK-22 | `tools-models.test.mjs` 补两例：名额满时 `models: []` + 报错含 `n/n` 且**未起临时进程**；`dead` 会话不占名额 | 2/2 绿（实现侧本就正确，本轮钉住） |
| TK-23 | 去掉单元用例的真实墙钟依赖：`peer-session-submit` 改断言接缝事实而非 `elapsed < 1000`，`abort/settlement/steering/crash-reporting/bridge-session-pinning` 的等待统一走 `waitFor` 轮询可观测状态 | `test/` 中无 `elapsed <` 类时长断言；剩余 `setTimeout` 均为 1–2 ms 的轮询间隔或 20 ms 的“无写盘”负向断言 |
| TK-24 | `smoke.mjs` 的 `output` 先拼 text 块再取 `length`/`slice` | 见 diff；数组输入不再产生 `undefined` 误判 |
| TK-25 | `version.mjs` 的 `packageVersion(manifestUrl?)` 增加可选参数（生产调用不变）；新建 `test/unit/version.test.mjs` 2 例 | 2/2 绿 |
| TK-26 | `test/contract/settlement-shape.test.mjs` 补章程 v5 两处增量：分阶段落盘/按文件续跑、增量笔记的 `git add -A`/`git commit -a` 禁令条目 | 红-绿已验证两次：临时删章程对应句 → 契约变红；恢复 → 绿；章程正文最终与基线无 diff |

### 批次 6c — TK-32（残余覆盖，就地补齐）

`mcp/doubao-mcp-shim.mjs` 的 `trace` / `mask` 分支此前零覆盖，本轮确认**可达**（argv 第 5 位传 `--trace`）并补 `test/unit/mcp-shim-trace.test.mjs` 3 例：`--trace` 生成 trace 文件且 START 行里 token 被脱敏（≤8 字符 → `…`，更长 → 首尾 4 字符）；不带 `--trace` 默认不写盘。trace 目录通过子进程 `LOCALAPPDATA` 注入临时目录隔离，跑完清理，未触碰真实用户目录。

## 3. 需要留意的实现决策

1. **TK-5 选“方案 a 收窄版”**：只删 `message_parent` 的结构化通道，`submit_result` 保留。理由是章程 v5 与 README 把 `submit_result({structured})` 写成了正式能力（章程 `:98`、README `:194`、能力矩阵「结构化结果（submit_result）」行），若一并删除会推翻已声明的功能；真正自相矛盾的是 `message_parent` 多出来的那条。
2. **TK-16 拆分的边界**：`peer-session.mjs` 保留协议、状态机、队列推进与快照；桥接工具服务端、结算/通知、轮次队列辅助、会话配置应用、ACP 更新读取、权限请求、延迟对象、转录累积器各自成模块。所有新模块只接收 peer 句柄，不反向依赖 `index.mjs`。
3. **`ctx.recordings` 测试接缝**：`buildState()` 在 `ctx.recordings !== undefined` 时把 bridge/sessions/tokens 表交给录制上下文，让装配收尾的断言能在不伪造工具输出的前提下直接看表；生产上下文没有该字段，是纯 no-op。
4. **`package-lock.json` 入库**（不进 `files`）：没有 lockfile 时 `npm audit` 直接 `ENOLOCK`；且本机默认 registry（npmmirror）的审计端点未实现，脚本因此固定 `--registry=https://registry.npmjs.org`。

## 4. 未做项与理由

| TK | 内容 | 理由 | 推进条件 |
|----|------|------|----------|
| TK-27 | peer owner 资格校验 | 标注「需产品决策」：会改变跨身份调用的既有行为（`agentIdentity` 回落 `agent.id` 时可能撞键），属能力收紧而非缺陷修复 | 产品确认是否禁止非创建者会话操作 peer |
| TK-28 | 终态 `stopReason` 结构化暴露 | 同上：新增 `doubao_status` 字段与六值枚举映射，属接口扩展 | 确认枚举口径与原生六值对齐方式 |
| TK-29 | 可选 `outputSchema` 轻量校验 | 同上，且与 TK-5 收口方向耦合（本轮已确定以 `submit_result` 为唯一结构化通道）；实现需新增 schema 子集校验器 | 确认对外提供结构化契约 |
| TK-30 | 最小共享任务板 | 同上：新增存储表与四个工具，属新功能（多豆包协作是否在支持范围内未定） | 确认多 peer 协作在产品范围内 |
| TK-31 | per-peer 工具策略持久化 | 同上：新增配置面与启动时工具面裁剪 | 确认 allow/deny 配置形态 |
| TK-33 | 真机 ACP 全链路（doubao.exe + 宿主 approval/workspace） | 本机无豆包 CLI 2.39.1 与 Electron 宿主会话，无法跑首启/审批/归档/崩溃恢复四项 | 发布前在装有豆包 CLI 与宿主的机器上手动跑一遍并回填结论 |

此外，审查报告 §残余覆盖第 1 行提到的真机链路仍为空缺；`npm audit` 中宿主 peer 链的 3 条告警（`@deepseek-ai/dsh-subprocess → dsh-http-proxy → undici`）属宿主侧依赖，需上游升级，本插件无法也不应在此处 pin。

## 5. 复核入口

```powershell
cd $REPO_ROOT
node --test                      # 228 pass / 0 fail
npm run lint                     # 2 warnings / 0 errors
npm run audit                    # found 0 vulnerabilities
npm run preflight                # 7 OK
```

红-绿证据可用基线副本复现：`git archive 3f44ee5 -o head.tar` 解到临时目录、补 `node_modules` 链接、拷入本轮新增的
`test/unit/peer-session-lifecycle.test.mjs` 与 `peer-session-crash-reporting.test.mjs`，跑这两文件会有 2 例失败
（`already loaded by session "default"` 与崩溃后 `check_messages` 交出 2 条旧指示），修复后转绿。

## 6. 热修：插件管理器加载失败（2026-12-07）

**现象**：DSH 插件管理器里组件 `dsh-subagent-doubao`（`doubao-peer`）加载失败，原因 `cannot get property "recordings" without inject`。

**根因**：本轮 TK-21 为装配断言加的测试钩子直接读 `ctx.recordings`（`src/index.mjs` 的 `buildState()`）。真实 cordis 上下文对未 `inject` 的服务属性读取会抛错（`ReflectService.handler.get`：自有/继承属性 → 可达服务 → 否则抛 `cannot get property "<name>" without inject`），所以 `apply()` 在装配阶段就挂了；而测试用的假 context 自带 `recordings` 普通属性，228 例才全绿。

**修复**：改为走已有的受保护读取 `service(ctx, 'recordings')`，只有真的拿到对象才写入 bridge/sessions/tokens，不再触碰未注入属性：

```js
const recordings = service(ctx, 'recordings')
if (recordings !== null && typeof recordings === 'object') {
  recordings.bridge = bridge
  recordings.sessions = sessions
  recordings.tokens = tokens
}
```

**同类排查**：全量扫 `src/` 中的 `ctx.<name>` 读取——注入服务 6 个（`tools`/`systemPrompt`/`workingDirectory`/`subprocess`/`timer`/`storageDomain`）、cordis 核心成员（`logger`/`on`/`effect`/`get`）、可选服务 4 个（`sessionProjections`/`approval`/`subagents`/`recordings`，全部走 `service()`）。本轮新增代码里除 `recordings` 外只新增了 `ctx.effect?.()` 与 `ctx.on?.()` 两处，均为核心成员，无第二个未保护读取。

**回归测试**：`test/unit/plugin-wiring.test.mjs` 新增 `cordisGuard()`——复刻 `ReflectService.handler.get` 的解析顺序（自有/继承属性 → store → 抛 `without inject`），并把 `recordings` 从对象上摘掉，只留 store 里的位置。两例：
- `apply survives a context that refuses un-injected property reads`：严格上下文下 `apply` 不抛错、五个工具与生命周期监听都注册成功，且 `ctx.recordings` 仍按原样抛错（证明守卫是真的）。
- `the recording seam is reached through the store when the property read is refused`：`recordings` 只挂在 store 上时，钩子依然拿到 bridge/sessions/tokens。

红-绿已验：把 `index.mjs` 临时还原成 `if (ctx.recordings !== undefined) {` 的写法，第一例立刻失败并报 `cannot get property "recordings" without inject`；恢复后全绿。

**真机对拍**（一次性探针，未入库）：用 `@deepseek-ai/cordis` 的真实 `Context` 起一个 plugin fiber 执行 `apply`——
- 还原 buggy 写法：`APPLY THREW: cannot get property "recordings" without inject`（与插件管理器报错一致）
- 修复后：`APPLY OK (no throw)`

**结果**：`node --test` **230 pass / 0 fail**；`npm run lint` **2 warnings / 0 errors**；`src`/`mcp`/`tools`/`test` 共 79 个 `.mjs` 全部 `node --check` 通过。本轮只改 `src/index.mjs` 与 `test/unit/plugin-wiring.test.mjs`，未动 DSH 安装目录与其它插件。
