import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  applyProgress,
  buildInventory,
  callSessionPrompt,
  composeState,
  composeWakeText,
  deliverWake,
  filterForSession,
  normalizeSessionId,
  targetDshSession,
  makeMessage,
  parseMessages,
  resolveSessionPrompt,
  unreadMessages,
  wakeEnabled,
} from '../index.js'

function fixtureRepo() {
  const root = mkdtempSync(join(tmpdir(), 'apa-bridge-'))
  mkdirSync(join(root, 'dsh-alpha'), { recursive: true })
  writeFileSync(join(root, 'dsh-alpha', 'package.json'), JSON.stringify({ name: 'dsh-alpha', version: '1.2.3' }))
  mkdirSync(join(root, 'not-a-plugin'), { recursive: true })
  writeFileSync(join(root, 'not-a-plugin', 'package.json'), JSON.stringify({ name: 'nope', version: '9.9.9' }))
  mkdirSync(join(root, 'dsh-broken'), { recursive: true })
  writeFileSync(join(root, 'dsh-broken', 'package.json'), '{not json')
  return root
}

test('inventory lists dsh-* manifests and skips the rest', () => {
  const inventory = buildInventory(fixtureRepo())
  assert.equal(inventory.length, 1)
  assert.equal(inventory[0].name, 'dsh-alpha')
  assert.equal(inventory[0].version, '1.2.3')
  assert.ok(inventory[0].updatedAt > 0)
})

test('inventory of a missing root is empty, not an error', () => {
  assert.deepEqual(buildInventory(join(tmpdir(), 'no-such-bridge-root-xyz')), [])
})

test('message parsing skips blank, malformed and partial lines', () => {
  const text = [
    JSON.stringify({ id: 'a', text: 'hello', at: 1 }),
    '',
    '{broken',
    JSON.stringify({ id: 'b' }),
    JSON.stringify({ id: 'c', text: 'world', kind: 'status', from: 'apa', at: 5, ref: { repo: 'x' } }),
  ].join('\n')
  const messages = parseMessages(text)
  assert.equal(messages.length, 2)
  assert.equal(messages[0].id, 'a')
  assert.equal(messages[0].from, 'apa')
  assert.equal(messages[1].kind, 'status')
  assert.deepEqual(messages[1].ref, { repo: 'x' })
})

test('unread messages drop acknowledged ids and keep order', () => {
  const messages = [
    { id: '1', text: 'a' },
    { id: '2', text: 'b' },
    { id: '3', text: 'c' },
  ]
  assert.deepEqual(unreadMessages(messages, ['2']).map((m) => m.id), ['1', '3'])
  assert.deepEqual(unreadMessages(messages, ['1', '2', '3']), [])
})

test('a message always gets a fresh id and a numeric timestamp', () => {
  const message = makeMessage({ from: 'dsh', text: 'ping', now: 1234 })
  assert.equal(message.from, 'dsh')
  assert.equal(message.kind, 'message')
  assert.equal(message.at, 1234)
  assert.ok(message.id.length > 10)
  assert.notEqual(makeMessage({ from: 'dsh', text: 'x' }).id, makeMessage({ from: 'dsh', text: 'x' }).id)
})

test('progress rejects unknown status and empty names', () => {
  const unchanged = applyProgress({}, { name: '' })
  assert.deepEqual(unchanged, {})
  const stored = applyProgress({}, { name: 'dsh-alpha', status: 'done', note: 'shipped' }, 42)
  assert.equal(stored['dsh-alpha'].status, 'done')
  assert.equal(stored['dsh-alpha'].note, 'shipped')
  assert.equal(stored['dsh-alpha'].at, 42)
  assert.equal(applyProgress({}, { name: 'dsh-alpha', status: 'nonsense' }, 7)['dsh-alpha'].status, 'wip')
})

test('progress carries the pushed flag into the state document', () => {
  const progress = applyProgress({}, { name: 'dsh-alpha', status: 'done', pushed: true }, 10)
  assert.equal(progress['dsh-alpha'].pushed, true)
  const state = composeState({
    inventory: [{ name: 'dsh-alpha', dir: 'dsh-alpha', version: '1.0.0', updatedAt: 1 }],
    progress,
    now: 20,
  })
  assert.equal(state.plugins[0].pushed, true)
  assert.equal(applyProgress({}, { name: 'dsh-beta' }, 1)['dsh-beta'].pushed, false)
})

test('state merges inventory with progress and defaults to unknown', () => {
  const inventory = [
    { name: 'dsh-alpha', dir: 'dsh-alpha', version: '1.2.3', updatedAt: 100 },
    { name: 'dsh-beta', dir: 'dsh-beta', version: '0.0.1', updatedAt: 200 },
  ]
  const progress = { 'dsh-alpha': { status: 'done', note: 'ok', at: 300 } }
  const state = composeState({ inventory, progress, now: 400 })
  assert.equal(state.from, 'dsh')
  assert.equal(state.updatedAt, 400)
  assert.equal(state.plugins[0].status, 'done')
  assert.equal(state.plugins[0].statusAt, 300)
  assert.equal(state.plugins[1].status, 'unknown')
})

test('wake is on by default and can be disabled with DSH_APA_BRIDGE_WAKE=0', () => {
  assert.equal(wakeEnabled({}), true)
  assert.equal(wakeEnabled({ DSH_APA_BRIDGE_WAKE: '1' }), true)
  assert.equal(wakeEnabled({ DSH_APA_BRIDGE_WAKE: 'true' }), true)
  assert.equal(wakeEnabled({ DSH_APA_BRIDGE_WAKE: '0' }), false)
})

test('composeWakeText lists ids, kinds and texts', () => {
  const text = composeWakeText([
    { id: 'apa-1', kind: 'sync/start', text: 'do thing A' },
    { id: 'apa-2', kind: 'message', text: 'do thing B' },
  ])
  assert.ok(text.includes('[apa-1]'))
  assert.ok(text.includes('sync/start'))
  assert.ok(text.includes('do thing A'))
  assert.ok(text.includes('do thing B'))
})

test('resolveSessionPrompt returns null when unavailable, controller when present', () => {
  assert.equal(resolveSessionPrompt({ get: () => undefined }), null)
  assert.equal(resolveSessionPrompt({ get: () => ({}) }), null)
  assert.equal(resolveSessionPrompt({}), null)
  assert.equal(resolveSessionPrompt(null), null)
  const controller = { prompt: async () => ({ accepted: true }) }
  assert.equal(resolveSessionPrompt({ get: (n) => (n === 'sessionController' ? controller : undefined) }), controller)
})

test('callSessionPrompt passes a real AbortSignal (host facade calls throwIfAborted)', async () => {
  const signals = []
  const controller = {
    prompt: async (request, signal) => {
      signal.throwIfAborted()
      signals.push(signal)
      assert.equal(request.sessionId, 'session-x')
      return { accepted: true }
    },
  }
  const result = await callSessionPrompt(controller, {
    sessionId: 'session-x',
    mode: 'queue',
    requestId: 'req-1',
    content: [{ type: 'text', text: 'hi' }],
  })
  assert.deepEqual(result, { accepted: true })
  assert.equal(signals.length, 1)
  assert.equal(signals[0].aborted, false)
})

test('deliverWake calls promptFn once and reports delivered ids on acceptance', async () => {
  const calls = []
  const result = await deliverWake({
    messages: [
      { id: 'a', kind: 'message', text: 'one' },
      { id: 'b', kind: 'status', text: 'two' },
    ],
    sessionId: 'session-x',
    promptFn: async (sessionId, text, mode) => {
      calls.push({ sessionId, text, mode })
      return { accepted: true }
    },
  })
  assert.equal(calls.length, 1)
  assert.equal(calls[0].sessionId, 'session-x')
  assert.equal(calls[0].mode, 'queue')
  assert.ok(calls[0].text.includes('one'))
  assert.deepEqual(result.delivered, ['a', 'b'])
})

test('deliverWake delivers nothing when the host prompt is rejected', async () => {
  const result = await deliverWake({
    messages: [{ id: 'a', kind: 'message', text: 'one' }],
    sessionId: 'session-x',
    promptFn: async () => ({ ok: false, error: { code: 'session/agent-busy' } }),
  })
  assert.deepEqual(result.delivered, [])
})

test('normalizeSessionId drops the session- prefix and case', () => {
  assert.equal(normalizeSessionId('session-C2337AE9-x'), 'c2337ae9-x')
  assert.equal(normalizeSessionId(' c2337ae9-x '), 'c2337ae9-x')
  assert.equal(normalizeSessionId(null), '')
})

test('targetDshSession prefers explicit ref.session, then route pair, then apaSession pair', () => {
  const pairs = [
    { id: 'ru', project: 'ru-zh-cards', apaSession: 'apa-111', dshSession: 'session-dsh-111' },
    { id: 'photo', project: 'raw-ps-2026-isolated', apaSession: 'apa-222', dshSession: 'session-dsh-222' },
  ]
  assert.equal(targetDshSession({ ref: { session: 'session-dsh-222' } }, pairs), 'session-dsh-222')
  assert.equal(targetDshSession({ ref: { project: 'raw-ps-2026-isolated' } }, pairs), 'session-dsh-222')
  assert.equal(targetDshSession({ ref: { apaSession: 'apa-111' } }, pairs), 'session-dsh-111')
  assert.equal(targetDshSession({ ref: {} }, pairs), null)
  assert.equal(targetDshSession({}, pairs), null)
})

test('filterForSession isolates sessions and keeps unaddressed mail for the default lead only', () => {
  const pairs = [
    { id: 'ru', project: 'ru-zh-cards', apaSession: 'apa-111', dshSession: 'session-dsh-111' },
    { id: 'photo', project: 'raw-ps-2026-isolated', apaSession: 'apa-222', dshSession: 'session-dsh-222' },
  ]
  const messages = [
    { id: 'legacy', ref: {} },
    { id: 'ru-1', ref: { session: 'session-dsh-111' } },
    { id: 'photo-1', ref: { project: 'raw-ps-2026-isolated', apaSession: 'apa-222' } },
    { id: 'photo-2', ref: { session: 'dsh-222' } },
  ]
  assert.deepEqual(
    filterForSession(messages, 'session-dsh-111', pairs, 'session-dsh-111').map((m) => m.id),
    ['legacy', 'ru-1'],
  )
  assert.deepEqual(
    filterForSession(messages, 'session-dsh-222', pairs, 'session-dsh-111').map((m) => m.id),
    ['photo-1', 'photo-2'],
  )
})

test('deliverWake with no messages never calls promptFn', async () => {
  let called = 0
  const result = await deliverWake({
    messages: [],
    sessionId: 'session-x',
    promptFn: async () => { called += 1; return { accepted: true } },
  })
  assert.equal(called, 0)
  assert.deepEqual(result.delivered, [])
})
