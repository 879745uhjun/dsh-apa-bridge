/**
 * dsh-apa-bridge — Host half.
 *
 * A file-backed bridge between DSH and a second local agent runtime (Apa OS).
 * Both sides share one directory:
 *
 *   state.json     DSH plugin inventory + progress (written here)
 *   to-apa.jsonl   messages DSH -> Apa        (appended here)
 *   to-dsh.jsonl   messages Apa -> DSH        (read here)
 *   progress.json  per-plugin status notes    (written here)
 *   presence.json  heartbeats from both sides
 *   ack.json       message ids DSH already delivered
 *
 * HTTP routes (loopback only) let a browser or another plugin use the bridge:
 *   GET  /apa-bridge/state?since=<n>   inventory + unread messages
 *   POST /apa-bridge/send              {text, kind?, ref?}
 *   POST /apa-bridge/progress          {name, status, note?}
 *   POST /apa-bridge/ack               {ids:[...]}
 *   GET  /apa-bridge/presence
 *
 * @module dsh-apa-bridge
 */
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { appendFile, mkdir, readFile, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'

export const name = 'dsh-apa-bridge'

const ROUTE_PREFIX = '/apa-bridge'
const ROUTES = {
  state: ROUTE_PREFIX + '/state',
  send: ROUTE_PREFIX + '/send',
  progress: ROUTE_PREFIX + '/progress',
  ack: ROUTE_PREFIX + '/ack',
  presence: ROUTE_PREFIX + '/presence',
}

const MAX_BODY_BYTES = 64 * 1024
const MAX_MESSAGES = 100
const HEARTBEAT_MS = 60_000
const STATUSES = ['done', 'wip', 'blocked', 'planned']

/** A non-negative timestamp, or 0. */
function toTimestamp(value) {
  const number = Number(value)
  return Number.isFinite(number) && number > 0 ? Math.floor(number) : 0
}

/** Read one JSON file, or null when absent or malformed. */
export function readJson(path) {
  try {
    return JSON.parse(readFileSync(path, 'utf8'))
  } catch {
    return null
  }
}

/** Inventory of the plugin directories under `root`. */
export function buildInventory(root) {
  const plugins = []
  let entries = []
  try {
    entries = readdirSync(root, { withFileTypes: true })
  } catch {
    return plugins
  }
  for (const entry of entries) {
    if (!entry.isDirectory() || !entry.name.startsWith('dsh-')) continue
    const manifest = join(root, entry.name, 'package.json')
    if (!existsSync(manifest)) continue
    try {
      const pkg = JSON.parse(readFileSync(manifest, 'utf8'))
      plugins.push({
        name: typeof pkg.name === 'string' ? pkg.name : entry.name,
        dir: entry.name,
        version: typeof pkg.version === 'string' ? pkg.version : '0.0.0',
        updatedAt: toTimestamp(statSync(manifest).mtimeMs),
      })
    } catch {
      /* an unreadable manifest is simply not reported */
    }
  }
  plugins.sort((left, right) => left.name.localeCompare(right.name))
  return plugins
}

/** Parse a jsonl file into message records, skipping malformed lines. */
export function parseMessages(text) {
  const messages = []
  for (const line of text.split('\n')) {
    const trimmed = line.trim()
    if (trimmed === '') continue
    try {
      const value = JSON.parse(trimmed)
      if (value !== null && typeof value === 'object' && typeof value.id === 'string' && typeof value.text === 'string') {
        messages.push({
          id: value.id,
          from: typeof value.from === 'string' ? value.from : 'apa',
          at: toTimestamp(value.at),
          kind: typeof value.kind === 'string' ? value.kind : 'message',
          text: value.text,
          ref: value.ref !== null && typeof value.ref === 'object' ? value.ref : {},
        })
      }
    } catch {
      /* a partial trailing line is ignored until the writer finishes it */
    }
  }
  return messages
}

/** Messages not yet acknowledged, oldest first, capped. */
export function unreadMessages(messages, acked, limit = MAX_MESSAGES) {
  const seen = new Set(acked)
  return messages.filter((message) => !seen.has(message.id)).slice(0, limit)
}

/** One message record with a fresh id. */
export function makeMessage({ from, text, kind = 'message', ref = {}, now = Date.now() }) {
  return {
    id: randomUUID(),
    from,
    at: now,
    kind,
    text: String(text),
    ref: ref !== null && typeof ref === 'object' ? ref : {},
  }
}

/** Merge a progress patch into the stored map. */
export function applyProgress(progress, patch, now = Date.now()) {
  const next = { ...progress }
  const name = typeof patch?.name === 'string' ? patch.name.trim() : ''
  if (name === '') return next
  const status = STATUSES.includes(patch.status) ? patch.status : 'wip'
  next[name] = {
    status,
    note: typeof patch.note === 'string' ? patch.note.slice(0, 500) : '',
    pushed: patch.pushed === true,
    at: toTimestamp(now),
  }
  return next
}

/** Compose the state document other plugins and Apa read. */
export function composeState({ inventory, progress, now = Date.now() }) {
  return {
    from: 'dsh',
    version: 1,
    updatedAt: toTimestamp(now),
    plugins: inventory.map((plugin) => {
      const entry = progress[plugin.name]
      return {
        ...plugin,
        status: entry?.status ?? 'unknown',
        note: entry?.note ?? '',
        pushed: entry?.pushed === true,
        statusAt: entry?.at ?? 0,
      }
    }),
  }
}

function sendJson(response, status, value, extraHeaders = {}) {
  const body = JSON.stringify(value)
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-cache',
    ...extraHeaders,
  })
  response.end(body)
}

function isAcceptableOrigin(request) {
  const origin = request.headers.origin
  if (origin === undefined) return true
  if (origin === 'null') return false
  try {
    return new URL(origin).host === request.headers.host
  } catch {
    return false
  }
}

async function readBody(request) {
  const chunks = []
  let total = 0
  for await (const chunk of request) {
    total += chunk.length
    if (total > MAX_BODY_BYTES) throw new Error('body too large')
    chunks.push(chunk)
  }
  if (total === 0) return {}
  return JSON.parse(Buffer.concat(chunks).toString('utf8'))
}

function bridgeDir() {
  const override = process.env.DSH_APA_BRIDGE_DIR
  return override !== undefined && override.trim() !== '' ? override : join(homedir(), '.dsh', 'apa-bridge')
}

function pluginsRoot() {
  const override = process.env.DSH_PLUGIN_ROOT
  return override !== undefined && override.trim() !== '' ? override : 'D:/Deepseek work/workplace'
}

export function apply(ctx) {
  const dir = bridgeDir()
  const root = pluginsRoot()
  const log = (message, error) => {
    if (error === undefined) console.warn('[apa-bridge] ' + message)
    else console.warn('[apa-bridge] ' + message, error)
  }
  void mkdir(dir, { recursive: true }).catch((error) => log('cannot create bridge dir', error))

  const paths = {
    state: join(dir, 'state.json'),
    progress: join(dir, 'progress.json'),
    toApa: join(dir, 'to-apa.jsonl'),
    toDsh: join(dir, 'to-dsh.jsonl'),
    ack: join(dir, 'ack.json'),
    presenceDsh: join(dir, 'presence.dsh.json'),
    presenceApa: join(dir, 'presence.apa.json'),
  }

  function snapshot() {
    const progress = readJson(paths.progress) ?? {}
    const state = composeState({ inventory: buildInventory(root), progress })
    let text = ''
    try {
      text = readFileSync(paths.toDsh, 'utf8')
    } catch {
      text = ''
    }
    const acked = readJson(paths.ack)
    const ackList = Array.isArray(acked?.ids) ? acked.ids.filter((id) => typeof id === 'string') : []
    return { state, messages: unreadMessages(parseMessages(text), ackList), cursor: parseMessages(text).length }
  }

  async function writeState() {
    const { state } = snapshot()
    await writeFile(paths.state, JSON.stringify(state, null, 2) + '\n', 'utf8')
    return state
  }

  async function writePresence() {
    await writeFile(paths.presenceDsh, JSON.stringify({ from: 'dsh', at: Date.now(), version: 1, capabilities: ['plugins', 'sessions', 'messages'] }, null, 2) + '\n', 'utf8')
  }

  function createHandler(route) {
    return async function handle(request, response) {
      if (!isAcceptableOrigin(request)) {
        sendJson(response, 403, { ok: false, error: 'cross-origin request refused' })
        return
      }
      const method = request.method ?? 'GET'
      try {
        if (route === ROUTES.state) {
          if (method !== 'GET') {
            sendJson(response, 405, { ok: false, error: 'method not allowed' }, { allow: 'GET' })
            return
          }
          const { state, messages, cursor } = snapshot()
          sendJson(response, 200, { ok: true, state, messages, cursor })
          return
        }
        if (route === ROUTES.presence) {
          if (method !== 'GET') {
            sendJson(response, 405, { ok: false, error: 'method not allowed' }, { allow: 'GET' })
            return
          }
          sendJson(response, 200, {
            ok: true,
            presence: {
              dsh: readJson(paths.presenceDsh) ?? {},
              apa: readJson(paths.presenceApa) ?? {},
            },
          })
          return
        }
        if (method !== 'POST') {
          sendJson(response, 405, { ok: false, error: 'method not allowed' }, { allow: 'POST' })
          return
        }
        const body = await readBody(request)
        if (route === ROUTES.send) {
          if (typeof body.text !== 'string' || body.text.trim() === '') {
            sendJson(response, 400, { ok: false, error: 'text is required' })
            return
          }
          const message = makeMessage({ from: 'dsh', text: body.text, kind: body.kind, ref: body.ref })
          await appendFile(paths.toApa, JSON.stringify(message) + '\n', 'utf8')
          sendJson(response, 200, { ok: true, id: message.id })
          return
        }
        if (route === ROUTES.progress) {
          const progress = readJson(paths.progress) ?? {}
          const next = applyProgress(progress, body)
          await writeFile(paths.progress, JSON.stringify(next, null, 2) + '\n', 'utf8')
          const state = await writeState()
          sendJson(response, 200, { ok: true, state })
          return
        }
        if (route === ROUTES.ack) {
          const ids = Array.isArray(body.ids) ? body.ids.filter((id) => typeof id === 'string') : []
          const current = readJson(paths.ack)
          const all = new Set(Array.isArray(current?.ids) ? current.ids : [])
          for (const id of ids) all.add(id)
          // Append-only on purpose: the peer uses this file to prove delivery, so
          // dropping old ids would look like "never read". The file stays small
          // because ids are short and only grow with real messages.
          await writeFile(paths.ack, JSON.stringify({ ids: [...all] }, null, 2) + '\n', 'utf8')
          sendJson(response, 200, { ok: true, acked: all.size })
          return
        }
        sendJson(response, 404, { ok: false, error: 'unknown route' })
      } catch (error) {
        log('request failed', error)
        sendJson(response, 500, { ok: false, error: 'internal error' })
      }
    }
  }

  ctx.inject(['webServer'], (scope) => {
    for (const route of Object.values(ROUTES)) {
      scope.effect(() => scope.webServer.register({ kind: 'exact', path: route, handler: createHandler(route) }), 'apa-bridge: ' + route)
    }
  })

  ctx.effect(() => {
    void writeState().catch((error) => log('cannot write state', error))
    void writePresence().catch((error) => log('cannot write presence', error))
    const timer = setInterval(() => {
      void writeState().catch((error) => log('cannot write state', error))
      void writePresence().catch((error) => log('cannot write presence', error))
    }, HEARTBEAT_MS)
    return () => clearInterval(timer)
  }, 'apa-bridge: heartbeat')
}
