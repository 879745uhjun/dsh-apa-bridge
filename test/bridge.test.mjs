import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  applyProgress,
  buildInventory,
  composeState,
  makeMessage,
  parseMessages,
  unreadMessages,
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
