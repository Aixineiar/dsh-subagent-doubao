// What the four bridge tools answer with.
//
// The charter states each tool's return shape, so the reply has to be that object: a model that reads
// `timed_out` can branch on it, while a sentence about a timeout leaves nothing to branch on. The same
// object travels as MCP `structuredContent`, which is the half a client reads for values.

import assert from 'node:assert/strict'
import test from 'node:test'
import { resultPayload, toContent } from '../../mcp/payload.mjs'

test('a delivered message answers with the delivery, and a resend says so', () => {
  assert.deepEqual(resultPayload('message_parent', { delivered: true }), { delivered: true })
  assert.deepEqual(
    resultPayload('message_parent', { delivered: true, duplicate: true }),
    { delivered: true, duplicate: true },
    'a retried call is not a second delivery',
  )
})

test('a question reports the answer and whether it timed out', () => {
  assert.deepEqual(
    resultPayload('ask_parent', { answer: '用 B 方案', timed_out: false }),
    { answer: '用 B 方案', timed_out: false },
  )
  assert.deepEqual(
    resultPayload('ask_parent', { answer: null, timed_out: true }),
    { answer: null, timed_out: true },
  )
  // A plugin that reports no answer at all without the flag still means "nobody answered".
  assert.deepEqual(resultPayload('ask_parent', {}), { answer: null, timed_out: true })
})

test('a message read mid-turn reports what was waiting', () => {
  const messages = [{ id: 'm1', text: '顺便跑测试' }]
  assert.deepEqual(resultPayload('check_messages', { messages, count: 1 }), { messages, count: 1 })
  assert.deepEqual(resultPayload('check_messages', {}), { messages: [], count: 0 })
  assert.deepEqual(
    resultPayload('check_messages', { messages }),
    { messages, count: 1 },
    'a missing count is derived, never left out',
  )
})

test('a structured result is accepted whether or not a turn was open', () => {
  assert.deepEqual(resultPayload('submit_result', { accepted: true, deferred: false }), { accepted: true, deferred: false })
  assert.deepEqual(resultPayload('submit_result', { accepted: true, deferred: true }), { accepted: true, deferred: true })
  assert.deepEqual(resultPayload('submit_result', { accepted: false }), { accepted: false, deferred: false })
})

test('the reply is the JSON object itself, and nothing the client would refuse', () => {
  const content = toContent('ask_parent', { answer: null, timed_out: true })
  assert.equal(content.content.length, 1)
  assert.equal(content.content[0].type, 'text')
  assert.deepEqual(JSON.parse(content.content[0].text), { answer: null, timed_out: true })
  // `structuredContent` is only valid beside a declared `outputSchema`; doubao's client rejects a
  // result that carries one without it, and the model then never reads the answer.
  assert.equal(content.structuredContent, undefined)
})
