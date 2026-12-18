# 修复记录：共享服务预检与关闭会话级联（2026-12-10）

- 对象：`dsh-subagent-doubao` 0.3.0（`$REPO_ROOT`）
- 运行环境：DSH 0.2.3-alpha.4 + doubao CLI 2.39.1（Windows）
- 起因：在 DSH 里关掉一条 doubao 会话之后，其余会话几乎同时以退出码 3 结束，报告 `auth_unavailable`
- 改动文件：`src/service.mjs`（新增）、`src/index.mjs`、`src/peer-session.mjs`、`src/provider.mjs`、`src/models.mjs`、`test/support/fake-runtime.mjs`、`test/unit/service-supervisor.test.mjs`（新增）、`test/unit/plugin-wiring.test.mjs`、`README.md`
- 状态：代码、单元测试与文档已完成，未提交

## 一、故障形态

关掉一条会话，其余正在跑或空闲的会话跟着断开。断开的那几条报同一句话 `auth_unavailable: 运行时与共享服务断开连接`，退出码 3。关掉的那条本身按预期结束，所以从插件这一侧看不到任何失败：它做的每一步都成功了，代价落在别的会话上。

受害会话不必参与关闭动作，也不需要正在跑轮次。W22-2 里被波及的那条建立才 14 秒，同样以 code 3 结束。

## 二、根因

### 2.1 服务长在一条 ACP 进程的进程树里

豆包的本地运行时由 `doubao.exe --type=service` 承担，每条 ACP 子进程的转发和工具调用都过它（本机看到它的子进程里有 `doubao_mcp_helper.exe`）。插件自己不先起服务时，第一个 `doubao acp serve` 子进程会顺手把这个 `--type=service` 拉起来，于是服务落在那条会话的进程树里，整台机器上只有这一份服务。

插件关会话时回收整棵进程树（`AcpClient.dispose` 走到宿主的 `terminate`）。服务跟着退出，其余 ACP 进程的转发通道随即断开，它们按豆包自己的约定以 code 3 结束。

`doubao --service-start` 把同一套服务进程放到另一个位置。本机首次执行这条命令后的进程清单（`Get-CimInstance Win32_Process -Filter "Name='doubao.exe' OR Name='doubao_mcp_helper.exe'"` 加 `Get-Process … StartTime`）：

| 进程 | 启动时间 | 命令行 | 观察 |
|---|---|---|---|
| 23704 | 09:24:07 | `doubao.exe --type=crashpad-handler …` | 启动器带出的崩溃监控 |
| 7508 | 09:24:07 | `doubao.exe --type=service` | 共享后台，子进程 23112 是 `doubao_mcp_helper.exe` |
| 3512 | 09:24:08 | `doubao.exe --type=service-daemon` | 进程号与 `--service-start` 打印的「服务任务进程号：3512」一致 |
| 23112 | 09:24:09 | `doubao_mcp_helper.exe` | 父进程是 7508，工具调用走这条 |

四个进程的父进程号都是 19728，也就是那条 `doubao --service-start` 启动器；它拉完这套进程就退出，此刻在进程表里已经查不到。进程种类没有变化，变的只是这棵树归谁：一条 ACP 进程持有它的时候，关掉那条会话就把服务一起带走；启动器起完就退出，这棵树没有活着的父进程，关掉哪条会话都碰不到它。

这套进程还落在宿主为这次 spawn 建的 Windows Job 里，按宿主源码，这层 Job 随 DSH 退出一起结束，所以边界不在那条进程树上（§5 第 4 条）。

### 2.2 时间线

| 场次 | 时间 | 事件 |
|---|---|---|
| W22-1 | 18:36:00 | 关闭 `fix-supp-schema` |
| W22-1 | 18:36:03 | 其余三条会话同时以 code 3 结束 |
| W22-2 | 20:01:31 | 新建 `fix-supp-phase3add` |
| W22-2 | 20:01:42 | 关闭 `fix-supp-readadd` |
| W22-2 | 20:01:45 | `fix-supp-phase3add` 以 code 3 结束 |
| W16 | 14:13:43 | 关闭 `fix-digest` |
| W16 | 14:14:07 | 两条运行中的会话以 code 3 结束 |

三起事件从关闭动作到断连分别相隔 3 秒、3 秒与 24 秒，都在关闭之后的半分钟内，符合「关会话 → 服务退出 → 转发断开」的顺序。W22-1 一次带走三条会话；W22-2 里新建的会话也一起断了，说明受害方只需要连在同一个服务上。

交办说明里把 W22-3 列为同一形态的第四起，本记录没有它的逐秒时间线。

### 2.3 对照实验

先跑 `doubao --service-start` 起独立 daemon，再启动两条真实 ACP 会话：关闭第一条，第二条保持 idle。停掉 daemon 之后重复同样操作，级联复现。这条对照实验由交办说明提供，本次没有重跑；真机回归留给了独立复核。

### 2.4 命令与输出

这道检查要读的状态和要处理的失败，都是 CLI 自己给的，本机实测如下：

```
$ doubao --service-status        # 服务未启动
服务任务状态：未开启
没有通过 --service-start 启动的服务任务。
交互界面仍可能使用共享后台及 dispatch。
exit=0

$ doubao --service-start         # 首次启动
服务任务已启动。
服务任务进程号：3512
exit=0

$ doubao --service-start         # 已有服务时重复启动
conflict: 服务任务已在运行。请先停止现有进程，再重试。   # 写 stderr
exit=7

$ doubao --service-status        # daemon 起来之后
服务任务状态：已开启（运行中）
服务任务进程号：3512
服务任务运行时长：0 小时 0 分 8 秒
exit=0
```

状态命令两次都返回 0，所以「有没有在跑」只能从文本读，不能从退出码读。重复启动用退出码 7 表示冲突，并且把冲突写在 stderr 上，所以解析必须同时看两个流。

### 2.5 同一个「未开启」有两种含义

真机复现（先杀掉全部 doubao 进程）：

| 步骤 | 命令 | 结果 |
|---|---|---|
| 1 | `doubao --service-status` | `服务任务状态：未开启`，exit 0 |
| 2 | 启动一条普通 `doubao acp serve -y` 并 `session/new` | 它的进程树里出现 `doubao.exe --type=service` |
| 3 | 再跑 `doubao --service-status` | 仍然 `服务任务状态：未开启`，exit 0 |
| 4 | 再跑 `doubao --service-start` | exit 7，`conflict: 服务任务已在运行。请先停止现有进程，再重试。` |

`--service-status` 读的是「通过 `--service-start` 起的服务任务」，ACP 子进程自己带出来的 `--type=service` 不在它的读数里。于是 exit 7 与 conflict 有两种含义：独立 daemon 已经在跑，或者服务在跑但宿主是一条 ACP 子进程。第二种正是级联的根因，只看退出码就把它当成功，等于把要修的形状原样放过。

推论：`--service-start` 之后必须再查一次状态，只有第二次明确报 `running` 才算通过。

## 三、修复

### 3.1 `src/service.mjs`

新增的监督器只做三件事：读状态、必要时启动并复查、把失败变成一条能诊断的错误。

| 导出 | 作用 |
|---|---|
| `parseServiceState(text)` | 状态文本 → `running` / `stopped` / `unknown`。先查「未运行」词表（`未开启`、`未启动`、`未运行`、`not running`、`not started`、`not active`、`stopped`），因为英文的 `not running` 里含 `running`；再查「运行」词表（`已开启`、`已运行`、`已启动`、`运行中`、`running`、`started`）。两个词表都不匹配时返回 `unknown` |
| `saysAlreadyRunning(text)` | 重复启动的冲突文本（`conflict`、`已在运行`、`already running` 等） |
| `serviceSpawnSpec(options)` | `[doubaoExe, '--service-status' 或 '--service-start']`，`stdin: 'ignore'`，stdout/stderr 用 collect 模式各留 64 KiB |
| `createServiceSupervisor({config, runtime, onLog})` | `ensure()` 与 `invalidate()` |

`ensure()` 的语义：

- `serviceCheck: false` 直接返回 `{checked: false, started: false, cached: false}`，一个进程都不起。
- 已经确认过服务在跑时返回 `{checked: true, started: false, cached: true}`，也不再起进程。
- 并发调用共享同一次检查。三个会话同时开，只跑一遍检查。
- 失败不缓存。下一次调用重新问 CLI，这样「服务在这中间被停掉」还有机会被拉起来。

一次检查最多三条命令：`--service-status`；未开启时 `--service-start`；启动之后再跑一次 `--service-status`。

| 第一次状态 | 启动结果 | 第二次状态 | 结论 |
|---|---|---|---|
| `running` | 不跑启动 | — | 通过 |
| `stopped` | exit 0 或 exit 7 + conflict | `running` | 通过 |
| `stopped` | exit 0 或 exit 7 + conflict | `stopped` | 拒绝：服务由 ACP 子进程持有 |
| `stopped` | exit 0 或 exit 7 + conflict | `unknown` / 非零 / 超时 | 拒绝：读不懂就不猜 |
| `stopped` | 其他非零 | 不跑第二次 | 拒绝：带退出码和输出尾部 |

第二条仍报未开启时，错误里写明「在跑的服务由某条 ACP 子进程持有，不是独立 daemon，关闭那条会话会断开其余会话」。启动返回 0 也走这一条：退出码不是证据，状态查询才是。

`runServiceCommand` 用注入的 `runtime.spawn` 与 `runtime.timeout`：命令超时的时候先 `terminate()` 再报错，spawn 抛错和 `done` 拒绝都带上原因，非零退出把退出码和输出尾部一起写进错误。读到 collect 模式的 `handle.collected` 就用它，遇到只给管道的宿主就把两个流读到结束再解析。

`--service-stop` 没有出现在这个模块里：状态查询答「有服务」时，那份服务可能是用户自己的，停掉它等于一次断开所有会话。

### 3.2 三条启动路径都先过闸门

监督器在插件的 `runtime` 上（`buildState` 里创建，字段 `sharedService`），三条会 spawn ACP 子进程的路径读同一个对象：

| 路径 | 位置 | 顺序 |
|---|---|---|
| 会话启动与 `newSession` 替换 | `PeerSession.openSessionNow` 开头 | `await runtime.sharedService.ensure()` → `client.start()` |
| 一次性 provider | `provider.mjs` 的 `open` 内 | 同上，再 `client.start()` |
| `doubao_models` 临时探测 | `models.mjs` 的 `open` 内 | 同上，再 `client.start()` |

三处都在 `startGate` 之内：闸门串行化握手，服务检查排在握手前面，所以并发开会话时后来的那几条不会重复问 CLI（`cached` 那一支）。

服务检查失败时，子进程一个都不 spawn，错误直接抛给调用方。会话这一路还有第二层保证：`openSessionNow` 失败走的 `startRetryable` 只认 `shared-service-lost`，服务检查的错误没有 `startExit`，因此不会被当成可重试的启动失败而掩盖。

### 3.3 缓存与什么时候重新确认

「服务在跑」这句话会被记下来，插件在四种情况下重新问 CLI：

| 情况 | 位置 | 为什么要重新问 |
|---|---|---|
| 启动因共享服务丢失而重试 | `PeerSession.startOnce` | 缓存来自断连之前，而这次重试正好可能成为新的服务宿主 |
| 某条会话以 code 3 退出 | `PeerSession.onProcessExit` | 退出本身就说明到服务的连接断了 |
| 关闭了最后一条 live 会话 | 插件的 `closeSession` | 已经没有任何会话连着服务，daemon 在中途停掉也不会有人发现 |
| 上一次检查失败 | `ensure()` 不缓存失败 | 一次失败不说明下一次也失败 |

前三条都调 `invalidate()`，只清缓存，不停任何进程。

### 3.4 配置

| 键 | 默认 | 作用 |
|---|---|---|
| `serviceCheck` | `true` | 是否执行这道检查。关掉回到旧行为：关掉托着服务的那条会话时，其余会话一起以 code 3 断联 |
| `serviceStatusTimeoutMs` | `10000` | `--service-status` 的预算；超时终止该命令并让本次启动失败 |
| `serviceStartTimeoutMs` | `30000` | `--service-start` 的预算；同上 |

## 四、测试

### 4.1 新增用例（`test/unit/service-supervisor.test.mjs`，27 条）

| 用例 | 断言什么 |
|---|---|
| 状态文本双语解析（表驱动 9 条输入） | 中文/英文的开启与未开启都读对，空串和不认识的文本落到 `unknown` |
| 冲突文本识别 | `conflict` 与 `已在运行` 算冲突，单纯的非零输出不算 |
| 已运行不重复启动 | 只跑 `--service-status`，一条 `--service-start` 都不跑 |
| 未运行启动一次 | status → start → 复查 status 三条；第二次 `ensure()` 走缓存，仍是三条 |
| 并发 single-flight | 三个并发 `ensure()` 只产生三条服务命令，三个返回值相同 |
| 未知状态 | 报错并引用 CLI 原文，不跑 `--service-start` |
| status 非零退出 | 错误里有退出码与输出尾部 |
| status 超时 | 错误里有预算毫秒数，且该命令被 `terminate` |
| exit 7 + conflict，复查 running | 通过，日志说「启动时已经在跑」 |
| exit 7 + conflict，复查 stopped | 拒绝；错误说明服务由 ACP 子进程持有、关会话会级联、没启动子进程 |
| start 返回 0，复查 stopped | 同样拒绝，错误里没有「conflict」字样 |
| 复查读不懂 / 复查非零退出 | 两种都拒绝，不做猜测 |
| start 返回 7 无冲突 / 返回 3 | 都报失败，带退出码和输出；不跑复查 |
| start 超时 | 错误里有 start 预算，且命令被 `terminate` |
| 失败不缓存 | 第一次失败后第二次走完整检查，服务命令序列 4 条 |
| `serviceCheck: false` | 一条服务命令都不跑 |
| 只给管道的宿主 | 从管道读出状态文本并解析成功 |
| 会话启动顺序 | `runtime.calls` 为 `service, service, service, acp`；状态查询还在跑时 ACP 子进程数为 0 |
| 检查失败 | 会话 `submit` 拒绝，ACP 子进程数保持 0 |
| 检查期间被关会话 | `submit` 以「停止于启动完成之前」拒绝，ACP 子进程数为 0 |
| 重试重新确认 | 首个 ACP 子进程以 code 3 死掉后，服务命令序列为 `status, start, status, status, start, status` |
| code 3 退出后重新确认 | 退出被记成 `shared-service-lost`，下一次启动多一条 status |
| 插件级顺序与缓存 | `apply` 后前三条调用是服务命令，第二条会话不再查 |
| 关掉最后一条会话后重新确认 | `close` 之后的下一条会话多一条 status |
| 插件级关掉检查 | `serviceCheck: false` 时只有 `acp` |
| 一次性 provider 与探测 | 两者都先过完整检查，探测复用缓存 |
| 冷缓存只跑探测 | 不先跑会话或 provider，`runtime.calls` 为 `service, service, service, acp`，服务命令恰好三条 |

### 4.2 门禁

```
npm test              → tests 331, pass 331, fail 0（基线 304 + 新增 27）
npm run lint          → 0 warnings, 0 errors
npm run preflight     → 7/7 OK
npm run smoke:recovery → PASS 3, FAIL 0, SKIPPED 1
```

### 4.3 反向验证

每处关键代码临时删掉后重跑新用例，确认它们不是空转：

| 删掉的东西 | 失败用例 |
|---|---|
| `openSessionNow` 里的 `await ensure()` | 7 条（会话顺序、检查失败、检查期间被关会话、重试、code 3 退出、插件级顺序、关最后一条会话） |
| 启动之后的第二次状态查询 | 13 条（三条拒绝分支、三条命令序列断言、插件级顺序、provider/探测等） |
| `models.mjs` 里探测前的 `await ensure()` | 1 条（冷缓存只跑探测；热的探测用例仍绿，那正是这条用例存在的理由） |
| `onProcessExit` 里的 `invalidate()` | 1 条（code 3 退出后重新确认） |
| `closeSession` 里的 `invalidate()` | 1 条（关掉最后一条会话后重新确认） |
| `openSessionNow` 里检查之后的 `assertStartCurrent()` | 1 条（检查期间被关会话） |
| `startOnce` 里的 `invalidate()` | 1 条（重试重新确认） |
| `buildState` 里的 `sharedService` 装配 | 2 条（插件级顺序、关最后一条会话） |

每次改动都在跑完之后恢复了原文件，脚本在 `tmp/task14-reverse-verify.mjs`；当前工作区只剩本文列出的改动。

## 五、未做项与残余风险

1. **缓存不是证据，只是省掉一次查询。** 插件在四种情况下重新问 CLI（§3.3），两次检查之间 daemon 停掉、而插件既没关最后一条会话也没遇到 code 3 退出时，下一次启动仍可能成为服务宿主。这道检查排除不了这个时间窗。
2. **旧版 CLI 上没有 `--service-status` 时，检查会让所有会话启动失败。** 2.39.1 有三条服务命令；遇到不带的版本，`serviceCheck: false` 是退路，代价是回到本文描述的级联。
3. **复查只查一次，启动到状态可见之间没有等待。** 2026-12-10 的三次实测里启动后立刻读到「已开启」，但这一步没有重试；换一台机器、daemon 起得慢时，复查可能读到未开启并拒绝这次启动。失败不缓存，下一次调用会重跑整套检查。
4. **daemon 的存活边界是宿主的 Job，不是系统。** `--service-start` 由插件经 `ctx.subprocess` 拉起，落在宿主为这次 spawn 建的 Windows Job 里。这一层由两个包分担：`@deepseek-ai/dsh-win32-process/lib/index.js` 定义常量并操作 Job（`JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE` 在 `:6`，`CreateJobObjectW` 在 `:546`，该限制写进 `JOBOBJECT_EXTENDED_LIMIT_INFORMATION` 在 `:549`，`AssignProcessToJobObject` 在 `:667`）；`@deepseek-ai/dsh-subprocess-local/lib/runner.js` 的 `WindowsJobRunner` 在 `:222` 创建进程、`:236` 保存 `jobHandle`，`:341-353` 的 `releaseOwnedJob()` 先 `terminateJob` 再关句柄。宿主退出时 `@deepseek-ai/dsh-subprocess-local/lib/index.js:1491-1500` 的 exit 钩子先终止 runner。所以 runner 释放 Job 之后 daemon 不会留下，DSH 退出也走这条路。这一层是读宿主源码加一次 `terminate()` 实测得出的；「退出 DSH 之后看 daemon 是否消失」没有端到端实测。

   插件有意不停止 daemon（它可能是用户自己的服务），也不会让它常驻系统；能不能活过 Job 取决于豆包自己是否 breakaway，本插件不假设。
5. **真机两会话关闭回归没有在本记录里跑。** 复现步骤：起两条真实会话，各发一句简单的话，关掉第一条，确认第二条仍是 idle 且能继续回复；进程清单里此时应同时有 `--type=service` 与 `--type=service-daemon`，且都不在 ACP 子进程的树里。
6. **三条 ACP 启动路径是手工接线，源码里没有强制点。** 将来新增一条启动 ACP 子进程的路径时，得自己 `await runtime.sharedService.ensure()`，漏掉不会报错。
7. **平台仍是 Windows。** `package.json` 的 `os` 只有 `win32`，服务命令与进程树回收都按 Windows 验过。
