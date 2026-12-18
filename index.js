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
 *   POST /apa-bridge/wake              {sessionId?, text?, mode?, dryRun?}
 *     Deliver unread Apa -> DSH messages to a session WITHOUT the user typing:
 *     calls the Host sessionController.prompt() queue admission, then acks.
 *     Enabled by default; set DSH_APA_BRIDGE_WAKE=0 to disable. dryRun=true only reports.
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
  wake: ROUTE_PREFIX + '/wake',
}

/** Default lead session the wake route delivers to (overridable per call). */
export const DEFAULT_LEAD_SESSION_ID = 'session-c2337ae9-d463-4f06-83fd-948c32ad88a1'

/** Wake delivery is ON by default; set DSH_APA_BRIDGE_WAKE=0 to disable explicitly. */
export function wakeEnabled(env = process.env) {
  return env.DSH_APA_BRIDGE_WAKE !== '0'
}

/**
 * Compose the single prompt text delivered to the target session.
 * Prefixed so the receiving agent knows it arrived via the Apa bridge and
 * where the full record lives, instead of looking like a typed user prompt.
 */
export function composeWakeText(messages) {
  const lines = (messages ?? []).map(
    (m) => `- [${m.id}] (${m.kind ?? 'message'}) ${String(m.text ?? '').trim()}`,
  )
  return [
    '[Apa bridge 自动投递] 有新的 Apa 消息到达，请按协同约定接续工作，不要等用户再发消息：',
    ...lines,
    '（完整原文见 ~/.dsh/apa-bridge/to-dsh.jsonl；规则见 SKILL.md）',
  ].join('\n')
}

/**
 * Resolve the Host sessionController prompt admission, if this composition
 * exposes it. Returns null when unavailable so the caller can report it
 * instead of throwing (the bridge must never crash the host).
 */
export function resolveSessionPrompt(ctx) {
  try {
    const controller = typeof ctx?.get === 'function' ? ctx.get('sessionController') : undefined
    return typeof controller?.prompt === 'function' ? controller : null
  } catch {
    return null
  }
}

/**
 * Deliver already-collected unread messages to one session through the Host
 * prompt admission (queue mode: never interrupts a running turn).
 * `promptFn(sessionId, text, mode)` is injected so this stays unit-testable.
 * Returns { delivered: [ids], text } — callers ack only on success.
 */
export async function deliverWake({ messages, sessionId, promptFn, mode = 'queue' }) {
  const list = Array.isArray(messages) ? messages : []
  if (list.length === 0) return { delivered: [], text: '' }
  const text = composeWakeText(list)
  const outcome = await promptFn(sessionId, text, mode)
  const accepted = outcome?.accepted === true || outcome?.ok === true || outcome === true
  return { delivered: accepted ? list.map((m) => m.id) : [], text }
}

/**
 * Call the Host sessionController facade prompt admission.
 * The facade signature is prompt(request, signal): it calls
 * signal.throwIfAborted() first and builds the durable message source
 * ({ kind: 'user', rpcId: request.requestId }) itself, so callers must pass
 * a real AbortSignal — a plain source object as second argument throws.
 */
export function callSessionPrompt(controller, request) {
  return controller.prompt(request, new AbortController().signal)
}

/** Normalize a session id for comparison: trim, lowercase, drop the DSH `session-` prefix. */
export function normalizeSessionId(id) {
  if (typeof id !== 'string') return ''
  const trimmed = id.trim().toLowerCase()
  return trimmed.startsWith('session-') ? trimmed.slice('session-'.length) : trimmed
}

function firstString(values) {
  for (const value of values) {
    if (typeof value === 'string' && value.trim() !== '') return value.trim()
  }
  return null
}

/** Find the routes.json pair for a message route key (route id or project name). */
export function pairForRouteKey(pairs, routeKey) {
  if (!routeKey) return null
  const key = String(routeKey).trim().toLowerCase()
  return (pairs ?? []).find((p) =>
    [p?.id, p?.project].some((v) => typeof v === 'string' && v.trim().toLowerCase() === key),
  ) ?? null
}

/** Project/route key a message belongs to, when it carries one. */
export function messageRouteKey(message) {
  return firstString([
    message?.routeId,
    message?.ref?.routeId,
    typeof message?.ref?.route === 'string' ? message.ref.route : null,
    message?.ref?.project,
  ])
}

/**
 * Which DSH session a to-dsh message is addressed to (null = unaddressed).
 * Explicit fields win; then the routes.json pair for its route/project;
 * then the pair whose apaSession the message references.
 */
export function targetDshSession(message, pairs = []) {
  const explicit = firstString([
    message?.to?.dshSession,
    message?.dshSession,
    message?.route?.dshSession,
    message?.ref?.dshSession,
    message?.ref?.session,
    message?.ref?.targetSession,
  ])
  if (explicit) return explicit
  const pair = pairForRouteKey(pairs, messageRouteKey(message))
  if (pair?.dshSession) return pair.dshSession
  const apaRef = firstString([message?.ref?.apaSession, message?.apaSession])
  if (apaRef) {
    const byApa = (pairs ?? []).find(
      (p) => normalizeSessionId(p?.apaSession) === normalizeSessionId(apaRef),
    )
    if (byApa?.dshSession) return byApa.dshSession
  }
  return null
}

/**
 * Messages a wake delivery to `sessionId` may include: explicitly addressed
 * to it, or unaddressed legacy messages when it is the default lead session.
 * Messages addressed to other sessions stay unread for their own wake call.
 */
export function filterForSession(messages, sessionId, pairs = [], defaultSessionId = DEFAULT_LEAD_SESSION_ID) {
  const wanted = normalizeSessionId(sessionId)
  const isDefault = wanted === normalizeSessionId(defaultSessionId)
  return (messages ?? []).filter((message) => {
    const target = targetDshSession(message, pairs)
    if (target) return normalizeSessionId(target) === wanted
    return isDefault
  })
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
    routes: join(dir, 'routes.json'),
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
        if (route === ROUTES.wake) {
          if (!wakeEnabled()) {
            sendJson(response, 403, {
              ok: false,
              error: 'wake is disabled (set DSH_APA_BRIDGE_WAKE=0 was detected; unset it or set DSH_APA_BRIDGE_WAKE=1 to enable)',
            })
            return
          }
          const sessionId =
            typeof body.sessionId === 'string' && body.sessionId.trim() !== ''
              ? body.sessionId.trim()
              : DEFAULT_LEAD_SESSION_ID
          const mode = body.mode === 'steer' ? 'steer' : 'queue'
          const controller = resolveSessionPrompt(ctx)
          if (controller === null) {
            sendJson(response, 503, {
              ok: false,
              error: 'sessionController.prompt is not available in this composition',
            })
            return
          }
          const { messages, cursor } = snapshot()
          const routesDoc = readJson(paths.routes)
          const pairs = Array.isArray(routesDoc?.pairs) ? routesDoc.pairs : []
          const inline = typeof body.text === 'string' && body.text.trim() !== ''
          const pending = inline
            ? [{ id: 'wake-inline', kind: 'message', text: body.text }]
            : filterForSession(messages, sessionId, pairs, DEFAULT_LEAD_SESSION_ID)
          const skipped = inline ? 0 : messages.length - pending.length
          if (pending.length === 0) {
            sendJson(response, 200, { ok: true, sessionId, delivered: [], cursor, skipped })
            return
          }
          if (body.dryRun === true) {
            sendJson(response, 200, {
              ok: true,
              dryRun: true,
              sessionId,
              wouldDeliver: pending.map((m) => m.id),
              skipped,
              text: composeWakeText(pending),
            })
            return
          }
          const { randomUUID: uuid } = await import('node:crypto')
          let outcome
          try {
            outcome = await deliverWake({
              messages: pending,
              sessionId,
              mode,
              promptFn: (id, text, m) =>
                callSessionPrompt(controller, {
                  sessionId: id,
                  mode: m,
                  requestId: uuid(),
                  content: [{ type: 'text', text }],
                }),
            })
          } catch (error) {
            sendJson(response, 502, {
              ok: false,
              error: 'session prompt failed',
              detail: String(error?.code ?? error?.message ?? error),
              sessionId,
            })
            return
          }
          if (outcome.delivered.length === 0) {
            sendJson(response, 502, {
              ok: false,
              error: 'session prompt was not accepted',
              sessionId,
            })
            return
          }
          // Ack only what was actually delivered: a failed wake stays unread
          // so the next call (or the user typing) still sees it.
          const current = readJson(paths.ack)
          const all = new Set(Array.isArray(current?.ids) ? current.ids : [])
          for (const id of outcome.delivered) all.add(id)
          await writeFile(paths.ack, JSON.stringify({ ids: [...all] }, null, 2) + '\n', 'utf8')
          sendJson(response, 200, {
            ok: true,
            sessionId,
            mode,
            delivered: outcome.delivered,
            acked: all.size,
          })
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
      scope.effect(() => scope.webServer.register({ kind: 'exact', auth: 'anonymous', path: route, handler: createHandler(route) }), 'apa-bridge: ' + route)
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
