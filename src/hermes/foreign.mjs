/**
 * Shows an open chat a turn another client started on the same DSH session.
 *
 * The gateway streams a turn only when the phone starts it with
 * `prompt.submit` (`turn.mjs`). A prompt typed into the DSH web UI, the CLI or
 * another phone runs on the same DSH session, and before this module a Hermex
 * chat open on that session showed nothing until it was reopened: no prompt,
 * no reply, and a resume that reported `running: true` left the chat "Working"
 * because nothing ever said the turn ended.
 *
 * Hermex 2.5 handles such a turn (#1881) with the frames it already knows,
 * and expects no special one (`HermesChatTurnCoordinator.swift`, v2.5.0):
 *
 * - `message.start` that this chat neither sent nor queued begins the turn
 *   with no prompt bubble (`:994-1013`). A non-empty `payload.turn_id` marks
 *   the host as running the turn (`:995`), so the turn ends only once both
 *   `message.complete` and `session.info {running: false}` arrive
 *   (`:1161-1172`, `:1206-1208`).
 * - The prompt is never carried in a frame. On that `message.start` the client
 *   reads the newest transcript rows once (`showSavedPrompt`, `:1360-1374`)
 *   and slots in the prompt only if exactly one unseen user row is there
 *   (`ChatViewModel.swift:7661-7666`). So `message.start` is published only
 *   once DSH has appended the turn's `user/message`, which `session/follow`
 *   delivers after the event is in the log. No prompt text is ever put in a
 *   frame.
 * - A turn nobody prompted (a goal round, a subagent reporting back) gets no
 *   `message.start`: the client would take the phone's own last message for
 *   the prompt and show it a second time. It gets the running `session.info`
 *   only, and its first output opens the turn (`ensureTurn`).
 * - `message.delta`, `reasoning.delta`, `tool.start` and `tool.complete` stream
 *   the reply exactly as for the phone's own turn, and `message.complete`'s
 *   `text` is what was streamed, so `hermesTurnDidComplete`
 *   (`ChatViewModel.swift:7675-7682`) has nothing to append.
 *
 * One follower (`session/follow`) runs per DSH session that a socket has open,
 * meaning resumed or created on it. Hermex shares one socket across chats and
 * sends no `session.close` when a chat is left (only to delete a session,
 * `HermesSessionActions.swift:155`), so each socket keeps only its most recently
 * opened sessions (`maxPerConnection`). A socket that closes releases its own.
 * A follower no socket holds stops at once. If it is following another
 * client's turn, it stops when DSH ends that turn instead, so the turn's end
 * still reaches the replay ring for a phone that reconnects.
 *
 * The phone's own turns are not shown twice. The runner counts the turns it
 * starts (`serialOf`). A DSH turn is the phone's own when it begins while the
 * runner is starting or running a turn for a client id that resolves to this
 * DSH session, and the follower has not yet seen DSH end the DSH turn that
 * runner turn drove. Every other turn belongs to another client.
 *
 * Frames are published under every client id the open sockets hold for the
 * DSH session (a promoted `dsh-draft-…` id, or the stored id from the list), so
 * they reach the replay ring (`session.events.since`) the chat reads.
 *
 * @module dsh-hermes-facade/src/hermes/foreign
 */

import { withoutApprovals } from './approvals.mjs'
import { normaliseEvent, toolImageOf } from '../map.mjs'
import { publishSessionsChanged } from './events.mjs'
import { usageOf } from './shapes.mjs'

/** Sessions one socket keeps followed: the chats it opened most recently. */
const DEFAULT_PER_CONNECTION = 4

/**
 * Opening window of the follow. Only the projections and the newest records
 * are read (to see whether a turn is open), so the window is kept small. It
 * stops at a turn start, so a record scan can find the open turn when the
 * projection is missing.
 */
const OPENING = { maxMessages: 4, turnWindow: { minMessages: 1, minTurns: 1 } }

/** Shortest and longest wait before reopening a follow that failed or ended. */
const RETRY_MIN_MS = 500
const RETRY_MAX_MS = 15000

/**
 * Parse a tool-call argument payload into an object.
 * @param {unknown} value raw arguments (DSH stores a JSON string).
 * @returns {object} parsed arguments.
 */
function argsOf(value) {
  if (value !== null && typeof value === 'object') return value
  if (typeof value === 'string' && value.length > 0) {
    try {
      const parsed = JSON.parse(value)
      return parsed !== null && typeof parsed === 'object' ? parsed : {}
    } catch {
      return {}
    }
  }
  return {}
}

/**
 * Epoch seconds of a DSH event time (milliseconds), or now.
 * @param {unknown} time event time.
 * @returns {number} seconds.
 */
function secondsOf(time) {
  return Number.isFinite(time) && time > 0 ? Math.floor(time / 1000) : Math.floor(Date.now() / 1000)
}

/**
 * The turn open in a follow snapshot, or null.
 *
 * `turnBoundary` is the agent's projection of turn boundaries
 * (`dsh-agent/src/projection.ts`): `openTurnStartSeq` is null between turns.
 * Without it, the newest records are scanned, and then the snapshot's active
 * assistant attempt is checked.
 *
 * @param {object} snapshot `snapshot` frame.
 * @returns {{turn: number|undefined, time: number|undefined}|null} open turn.
 */
export function openTurnOf(snapshot) {
  const boundary = snapshot?.projections?.values?.turnBoundary
  if (boundary !== null && typeof boundary === 'object' && 'openTurnStartSeq' in boundary) {
    if (boundary.openTurnStartSeq === null || boundary.openTurnStartSeq === undefined) return null
    const start = (Array.isArray(snapshot.records) ? snapshot.records : [])
      .map(record => record?.event)
      .find(event => event?.type === 'turn/start' && event.seq === boundary.openTurnStartSeq)
    return {
      turn: Number.isSafeInteger(boundary.lastTurn) ? boundary.lastTurn : undefined,
      time: start?.time,
    }
  }
  const records = Array.isArray(snapshot?.records) ? snapshot.records : []
  for (let index = records.length - 1; index >= 0; index -= 1) {
    const event = records[index]?.event
    if (event?.type === 'turn/end') return null
    if (event?.type === 'turn/start') return { turn: event.data?.turn, time: event.time }
  }
  const attempt = snapshot?.assistantStream?.activeAttempt
  if (attempt !== null && typeof attempt === 'object') return { turn: attempt.turn, time: undefined }
  return null
}

/**
 * Create the foreign-turn follower set.
 * @param {object} options options.
 * @param {object} options.host DSH adapter (`follow`, `cancel`, `sessionUsage`).
 * @param {object} options.hub event hub.
 * @param {object} options.runner turn runner (`active`, `starting`, `serialOf`, `drain`, `publishCompaction`).
 * @param {object} options.sessions draft map (`resolve`, `isDraft`).
 * @param {(backendId: string) => Promise<object>} options.infoOf session.info fields without `running`.
 * @param {number} [options.maxPerConnection] sessions one socket keeps followed.
 * @param {(path: string) => Promise<string|undefined>} [options.loadableImage] the
 *   path when the app may download it, for a tool row's `image_path`.
 * @param {object} [options.logger] logger.
 * @returns {object} follower set.
 */
export function createForeignTurns({
  host,
  hub,
  runner,
  sessions,
  infoOf,
  maxPerConnection = DEFAULT_PER_CONNECTION,
  loadableImage = async () => undefined,
  logger = console,
}) {
  /** connection -> client ids it opened, oldest first. */
  const held = new Map()
  /** DSH session id -> follower. */
  const followers = new Map()

  /**
   * Whether a client id names a DSH session yet (an unpromoted draft does not).
   * @param {string} clientId client id.
   * @returns {boolean} backed.
   */
  function isBacked(clientId) {
    return !(sessions.isDraft(clientId) && sessions.resolve(clientId) === clientId)
  }

  /**
   * The client ids open sockets hold for one DSH session.
   * @param {string} backendId DSH session id.
   * @returns {string[]} client ids.
   */
  function idsOf(backendId) {
    const ids = new Set()
    for (const list of held.values()) {
      for (const id of list) if (isBacked(id) && sessions.resolve(id) === backendId) ids.add(id)
    }
    return [...ids]
  }

  /**
   * The runner turn a DSH turn that is beginning belongs to, if any.
   *
   * The runner's turn is identified by its client id and serial. Once DSH has
   * ended the DSH turn that runner turn drove, the same serial can no longer
   * claim a turn, so a stale `active` entry (left between DSH's `turn/end` and
   * the pump's `finally`) cannot claim the next turn, another client's.
   *
   * @param {object} follower follower.
   * @returns {string|undefined} the runner turn's token, or undefined for a foreign turn.
   */
  function ownToken(follower) {
    for (const key of new Set([...runner.active.keys(), ...runner.starting])) {
      if (sessions.resolve(key) !== follower.backendId) continue
      const token = key + ':' + runner.serialOf(key)
      if (token !== follower.endedOwn) return token
    }
    return undefined
  }

  /**
   * Publish one frame of the followed turn under every id it is shown on.
   * @param {object} turn turn state.
   * @param {string} type event type.
   * @param {object|((id: string) => object)} payload payload, or a builder per id.
   * @returns {void}
   */
  function publish(turn, type, payload) {
    for (const id of turn.ids) hub.publish(type, typeof payload === 'function' ? payload(id) : payload, id)
  }

  /**
   * Begin tracking a turn: decide whose it is.
   * @param {object} follower follower.
   * @param {number|undefined} turnNumber DSH turn number.
   * @param {number|undefined} time DSH event time (ms).
   * @returns {object} turn state.
   */
  function begin(follower, turnNumber, time) {
    const token = ownToken(follower)
    const own = token !== undefined
    const ids = own ? [] : idsOf(follower.backendId)
    follower.turn = {
      kind: own ? 'own' : ids.length > 0 ? 'foreign' : 'ignored',
      token,
      number: turnNumber,
      startedAt: secondsOf(time),
      ids,
      announced: false,
      prompted: false,
      started: false,
      info: undefined,
      text: '',
      toolNames: new Map(),
      toolImages: new Map(),
    }
    return follower.turn
  }

  /**
   * The session.info fields for a turn's frames, never throwing.
   * @param {object} follower follower.
   * @returns {Promise<object>} info.
   */
  async function infoFor(follower) {
    try { return await infoOf(follower.backendId) } catch { return { session_id: follower.backendId } }
  }

  /**
   * Show the phone a foreign turn: running info, then `message.start` if someone prompted it.
   *
   * `turn_id` makes the client wait for `session.info {running: false}` as well
   * as `message.complete` (`HermesChatTurnCoordinator.swift:995`). `session.info`
   * comes first, as for the phone's own turn, so the turn takes DSH's start
   * time as its identity (`:1164-1167`).
   *
   * @param {object} follower follower.
   * @param {object} turn turn state.
   * @returns {Promise<void>} resolves once published.
   */
  async function announce(follower, turn) {
    if (turn.kind !== 'foreign') return
    if (!turn.announced) await showRunning(follower, turn)
    // Later than the first output it would end the turn that output opened.
    if (!turn.prompted || turn.started) return
    turn.started = true
    const turnId = follower.backendId + ':' + (turn.number ?? turn.startedAt)
    for (const id of turn.ids) hub.publish('message.start', { role: 'assistant', turn_id: turnId }, id)
  }

  /**
   * Mark a foreign turn running on the phone, so it can be stopped, a prompt
   * sent meanwhile is queued, and a failure before any output is shown.
   * @param {object} follower follower.
   * @param {object} turn turn state.
   * @returns {Promise<void>} resolves once published.
   */
  async function showRunning(follower, turn) {
    turn.announced = true
    turn.info = await infoFor(follower)
    for (const id of turn.ids) {
      // Pin the replay ring at the turn's first frame, as the runner does, so a
      // phone that reconnects mid-turn replays it without a hole.
      hub.beginTurn?.(id)
      hub.publish('session.info', { ...turn.info, session_id: id, running: true, turn_started_at: turn.startedAt }, id)
    }
    turn.info = withoutApprovals(turn.info)
    publishSessionsChanged(hub)
  }

  /**
   * Adopt a foreign turn that was already running when the follow opened.
   *
   * The phone learned of it from `session.resume` (`running: true`), which
   * begins a turn on the client from the running snapshot
   * (`HermesChatTurnCoordinator.swift:1228-1253`), so no `message.start` is
   * sent: it would end that turn and begin a second one. Only the running info
   * is repeated. If the resume read missed the turn, the next delta still
   * begins one (`ensureTurn`). From here the turn streams and ends as usual.
   *
   * @param {object} follower follower.
   * @param {object} turn turn state.
   * @returns {Promise<void>} resolves once published.
   */
  async function adopt(follower, turn) {
    if (turn.kind !== 'foreign') return
    turn.announced = true
    turn.started = true
    turn.info = await infoFor(follower)
    for (const id of turn.ids) {
      hub.beginTurn?.(id)
      hub.publish('session.info', { ...turn.info, session_id: id, running: true, turn_started_at: turn.startedAt }, id)
    }
    turn.info = withoutApprovals(turn.info)
    publishSessionsChanged(hub)
  }

  /**
   * End a shown foreign turn the way DSH ended it.
   *
   * The statuses are the runner's: `complete`, `interrupted` for a stop, and
   * `error` with DSH's reason. `session.info {running: false}` follows, since
   * the client waits for it once it was told the turn runs.
   *
   * @param {object} follower follower.
   * @param {{status: string, message?: string}} outcome DSH outcome (`turnOutcomeOf`).
   * @returns {Promise<void>} resolves once published.
   */
  async function finish(follower, outcome) {
    const turn = follower.turn
    follower.turn = null
    if (turn !== null && turn.kind === 'own') follower.endedOwn = turn.token
    if (turn === null || turn.kind !== 'foreign' || !turn.announced) return
    let usage = {}
    if (outcome.status === 'completed' && typeof host.sessionUsage === 'function') {
      try { usage = usageOf(await host.sessionUsage(follower.backendId)) } catch { usage = {} }
    }
    const complete = outcome.status === 'cancelled'
      ? { status: 'interrupted', text: turn.text }
      : outcome.status === 'failed'
        ? { status: 'error', text: String(outcome.message ?? 'The turn failed.') }
        : { status: 'complete', text: turn.text, ...(Object.keys(usage).length > 0 ? { usage } : {}) }
    publish(turn, 'message.complete', complete)
    publish(turn, 'session.info', id => ({ ...turn.info, session_id: id, running: false }))
    for (const id of turn.ids) hub.endTurn?.(id)
    publishSessionsChanged(hub)
    // A prompt the phone sent while this turn ran was queued; it runs now.
    for (const id of turn.ids) runner.drain?.(id)
  }

  /**
   * Apply one follow frame.
   *
   * Only DSH's `turn/start`, or a snapshot that shows an open turn, begins a
   * turn. Output outside a bracketed turn, such as a message injected while the
   * session is idle, therefore never starts a turn on the phone that nothing
   * would end.
   *
   * @param {object} follower follower.
   * @param {object} frame `snapshot`, `event` or `assistant-stream` frame.
   * @returns {Promise<void>} resolves once published.
   */
  async function apply(follower, frame) {
    if (frame?.type === 'snapshot') {
      const open = openTurnOf(frame)
      const turn = follower.turn
      if (turn !== null && turn.kind === 'own') {
        // The phone's own turn is the runner's to end; forgetting it here lets
        // its remaining frames claim it again without marking it ended.
        follower.turn = null
      } else if (turn !== null) {
        // Reopened after a failed stream: the turn being followed either still
        // runs or ended while the stream was down. Its end is read from the
        // snapshot's records when they hold it.
        if (open !== null && (open.turn === undefined || turn.number === undefined || open.turn === turn.number)) return
        const ended = (Array.isArray(frame.records) ? frame.records : [])
          .map(record => record?.event)
          .find(event => event?.type === 'turn/end' && (turn.number === undefined || event.data?.turn === turn.number))
        await finish(follower, ended === undefined ? { status: 'completed' } : normaliseEvent(ended).data.outcome)
      }
      if (open !== null) await adopt(follower, begin(follower, open.turn, open.time))
      return
    }
    if (frame?.type === 'assistant-stream') {
      const inner = frame.frame
      if (inner?.type !== 'chunk') return
      const chunk = inner.chunk ?? {}
      const text = typeof chunk.text === 'string' ? chunk.text : ''
      if (text.length === 0) return
      const turn = follower.turn
      if (turn === null || turn.kind !== 'foreign') return
      await announce(follower, turn)
      turn.started = true
      if (chunk.type === 'text-delta' || chunk.type === 'text') {
        turn.text += text
        publish(turn, 'message.delta', { text })
      } else if (chunk.type === 'reasoning-delta' || chunk.type === 'reasoning') {
        publish(turn, 'reasoning.delta', { text })
      }
      return
    }
    if (frame?.type !== 'event') return
    const raw = frame.event ?? {}
    switch (raw.type) {
      case 'turn/start': {
        // A turn/start with a turn still open means its end was never seen.
        if (follower.turn !== null) await finish(follower, { status: 'completed' })
        begin(follower, raw.data?.turn, raw.time)
        return
      }
      case 'turn/end': {
        const turn = follower.turn
        if (turn === null) return
        await finish(follower, normaliseEvent(raw).data.outcome)
        return
      }
      case 'user/message': {
        // DSH logs what it injects (a subagent's report, the time) as a user
        // message too; only kind "user" or none is somebody's prompt.
        const turn = follower.turn
        if (turn === null) return
        // The prompt is now in the log, so the client's one transcript read at
        // message.start finds it.
        if (['user', undefined].includes(raw.data?.source?.kind)) turn.prompted = true
        await announce(follower, turn)
        return
      }
      case 'tool/call': {
        const turn = follower.turn
        if (turn === null || turn.kind !== 'foreign') return
        await announce(follower, turn)
        turn.started = true
        const event = normaliseEvent(raw)
        const toolId = String(event.data.callId ?? '')
        const name = String(event.data.name ?? '')
        if (toolId.length > 0) turn.toolNames.set(toolId, name)
        publish(turn, 'tool.start', { name, args: argsOf(event.data.arguments), ...(toolId.length > 0 ? { tool_id: toolId } : {}) })
        return
      }
      case 'tool/result': {
        const turn = follower.turn
        if (turn === null || turn.kind !== 'foreign') return
        await announce(follower, turn)
        turn.started = true
        const event = normaliseEvent(raw)
        const toolId = String(event.data.callId ?? '')
        const path = toolImageOf(raw, turn.toolImages)
        const image = path === undefined ? undefined : await loadableImage(path)
        publish(turn, 'tool.complete', {
          name: turn.toolNames.get(toolId) ?? '',
          ...(toolId.length > 0 ? { tool_id: toolId } : {}),
          result: String(event.data.preview ?? ''),
          ...(event.data.isError === true ? { is_error: true } : {}),
          ...(image === undefined ? {} : { image_path: image }),
        })
        return
      }
      case 'tool/ptc-dispatch': {
        // Only remembered: the image belongs to the program's own row.
        if (follower.turn !== null) toolImageOf(raw, follower.turn.toolImages)
        return
      }
      case 'assistant/message': {
        const turn = follower.turn
        if (turn === null || turn.kind !== 'foreign') return
        await announce(follower, turn)
        turn.started = true
        const event = normaliseEvent(raw)
        // The chat stream's safety net: a reply whose chunks never arrived is
        // still delivered once, from the settled message.
        if (turn.text.length === 0 && typeof event.data.text === 'string' && event.data.text.length > 0) {
          turn.text = event.data.text
          publish(turn, 'message.delta', { text: event.data.text })
        }
        if (typeof host.sessionUsage === 'function') {
          try {
            const usage = usageOf(await host.sessionUsage(follower.backendId))
            if (Object.keys(usage).length > 0) publish(turn, 'session.usage', { usage })
          } catch { /* usage is advisory */ }
        }
        return
      }
      case 'session/title': {
        const turn = follower.turn
        if (turn === null || turn.kind !== 'foreign' || typeof raw.data?.title !== 'string' || raw.data.title.length === 0) return
        publish(turn, 'session.title', id => ({ session_id: id, title: raw.data.title }))
        return
      }
      case 'compaction/start':
      case 'compaction/end': {
        const turn = follower.turn
        if (turn === null || turn.kind !== 'foreign' || !turn.announced) return
        const phase = raw.type === 'compaction/start' ? 'start' : 'end'
        const error = typeof raw.data?.error === 'string' && raw.data.error.length > 0 ? raw.data.error : undefined
        for (const id of turn.ids) runner.publishCompaction?.(id, { phase, ...(error === undefined ? {} : { error }) })
        return
      }
      default:
    }
  }

  /**
   * Whether a follower that no socket holds may stop now.
   * @param {object} follower follower.
   * @returns {boolean} may stop.
   */
  function idle(follower) {
    return idsOf(follower.backendId).length === 0
      && !(follower.turn !== null && follower.turn.kind === 'foreign' && follower.turn.announced)
  }

  /**
   * Stop one follower.
   * @param {object} follower follower.
   * @returns {void}
   */
  function stop(follower) {
    if (followers.get(follower.backendId) === follower) followers.delete(follower.backendId)
    follower.controller.abort()
  }

  /**
   * Follow one DSH session until stopped, reopening a stream that fails.
   * @param {object} follower follower.
   * @returns {Promise<void>} resolves when stopped.
   */
  async function run(follower) {
    const { signal } = follower.controller
    let wait = RETRY_MIN_MS
    while (!signal.aborted) {
      try {
        for await (const frame of host.follow(follower.backendId, { signal, ...OPENING })) {
          if (signal.aborted) return
          wait = RETRY_MIN_MS
          await apply(follower, frame)
          if (idle(follower)) { stop(follower); return }
        }
      } catch (error) {
        if (signal.aborted) return
        logger.warn?.('hermes-gateway: foreign-turn follow failed: ' + String(error?.message ?? error))
      }
      if (signal.aborted) return
      await new Promise(resolve => {
        const timer = setTimeout(resolve, wait)
        signal.addEventListener('abort', () => { clearTimeout(timer); resolve() }, { once: true })
      })
      wait = Math.min(wait * 2, RETRY_MAX_MS)
    }
  }

  /**
   * Follow a DSH session if no follower runs yet.
   * @param {string} backendId DSH session id.
   * @returns {void}
   */
  function ensure(backendId) {
    if (followers.has(backendId)) return
    const follower = { backendId, controller: new AbortController(), turn: null, endedOwn: undefined }
    followers.set(backendId, follower)
    void run(follower)
  }

  /**
   * Stop a DSH session's follower if no socket holds it any more.
   * @param {string} backendId DSH session id.
   * @returns {void}
   */
  function reconcile(backendId) {
    const follower = followers.get(backendId)
    if (follower !== undefined && idle(follower)) stop(follower)
  }

  /**
   * A socket opened (resumed or created) a session.
   * @param {object} connection websocket connection.
   * @param {string} clientId id the phone holds.
   * @returns {void}
   */
  function open(connection, clientId) {
    const id = String(clientId ?? '')
    if (id.length === 0) return
    let list = held.get(connection)
    if (list === undefined) {
      list = []
      held.set(connection, list)
    }
    const index = list.indexOf(id)
    if (index !== -1) list.splice(index, 1)
    list.push(id)
    while (list.length > maxPerConnection) {
      const evicted = list.shift()
      if (isBacked(evicted)) reconcile(sessions.resolve(evicted))
    }
    if (isBacked(id)) ensure(sessions.resolve(id))
  }

  /**
   * A session may have just got a DSH id (a draft's first prompt): follow it if
   * a socket holds it.
   * @param {string} clientId id the phone holds.
   * @returns {void}
   */
  function refresh(clientId) {
    const id = String(clientId ?? '')
    if (!isBacked(id)) return
    for (const list of held.values()) {
      if (list.includes(id)) { ensure(sessions.resolve(id)); return }
    }
  }

  /**
   * A socket closed: release what it held.
   * @param {object} connection websocket connection.
   * @returns {void}
   */
  function release(connection) {
    const list = held.get(connection)
    held.delete(connection)
    for (const id of list ?? []) if (isBacked(id)) reconcile(sessions.resolve(id))
  }

  /**
   * A chat was deleted: no socket holds it, and nothing reopens its stream.
   * Called before its draft is forgotten, which ends the id mapping.
   * @param {string} backendId DSH session id.
   * @returns {void}
   */
  function forget(backendId) {
    for (const [connection, list] of held) {
      held.set(connection, list.filter(id => sessions.resolve(id) !== backendId))
    }
    const follower = followers.get(backendId)
    if (follower !== undefined) stop(follower)
  }

  /**
   * The shown foreign turn of a client id, if any.
   * @param {string} clientId id the phone holds.
   * @returns {{follower: object, turn: object}|undefined} turn.
   */
  function shownTurn(clientId) {
    const follower = followers.get(sessions.resolve(String(clientId)))
    const turn = follower?.turn
    if (turn === null || turn === undefined || turn.kind !== 'foreign' || !turn.announced) return undefined
    return { follower, turn }
  }

  /**
   * Whether another client's turn is running on the session a client id names.
   * @param {string} clientId id the phone holds.
   * @returns {boolean} busy.
   */
  function isActive(clientId) {
    return shownTurn(clientId) !== undefined
  }

  /**
   * Client ids showing another client's turn, for session.active_list.
   * @returns {string[]} ids.
   */
  function activeIds() {
    const ids = []
    for (const follower of followers.values()) {
      const turn = follower.turn
      if (turn !== null && turn.kind === 'foreign' && turn.announced) ids.push(...turn.ids)
    }
    return ids
  }

  /**
   * Stop another client's turn from the phone. DSH ends the turn as cancelled,
   * and that `turn/end` is what ends it on the phone.
   * @param {string} clientId id the phone holds.
   * @returns {Promise<object|undefined>} the interrupt reply, or undefined when no such turn runs.
   */
  async function interrupt(clientId) {
    const shown = shownTurn(clientId)
    if (shown === undefined || typeof host.cancel !== 'function') return undefined
    await host.cancel(shown.follower.backendId)
    return { status: 'interrupted', interrupted: true }
  }

  /**
   * Stop every follower (gateway close).
   * @returns {void}
   */
  function dispose() {
    held.clear()
    for (const follower of [...followers.values()]) stop(follower)
  }

  /**
   * The id a socket knows a DSH session by: the one it opened last.
   * @param {object} connection websocket connection.
   * @param {string} backendId DSH session id.
   * @returns {string|undefined} client id.
   */
  function heldId(connection, backendId) {
    return (held.get(connection) ?? []).findLast(id => isBacked(id) && sessions.resolve(id) === backendId)
  }

  return { open, refresh, release, forget, idsOf, heldId, isActive, activeIds, interrupt, dispose, followers }
}
