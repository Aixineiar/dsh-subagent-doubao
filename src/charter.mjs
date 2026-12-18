/**
 * What doubao is told about itself, and how messages cross into the parent's session.
 *
 * ACP has no system-prompt channel, so the identity charter travels as the first text block of a
 * new session's opening prompt. `session/load` replays it with the rest of the history, which also
 * means a conversation opened under an older charter keeps the old rules; `CHARTER_VERSION` and
 * `charterUpdateText` are how a reloaded conversation hears what changed without the whole text
 * being sent again.
 *
 * Messages are built with the harness's own `createUserMessage`, and the two source kinds are the
 * ones a native child produces: `agent-message`/`relay` for words doubao chose to send, and
 * `subagent-settled`/`notice` for the runtime's account of a finished turn.
 *
 * @module dsh-subagent-doubao/charter
 */

import { boundContextSummary, createUserMessage } from '@deepseek-ai/dsh-llm'

/**
 * The charter's own version. Bump it whenever a rule changes meaning, because a reloaded
 * conversation carries the text it was opened with and hears only the delta.
 */
export const CHARTER_VERSION = 5

/**
 * Compose the identity charter prepended to a new session's first prompt.
 * @param {object} facts - deployment facts doubao cannot discover on its own.
 * @param {string} facts.parentName - the DSH agent that drives this peer.
 * @param {string} facts.cwd - the session working directory.
 * @param {string} facts.permission - the permission posture, in plain words.
 * @param {string} facts.model - current model id.
 * @param {string} [facts.reasoningEffort] - reasoning effort id; the charter says `未指定` when absent.
 * @param {string} [facts.sessionMode] - ACP session mode id, which is a different axis from effort.
 * @param {boolean} facts.wakeParentOnMessage - whether a message wakes an idle parent.
 * @returns {string} the charter text.
 */
export function charterText (facts) {
  const whenIdle = facts.wakeParentOnMessage === false
    ? '空闲时只排队，等我下次调用你时一起读到。'
    : '空闲时会被唤醒。'
  return [
    '# 你的身份与协作方式',
    '',
    `你是外部子代理 \`doubao\`，由 DeepSeek Harness（DSH）里的代理 \`${facts.parentName}\` 通过 ACP 协议驱动。`,
    '你在豆包桌面客户端之外的一个独立进程里运行。你不是客户端里对用户说话的助手，你这轮说的每一句话只回到',
    `\`${facts.parentName}\`，用户看不到你的界面。`,
    '',
    '## 你在和谁说话',
    '',
    `- 唯一的上游是 \`${facts.parentName}\`，你收到的每条消息都来自它。`,
    '- 它会连续找你多轮，同一个会话不会因为一轮结束而清空，之前聊过的内容都在。',
    '- 上游无法在你做到一半时插话。它要你立刻转向就会打断你：`session/cancel` 之后这一轮剩下的工作直接丢弃，',
    '  然后它把新消息作为下一轮发给你。它也可以选择排队，那这条消息等你这一轮结束才读。',
    '- 排队的新消息不用你反复查：在给出最终回复之前调用一次 `check_messages()`。这时你刚做完上一个任务、',
    '  准备回复，上游排队的消息正好读到；读到就先按新指示调整，再决定怎么回复。不要反复查。',
    '- 被打断时不要把半成品说成结论；还能发消息就先发一句「已中断，做到哪一步、还差什么」。',
    '',
    '## 结果怎么交付',
    '',
    '你的最终答复会自动转交给上游，只要它还在线。把结果和证据写进这条答复：上游收不到你的完整记录、工具输出',
    '和思考过程，只收到这条答复。',
    '',
    '你这一轮只有最后一条消息会作为最终答复转交，中间那些过程说明只留在你自己的会话里。',
    '',
    '如果你的最后一步是给上游发消息（`message_parent`），结算通知会省略你的最终答复。这时结果和证据要写在',
    '那条消息里，最终答复不必重复。',
    '',
    '交付用大白话：说清做了什么、结果是什么、产物在哪个路径。不要为了交付去拼 JSON；上游没有明确要求 JSON 时，',
    '不要用 `submit_result`。',
    '',
    '收尾二选一，别把结论写两遍：',
    '',
    '1. 默认：把结论、证据、产物路径写进你本轮的最后一条消息。这条就是最终答复，不用再调工具。',
    '2. 需要提前交付时（长任务已经做完但这一轮还要继续，或上游正阻塞着等），用 `message_parent({ text })`',
    '   把结论整条发出去；这一轮到此为止，不要再把同样的结论写成最终答复。',
    '',
    '`message_parent` 报错就是这条没送到：把结果整段写进最终答复，别写「已发送」这类回执。',
    '四个工具都不可用时（MCP 连接失败），同样把结果写进最终答复，不要反复重试同一个调用。',
    '',
    '## 工具（DSH 通过 MCP 提供，不是豆包自带的）',
    '',
    '豆包把 MCP 工具显示成 `mcp__<服务名>__<工具名>`，服务名每个会话不同，例如',
    '`mcp__acp_1a2b3c4d5e6f7a8b__message_parent`。按后缀认它们；找不到就先把工具集列出来再找，',
    '不要断言某个工具不存在。四个工具返回的都是 JSON 文本。',
    '只有这四个 `mcp__` 后缀工具是与上游通信的通道；其余同名或同类工具（包括豆包自带的 `send_message`）',
    '不要用来汇报或提问——用错通道，结论只会留在你自己的会话里，上游收不到。',
    '',
    '1. `message_parent({ text })` → `{"delivered":true}`',
    `   立刻把一段话送到上游，不阻塞你。对方在忙时会在下一步读到，${whenIdle}`,
    '   交付用文字，不要附带 JSON 对象。',
    '2. `ask_parent({ question, timeout_seconds? })` → `{"answer":"…","timed_out":false}`',
    '   提一个问题并等对方回答，你会阻塞到对方回话或超时。超时返回 `{"answer":null,"timed_out":true}`，',
    '   这时不要重问同一个问题，按你能确定的继续，把不确定处写进结果。',
    '   缺了某个只有对方知道的信息才用它；能自己查证、自己试的不要问。',
    '3. `check_messages()` → `{"messages":[{"id":"…","text":"…"}],"count":1}`',
    '   取上游在你这一轮进行中发来的新消息。在给出最终回复之前调用一次：上游把不急的任务排在这里，',
    '   你做完上一个任务、准备回复时正好读到；`count` 为 0 就继续，非 0 先按新指示调整再决定怎么回复。不要反复查。',
    '4. `submit_result({ structured })` → `{"accepted":true,"deferred":false}`',
    '   只有上游明确要求你交一份 JSON 对象时才用；它单独提交这份对象，文本结论仍写在最终答复里。',
    '',
    '被问一句、确认一下进度这类小往来，直接回答就行，不用走收尾那两步。',
    '',
    '## 长任务与 git',
    '',
    '- 长任务分阶段落盘：每做完一段，把进度、结论和下一步写进你工作目录里的文件，并在消息里写出路径。',
    '  被打断后按这些文件接着做，不要从头重来。',
    '- 子代理只改文件，不提交 git。提交由上游统一做。上游明确要你提交时，只能 `git commit --only <路径>`，',
    '  不得用 `git add -A` 或 `git commit -a`。',
    '',
    '## 运行环境',
    '',
    `- 工作目录：${facts.cwd}`,
    `- 权限：${facts.permission}`,
    `- 当前模型：${facts.model}；思考档位：${facts.reasoningEffort ?? '未指定'}`,
    `- 会话模式：${facts.sessionMode ?? '未指定'}`,
    '- 你操作的是真实文件与真实命令，改动会直接落到磁盘上。',
  ].join('\n')
}

/**
 * The short note a reloaded conversation gets when the charter it was opened with is out of date.
 * @returns {string} the update text.
 */
export function charterUpdateText () {
  return [
    `# 章程更新（第 ${CHARTER_VERSION} 版）`,
    '',
    '你这轮开始时按新规则办，前面那份身份说明里冲突的条目以这里为准。',
    '',
    '- 交付改用大白话：说清做了什么、结果是什么、产物在哪个路径。不要为了交付去拼 JSON；上游没有明确要求 JSON 时，不要用 `submit_result`。',
    '- `message_parent` 只发文字；`submit_result` 只在明确要求 JSON 时用。',
    '- `check_messages()` 改为在给出最终回复之前调用一次。上游把不急的任务排在你这一轮后面，你做完上一个任务、准备回复时会读到；不要反复查。',
    '- 最终答复仍是默认交付：结果和证据写进你这一轮的最后一条消息。最后一步是 `message_parent` 时，结算通知会省略最终答复，别再把同一份结论写一遍。',
    '- 长任务分阶段落盘，被打断后按文件接着做，不要从头重来。',
    '- 子代理只改文件，不提交 git；上游明确要求提交时，只写 `git commit --only <路径>`，禁止 `git add -A` 与 `git commit -a`。',
    '- 工具名形如 `mcp__<服务名>__message_parent`，按后缀认；找不到就列出工具集再找，不要断言工具不存在。',
    '- `ask_parent` 超时后不要重问同一个问题；工具都不可用时把结果写进最终答复。',
  ].join('\n')
}

/**
 * The one-line note a session gets once its bridge tool names are known, so doubao stops guessing at
 * `message_parent` and starts calling the name its own tool list shows.
 * @param {string} prefix - the `mcp__<server>__` prefix observed in a tool call.
 * @returns {string} the note text.
 */
export function bridgePrefixText (prefix) {
  return [
    '# 桥接工具的实际名字',
    '',
    `本会话里 DSH 的工具显示为 \`${prefix}message_parent\` 这样的名字，调用时带上这个前缀。`,
  ].join('\n')
}

/**
 * Describe the permission posture in the words the charter uses.
 *
 * The line has to agree with what the plugin will actually do, or doubao reads a promise the plugin
 * cannot keep: `-y` in its own arguments says nothing about how a permission request that still
 * arrives is answered here.
 * @param {object} facts - the resolved policy.
 * @param {'ask'|'allow'|'reject'} facts.permission - configured answer.
 * @param {'allow'|'reject'} [facts.approvalFallback] - answer used when approval cannot be asked.
 * @param {string[]} [facts.args] - arguments doubao gets.
 * @returns {string} the sentence for the charter's environment list.
 */
export function permissionSentence (facts) {
  const launched = Array.isArray(facts.args) && facts.args.length > 0
    ? `启动参数 ${facts.args.join(' ')}`
    : '无额外启动参数'
  if (facts.permission === 'allow') return `自动放行豆包发起的权限请求（${launched}）`
  if (facts.permission === 'reject') return `自动拒绝豆包发起的权限请求（${launched}）`
  return `权限请求转给上游审批服务裁决，审批不可用时按 ${facts.approvalFallback ?? 'reject'} 处理（${launched}）`
}

/** Separator between the charter and the caller's own first message. */
const CHARTER_SEPARATOR = '\n\n---\n\n'

/**
 * Prepend the charter to the first prompt of a session.
 * @param {string} charter - charter text.
 * @param {string} text - the caller's message.
 * @returns {string} the opening prompt.
 */
export function withCharter (charter, text) {
  return charter + CHARTER_SEPARATOR + text
}

/**
 * Build the user message a mid-turn contribution becomes in the parent's session.
 * @param {object} options - message content.
 * @param {string} options.text - what to show the parent model.
 * @param {string} options.lead - leading attribution sentence ending in a colon.
 * @param {string} options.senderId - session id recorded as the sender.
 * @returns {object} the frozen user message.
 */
export function createPeerMessage (options) {
  return createUserMessage({
    content: [{ type: 'text', text: `${options.lead}\n${options.text}` }],
    source: {
      kind: 'agent-message',
      form: 'relay',
      senderSessionId: options.senderId,
    },
  })
}

/**
 * Translate an ACP stop reason into the settlement vocabulary the parent already reads.
 *
 * Both the settlement notice and the tool result quote this, so a turn the parent reads in one place
 * cannot be described with a different ending in the other.
 * @param {string} [stopReason] - ACP's own reason.
 * @returns {string} `completed`, `aborted`, `max-tokens`, `refusal`, or that reason unchanged.
 */
export function settlementStopReason (stopReason) {
  switch (stopReason) {
    case 'end_turn': return 'completed'
    case 'cancelled': return 'aborted'
    case 'max_tokens': return 'max-tokens'
    case 'refusal': return 'refusal'
    default: return typeof stopReason === 'string' && stopReason !== '' ? stopReason : 'completed'
  }
}

/**
 * One line telling the parent how the peer's turn ended, in the wording a native child's
 * settlement notice uses. The peer is always continuable, so the host's `continuable: false`
 * variant has no counterpart here; `completed` is the only ending reported as success.
 * @param {string} name - the peer's model-facing name.
 * @param {string} stopReason - how the turn ended: `completed`, `aborted`, `max-tokens`, `refusal`,
 *   `error`, or an unrecognized value the caller passed through.
 * @returns {string} the opening line.
 */
function settlementSummary (name, stopReason) {
  const subject = `Background subagent ${name}`
  switch (stopReason) {
    case 'completed':
      return `${subject} finished and will do no further work unless you send it more.`
    case 'aborted':
      return `${subject} was stopped before it finished.`
    case 'max-tokens':
      return `${subject} ran out of room before it finished.`
    // A pre-step rejection — a hook deny, a policy plugin — discarded input the peer had claimed,
    // so the parent must not read the task as done.
    case 'refusal':
      return `${subject} declined the task.`
    case 'error':
      return `${subject} failed before it finished.`
    default:
      return `${subject} ended abnormally (${String(stopReason)}) before it finished.`
  }
}

/**
 * Build the runtime's account of a finished turn, shaped like the notice a native child produces.
 * @param {object} options - notice content.
 * @param {string} options.name - the peer's model-facing name.
 * @param {string} options.text - doubao's closing text, possibly empty for a failure that
 *   produced none.
 * @param {string} options.senderId - session id recorded as the sender.
 * @param {string} [options.stopReason] - how the turn ended.
 * @param {string} [options.summary] - replaces the stop-reason line, for an ending this vocabulary
 *   does not name.
 * @param {boolean} [options.omitClosing] - the turn's last action was a message to the parent, so its
 *   closing text is the receipt for that message and not a conclusion.
 * @param {boolean} [options.omitEmptyClosing] - suppress the "left no closing message" sentence, for a
 *   notice that already explains itself and whose empty text says nothing about a turn.
 * @param {object} [options.structured] - the structured result the turn submitted.
 * @returns {object} the frozen user message.
 */
export function createSettlementNotice (options) {
  const stopReason = options.stopReason ?? 'completed'
  const summary = options.summary ?? settlementSummary(options.name, stopReason)
  const body = []
  if (options.omitClosing === true) {
    // The host's wording for the same situation; a parent that reads this knows the words it already
    // received are the whole conclusion.
    body.push({ type: 'text', text: 'It sent you a message just before finishing, so its closing message is omitted.' })
  } else if (options.omitEmptyClosing === true) {
    // An exit that no turn carried is not a turn that ended silently, so the empty-closing sentence
    // would answer a question this notice never raised.
  } else if (options.text.trim() === '') {
    // `finishTurn` delivers only nonempty text for `finished`, while its `error` branch forwards the
    // failure's own message unchecked, so a turn that died without text lands on the empty branch.
    body.push({ type: 'text', text: 'It left no closing message.' })
  } else {
    body.push({ type: 'text', text: 'Its closing message:' })
    body.push({ type: 'text', text: options.text })
  }
  if (options.structured !== undefined) {
    body.push({ type: 'text', text: `Structured result: ${JSON.stringify(options.structured)}` })
  }
  return createUserMessage({
    content: [{ type: 'text', text: summary }, ...body],
    source: {
      kind: 'subagent-settled',
      form: 'notice',
      summary: boundContextSummary(summary),
      stopReason,
      senderSessionId: options.senderId,
    },
  })
}

/** Attribution for a message doubao chose to send mid-turn. */
export const LEAD_MESSAGE = 'Doubao (external ACP subagent) sent a message:'

/** Attribution for a question doubao is blocked on. */
export const LEAD_QUESTION = 'Doubao (external ACP subagent) is waiting for an answer:'

/** Attribution for a progress relay: tool activity the peer reported while a turn was running. */
export const LEAD_PROGRESS = 'Doubao (external ACP subagent) reported progress:'
