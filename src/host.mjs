/**
 * Host adapter: projects facade calls onto the running DeepSeek Harness.
 *
 * Everything stays in-process. There is no HTTP between the facade and the
 * agent: we hold one owner Peer, call the Typert Remotes through
 * ctx.typertGateway, and answer approvals/questions by participating in the
 * host's cordis waterfalls.
 *
 * @module dsh-hermes-facade/src/host
 */

import { randomUUID } from 'node:crypto'
import { open, readFile, readdir, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, extname, join } from 'node:path'
import { DEFAULT_INTERACTION_TIMEOUT_MS } from './config.mjs'
import { textOf, turnOutcomeOf } from './map.mjs'

/**
 * A host-local day key (`YYYY-MM-DD`), the calendar dsh-cost-meter writes.
 * @param {Date} date date.
 * @returns {string} local day key.
 */
function localDayKey(date) {
  return String(date.getFullYear()) + '-' + String(date.getMonth() + 1).padStart(2, '0') + '-' + String(date.getDate()).padStart(2, '0')
}
/**
 * Node module roots of every DSH profile.
 * @returns {Promise<string[]>} roots.
 */
async function profileModuleRoots() {
  const home = process.env.DSH_HOME || join(homedir(), '.dsh')
  const profiles = await readdir(join(home, 'profiles'), { withFileTypes: true }).catch(() => [])
  return profiles.filter(entry => entry.isDirectory()).map(entry => join(home, 'profiles', entry.name, 'node_modules'))
}

/**
 * Package directories under one node_modules root, including one scope level.
 * @param {string} root node_modules path.
 * @returns {Promise<string[]>} package dirs.
 */
async function packageDirs(root) {
  const dirs = []
  for (const entry of await readdir(root, { withFileTypes: true }).catch(() => [])) {
    if (!entry.isDirectory() || entry.name === '.bin') continue
    if (entry.name.startsWith('@')) {
      for (const nested of await readdir(join(root, entry.name), { withFileTypes: true }).catch(() => [])) {
        if (nested.isDirectory()) dirs.push(join(root, entry.name, nested.name))
      }
      continue
    }
    dirs.push(join(root, entry.name))
  }
  return dirs
}

/**
 * The one grant DeepSeek Harness's approval contract accepts
 * (`ApprovalOutcome = 'allowed-once' | 'rejected' | 'cancelled' | 'unavailable'`;
 * "allowed-once is the only grant").
 */
const APPROVAL_GRANT = 'allowed-once'

/**
 * The only tools a side question may use. The read-only preset covers files,
 * but not the network, MCP tools, other chats, goals or schedules, and a job
 * or subagent started here would outlive the answer.
 */
const ASIDE_TOOLS = new Set(['read', 'grep', 'glob', 'read_image', 'web_search', 'web_fetch'])

/** What a side chat is told before its question. */
const ASIDE_NOTE = 'This is a side question about the conversation so far. Answer it directly and briefly. '
  + 'Do not continue the earlier work and do not change anything.\n\n'

/**
 * Translate the app's four-way approval choice onto the DSH outcome vocabulary.
 *
 * Hermex offers once/session/always/deny, but DeepSeek Harness grants one
 * decision at a time: there is no host-side session or always scope. All three
 * allow choices therefore resolve the pending ask with 'allowed-once', and the
 * wider scope is remembered by the facade (see `sessionGrants`/`alwaysGrants`)
 * so later asks for the same tool are answered without a fresh card. An
 * unrecognised choice is refused rather than silently granted.
 * @param {string} choice app choice: once|session|always|deny.
 * @returns {{outcome: string, scope: string}|undefined} decision, undefined for an unknown choice.
 */
export function approvalDecision(choice) {
  switch (choice) {
    case 'once': return { outcome: APPROVAL_GRANT, scope: 'once' }
    case 'session': return { outcome: APPROVAL_GRANT, scope: 'session' }
    case 'always': return { outcome: APPROVAL_GRANT, scope: 'always' }
    case 'deny': return { outcome: 'rejected', scope: 'deny' }
    default: return undefined
  }
}

/** How long a content search may run before it answers with what it has. */
const SEARCH_DEADLINE_MS = 5_000

/** How long a model catalog read is reused before asking the host again. */
const CATALOG_TTL_MS = 15 * 1000

/** MIME type for one file path. */
function contentTypeFor(file) {
  const ext = String(file).toLowerCase().split('.').pop() ?? ''
  const map = {
    jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', gif: 'image/gif',
    webp: 'image/webp', svg: 'image/svg+xml', pdf: 'application/pdf',
    txt: 'text/plain; charset=utf-8', md: 'text/plain; charset=utf-8', json: 'application/json',
    mp4: 'video/mp4', webm: 'video/webm', mp3: 'audio/mpeg', wav: 'audio/wav',
  }
  return map[ext] ?? 'application/octet-stream'
}

/** Profile entry id of the deployment default model (`@deepseek-ai/dsh-agent-default-model`). */
const DEFAULT_MODEL_NS = 'agent-default-model'

/**
 * Effort ids one catalog model advertises.
 * @param {object|undefined} entry catalog model or group model entry.
 * @returns {string[]} effort ids, empty when the model declares none.
 */
function effortIdsOf(entry) {
  const efforts = entry?.reasoning?.efforts
  if (!Array.isArray(efforts)) return []
  return efforts
    .map(effort => (typeof effort === 'string' ? effort : String(effort?.id ?? '')))
    .filter(id => id.length > 0)
}

/**
 * Find one model in a ModelCatalog.
 * @param {object} catalog ModelCatalog value.
 * @param {string|undefined} provider provider route.
 * @param {string|undefined} model model id.
 * @returns {{provider: string, model: string, entry: object}|undefined} match.
 */
function catalogModel(catalog, provider, model) {
  const groups = Array.isArray(catalog?.groups) ? catalog.groups : []
  for (const group of groups) {
    const providerId = String(group?.id ?? group?.name ?? '')
    if (typeof provider === 'string' && provider.length > 0 && providerId !== provider) continue
    for (const entry of Array.isArray(group?.models) ? group.models : []) {
      const modelId = String(entry?.id ?? '')
      if (typeof model === 'string' && model.length > 0 && modelId !== model) continue
      return { provider: providerId, model: modelId, entry }
    }
  }
  return undefined
}

/**
 * Translate one effort id to the vocabulary a model declares.
 *
 * The iOS client ships its own level names; a level the model does not offer is
 * otherwise rejected by the adapter even though both names mean the same thing.
 * @param {string} requested effort from the client.
 * @param {string[]} supported ids the model advertises.
 * @returns {string|undefined} an offered id, or undefined when none matches.
 */
function coerceEffort(requested, supported) {
  if (!Array.isArray(supported) || supported.length === 0) return requested
  if (supported.includes(requested)) return requested
  /** Names different clients use for the same level. */
  const aliases = { none: ['off'], off: ['none'], minimal: ['low'], low: ['minimal'], xhigh: ['max'], max: ['xhigh'] }
  for (const candidate of aliases[requested] ?? []) {
    if (supported.includes(candidate)) return candidate
  }
  return undefined
}

/**
 * Split a client model request into a catalog id and provider route.
 *
 * Hermex sends bare catalog ids plus a `model_provider` it parsed from the
 * picker group, and some hosts send `provider:id` inside the model field for
 * non-default providers; accept both shapes.
 * @param {string} model model id from the client.
 * @param {string|undefined} provider explicit provider from the client.
 * @returns {{model: string, provider?: string}} normalized request.
 */
function parseModelRequest(model, provider) {
  let requestedModel = String(model ?? '').trim()
  let requestedProvider = typeof provider === 'string' && provider.trim().length > 0 ? provider.trim() : undefined
  if (requestedModel.startsWith('@')) {
    const colon = requestedModel.lastIndexOf(':')
    if (colon > 1) {
      requestedProvider = requestedProvider ?? requestedModel.slice(1, colon)
      requestedModel = requestedModel.slice(colon + 1)
    }
  }
  return { model: requestedModel, ...(requestedProvider === undefined ? {} : { provider: requestedProvider }) }
}

/**
 * Unwrap the recorded model-selection projection.
 *
 * DSH projects `values.modelSelection = {lastUsed, next|pending}`
 * (`SessionProjectionMap`); the flat shape is only used by early drafts, so
 * reading it alone makes every effort read look unset and every write send no
 * provider/model.
 * @param {object|undefined} row session list row.
 * @returns {{provider?: string, model?: string, reasoningEffort?: string}|undefined} selection.
 */
function selectionOf(row) {
  const projection = row?.projections?.values?.modelSelection
  if (projection === null || typeof projection !== 'object') return undefined
  const chosen = projection.next ?? projection.pending ?? projection.lastUsed ?? projection
  if (chosen === null || typeof chosen !== 'object') return undefined
  const model = chosen.model
  const selection = {
    ...(typeof chosen.provider === 'string' ? { provider: chosen.provider } : {}),
    ...(typeof model === 'string' ? { model } : (typeof model?.id === 'string' ? { model: model.id } : {})),
    ...(typeof chosen.reasoningEffort === 'string' ? { reasoningEffort: chosen.reasoningEffort } : {}),
  }
  return Object.keys(selection).length > 0 ? selection : undefined
}

/**
 * Gateway dispatch codes that mean a Remote is not mounted at all.
 *
 * They are a host-capability refusal, never a data failure: only these prove
 * that this host has no plugin manager. Any other failure is transient.
 */
const PLUGIN_SERVICE_MISSING_CODES = new Set([
  'gateway/invocation-unavailable',
  'gateway/service-unavailable',
  'gateway/definition-unavailable',
  'gateway/method-unavailable',
])

/**
 * Create the host adapter.
 * @param {object} options options.
 * @param {object} options.ctx cordis host context.
 * @param {{info: Function, warn: Function}} [options.logger] logger.
 * @param {number} [options.interactionTimeoutMs] how long an ask waits for the phone; 0 never expires it.
 * @returns {object} host surface consumed by the HTTP layer.
 */
export function createDshHost({ ctx, logger = console, interactionTimeoutMs = DEFAULT_INTERACTION_TIMEOUT_MS }) {
  let costWarningLogged = false
  const gateway = ctx.typertGateway
  const connection = ctx.connection
  if (gateway === undefined || connection === undefined) {
    throw new Error('hermes-facade needs the typertGateway and connection host services')
  }

  const peer = connection.createPeer({ principal: { kind: 'owner' }, interactions: 'answer' })
  /** Short-lived cache of the workspace baseline. */
  let workspaceCache
  let workspaceCacheAt = 0
  /** Short-lived cache of the model catalog: a cold read queries every provider. */
  let catalogCache
  let catalogCacheAt = 0
  /** Lower-cased asset stem -> SKILL.md-like path, for package-provided skills. */
  let skillAssetCache
  /**
   * Whether this host has the pluginManager Remote, probed once per process.
   * A `false` answer is final: a host without the service does not grow one
   * while the process runs, so the probe is never repeated.
   */
  let pluginsAvailable

  /**
   * Model catalog, cached briefly so a composer open does not query every
   * provider. A failed read returns the last good value (or {}) and retries on
   * the next call instead of pinning the failure.
   *
   * DSH 0.3 moved the catalog from `session/modelCatalog` to the settings
   * controller's `models/catalog` (dsh-api-settings-controller `models.ts`),
   * with the same ModelCatalog shape. Against 0.3 the old address answers
   * nothing usable, so the model picker and `setup.status` saw an empty
   * catalog. The new address is tried first; the old one stays as the
   * fallback for a 0.2 host, which has no `models` namespace.
   * @returns {Promise<object>} ModelCatalog value.
   */
  async function modelCatalog() {
    if (catalogCache !== undefined && Date.now() - catalogCacheAt < CATALOG_TTL_MS) return catalogCache
    try {
      let value
      try {
        value = await invoke('models', 'catalog', {})
      } catch { value = undefined }
      if (value === null || typeof value !== 'object' || !Array.isArray(value.groups)) {
        value = await invoke('session', 'modelCatalog', {})
      }
      catalogCache = value ?? {}
      catalogCacheAt = Date.now()
      return catalogCache
    } catch (error) {
      logger.warn?.('hermes-facade: modelCatalog failed: ' + String(error?.message ?? error))
      return catalogCache ?? {}
    }
  }

  /**
   * Invoke one Host Remote as this facade's peer.
   * @param {string} namespace remote namespace.
   * @param {string} method remote method.
   * @param {object} args call arguments.
   * @param {AbortSignal} [signal] cancellation.
   * @returns {Promise<unknown>} result.
   */
  function invoke(namespace, method, args, signal) {
    return gateway.invoke({ namespace, method, args, peer, ...(signal ? { signal } : {}) })
  }

  /**
   * The built-in MCP manager's server views: the first emission of its
   * `watch` stream. Undefined when the host has no manager mounted.
   * @returns {Promise<Array<object>|undefined>} views.
   */
  async function mcpViews() {
    const controller = new AbortController()
    try {
      const iterable = await gateway.stream({ namespace: 'mcpManager', method: 'watch', peer, signal: controller.signal, args: {} })
      const iterator = iterable[Symbol.asyncIterator]()
      const first = await iterator.next()
      await iterator.return?.()
      const value = first.done ? undefined : first.value
      return Array.isArray(value) ? value : (Array.isArray(value?.value) ? value.value : [])
    } catch (error) {
      if (PLUGIN_SERVICE_MISSING_CODES.has(String(error?.code ?? ''))) return undefined
      throw error
    } finally {
      controller.abort()
    }
  }

  /**
   * The built-in MCP manager's settings form: its profile entry id, revision,
   * whether the profile takes writes, and its configured `servers` map.
   * Web/Desktop profiles mount the manager as `mcp-manager`; the package docs
   * use `mcp`.
   * @returns {Promise<{ns: string, revision: number|undefined, writable: boolean, servers: object}|undefined>} form.
   */
  async function mcpSettingsForm() {
    const described = await invoke('settings', 'describe', {})
    const namespaces = Array.isArray(described?.namespaces) ? described.namespaces : []
    const view = namespaces.find(entry => entry?.ns === 'mcp-manager') ?? namespaces.find(entry => entry?.ns === 'mcp')
    if (view === undefined) return undefined
    const servers = view.value?.servers
    return {
      ns: view.ns,
      revision: Number.isSafeInteger(view.revision) ? view.revision : undefined,
      writable: described?.writable !== false,
      servers: servers !== null && typeof servers === 'object' && !Array.isArray(servers) ? servers : {},
    }
  }

  /**
   * DSH's plugin bundles, through the pluginManager Remote.
   *
   * The Remote is declared to return BundleInfo[]; a reply that is not a list is
   * a broken host reply and throws, because an empty list would read as "this
   * host has no plugins" instead of a failure.
   * @returns {Promise<Array<object>>} BundleInfo rows.
   */
  async function bundleList() {
    const value = await invoke('pluginManager', 'listBundles', {})
    if (!Array.isArray(value)) throw new Error('pluginManager/listBundles returned no bundle list')
    return value
  }

  /**
   * Pending approvals, keyed by the id the phone answers with. The display
   * fields are kept here, not only in the live notice: a phone that re-attaches
   * asks GET /api/approval/pending and must get the command/description back.
   * @type {Map<string, {sessionId: string, toolName: string, pending: object, resolve: Function, reject: Function}>}
   */
  const pendingApprovals = new Map()
  /**
   * Pending clarifications, keyed the same way and kept for the same reason:
   * the app classifies a clarification by its question or choices_offered, so a
   * payload with only clarify_id renders as an approval that can never answer.
   * @type {Map<string, {sessionId: string, questionId?: string, pending: object, resolve: Function, reject: Function}>}
   */
  const pendingQuestions = new Map()
  /** Tool names allowed for the rest of one session, and for the whole process. */
  const sessionGrants = new Map()
  const alwaysGrants = new Set()
  /** @type {Set<Function>} */
  const interactionListeners = new Set()

  /**
   * Notify façade listeners that an interaction appeared or resolved.
   * @param {object} notice notice payload.
   * @returns {void}
   */
  function notify(notice) {
    for (const listener of interactionListeners) {
      try { listener(notice) } catch { /* a broken listener must not break the host */ }
    }
  }

  /**
   * Catalogue change listeners: each receives `'cron'`, `'projects'` or `'skills'`.
   * @type {Set<(kind: string) => void>}
   */
  const changeListeners = new Set()
  /** Disposers for the change sources, set while at least one listener exists. */
  let changeSources

  /**
   * Tell change listeners that one host catalogue moved.
   * @param {'cron'|'projects'|'skills'} kind catalogue that changed.
   * @returns {void}
   */
  function announceChange(kind) {
    for (const listener of changeListeners) {
      try { listener(kind) } catch { /* a broken listener must not break the host */ }
    }
  }

  /**
   * Follow DSH's workspace registry for as long as `signal` is live.
   *
   * `workspace/follow` is a stream Remote: one baseline, then ordered
   * increments for every committed registry write, whichever client made it
   * (the DSH UI, an agent tool, or this facade). An `upsert`, `remove`,
   * `order` or `replace` frame changes what `projects.tree` answers (a lane,
   * its label or its session membership), so each one invalidates the cached
   * baseline and announces `'projects'`. `archived` and `pinned` only move
   * registry-global session sets, which no lane carries: they refresh the
   * cache and announce nothing. A stream that ends or fails is reopened with
   * a capped backoff; the baseline that reopens it is announced too, because
   * increments may have been missed in the gap.
   *
   * @param {AbortSignal} signal stops the follower.
   * @returns {Promise<void>} resolves once stopped.
   */
  async function followWorkspaces(signal) {
    let delay = 1000
    let reopened = false
    while (!signal.aborted) {
      try {
        const iterable = await gateway.stream({ namespace: 'workspace', method: 'follow', peer, signal, args: {} })
        for await (const frame of iterable) {
          if (signal.aborted) return
          const type = frame?.type
          workspaceCache = undefined
          workspaceCacheAt = 0
          if (type === 'baseline') {
            delay = 1000
            if (reopened) announceChange('projects')
            continue
          }
          if (type === 'upsert' || type === 'remove' || type === 'order' || type === 'replace') announceChange('projects')
        }
      } catch (error) {
        if (signal.aborted) return
        logger.warn?.('hermes-facade: workspace/follow change feed failed: ' + String(error?.message ?? error))
      }
      if (signal.aborted) return
      reopened = true
      await new Promise(resolve => {
        const timer = setTimeout(resolve, delay)
        timer.unref?.()
        signal.addEventListener('abort', () => { clearTimeout(timer); resolve() }, { once: true })
      })
      delay = Math.min(delay * 2, 30000)
    }
  }

  /**
   * Attach to DSH's change signals; called when the first listener arrives.
   *
   * - `schedule/changed` is the schedule service's post-commit notification:
   *   create, edit, pause/resume, delete, a run starting (its delivery is
   *   persisted) and a run reaching idle all emit it, whoever caused them.
   * - `skills/change` is the skill registry's invalidation: a provider, a
   *   runtime contribution or a watched skill directory changed.
   * - `workspace/follow` (above) carries project changes.
   *
   * @returns {Function} disposer.
   */
  function startChangeSources() {
    const disposers = []
    const listen = (event, kind, before) => {
      if (typeof ctx.on !== 'function') return
      const dispose = ctx.on(event, () => { before?.(); announceChange(kind) })
      if (typeof dispose === 'function') disposers.push(dispose)
    }
    listen('schedule/changed', 'cron')
    listen('skills/change', 'skills', () => { skillAssetCache = undefined })
    const follower = new AbortController()
    void followWorkspaces(follower.signal)
    disposers.push(() => follower.abort(new Error('change feed stopped')))
    return () => { for (const dispose of disposers.splice(0)) { try { dispose() } catch { /* already gone */ } } }
  }

  /**
   * Whether a standing grant answers this ask without showing a card.
   * @param {string} sessionId session id.
   * @param {string} toolName tool the ask is about.
   * @returns {boolean} granted.
   */
  function standingGrant(sessionId, toolName) {
    if (toolName.length === 0) return false
    if (alwaysGrants.has(toolName)) return true
    return sessionGrants.get(sessionId)?.has(toolName) === true
  }

  /**
   * Remember an "Allow session" / "Always allow" choice.
   * @param {string} sessionId session id.
   * @param {string} toolName tool that was allowed.
   * @param {string} scope session|always.
   * @returns {void}
   */
  function rememberGrant(sessionId, toolName, scope) {
    if (toolName.length === 0) return
    if (scope === 'always') {
      alwaysGrants.add(toolName)
      return
    }
    if (scope !== 'session') return
    const tools = sessionGrants.get(sessionId) ?? new Set()
    tools.add(toolName)
    sessionGrants.set(sessionId, tools)
  }

  /** Side questions being answered. Nobody is shown their approvals or questions. */
  const asides = new Set()
  const disposeAsideGate = ctx.on('tools/pre-execute', (exec, next) => {
    if (!asides.has(String(exec?.agent?.id ?? '')) || ASIDE_TOOLS.has(exec.name)) return next()
    return Promise.resolve({ kind: 'deny', reason: 'A side question can only read files and search. Answer from the conversation.' })
  }, { prepend: true })

  // Approvals arrive as a cordis waterfall: prepending means we are asked
  // first, and calling next() hands the question back to the GUI.
  const disposeApproval = ctx.on('approval/request', (request, next) => {
    const sessionId = String(request?.agent?.id ?? '')
    const toolName = typeof request?.toolName === 'string' ? request.toolName.trim() : ''
    // DeepSeek Harness grants one decision at a time ('allowed-once' is the
    // whole grant vocabulary), so "Allow session" and "Always allow" are kept
    // as facade-side standing grants and replayed as 'allowed-once' here. The
    // choice is therefore not collapsed into a one-shot answer: later asks for
    // the same tool are answered without showing the card again.
    if (asides.has(sessionId)) return Promise.resolve('rejected')
    if (sessionId.length > 0 && standingGrant(sessionId, toolName)) return Promise.resolve(APPROVAL_GRANT)
    if (!sessionId || !hasStreamClient(sessionId)) {
      // No phone attached: the GUI answers, and any card left from an earlier
      // attach is told the request is no longer the facade's.
      return Promise.resolve(next()).finally(() => {
        notify({ kind: 'approval-resolved', sessionId, reason: 'delegated' })
      })
    }
    const approvalId = String(request?.callId ?? request?.approvalId ?? randomUUID())
    // displayReason is localized copy ({en, …}); the app shows one string, so
    // prefer its English form and fall back to the asker's raw reason.
    const displayReason = request?.displayReason
    const description = typeof displayReason === 'string'
      ? displayReason
      : (typeof displayReason?.en === 'string'
        ? displayReason.en
        : (typeof request?.reason === 'string' ? request.reason : undefined))
    // The phone loses these fields after a reconnect unless the pending record
    // keeps them: GET /api/approval/pending serves this exact object.
    const pending = {
      approval_id: approvalId,
      ...(toolName.length === 0 ? {} : { command: toolName }),
      ...(description === undefined || description.length === 0 ? {} : { description }),
    }
    return new Promise((resolve, reject) => {
      let settled = false
      /**
       * Remove the request and tell the phone its card is over.
       * @param {string} reason timeout|cancelled.
       * @returns {boolean} whether this call withdrew the request.
       */
      const withdraw = reason => {
        if (settled) return false
        settled = true
        clearTimeout(timer)
        pendingApprovals.delete(approvalId)
        notify({ kind: 'approval-resolved', sessionId, approvalId, reason })
        return true
      }
      const timer = interactionTimeoutMs === 0 ? undefined : setTimeout(() => {
        // An unanswered ask expires: retract the card first, then hand the
        // question to the GUI, which is where an abandoned prompt belongs.
        if (!withdraw('timeout')) return
        resolve(next())
      }, interactionTimeoutMs)
      timer?.unref?.()
      pendingApprovals.set(approvalId, {
        sessionId,
        toolName,
        pending,
        resolve: outcome => {
          if (settled) return
          settled = true
          clearTimeout(timer)
          pendingApprovals.delete(approvalId)
          resolve(outcome)
        },
        reject: error => {
          if (settled) return
          settled = true
          clearTimeout(timer)
          pendingApprovals.delete(approvalId)
          reject(error)
        },
      })
      // A cancelled turn withdraws the ask; the sheet must go with it.
      request?.signal?.addEventListener?.('abort', () => {
        if (!withdraw('cancelled')) return
        resolve('cancelled')
      }, { once: true })
      notify({ kind: 'approval', sessionId, pending })
    })
  }, { prepend: true })

  const disposeQuestions = ctx.on('user-questions/request', (request, next) => {
    const sessionId = String(request?.agent?.id ?? '')
    if (asides.has(sessionId)) {
      return Promise.reject(Object.assign(new Error('a side question cannot ask back'), { name: 'UserQuestionError', code: 'ASK_CANCELLED' }))
    }
    if (!sessionId || !hasStreamClient(sessionId)) return next()
    const clarifyId = String(request?.id ?? randomUUID())
    const first = Array.isArray(request?.questions) ? request.questions[0] : undefined
    // The app classifies a pending payload by question/choices_offered; a bare
    // clarify_id decodes as an approval, whose respond can never succeed.
    const pending = {
      clarify_id: clarifyId,
      question: typeof first?.question === 'string' ? first.question : '',
      ...(Array.isArray(first?.options)
        ? { choices_offered: first.options.map(option => option?.label).filter(label => typeof label === 'string' && label.length > 0) }
        : {}),
      session_id: sessionId,
      requested_at: Math.floor(Date.now() / 1000),
    }
    return new Promise((resolve, reject) => {
      let settled = false
      /**
       * Remove the question and tell the phone its card is over.
       * @param {string} reason timeout|cancelled.
       * @returns {boolean} whether this call withdrew the question.
       */
      const withdraw = reason => {
        if (settled) return false
        settled = true
        clearTimeout(timer)
        pendingQuestions.delete(clarifyId)
        notify({ kind: 'clarify-resolved', sessionId, clarifyId, reason })
        return true
      }
      const timer = interactionTimeoutMs === 0 ? undefined : setTimeout(() => {
        if (!withdraw('timeout')) return
        resolve(next())
      }, interactionTimeoutMs)
      timer?.unref?.()
      pendingQuestions.set(clarifyId, {
        sessionId,
        ...(typeof first?.id === 'string' && first.id.length > 0 ? { questionId: first.id } : {}),
        pending,
        resolve: answers => {
          if (settled) return
          settled = true
          clearTimeout(timer)
          pendingQuestions.delete(clarifyId)
          resolve(answers)
        },
        reject: error => {
          if (settled) return
          settled = true
          clearTimeout(timer)
          pendingQuestions.delete(clarifyId)
          reject(error)
        },
      })
      // A cancelled turn withdraws the question; close the sheet with it.
      request?.signal?.addEventListener?.('abort', () => {
        if (!withdraw('cancelled')) return
        const cancelled = Object.assign(
          new Error('the user-questions request was cancelled'),
          { name: 'UserQuestionError', code: 'ASK_CANCELLED' },
        )
        reject(cancelled)
      }, { once: true })
      notify({ kind: 'clarify', sessionId, pending })
    })
  }, { prepend: true })

  /**
   * Whether a session currently has an attached stream (and thus a human).
   * @param {string} sessionId session id.
   * @returns {boolean} has client.
   */
  let hasStreamClient = () => false

  /**
   * Pending approval for a session, with the fields a re-attached phone needs.
   * @param {string} sessionId session id.
   * @returns {object|undefined} pending payload.
   */
  function pendingApproval(sessionId) {
    for (const entry of pendingApprovals.values()) {
      if (entry.sessionId === sessionId) return { ...entry.pending }
    }
    return undefined
  }

  /**
   * Pending clarification for a session, with question and choices_offered.
   * @param {string} sessionId session id.
   * @returns {object|undefined} pending payload.
   */
  function pendingClarification(sessionId) {
    for (const entry of pendingQuestions.values()) {
      if (entry.sessionId === sessionId) return { ...entry.pending }
    }
    return undefined
  }

  return {
    /**
     * Provide the "is a client attached" predicate.
     * @param {Function} predicate predicate.
     * @returns {void}
     */
    setClientPredicate(predicate) { hasStreamClient = predicate },

    /**
     * Subscribe to interaction notices.
     * @param {Function} listener listener.
     * @returns {Function} dispose.
     */
    onInteraction(listener) {
      interactionListeners.add(listener)
      return () => interactionListeners.delete(listener)
    },

    /**
     * Subscribe to host catalogue changes: `'cron'` (Tasks), `'projects'`
     * (workspaces) and `'skills'` (the skill catalogue).
     *
     * The DSH signals are attached on the first subscription and released
     * with the last, so a host nobody follows holds no workspace stream open.
     * A notice carries no detail on purpose: every consumer re-reads the
     * catalogue, exactly as DSH's own events intend.
     *
     * @param {(kind: string) => void} listener listener.
     * @returns {Function} dispose.
     */
    onChange(listener) {
      changeListeners.add(listener)
      if (changeSources === undefined) changeSources = startChangeSources()
      return () => {
        changeListeners.delete(listener)
        if (changeListeners.size === 0 && changeSources !== undefined) {
          changeSources()
          changeSources = undefined
        }
      }
    },

    /**
     * List sessions.
     * @param {object} [options] options.
     * @param {boolean} [options.includeSubagent] keep runner-owned subagent rows
     *   and side chats (their tokens are real usage; they are hidden from the
     *   chat list only).
     * @returns {Promise<Array<object>>} rows.
     */
    async listSessions({ includeSubagent = false } = {}) {
      const value = await invoke('session', 'list', { _request: {} })
      // DSH subagent sessions are runner-owned and only addressable through
      // their durable parent; a plain chat row would fail when opened. Hide
      // them from the chat list; usage analytics reads them explicitly. A side
      // chat belongs to its source, and DSH's own sidebar leaves it out too.
      return (Array.isArray(value?.items) ? value.items : [])
        .filter(item => includeSubagent || !['subagent', 'side'].includes(item?.origin))
    },
    /**
     * List the user-invocable skills for the newest session. DSH's catalog is
     * per session composition (cwd and preset), while the Skills screen is
     * profile-wide, so the newest chat is the closest honest view; no
     * sessions means an empty catalogue.
     * @returns {Promise<Array<object>>} skill rows.
     */
    async listSkills() {
      const sessions = await this.listSessions()
      const sessionId = sessions[0]?.sessionId
      if (typeof sessionId !== 'string' || sessionId.length === 0) return []
      const value = await invoke('skills', 'list', { request: { sessionId } })
      return Array.isArray(value?.skills) ? value.skills : []
    },

    /**
     * Read one skill's SKILL.md. The path comes from DSH's catalog, never from
     * the client: the name selects a catalog row and only that row's SKILL.md
     * is read.
     * @param {string} name skill name.
     * @returns {Promise<{name: string, content: string, path: string}|null>} detail.
     */
    /**
     * Find the markdown asset a package-provided skill ships. DSH's
     * skills/list omits `path` for skills a plugin/bundle contributes, so the
     * catalog row alone cannot name a file. Profile/plugin packages keep the
     * body in `assets/*.md`; this indexes those stems once.
     * @param {string} name skill name.
     * @returns {Promise<string|null>} absolute asset path.
     */
    async skillAssetPath(name) {
      if (skillAssetCache === undefined) {
        const index = new Map()
        const roots = [
          ...await profileModuleRoots(),
          join(homedir(), '.bun/install/global/node_modules'),
          join(homedir(), '.npm-global/lib/node_modules'),
        ]
        for (const root of roots) {
          for (const packageDir of await packageDirs(root)) {
            const assetsDir = join(packageDir, 'assets')
            for (const file of await readdir(assetsDir).catch(() => [])) {
              if (!file.toLowerCase().endsWith('.md')) continue
              const stem = file.slice(0, -3).toLowerCase()
              if (!index.has(stem)) index.set(stem, join(assetsDir, file))
            }
          }
        }
        skillAssetCache = index
      }
      const wanted = String(name ?? '').toLowerCase()
      if (wanted.length === 0) return null
      const candidates = [wanted, wanted + '-skill', wanted.replace(/^dsh-/, '') + '-skill']
      for (const candidate of candidates) {
        const path = skillAssetCache.get(candidate)
        if (path !== undefined) return path
      }
      return null
    },
    async readSkill(name) {
      const wanted = String(name ?? '')
      if (wanted.length === 0) return null
      const skills = await this.listSkills()
      const skill = skills.find(item => item?.name === wanted)
      if (skill === undefined) return null
      // A filesystem skill names its SKILL.md. A package/bundle skill has no
      // path in the catalog; its body lives in the package's assets folder.
      const path = typeof skill.path === 'string' && skill.path.length > 0
        ? skill.path
        : await this.skillAssetPath(wanted)
      if (path !== null) {
        try {
          const content = await readFile(path, 'utf8')
          return { name: wanted, content, path }
        } catch { /* fall through to the description */ }
      }
      // Never 404 a skill the catalogue just listed: show what the host knows.
      return {
        name: wanted,
        content: typeof skill.description === 'string' ? skill.description : '',
        path: typeof skill.path === 'string' ? skill.path : '',
      }
    },
    /**
     * One usage window as the Usage screen reads it: tokens and sessions from
     * DSH's cached session projections, grouped by the session's last prompt day
     * and last-used model, plus dsh-cost-meter's cost for the same window when
     * that plugin is installed.
     * @param {number} days window size, clamped to 1-365.
     * @returns {Promise<{usage: object, models: object}>} analytics payloads.
     */
    /**
     * dsh-cost-meter's billing statistics for the same window, or null when the
     * plugin is absent or refuses. `getBillingStatistics` walks the retained
     * ledger (not the 90-record state history), and the ledger's amounts are USD.
     * The ledger resolves whole host-local days only, so a rolling window costs
     * every day it touches: `days=1` (Hermex's "24 hours") is yesterday and
     * today, an upper bound rather than an exact 24-hour cost.
     * @param {number} days window size, clamped to 1-365.
     * @returns {Promise<object|null>} billing statistics.
     */
    async costReport(days) {
      const span = Math.min(Math.max(Number.parseInt(String(days ?? 30), 10) || 30, 1), 365)
      // The ledger keys its days by host-local date, so the query must use the
      // same calendar; UTC would miss the current local day before UTC midnight.
      const from = localDayKey(new Date(Date.now() - span * 86400000))
      const to = localDayKey(new Date())
      try {
        const value = await invoke('costMeter', 'getBillingStatistics', { query: { from, to, basis: 'total' } })
        return value !== null && typeof value === 'object' && Array.isArray(value.days) ? value : null
      } catch {
        if (!costWarningLogged) {
          costWarningLogged = true
          logger.warn?.('hermes-facade: dsh-cost-meter statistics unavailable; Usage is token-only')
        }
        return null
      }
    },
    async usageReport(days) {
      const span = Math.min(Math.max(Number.parseInt(String(days ?? 30), 10) || 30, 1), 365)
      const cutoff = Date.now() - span * 86400000
      const rows = (await this.listSessions({ includeSubagent: true })).filter(row => Number(row?.updatedAt) >= cutoff)
      const ledger = await this.costReport(span)
      const models = new Map()
      const daily = new Map()
      let input = 0
      let output = 0
      let cacheRead = 0
      for (const row of rows) {
        const values = row?.projections?.values ?? {}
        const token = values.tokenUsage ?? {}
        const rowInput = Math.max(0, Number(token.uncachedInputTokens) || 0)
        const rowOutput = Math.max(0, Number(token.outputTokens) || 0)
        const rowCache = Math.max(0, Number(token.cacheReadTokens) || 0)
        input += rowInput
        output += rowOutput
        cacheRead += rowCache
        // A session's tokens land on its last prompt's day when that prompt is
        // inside the window; a session counted only for later activity (a goal
        // round, a tool still running) lands on that activity's day instead, so
        // no daily row falls before the window (Hermex's `days=1` is a rolling
        // 24 hours, #1690). Days are host-local, the calendar dsh-cost-meter
        // keys its ledger by, so a day's tokens and cost share one row.
        const promptAt = Number(values.sessionListMetadata?.lastPromptAt)
        const at = Number.isFinite(promptAt) && promptAt >= cutoff ? promptAt : Number(row.updatedAt)
        const day = localDayKey(new Date(Number.isFinite(at) ? at : Date.now()))
        const dayRow = daily.get(day) ?? { day, input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, sessions: 0 }
        dayRow.input_tokens += rowInput
        dayRow.output_tokens += rowOutput
        dayRow.cache_read_tokens += rowCache
        dayRow.sessions += 1
        daily.set(day, dayRow)
        const selected = values.modelSelection?.lastUsed ?? values.modelSelection?.next ?? null
        const model = typeof selected?.model === 'string' ? selected.model : ''
        const provider = typeof selected?.provider === 'string' ? selected.provider : ''
        // A blank chat has no model to name; its tokens are still in the totals
        // and daily chart, but an "Unknown Model" row with zero tokens is noise.
        if (model.length > 0) {
          const key = model + '\u0000' + provider
          const modelRow = models.get(key) ?? { model, provider, input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, sessions: 0 }
          modelRow.input_tokens += rowInput
          modelRow.output_tokens += rowOutput
          modelRow.cache_read_tokens += rowCache
          modelRow.sessions += 1
          models.set(key, modelRow)
        }
      }
      const dailyRows = [...daily.values()].sort((left, right) => left.day.localeCompare(right.day))
      let modelRows = [...models.values()].sort((left, right) =>
        (right.input_tokens + right.output_tokens) - (left.input_tokens + left.output_tokens))

      // dsh-cost-meter, when installed, owns the cost ledger. Its
      // getBillingStatistics walks the retained ledger for the same window and
      // reports USD, so no display-currency conversion is needed.
      let totalCost = 0
      const costDaily = new Map()
      const costModels = new Map()
      if (ledger !== null) {
        totalCost = Number(ledger.totals?.cost) || 0
        for (const day of ledger.days ?? []) {
          if (typeof day?.date === 'string') costDaily.set(day.date, Number(day.cost) || 0)
        }
        for (const row of ledger.models ?? []) {
          const provider = typeof row?.provider === 'string' ? row.provider : ''
          const model = typeof row?.model === 'string' ? row.model : ''
          const cost = Number(row?.cost) || 0
          if (model.length === 0 || cost <= 0) continue
          costModels.set(provider + ':' + model, { provider, model, cost })
        }
        for (const row of dailyRows) row.estimated_cost = costDaily.get(row.day) ?? 0
        for (const [date, amount] of costDaily) {
          // getBillingStatistics emits a zero entry for every date in range;
          // only an actual cost warrants a chart row.
          if (daily.has(date) || amount <= 0) continue
          dailyRows.push({
            day: date, input_tokens: 0, output_tokens: 0, cache_read_tokens: 0,
            sessions: 0, estimated_cost: amount,
          })
        }
        dailyRows.sort((left, right) => left.day.localeCompare(right.day))

        for (const row of modelRows) {
          const entry = costModels.get(row.provider + ':' + row.model)
          if (entry !== undefined) row.estimated_cost = entry.cost
        }
        for (const [key, entry] of costModels) {
          if (modelRows.some(row => row.provider + ':' + row.model === key)) continue
          modelRows.push({
            model: entry.model, provider: entry.provider, input_tokens: 0,
            output_tokens: 0, cache_read_tokens: 0, sessions: 0,
            estimated_cost: entry.cost,
          })
        }
        modelRows = modelRows.sort((left, right) =>
          (right.input_tokens + right.output_tokens) - (left.input_tokens + left.output_tokens))
      }

      return {
        usage: {
          totals: {
            total_input: input,
            total_output: output,
            total_cache_read: cacheRead,
            total_sessions: rows.length,
            ...(ledger !== null ? { total_estimated_cost: totalCost } : {}),
          },
          daily: dailyRows,
          period_days: span,
        },
        models: { models: modelRows, period_days: span },
      }
    },

    /**
     * Search visible session content without resuming an agent.
     *
     * DSH 0.4 replaced the unary `session/search` with the `session/searchStream`
     * stream: `matches` batches, then one `done`. The stream is tried first; a
     * host that cannot open it (0.3 and older) is asked the old way. A search
     * still running at the deadline answers with what it has found.
     * @param {string} query literal message-content query.
     * @returns {Promise<{items: Array<{sessionId: string, snippet: string}>, hasMore: boolean}>} hits.
     */
    async searchSessions(query) {
      const text = String(query ?? '')
      const found = []
      let hasMore = false
      const deadline = AbortSignal.timeout(SEARCH_DEADLINE_MS)
      let stream
      try {
        stream = await gateway.stream({
          namespace: 'session',
          method: 'searchStream',
          peer,
          signal: deadline,
          // The old endpoint returned archived chats too; the server filters them.
          args: { request: { query: text, archived: 'include' } },
        })
      } catch (error) {
        let value
        try {
          value = await invoke('session', 'search', { request: { query: text } })
        } catch {
          // Neither works: the current endpoint's reason is the useful one.
          throw error
        }
        found.push(...(Array.isArray(value?.items) ? value.items : []))
        hasMore = value?.hasMore === true
      }
      if (stream !== undefined) {
        try {
          for await (const frame of stream) {
            if (frame?.type === 'matches' && Array.isArray(frame.items)) found.push(...frame.items)
            if (frame?.type === 'done') { hasMore = frame.hasMore === true; break }
          }
        } catch (error) {
          if (!deadline.aborted) throw error
          hasMore = true
        }
      }
      return {
        items: found
          .filter(item => typeof item?.sessionId === 'string' && item.sessionId.length > 0)
          .map(item => ({
            sessionId: item.sessionId,
            snippet: typeof item.snippet === 'string' ? item.snippet : '',
          })),
        hasMore,
      }
    },

    /**
     * The session's token and context usage, read from its projections.
     *
     * DSH reports provider usage in two places: `tokenUsage` accumulates the
     * complete log (uncached input, output, cache reads/writes), and
     * `contextPressure` names the newest request's prompt size and the route's
     * capacity. There is no price or cost projection anywhere.
     * @param {string} sessionId session id.
     * @returns {Promise<{input_tokens?: number, output_tokens?: number, context_length?: number, last_prompt_tokens?: number}>} usage.
     */
    async sessionUsage(sessionId) {
      const value = await invoke('session', 'projections', { request: { sessionId } })
      const values = value?.values ?? {}
      const token = values.tokenUsage
      const pressure = values.contextPressure
      const input = Number.isFinite(token?.uncachedInputTokens)
        ? token.uncachedInputTokens + (Number.isFinite(token.cacheReadTokens) ? token.cacheReadTokens : 0)
          + (Number.isFinite(token.cacheWriteTokens) ? token.cacheWriteTokens : 0)
        : undefined
      const output = Number.isFinite(token?.outputTokens) ? token.outputTokens : undefined
      const max = Number.isFinite(pressure?.contextWindow) ? pressure.contextWindow : undefined
      // last_prompt_tokens is the provider's actual prompt size, the same number
      // the upstream host reports; projectedTokens is a heuristic for the NEXT
      // request, so it is deliberately not a fallback.
      const used = Number.isFinite(pressure?.pressureTokens) ? pressure.pressureTokens : undefined
      return {
        ...(input === undefined ? {} : { input_tokens: input }),
        ...(output === undefined ? {} : { output_tokens: output }),
        ...(max === undefined || max <= 0 ? {} : { context_length: max }),
        ...(used === undefined ? {} : { last_prompt_tokens: used }),
      }
    },

    /**
     * What fills the session's context: DSH's `contextBreakdown` projection, an
     * estimate over the next request, beside the measured prompt size and the
     * route's capacity. DSH does not split it by file.
     * @param {string} sessionId session id.
     * @returns {Promise<{system: number, tools: number, messages: number, used?: number, max?: number}|undefined>} token counts, undefined when DSH has none.
     */
    async contextBreakdown(sessionId) {
      const value = await invoke('session', 'projections', { request: { sessionId } })
      const parts = value?.values?.contextBreakdown
      if (![parts?.systemTokens, parts?.toolsTokens, parts?.messageTokens].every(Number.isFinite)) return undefined
      const pressure = value.values.contextPressure
      return {
        system: parts.systemTokens,
        tools: parts.toolsTokens,
        messages: parts.messageTokens,
        ...(Number.isFinite(pressure?.pressureTokens) ? { used: pressure.pressureTokens } : {}),
        ...(Number.isFinite(pressure?.contextWindow) && pressure.contextWindow > 0 ? { max: pressure.contextWindow } : {}),
      }
    },

    /**
     * The session's current goal, read from its durable goal projection.
     *
     * The projection is DSH's own fold of the persisted goal log (objective,
     * phase, round counters); reading it does not resume an agent. There is no
     * loop or heartbeat projection because DSH has no such domain — the caller
     * must report them absent rather than invent them.
     *
     * @param {string} sessionId session id.
     * @returns {Promise<{goal: object, roundsStarted: number, createdAt: number, updatedAt: number}|undefined>} goal projection, undefined when the session has no current goal.
     */
    async sessionGoal(sessionId) {
      const value = await invoke('session', 'projections', { request: { sessionId } })
      const goal = value?.values?.goal
      if (goal === null || typeof goal !== 'object') return undefined
      if (goal.goal === null || typeof goal.goal !== 'object') return undefined
      return goal
    },

    /**
     * The permission preset a session runs under, from its durable projection.
     *
     * Reading it does not resume an agent. DSH answers `migration-required`
     * with cached hints for a log in an older format; a hint is not proof of
     * the current permission, so it counts as unknown here.
     * @param {string} sessionId session id.
     * @returns {Promise<string|undefined>} preset name (`custom` when the knobs match none), undefined when unknown.
     */
    async sessionPermission(sessionId) {
      const value = await invoke('session', 'projections', { request: { sessionId } })
      if (value?.kind === 'migration-required') return undefined
      const preset = value?.values?.permissions?.currentValue
      return typeof preset === 'string' && preset.length > 0 ? preset : undefined
    },

    /**
     * The presets a session can switch to now, and the one new sessions get.
     * Auto review is listed only while its integration is loaded.
     * @returns {Promise<{presets: string[], defaultPreset: string|undefined}>} catalog.
     */
    async permissionCatalog() {
      const value = await invoke('permissionPresets', 'catalog', {})
      if (!Array.isArray(value?.options)) throw new Error('permissionPresets/catalog returned no options')
      return {
        presets: value.options.map(option => option?.value).filter(name => typeof name === 'string'),
        defaultPreset: typeof value.defaultPreset === 'string' && value.defaultPreset.length > 0
          ? value.defaultPreset : undefined,
      }
    },

    /**
     * Switch one session's permission preset and confirm it.
     *
     * This is DSH's own `/permission` command, the write path its web client
     * uses. The `permissionPresets/set` Remote refuses a session that is not
     * live; the command's agent lookup resumes it. The profile default is not
     * touched.
     * @param {string} sessionId session id.
     * @param {string} preset preset name.
     * @returns {Promise<string>} the preset read back from the session.
     */
    async setSessionPermission(sessionId, preset) {
      const execution = await this.executeCommand({ sessionId, line: '/permission ' + preset })
      if (execution === undefined) throw new Error('this host has no /permission command')
      if (execution.result.kind !== 'success') {
        throw new Error(execution.result.text || 'the host refused the permission switch')
      }
      const current = await this.sessionPermission(sessionId)
      if (current !== preset) {
        throw new Error(current === undefined
          ? 'the switch could not be confirmed'
          : 'the host still reports ' + current)
      }
      return current
    },

    /**
     * List the schedules the Tasks screen shows.
     * @returns {Promise<object[]>} schedule catalog entries.
     */
    async listSchedules() {
      const value = await invoke('schedule', 'list', { request: { limit: 100 } })
      return Array.isArray(value?.items) ? value.items : []
    },

    /**
     * Create one schedule.
     * @param {object} request ScheduleCreateRequest.
     * @returns {Promise<object>} stored schedule catalog entry.
     */
    async createSchedule(request) {
      return invoke('schedule', 'create', { request })
    },

    /**
     * Update or delete one schedule.
     * @param {object} request ScheduleEditRequest.
     * @returns {Promise<object>} edit result.
     */
    async editSchedule(request) {
      return invoke('schedule', 'edit', { request })
    },

    /**
     * Run one schedule now.
     * @param {string} id schedule id.
     * @returns {Promise<object>} run result.
     */
    async runSchedule(id) {
      return invoke('schedule', 'run', { request: { id } })
    },

    /**
     * One schedule's delivery history.
     * @param {string} id schedule id.
     * @param {number} limit rows.
     * @returns {Promise<object>} history result.
     */
    async scheduleHistory(id, limit) {
      return invoke('schedule', 'history', { request: { id, limit } })
    },

    /**
     * Read one session with its event history.
     * @param {string} sessionId session id.
     * @param {object} [options] options.
     * @param {number} [options.maxMessages] history cap.
     * @returns {Promise<{item: object|undefined, events: Array<object>, projections: object}>} snapshot.
     */
    async readSession(sessionId, options = {}) {
      const controller = new AbortController()
      try {
        // typertGateway.stream() resolves to an AsyncIterable; it is a Promise.
        const stream = await gateway.stream({
          namespace: 'session',
          method: 'follow',
          peer,
          signal: controller.signal,
          args: {
            request: {
              address: options.address ?? { kind: 'session', sessionId },
              // assistantStream is a const-true field in the host schema: sending
              // false fails strict boundary validation, so omit it instead.
              ...(Number.isSafeInteger(options.maxMessages) ? { maxMessages: options.maxMessages } : {}),
            },
          },
        })
        const iterator = stream[Symbol.asyncIterator]()
        const first = await iterator.next()
        await iterator.return?.()
        const snapshot = first.done ? undefined : first.value
        const records = Array.isArray(snapshot?.records) ? snapshot.records : []
        const events = records.map(record => record?.event).filter(Boolean)
        return { item: undefined, events, projections: snapshot?.projections ?? {} }
      } catch (error) {
        if (/durable parent address|owned by subagent routing/i.test(String(error?.message ?? error))) {
          const rejected = new Error('This is a subagent session; open the parent chat instead.')
          rejected.code = 'subagent-session'
          throw rejected
        }
        throw error
      } finally {
        controller.abort(new Error('snapshot received'))
      }
    },

    /**
     * Ensure a session exists, creating one when needed.
     * @param {string} [sessionId] preferred id.
     * @returns {Promise<string>} the id to use.
     */
    async ensureSession(sessionId, workspacePath, workspaceId) {
      const request = {}
      if (sessionId) request.sessionId = sessionId
      // workspaceId and cwd are EXCLUSIVE in session/create: cwd creates a
      // session that owns a directory but joins no Workspace, which is what
      // the GUI shows as "ungrouped". Joining the Workspace is what groups it.
      //
      // Two callers name the workspace differently: the composer sends a path
      // (workspace), the project lanes send our own project_id, which IS the
      // DSH workspace id. Accept either.
      let target
      if (typeof workspaceId === 'string' && workspaceId.length > 0) {
        const { workspaces } = await this.workspaces()
        target = workspaces.find(workspace => workspace.id === workspaceId)?.id
      }
      if (target === undefined && typeof workspacePath === 'string' && workspacePath.length > 0) {
        target = await this.ensureWorkspace(workspacePath)
      }
      if (target !== undefined) request.workspaceId = target
      const value = await invoke('session', 'create', { request })
      // The new session joins a Workspace, which changes the baseline. Drop the
      // cache so the very next list read shows the grouping, not five-seconds-ago.
      workspaceCache = undefined
      workspaceCacheAt = 0
      const created = value?.sessionId
      if (typeof created !== 'string' || created.length === 0) throw new Error('session/create returned no sessionId')
      return created
    },

    /**
     * Current model selection of a session, from its projections.
     * @param {string} sessionId session id.
     * @returns {Promise<{provider?: string, model?: string, reasoningEffort?: string}|undefined>} selection.
     */
    async modelSelection(sessionId) {
      const rows = await this.listSessions()
      const row = rows.find(entry => String(entry?.sessionId) === String(sessionId))
      return selectionOf(row)
    },

    /**
     * Change the model (and keep a compatible reasoning effort) for one session.
     *
     * The client's model picker calls `POST /api/session/update`; applying the
     * pick through `session/selectModel` is what makes the next turn actually
     * use it. The effort is carried over when the new model offers it, otherwise
     * the new model's default (or its first level) is used, so switching models
     * never fails just because the previous effort does not exist there.
     * @param {object} input request.
     * @param {string} input.sessionId session to change.
     * @param {string} input.model model id from the client.
     * @param {string} [input.provider] provider route from the client.
     * @returns {Promise<{provider: string, model: string, reasoningEffort?: string}>} accepted selection.
     */
    async selectModel({ sessionId, model, provider }) {
      const requested = parseModelRequest(model, provider)
      if (requested.model.length === 0) throw new Error('model is required')
      const current = await this.modelSelection(sessionId).catch(() => undefined)
      const catalog = await modelCatalog()
      let match = catalogModel(catalog, requested.provider ?? current?.provider, requested.model)
      if (match === undefined && requested.provider === undefined) {
        match = catalogModel(catalog, undefined, requested.model)
      }
      if (match === undefined) {
        throw new Error('model "' + requested.model + '"' +
          (requested.provider === undefined ? '' : ' for provider "' + requested.provider + '"') +
          ' is not available in the model catalog')
      }
      const offered = effortIdsOf(match.entry)
      let reasoningEffort
      if (offered.length > 0) {
        // Carry the current effort over when the new model offers it (or an
        // alias); otherwise use the new model's declared default, and only then
        // its first level. Falling straight to offered[0] would quietly pick
        // "off"/"low" when the new model declares a higher default.
        const declaredDefault = typeof match.entry?.reasoning?.defaultEffort === 'string'
          && offered.includes(match.entry.reasoning.defaultEffort)
          ? match.entry.reasoning.defaultEffort
          : undefined
        const carried = current?.reasoningEffort === undefined
          ? undefined
          : coerceEffort(String(current.reasoningEffort), offered)
        reasoningEffort = carried ?? declaredDefault ?? offered[0]
      }
      const value = await invoke('session', 'selectModel', {
        request: {
          sessionId,
          provider: match.provider,
          model: match.model,
          ...(reasoningEffort === undefined ? {} : { reasoningEffort }),
        },
      })
      const selected = value?.selected ?? {}
      const acceptedProvider = typeof selected.provider === 'string' ? selected.provider : match.provider
      const acceptedModel = typeof selected.model === 'string' ? selected.model : match.model
      const acceptedEffort = typeof selected.reasoningEffort === 'string' ? selected.reasoningEffort : reasoningEffort
      return {
        provider: acceptedProvider,
        model: acceptedModel,
        ...(acceptedEffort === undefined ? {} : { reasoningEffort: acceptedEffort }),
      }
    },

    /**
     * DSH's built-in MCP servers (`@deepseek-ai/dsh-mcp-manager`), as Redde's
     * Settings -> Agent -> Gateway lists them. Names and live status come from
     * the manager's `watch` stream (its first emission is the current list);
     * transport and endpoint come from the manager's settings entry. A server a
     * plugin registers has no settings entry: it is listed with `plugin` set,
     * because it switches with its plugin, not here.
     * @returns {Promise<{servers: Array<object>}>} rows, empty when the manager is absent.
     */
    async mcpServers() {
      const views = await mcpViews()
      if (views === undefined) return { servers: [] }
      const form = await mcpSettingsForm()
      const configured = form?.servers ?? {}
      return {
        servers: views.filter(view => typeof view?.name === 'string' && view.configured !== false).map(view => {
          const entry = configured[view.name]
          const state = String(view.status?.state ?? '')
          const row = { name: view.name, status: state }
          if (entry === undefined) return { ...row, enabled: state !== 'disabled', plugin: 'plugin' }
          const transport = entry.transport === 'stdio' ? 'stdio' : 'http'
          return {
            ...row,
            transport,
            enabled: entry.enabled !== false,
            ...(transport === 'stdio'
              ? { command: String(entry.command ?? ''), args: Array.isArray(entry.args) ? entry.args.map(String) : [] }
              : { url: String(entry.url ?? '') }),
          }
        }),
      }
    },

    /**
     * Switch one configured built-in MCP server on or off. One path edit
     * (`servers.<name>.enabled`) through settings/mutate, revision-checked, so
     * no other field and no redacted secret is rewritten.
     * @param {string} name server key.
     * @param {boolean} enabled wanted state.
     * @returns {Promise<{ok: true}|{ok: false, status: number, reason: string}>} outcome.
     */
    async setMcpServerEnabled(name, enabled) {
      const form = await mcpSettingsForm()
      if (form === undefined) return { ok: false, status: 404, reason: 'DeepSeek Harness has no built-in MCP manager.' }
      if (form.writable === false) return { ok: false, status: 409, reason: 'This DeepSeek Harness profile is read-only.' }
      if (form.servers[name] === undefined) {
        const listed = (await mcpViews() ?? []).some(view => view?.name === name && view.configured !== false)
        return listed
          ? { ok: false, status: 409, reason: 'The server ' + name + ' comes from a plugin: switch it with its plugin.' }
          : { ok: false, status: 404, reason: 'There is no MCP server named ' + name + '.' }
      }
      await invoke('settings', 'mutate', {
        ns: form.ns,
        ops: [{ op: 'set', path: ['servers', name, 'enabled'], value: enabled === true }],
        expectedRevision: form.revision,
      })
      return { ok: true }
    },

    /**
     * Test one built-in MCP server: connect, list its tools, close, without
     * touching the live instance (a disabled entry can be tested).
     * @param {string} name server key.
     * @returns {Promise<{ok: boolean, tools: Array<{name: string}>, error?: string}>} outcome.
     */
    async probeMcpServer(name) {
      let result
      try {
        result = await invoke('mcpManager', 'probe', { name })
      } catch (error) {
        // An unknown name or a manager that refuses the probe: a failed test,
        // which Redde shows as the result, not a server error.
        return { ok: false, tools: [], error: String(error?.message ?? error) }
      }
      if (result?.ok === true) {
        return { ok: true, tools: (Array.isArray(result.toolNames) ? result.toolNames : []).map(tool => ({ name: String(tool) })) }
      }
      return { ok: false, tools: [], error: String(result?.message ?? 'The server did not answer.') }
    },

    /**
     * Change the deployment default model: the `agent-default-model` profile
     * entry new agents start on. Written through the settings service, which
     * validates the whole Config, refuses a stale revision and persists the
     * profile patch. The effort is carried over when the new model offers it,
     * else the model's declared default, else its first level.
     * @param {object} input input.
     * @param {string} input.model model id.
     * @param {string} [input.provider] provider route.
     * @returns {Promise<{ok: true, provider: string, model: string, reasoningEffort?: string}|{ok: false, reason: string}>} outcome.
     */
    async setDefaultModel({ model, provider }) {
      const request = parseModelRequest(model, provider)
      if (request.model.length === 0) return { ok: false, reason: 'No model was named.' }
      const match = catalogModel(await modelCatalog(), request.provider, request.model)
      if (match === undefined) return { ok: false, reason: 'DeepSeek Harness has no model ' + request.model + '.' }
      const described = await invoke('settings', 'describe', {})
      if (described?.writable === false) return { ok: false, reason: 'This DeepSeek Harness profile is read-only.' }
      const view = (Array.isArray(described?.namespaces) ? described.namespaces : []).find(entry => entry?.ns === DEFAULT_MODEL_NS)
      if (view === undefined) return { ok: false, reason: 'This DeepSeek Harness has no default-model setting.' }
      const current = view.value !== null && typeof view.value === 'object' ? view.value : {}
      const offered = effortIdsOf(match.entry)
      let reasoningEffort
      if (offered.length > 0) {
        const declared = typeof match.entry?.reasoning?.defaultEffort === 'string' && offered.includes(match.entry.reasoning.defaultEffort)
          ? match.entry.reasoning.defaultEffort
          : undefined
        const carried = typeof current.reasoningEffort === 'string' ? coerceEffort(current.reasoningEffort, offered) : undefined
        reasoningEffort = carried ?? declared ?? offered[0]
      }
      await invoke('settings', 'update', {
        ns: DEFAULT_MODEL_NS,
        patch: { provider: match.provider, model: match.model, ...(reasoningEffort === undefined ? {} : { reasoningEffort }) },
        expectedRevision: Number.isSafeInteger(view.revision) ? view.revision : undefined,
      })
      // The catalog carries the deployment default; the next read must see it.
      catalogCache = undefined
      return { ok: true, provider: match.provider, model: match.model, ...(reasoningEffort === undefined ? {} : { reasoningEffort }) }
    },

    /**
     * Reasoning-effort state of a session.
     *
     * The effort in force is the session's recorded selection; the levels on
     * offer are the ones the selected model declares in the model catalog.
     *
     * @param {object} input input.
     * @param {string} [input.sessionId] session id.
     * @param {string} [input.provider] explicit provider (composer query).
     * @param {string} [input.model] explicit model (composer query).
     * @returns {Promise<{provider?: string, model?: string, effort: string, supportedEfforts: string[]}>} state.
     */
    async reasoning({ sessionId, provider, model }) {
      const catalog = await modelCatalog()
      const selection = typeof sessionId === 'string' && sessionId.length > 0
        ? await this.modelSelection(sessionId)
        : undefined
      const resolvedProvider = provider ?? selection?.provider ?? catalog?.default?.provider
      const resolvedModel = model ?? selection?.model ?? catalog?.default?.model
      const match = catalogModel(catalog, resolvedProvider, resolvedModel)
      const offered = effortIdsOf(match?.entry)
      const selectionEffort = selection !== undefined && selection.model === (match?.model ?? resolvedModel)
        ? selection.reasoningEffort
        : undefined
      const effort = selectionEffort ??
        match?.entry?.reasoning?.defaultEffort ??
        catalog?.default?.reasoningEffort ??
        (offered.length > 0 ? offered[Math.floor(offered.length / 2)] : 'medium')
      return {
        ...(typeof resolvedProvider === 'string' ? { provider: resolvedProvider } : {}),
        ...(typeof resolvedModel === 'string' ? { model: resolvedModel } : {}),
        effort: String(effort),
        supportedEfforts: offered.length > 0 ? offered : ['off', 'low', 'medium', 'high', 'max'],
      }
    },

    /**
     * Change the reasoning effort of a session.
     *
     * DSH has no separate effort endpoint: effort is part of the model
     * selection, so the current provider/model are replayed with the new effort.
     * selectModel requires BOTH, which is why they are resolved from the catalog
     * when the session has not recorded a selection yet.
     *
     * @param {object} input input.
     * @param {string} input.sessionId session id.
     * @param {string} input.effort effort id.
     * @returns {Promise<{ok: boolean, effort: string, provider: string, model: string, supportedEfforts: string[]}>} outcome.
     */
    async setReasoningEffort({ sessionId, effort }) {
      const state = await this.reasoning({ sessionId })
      const provider = state.provider
      const model = state.model
      if (typeof provider !== 'string' || provider.length === 0 || typeof model !== 'string' || model.length === 0) {
        throw new Error('no model is selected for this session yet, so its reasoning effort cannot be changed')
      }
      const offered = state.supportedEfforts
      const wanted = coerceEffort(effort, offered)
      if (wanted === undefined) {
        throw Object.assign(
          new Error('effort "' + effort + '" is not offered by ' + provider + '/' + model + '; use one of ' + offered.join(', ')),
          { code: 'effort-unsupported', supportedEfforts: offered },
        )
      }
      const value = await invoke('session', 'selectModel', {
        request: { sessionId, provider, model, reasoningEffort: wanted },
      })
      const selected = value?.selected
      return {
        ok: true,
        effort: typeof selected?.reasoningEffort === 'string' ? selected.reasoningEffort : wanted,
        provider: typeof selected?.provider === 'string' ? selected.provider : provider,
        model: typeof selected?.model === 'string' ? selected.model : model,
        supportedEfforts: offered,
      }
    },

    /**
     * Serve a file referenced by a chat: an absolute path, a session-relative
     * path, or an attachment id from DSH's content-addressed store.
     * @param {string} sessionId session the reference belongs to.
     * @param {string} reference path or attachment id.
     * @returns {Promise<{body: Buffer, contentType: string}|undefined>} file bytes.
     */
    async readMedia(sessionId, reference) {
      const fromAttachment = async id => {
        const sha = String(id).replace(/^sha256:/, '').replace(/^attachment:/, '')
        if (!/^[a-f0-9]{64}$/i.test(sha)) return undefined
        // Peer-free on purpose: a plugin must not hard-require a host package
        // just to find its own state directory.
        const home = process.env.DSH_HOME || join(homedir(), '.dsh')
        const path = join(home, 'attachments', 'v1', 'objects', sha.slice(0, 2), sha)
        try {
          const body = await readFile(path)
          return { body, contentType: contentTypeFor(path) }
        } catch {
          return undefined
        }
      }

      const raw = String(reference ?? '')
      if (raw.length === 0) return undefined
      if (raw.startsWith('attachment:') || /^[a-f0-9]{64}$/i.test(raw) || /^sha256:[a-f0-9]{64}$/i.test(raw)) {
        const attachment = await fromAttachment(raw)
        if (attachment !== undefined) return attachment
      }

      const resolved = await this.resolvePath(sessionId, raw)
      if (resolved === undefined) return undefined
      try {
        const body = await readFile(resolved)
        return { body, contentType: contentTypeFor(resolved) }
      } catch {
        return undefined
      }
    },

    /**
     * Resolve a client-supplied path: absolute as-is, otherwise relative to the
     * session's working directory. An empty reference means "the session cwd".
     * @param {string} sessionId session id.
     * @param {string} reference path or empty.
     * @returns {Promise<string|undefined>} absolute path.
     */
    async resolvePath(sessionId, reference) {
      const raw = String(reference ?? '').trim()
      if (raw.startsWith('/')) return raw
      const cwd = await this.cwdOf(sessionId)
      if (cwd === undefined) return undefined
      return raw.length === 0 ? cwd : join(cwd, raw)
    },

    /**
     * List one directory for the workspace file browser (GET /api/list).
     * @param {string} sessionId session id (defines the relative-path base).
     * @param {string} reference directory path, absolute or session-relative.
     * @returns {Promise<object|undefined>} listing, undefined when absent.
     */
    async listDir(sessionId, reference) {
      const target = await this.resolvePath(sessionId, reference)
      if (target === undefined) return undefined
      let dirents
      try {
        dirents = await readdir(target, { withFileTypes: true })
      } catch {
        return undefined
      }
      const entries = []
      for (const dirent of dirents) {
        const full = join(target, dirent.name)
        let size
        let modified
        try {
          const stats = await stat(full)
          size = stats.size
          modified = Math.floor(stats.mtimeMs / 1000)
        } catch { /* vanished between readdir and stat */ }
        entries.push({
          name: dirent.name,
          path: full,
          is_dir: dirent.isDirectory(),
          kind: dirent.isDirectory() ? 'dir' : 'file',
          ...(size === undefined ? {} : { size }),
          ...(modified === undefined ? {} : { modified }),
        })
      }
      entries.sort((left, right) => (left.is_dir === right.is_dir
        ? left.name.localeCompare(right.name)
        : (left.is_dir ? -1 : 1)))
      return {
        path: target,
        name: basename(target) || target,
        parent: dirname(target),
        entries,
        dirs: entries.filter(entry => entry.is_dir).map(entry => entry.name),
        files: entries.filter(entry => !entry.is_dir).map(entry => entry.name),
        count: entries.length,
      }
    },

    /**
     * Read one text file for the workspace file browser (GET /api/file).
     * @param {string} sessionId session id (defines the relative-path base).
     * @param {string} reference file path, absolute or session-relative.
     * @param {object} [options] options.
     * @param {number} [options.maxBytes] read only this prefix (a preview).
     * @returns {Promise<object|undefined>} file payload, undefined when absent or binary.
     */
    async readText(sessionId, reference, options = {}) {
      const target = await this.resolvePath(sessionId, reference)
      if (target === undefined) return undefined
      const maxBytes = Number.isSafeInteger(options?.maxBytes) && options.maxBytes > 0
        ? options.maxBytes
        : undefined
      let body
      let size
      try {
        if (maxBytes === undefined) {
          body = await readFile(target)
          size = body.length
        } else {
          // A preview must not load a large file whole: read the window only.
          const handle = await open(target, 'r')
          try {
            const info = await handle.stat()
            if (info.isDirectory()) return undefined
            size = info.size
            const length = Math.min(size, maxBytes)
            const buffer = Buffer.alloc(length)
            let offset = 0
            while (offset < length) {
              const { bytesRead } = await handle.read(buffer, offset, length - offset, offset)
              if (bytesRead === 0) break
              offset += bytesRead
            }
            body = buffer.subarray(0, offset)
          } finally {
            await handle.close()
          }
        }
      } catch {
        return undefined
      }
      // A binary file belongs on /api/file/raw; a NUL byte is a cheap tell.
      if (body.includes(0)) return undefined
      const content = body.toString('utf8')
      return {
        content,
        path: target,
        name: basename(target),
        language: extname(target).replace(/^\./, '').toLowerCase(),
        size: size ?? body.length,
        lines: content.length === 0 ? 0 : content.split('\n').length,
        truncated: (size ?? body.length) > body.length,
      }
    },

    /**
     * Working directory of a session, used to resolve relative media paths.
     * @param {string} sessionId session id.
     * @returns {Promise<string|undefined>} cwd.
     */
    async cwdOf(sessionId) {
      try {
        const rows = await this.listSessions()
        const row = rows.find(entry => String(entry?.sessionId) === sessionId)
        if (typeof row?.cwd === 'string' && row.cwd.length > 0) return row.cwd
      } catch { /* fall through */ }
      return undefined
    },

    /**
     * Send a user message into a session.
     * @param {object} options options.
     * @param {string} options.sessionId session id.
     * @param {string} options.text message text.
     * @param {'queue'|'steer'} [options.mode] delivery mode.
     * @returns {Promise<{accepted: boolean}>} acceptance.
     */
    async prompt({ sessionId, text, images = [], mode = 'queue' }) {
      const content = []
      if (typeof text === 'string' && text.length > 0) content.push({ type: 'text', text })
      for (const image of Array.isArray(images) ? images : []) {
        if (typeof image?.mediaType !== 'string') continue
        if (!['image/png', 'image/jpeg', 'image/webp', 'image/gif'].includes(image.mediaType)) continue
        let data = typeof image.data === 'string' && image.data.length > 0 ? image.data : null
        if (data === null && typeof image.path === 'string' && image.path.length > 0) {
          // The Hermes listener passes the staged path, not bytes, so the
          // gateway's and facade's JSON body caps never gate a full image.
          try {
            const info = await stat(image.path)
            if (!info.isFile() || info.size === 0 || info.size > 25 * 1024 * 1024) {
              throw new Error('staged image is not a readable file within the size limit')
            }
            data = (await readFile(image.path)).toString('base64')
          } catch { /* an unreadable staged file is a failed prompt */ }
        }
        if (data === null) throw new Error('image bytes unavailable')
        content.push({
          type: 'image',
          mediaType: image.mediaType,
          data,
          ...(typeof image.name === 'string' && image.name.length > 0 ? { name: image.name } : {}),
        })
      }
      if (content.length === 0) throw new Error('prompt content required')
      const value = await invoke('session', 'prompt', {
        request: {
          requestId: randomUUID(),
          sessionId,
          mode,
          content,
        },
      })
      return { accepted: value?.accepted !== false }
    },

    /**
     * Cancel the running turn.
     * @param {string} sessionId session id.
     * @returns {Promise<void>} resolves when admission is acknowledged.
     */
    async cancel(sessionId) {
      await invoke('session', 'cancel', { request: { sessionId } })
    },

    /**
     * Stream a session's live frames.
     *
     * `session/follow` opens with one `snapshot` frame (a history window plus
     * the session's projections, `dsh-api-session-controller` `types.ts`
     * SessionFollowFrame), then ordered durable `event` frames and, with
     * `assistantStream`, the process-local `assistant-stream` frames. The
     * foreign-turn follower only needs the snapshot's projections, so it asks
     * for a small window; the chat stream keeps DSH's default.
     *
     * @param {string} sessionId session id.
     * @param {object} options options.
     * @param {AbortSignal} options.signal cancellation.
     * @param {number} [options.maxMessages] opening window budget.
     * @param {{minMessages: number, minTurns: number}} [options.turnWindow] stop the window at a turn start.
     * @returns {AsyncIterable<object>} frames.
     */
    async *follow(sessionId, { signal, maxMessages, turnWindow }) {
      // stream() resolves to an AsyncIterable, so yield through it rather than
      // handing the promise back to a for-await consumer.
      const iterable = await gateway.stream({
        namespace: 'session',
        method: 'follow',
        peer,
        signal,
        args: {
          request: {
            address: { kind: 'session', sessionId },
            assistantStream: true,
            ...(Number.isSafeInteger(maxMessages) && maxMessages > 0 ? { maxMessages } : {}),
            ...(turnWindow === undefined ? {} : { turnWindow }),
          },
        },
      })
      for await (const frame of iterable) yield frame
    },

    /**
     * Model catalog for the composer.
     * @returns {Promise<object>} catalog.
     */
    /**
     * Register one DSH system-prompt section whose text is chosen per session.
     * DSH asks the section on every assembly with the session being assembled;
     * an empty answer contributes nothing, so only the sessions `textFor`
     * answers for are changed. This is how a bot's chats get its soul.
     * @param {(sessionId: string) => string} textFor text for a DSH session id.
     * @returns {() => void} removes the section.
     */
    promptSection(textFor) {
      if (typeof ctx.inject !== 'function') return () => {}
      const fiber = ctx.inject(['systemPrompt'], scope => {
        const prompt = scope.systemPrompt
        let order = 1
        try { order = prompt.getSectionOrder('DEPLOYMENT_PERSONA_PREFIX') + 1 } catch { /* older registry: after the persona */ }
        prompt.section({
          name: 'hermes-facade/bot-soul',
          order,
          interpolate: false,
          text: context => {
            const sessionId = context?.session?.id
            if (typeof sessionId !== 'string' || sessionId.length === 0) return ''
            try {
              const answer = textFor(sessionId)
              return typeof answer === 'string' ? answer : ''
            } catch (error) {
              logger.warn?.('hermes-facade: bot soul lookup failed: ' + String(error?.message ?? error))
              return ''
            }
          },
        })
      })
      return () => { try { fiber?.dispose?.() } catch { /* already gone with the plugin */ } }
    },

    /**
     * Register the `message_agent` tool, delivered by `deliver`.
     *
     * Hermex's @mention note tells the agent to use message_agent, a Hermes host
     * tool DSH does not have. The tool is a plain DSH tool definition (JSON
     * Schema parameters), so the facade needs no DSH package import.
     * @param {(input: {fromSessionId?: string, to: string, text: string, sessionId?: string}) => Promise<object>} deliver delivery.
     * @returns {() => void} removes the tool.
     */
    agentTool(deliver) {
      if (typeof ctx.inject !== 'function') return () => {}
      const fiber = ctx.inject(['tools'], scope => {
        scope.tools.register({
          name: 'message_agent',
          description: 'Send a message to another agent (a bot) on this host, such as one the user @mentioned. ' +
            'Compose your own message; do not forward the user\'s text verbatim. The message starts a turn in that agent\'s chat, ' +
            'visible in the app; its answer arrives later as a new message in this chat, not as this tool\'s result. ' +
            'To answer a message you received, use the to and session_id it names. Use "hermes" for the main agent.',
          parameters: {
            type: 'object',
            properties: {
              to: { type: 'string', description: 'The agent\'s handle, without "@" (for example "checker"), or "hermes" for the main agent.' },
              text: { type: 'string', description: 'The message.' },
              session_id: { type: 'string', description: 'Only to answer a message you received: the session_id that message names.' },
            },
            required: ['to', 'text'],
          },
          output: {
            schema: {
              type: 'object',
              properties: {
                delivered: { type: 'boolean' },
                to: { type: 'string' },
                session_id: { type: 'string' },
                status: { type: 'string' },
                reason: { type: 'string' },
              },
              required: ['delivered', 'to'],
            },
            render(_args, value) {
              if (value?.delivered === true) {
                return [{ type: 'text', text: 'delivered to @' + value.to + (value.status === 'queued' ? ' (queued behind its current turn)' : '') + '; its answer will arrive as a new message here' }]
              }
              return [{ type: 'text', text: 'not delivered: ' + String(value?.reason ?? 'unknown reason') }]
            },
          },
          async execute(args, exec) {
            const sessionId = exec?.agent?.session?.id
            return deliver({
              ...(typeof sessionId === 'string' ? { fromSessionId: sessionId } : {}),
              to: String(args?.to ?? ''),
              text: String(args?.text ?? ''),
              ...(typeof args?.session_id === 'string' && args.session_id.length > 0 ? { sessionId: args.session_id } : {}),
            })
          },
        })
      })
      return () => { try { fiber?.dispose?.() } catch { /* already gone with the plugin */ } }
    },

    async models() {
      // ModelCatalog: { default: {provider, model}, groups: [{id, name, models:[{id,name,reasoning}]}], failures }
      return modelCatalog()
    },

    /**
     * Warm the catalog so the first composer open is not a cold, slow read.
     * @returns {void}
     */
    warm() {
      void modelCatalog().catch(() => {})
    },

    /**
     * Slash-command catalog. DSH exposes none in this shape; an empty list
     * makes the client hide the menu instead of failing the composer.
     * @returns {Promise<Array<object>>} commands.
     */
    async commands() {
      return []
    },

    /**
     * Execute one host-registered slash command against a session's agent.
     *
     * DSH owns the command grammar and the domain state behind it: `/goal` is
     * registered by its own plugin against the goal service, so a goal verb has
     * to travel through this execution instead of being re-implemented here.
     * The Remote takes its receiving agent as a lookup identity: the session id
     * is resolved by the host's own agent registry to that session's live Agent,
     * so the handler acts on exactly the agent that persists the result. The
     * facade never resumes a session to find one.
     *
     * @param {object} input input.
     * @param {string} input.sessionId session whose agent receives the command.
     * @param {string} input.line complete slash-command line, e.g. `/goal status`.
     * @returns {Promise<{commandId: string, result: {kind: string, text?: string}}|undefined>} execution, undefined when the host resolves no such command.
     */
    async executeCommand({ sessionId, line }) {
      const value = await invoke('commands', 'execute', {
        agentId: sessionId,
        line,
        submittedAttachments: [],
      })
      // The host returns undefined for a syntax or name that does not resolve:
      // that is an honest unknown command, not an empty success.
      if (value === null || typeof value !== 'object') return undefined
      const result = value.result
      if (result === null || typeof result !== 'object' || typeof result.kind !== 'string') {
        throw new Error('commands/execute returned no command result')
      }
      return {
        commandId: typeof value.commandId === 'string' ? value.commandId : '',
        result: { kind: result.kind, ...(typeof result.text === 'string' ? { text: result.text } : {}) },
      }
    },

    /**
     * The host's plugin bundles and the Remotes that change them.
     *
     * These are DSH's plugin PACKAGES - the same rows the desktop Plugins screen
     * shows - not the Loader's composition entries. A bundle the profile declares
     * is the user's own install; one the installation ships comes from elsewhere
     * and only the host's own `readOnlyReason` says whether it may be toggled.
     */
    plugins: {
      /**
       * Whether this host has the pluginManager Remote.
       *
       * Only a dispatch code that says the Remote is absent is remembered: a
       * transient invocation failure, or a bundle reply that could not be read,
       * proves nothing about the host and is retried on the next call. A
       * remembered `false` makes the caller answer method-not-found, which
       * Hermex 2.1.0 renders as its "Couldn't Load Plugins" screen - so it must
       * never be pinned by anything short of a real capability refusal.
       * @returns {Promise<boolean>} availability.
       */
      async available() {
        if (pluginsAvailable !== undefined) return pluginsAvailable
        try {
          await bundleList()
          pluginsAvailable = true
          return true
        } catch (error) {
          const code = typeof error?.code === 'string' ? error.code : ''
          // Anything else is this call's failure, not a fact about the host: let
          // it propagate so the caller answers a real error the phone can retry.
          if (!PLUGIN_SERVICE_MISSING_CODES.has(code)) throw error
          pluginsAvailable = false
          logger.warn?.('hermes-facade: pluginManager is not mounted: ' + String(error?.message ?? error))
          return false
        }
      },

      /**
       * The host's plugin bundles.
       *
       * A known-unavailable service is refused locally rather than sent a call
       * that cannot succeed; a failure of the Remote itself propagates, so the
       * caller reports an error instead of an empty list that would read as
       * "this host has no plugins".
       * @returns {Promise<Array<object>>} BundleInfo rows.
       */
      async listBundles() {
        if (pluginsAvailable === false) throw new Error('pluginManager is not available on this host')
        return bundleList()
      },

      /**
       * Enable or disable one bundle through the profile manifest.
       * @param {string} name bundle package name.
       * @param {boolean} enabled desired state.
       * @returns {Promise<object>} ChangeResult: `application` says whether the
       *   change took effect now, needs a restart, is overridden, or failed, and
       *   `error`/`warnings` carry the host's own wording when it did not.
       */
      async setBundleEnabled(name, enabled) {
        return invoke('pluginManager', 'setBundleEnabled', { name, enabled })
      },

      /**
       * The versions one bundle could be updated to.
       *
       * The host answers a PluginVersionList: `listed` with the registry that
       * answered and the versions newer than the install, newest first, or
       * `refused` with its own reason when the package cannot be looked up.
       * @param {string} name bundle package name.
       * @returns {Promise<object>} PluginVersionList.
       */
      async listVersions(name) {
        return invoke('pluginManager', 'listVersions', { name })
      },

      /**
       * Replace one bundle with another version.
       * @param {string} name bundle package name.
       * @param {string} version version to install.
       * @param {{registry: string|null}} options the registry that answered the
       *   version list; null lets the host choose its own.
       * @returns {Promise<object>} PluginUpdateResult: `result` is the
       *   ChangeResult of the step that ran, `restore` an undone update.
       */
      async updateBundle(name, version, options) {
        return invoke('pluginManager', 'updateBundle', { name, version, options })
      },

      /**
       * Install one bundle. The host runs pnpm in the profile and restores the
       * profile when the install fails.
       * @param {string} spec pnpm install spec.
       * @param {object} options InstallBundleOptions.
       * @returns {Promise<object>} ChangeResult; `pendingBuilds` names packages
       *   whose install scripts need permission on the host.
       */
      async installBundle(spec, options) {
        return invoke('pluginManager', 'installBundle', { spec, options })
      },

      /**
       * Uninstall one bundle the profile installed.
       * @param {string} name bundle package name.
       * @returns {Promise<object>} ChangeResult.
       */
      async removeBundle(name) {
        return invoke('pluginManager', 'removeBundle', { name })
      },

      /**
       * The configured plugin indexes. `pluginMarket` is an optional bundle.
       * @returns {Promise<Array<{url: string}>|undefined>} indexes, undefined
       *   when this host does not run the plugin market.
       */
      async marketIndexes() {
        try {
          return await invoke('pluginMarket', 'listIndexes', {})
        } catch (error) {
          if (PLUGIN_SERVICE_MISSING_CODES.has(String(error?.code ?? ''))) return undefined
          throw error
        }
      },

      /**
       * One page of an index.
       * @param {string} url configured index URL.
       * @param {object} query MarketQuery.
       * @returns {Promise<object>} MarketSearchResult.
       */
      async marketSearch(url, query) {
        return invoke('pluginMarket', 'search', { url, query })
      },
    },

    /**
     * Read one secret by its credential reference, the way DSH's own model
     * providers do. The environment answers only where no provider is mounted.
     * @param {string} ref environment-variable-shaped name.
     * @returns {Promise<string|undefined>} value.
     */
    async credential(ref) {
      const credentials = typeof ctx.get === 'function' ? ctx.get('credentials') : undefined
      if (credentials === undefined) return process.env[ref]
      return (await credentials.resolve(ref))?.value
    },

    /**
     * The model providers DSH is set up with that speak OpenAI's API at a known
     * address, so they can be asked for speech with the key DSH holds for them.
     * @returns {Promise<Array<{id: string, name: string, baseUrl: string, keyEnv?: string}>>} providers.
     */
    async speechProviders() {
      const described = await invoke('settings', 'describe', {})
      const view = (Array.isArray(described?.namespaces) ? described.namespaces : []).find(entry => entry?.ns === 'llm-pi-ai')
      return Object.entries(view?.value?.providers ?? {}).flatMap(([id, entry]) => {
        if (!/^https?:\/\//.test(entry?.baseURL ?? '') || !String(entry.api ?? '').startsWith('openai')) return []
        return [{
          id,
          name: typeof entry.displayName === 'string' && entry.displayName.length > 0 ? entry.displayName : id,
          baseUrl: entry.baseURL.replace(/\/+$/, ''),
          ...(typeof entry.apiKeyEnv === 'string' && entry.apiKeyEnv.length > 0 ? { keyEnv: entry.apiKeyEnv } : {}),
        }]
      })
    },

    /**
     * DSH's own speech synthesis (`ctx.textToSpeech`, DSH 0.3's read-aloud
     * bundle). Read per use, because the bundle can be turned on or off.
     * @returns {object|undefined} service.
     */
    textToSpeech() {
      return typeof ctx.get === 'function' ? ctx.get('textToSpeech') : undefined
    },

    /**
     * Transcribe one complete recording through the host's speech Remote.
     *
     * The speech controller owns the intake rules: it accepts canonical base64
     * of a 16 kHz mono PCM16 WAV, validates it before any provider runs, and
     * refuses everything else with `speech/invalid-audio`. Those failures are
     * forwarded unchanged (the listener turns them into a refusal with the
     * host's own wording) instead of being softened into an empty transcript.
     *
     * A reply without text is a broken host reply, not silence: a provider that
     * heard nothing answers with an empty string, which stays a real success.
     *
     * @param {object} request request.
     * @param {string} request.audioBase64 base64 of one complete recording.
     * @param {string} [request.providerId] recognizer id; the host default when omitted.
     * @param {string} [request.language] language hint.
     * @returns {Promise<{text: string, provider?: string}>} transcript and the recognizer that produced it.
     */
    async transcribe({ audioBase64, providerId, language } = {}) {
      if (typeof audioBase64 !== 'string' || audioBase64.length === 0) {
        throw new Error('speech/transcribe needs a non-empty audioBase64')
      }
      const value = await invoke('speech', 'transcribe', {
        request: {
          audioBase64,
          ...(typeof providerId === 'string' && providerId.length > 0 ? { providerId } : {}),
          ...(typeof language === 'string' && language.length > 0 ? { language } : {}),
        },
      })
      if (typeof value?.text !== 'string') {
        throw new Error('speech/transcribe returned no transcript')
      }
      // The Remote reports the text only; the recognizer is named by the
      // catalog's current selection. A failed catalog read leaves it unknown,
      // which is honest, rather than guessing a provider that did not run.
      let provider = typeof providerId === 'string' && providerId.length > 0 ? providerId : undefined
      if (provider === undefined) {
        try {
          const catalog = await invoke('speech', 'catalog', {})
          const selected = catalog?.selection?.providerId
          if (typeof selected === 'string' && selected.length > 0) provider = selected
        } catch { /* a transcript that already succeeded must not fail on its label */ }
      }
      return { text: value.text, ...(provider === undefined ? {} : { provider }) }
    },

    /**
     * Workspace list plus the registry-global pin/archive sets.
     *
     * The pin and archive state is not per-workspace and has no Remote of its
     * own; it rides on the workspace/follow baseline, so it is captured here
     * (and cached with the workspaces) rather than through a second read.
     *
     * @returns {Promise<{workspaces: Array<object>, pinnedSessionIds: Array<string>, archivedSessionIds: Array<string>}>} workspace snapshot.
     */
    async workspaces() {
      // There is no workspace/list Remote: the browser state comes from the
      // workspace/follow baseline. Cached briefly because every session list
      // read wants it.
      if (workspaceCache !== undefined && Date.now() - workspaceCacheAt < 5000) return workspaceCache
      const controller = new AbortController()
      try {
        const iterable = await gateway.stream({
          namespace: 'workspace',
          method: 'follow',
          peer,
          signal: controller.signal,
          args: {},
        })
        const iterator = iterable[Symbol.asyncIterator]()
        const first = await iterator.next()
        await iterator.return?.()
        const baseline = first.done ? undefined : first.value?.value
        const items = Array.isArray(baseline?.items) ? baseline.items : []
        // The baseline also carries the registry-global pin and archive sets.
        // They are not workspace fields: an archived session keeps its
        // `sessionIds` slot, and a pin is independent of grouping. Keep them on
        // the same value so a list read does not need a second baseline.
        workspaceCache = {
          workspaces: items
            .filter(item => typeof item?.path === 'string' && item.path.length > 0)
            .map(item => ({
              id: String(item.workspaceId ?? item.path),
              name: typeof item.title === 'string' && item.title.length > 0 ? item.title : String(item.path),
              path: String(item.path),
              sessionIds: (Array.isArray(item.sessionIds) ? item.sessionIds : []).map(String),
            })),
          pinnedSessionIds: (Array.isArray(baseline?.pinnedSessionIds) ? baseline.pinnedSessionIds : []).map(String),
          archivedSessionIds: (Array.isArray(baseline?.archivedSessionIds) ? baseline.archivedSessionIds : []).map(String),
        }
        workspaceCacheAt = Date.now()
        return workspaceCache
      } catch (error) {
        logger.warn?.('hermes-facade: workspace/follow failed: ' + String(error?.message ?? error))
        return { workspaces: [], pinnedSessionIds: [], archivedSessionIds: [] }
      } finally {
        controller.abort(new Error('baseline received'))
      }
    },

    /**
     * Find or create the Workspace for a directory.
     * @param {string} path absolute directory path.
     * @returns {Promise<string>} workspace id.
     */
    async ensureWorkspace(path) {
      // /tmp is a symlink to /private/tmp on macOS and DSH stores the canonical
      // path, so canonicalise before matching or a duplicate workspace appears.
      let wanted = String(path)
      try {
        const { realpath } = await import('node:fs/promises')
        wanted = await realpath(wanted)
      } catch { /* keep the raw path when it does not exist */ }
      const trim = value => value.replace(/\/+$/, '')
      const { workspaces } = await this.workspaces()
      const canonicalOf = async value => {
        try {
          const { realpath } = await import('node:fs/promises')
          return await realpath(value)
        } catch { return value }
      }
      let existing
      for (const workspace of workspaces) {
        if (trim(workspace.path) === trim(wanted) || trim(await canonicalOf(workspace.path)) === trim(wanted)) {
          existing = workspace
          break
        }
      }
      if (existing !== undefined) return existing.id
      const value = await invoke('workspace', 'create', { request: { path: wanted } })
      workspaceCache = undefined
      const created = value?.workspace?.workspaceId
      if (typeof created !== 'string' || created.length === 0) {
        throw new Error('workspace/create returned no workspaceId for ' + wanted)
      }
      return created
    },

    /**
     * File an existing session under a workspace.
     *
     * Hermex creates the session first (profile only) and only names the
     * workspace on the following chat/start, so the session has to be adopted
     * afterwards or it stays ungrouped.
     *
     * @param {object} input input.
     * @param {string} input.sessionId session id.
     * @param {string} input.workspacePath directory path.
     * @returns {Promise<{ok: boolean, workspaceId?: string}>} outcome.
     */
    async adoptSession({ sessionId, workspacePath }) {
      const workspaceId = await this.ensureWorkspace(workspacePath)
      await invoke('workspace', 'insertSessionBefore', { request: { workspaceId, sessionId } })
      workspaceCache = undefined
      workspaceCacheAt = 0
      return { ok: true, workspaceId }
    },

    /**
     * Map a session id to the workspace that accounts for it, so Hermex can
     * group sessions into projects.
     * @returns {Promise<Map<string, {id: string, name: string}>>} session -> workspace.
     */
    async workspaceIndex() {
      const { workspaces } = await this.workspaces()
      const index = new Map()
      for (const workspace of workspaces) {
        for (const sessionId of workspace.sessionIds ?? []) {
          index.set(String(sessionId), { id: workspace.id, name: workspace.name })
        }
      }
      return index
    },

    /**
     * Rename a session.
     * @param {object} input input.
     * @param {string} input.sessionId session id.
     * @param {string} input.title new title.
     * @returns {Promise<{ok: boolean}>} outcome.
     */
    async renameSession({ sessionId, title }) {
      await invoke('session', 'rename', { request: { sessionId, title } })
      return { ok: true }
    },

    /**
     * Pin or unpin a session (workspace ordering, not execution).
     * @param {object} input input.
     * @param {string} input.sessionId session id.
     * @param {boolean} input.pinned desired state.
     * @returns {Promise<{ok: boolean}>} outcome.
     */
    async pinSession({ sessionId, pinned }) {
      await invoke('workspace', pinned ? 'pinSession' : 'unpinSession', { request: { sessionId } })
      // The pin set is part of the cached baseline, so the next list read must
      // fetch it again or the new pin stays invisible for the cache window.
      workspaceCache = undefined
      workspaceCacheAt = 0
      return { ok: true }
    },

    /**
     * Archive or unarchive a session.
     * @param {object} input input.
     * @param {string} input.sessionId session id.
     * @param {boolean} input.archived desired state.
     * @returns {Promise<{ok: boolean}>} outcome.
     */
    async archiveSession({ sessionId, archived }) {
      await invoke('workspace', archived ? 'archiveSession' : 'unarchiveSession', { request: { sessionId } })
      workspaceCache = undefined
      workspaceCacheAt = 0
      return { ok: true }
    },

    /**
     * The subagents working for a session now, at any depth.
     * @param {string} sessionId session id.
     * @returns {Promise<Array<{id: string, parentId: string, depth: number, label: string, mode: string, createdAt: number}>>} running ones, parents first.
     */
    async runningSubagents(sessionId) {
      const subagents = ctx.get('subagents')
      if (typeof subagents?.listDescendants !== 'function') {
        throw Object.assign(new Error('This DSH cannot list subagents.'), { code: 'unsupported' })
      }
      const running = new Set((await this.listSessions({ includeSubagent: true })).filter(row => row?.running === true).map(row => row.sessionId))
      const rows = running.size === 0 ? [] : await subagents.listDescendants(sessionId)
      return rows.filter(row => row?.kind === 'child' && running.has(row.id)).map(row => ({
        id: String(row.id), parentId: String(row.parentId), depth: row.depth, mode: row.mode,
        // DSH leaves the time out of this listing; a working subagent is loaded.
        createdAt: ctx.get('sessions')?.get(row.id)?.header?.createdAt,
        label: String(row.label ?? row.name ?? ''),
      }))
    },

    /**
     * How many subagents work under each chat now.
     * @returns {Promise<Map<string, number>>} top chat id -> count.
     */
    async subagentCounts() {
      const rows = new Map((await this.listSessions({ includeSubagent: true })).map(row => [row.sessionId, row]))
      const counts = new Map()
      for (const row of rows.values()) {
        if (row.origin !== 'subagent' || row.running !== true) continue
        let top = row
        for (const seen = new Set(); top?.origin === 'subagent' && !seen.has(top.sessionId);) {
          seen.add(top.sessionId)
          top = rows.get(top.parentSessionId)
        }
        if (top !== undefined && top.origin !== 'subagent') counts.set(top.sessionId, (counts.get(top.sessionId) ?? 0) + 1)
      }
      return counts
    },

    /**
     * What a subagent has said so far.
     * @param {{id: string, parentId: string, mode: string}} child row of `runningSubagents`.
     * @returns {Promise<string>} its latest messages, oldest first.
     */
    async subagentTail({ id, parentId, mode }) {
      const { events } = await this.readSession(id, {
        maxMessages: 20,
        address: { kind: 'subagent', parentSessionId: parentId, childSessionId: id, mode },
      })
      return events.filter(event => event.type === 'assistant/message')
        .map(event => textOf(event.data?.message?.content).trim()).filter(Boolean).join('\n\n')
    },

    /**
     * Stop one subagent. DSH accepts the request; the stop follows.
     * @param {string} childSessionId subagent session id.
     * @returns {Promise<void>} resolves once accepted.
     */
    async interruptSubagent(childSessionId) {
      await invoke('subagents', 'interruptByUser', { childSessionId })
    },

    /**
     * Send a working subagent a message it reads at its next step.
     * @param {string} childSessionId subagent session id.
     * @param {string} text message.
     * @returns {Promise<void>} resolves once its inbox has it.
     */
    async steerSubagent(childSessionId, text) {
      await invoke('subagents', 'prompt', {
        request: { requestId: randomUUID(), childSessionId, delivery: 'steer', content: [{ type: 'text', text }] },
      })
    },

    /**
     * Hear when a subagent starts or stops working. DSH's own `subagent/end`
     * comes later: a subagent that can be talked to stays loaded when it is done.
     * @param {(working: boolean, parentSessionId: string) => void} listener listener.
     * @returns {() => void} disposer.
     */
    onSubagent(listener) {
      return ctx.on('agent/status', ({ agent, status }) => {
        const header = agent?.session?.header
        if (header?.origin === 'subagent') listener(status === 'running', String(header.parentSession ?? ''))
      })
    },

    /**
     * Open a side chat for one question: a fork of the chat as it stands, a
     * running turn included, that can only read and search. The chat itself is
     * left alone. What it had standing (queued input, todos, a goal, plan mode) is dropped,
     * as DSH's own side conversations do, so the fork only answers.
     * @param {string} sessionId chat.
     * @returns {Promise<string>} side chat id, for `askAside`.
     */
    async openAside(sessionId) {
      const controller = ctx.get('sessionController')
      if (typeof controller?.forkSession !== 'function') {
        throw Object.assign(new Error('Side questions need DSH 0.4 or newer.'), { code: 'unsupported' })
      }
      // Checked first: a fork that cannot be made read-only would only be left behind.
      if (!(await this.permissionCatalog()).presets.includes('read-only')) {
        throw new Error('Side questions need the read-only permission preset, which this DSH does not have.')
      }
      const forked = await controller.forkSession(sessionId, source => {
        if (['subagent', 'side'].includes(source?.header?.origin)) throw new Error('A side chat cannot be asked a side question.')
        return {
          cut: { kind: 'latest-started' },
          meta: { origin: 'side', parentSession: sessionId },
          beforePresetMount: (_scope, agent) => {
            agent.inbox.clear()
            agent.session.append('session/title', { title: 'Side question', messageSeqs: [], source: { kind: 'user' } })
          },
          afterPresetMount: (scope, agent) => {
            const { todos, plan, goal } = scope.sessionProjections.getProjections(agent.session, ['todos', 'plan', 'goal']).values
            if (todos?.length > 0) agent.session.append('todo/write', { todos: [] })
            if (plan?.active === true || plan?.pending === true) agent.session.append('plan/mode', { active: false })
            if (goal !== undefined && goal !== null) {
              agent.session.append('goal/change', {
                kind: 'goal/change', version: 1, operation: 'clear',
                cleared: { id: goal.goal.id, revision: goal.goal.revision + 1 },
                clearedAt: Math.max(Date.now(), goal.updatedAt),
              })
            }
          },
        }
      })
      const id = String(forked.sessionId)
      // For good: the fork stays loaded in DSH after its answer.
      asides.add(id)
      // Without this the fork would keep the chat's access, Full access included.
      await this.setSessionPermission(id, 'read-only')
      return id
    },

    /**
     * Ask a side chat its question and wait for the answer.
     * @param {string} asideId id from `openAside`.
     * @param {string} question question.
     * @param {object} [options] options.
     * @param {number} [options.timeoutMs] how long it may take.
     * @returns {Promise<string>} the answer.
     */
    async askAside(asideId, question, { timeoutMs = 5 * 60_000 } = {}) {
      const deadline = new AbortController()
      const timer = setTimeout(() => deadline.abort(), timeoutMs)
      let asked = false
      let ended = false
      let answer = ''
      try {
        for await (const frame of this.follow(asideId, { signal: deadline.signal, maxMessages: 1 })) {
          if (!asked) {
            // The opening snapshot is the history; every later frame is the answer.
            asked = true
            await this.prompt({ sessionId: asideId, text: ASIDE_NOTE + question })
          }
          const event = frame?.type === 'event' ? frame.event : undefined
          if (event?.type === 'assistant/message') answer = textOf(event.data?.message?.content).trim() || answer
          if (event?.type !== 'turn/end') continue
          ended = true
          const outcome = turnOutcomeOf(event.data?.reason)
          if (outcome.status !== 'completed') throw new Error(outcome.message ?? 'The side question was stopped.')
          if (answer.length === 0) throw new Error('The model gave no answer.')
          return answer
        }
        throw new Error('DSH closed the side chat.')
      } catch (error) {
        if (deadline.signal.aborted) throw new Error('The side question took too long.')
        throw error
      } finally {
        clearTimeout(timer)
        // Left running, it would go on spending tokens on an answer nobody gets.
        if (asked && !ended) await this.cancel(asideId).catch(() => {})
      }
    },

    /**
     * Permanently delete a session with its subagent and side chats.
     *
     * DSH 0.4 has this on its workspace registry only, not as a Remote. The
     * registry would stop running work by itself; a phone tap must not end a
     * turn nobody is looking at, so a busy chat is refused here instead.
     * @param {string} sessionId session id.
     * @returns {Promise<void>} resolves once it is gone; the error's `code` is `busy`, `unsupported` or absent.
     */
    async deleteSession(sessionId) {
      const refuse = (code, message) => { throw Object.assign(new Error(message), { code }) }
      const registry = typeof ctx.get === 'function' ? ctx.get('workspaceRegistry') : undefined
      if (typeof registry?.deleteSession !== 'function') refuse('unsupported', 'Deleting chats needs DSH 0.4 or newer.')
      const rows = await this.listSessions({ includeSubagent: true })
      const family = new Set([sessionId])
      for (let size = 0; size !== family.size;) {
        size = family.size
        for (const row of rows) {
          // The chats DSH deletes along; a fork or rewind of this one stays.
          if (['subagent', 'side'].includes(row?.origin) && family.has(row.parentSessionId)) family.add(row.sessionId)
        }
      }
      if (rows.some(row => family.has(row?.sessionId) && row.running === true)) {
        refuse('busy', 'This chat is still working. Stop it first, then delete it.')
      }
      // DSH 0.4 keeps a used chat loaded, and with it the write lock, until it
      // exits. A delete would fail on that lock, but only after DSH has already
      // dropped the chat's schedules and jobs, so it must not be started.
      // Subagents are different: DSH unloads those itself.
      const loaded = id => ctx.get('sessions')?.get(id) !== undefined || ctx.get('agents')?.get(id) !== undefined
      const subagents = new Set(rows.filter(row => row?.origin === 'subagent').map(row => row.sessionId))
      if ([...family].some(id => !subagents.has(id) && loaded(id))) {
        refuse('loaded', 'DSH keeps a chat open once it is used, so nothing was deleted. Restart DSH, then delete it.')
      }
      try {
        await registry.deleteSession(sessionId)
      } catch (error) {
        const name = String(error?.name ?? '')
        if (name === 'WorkspaceSessionDeleteUnsupportedError') refuse('unsupported', 'The session storage DSH uses here cannot delete chats.')
        if (name === 'SessionAlreadyOwnedError' || name === 'WorkspaceSessionReleaseTimeoutError') {
          // DSH stops the chat before it takes the lock, so this is not "nothing happened".
          refuse('stopped', 'Another program is using this chat, so it was kept, but its scheduled tasks and background jobs were stopped.')
        }
        throw error
      } finally {
        workspaceCache = undefined
        workspaceCacheAt = 0
      }
      for (const id of family) sessionGrants.delete(id)
    },

    /**
     * Fork a session from its own history (Hermex calls this "branch").
     * @param {object} input input.
     * @param {string} input.sessionId session id.
     * @param {number} [input.atSeq] last event the branch keeps; omitted, DSH takes the latest completed turn.
     * @param {number} [input.messageSeq] cut to use when DSH has not stored `atSeq`.
     * @returns {Promise<{ok: boolean, sessionId?: string}>} outcome.
     */
    async forkSession({ sessionId, atSeq, messageSeq }) {
      const fork = seq => invoke('session', 'fork', {
        request: { sessionId, ...(Number.isSafeInteger(seq) ? { atSeq: seq } : {}) },
      })
      let value
      try {
        value = await fork(atSeq)
      } catch (error) {
        // Reading a chat whose host crashed mid-turn shows a turn end DSH has
        // not stored, and DSH cuts only at stored events.
        if (error?.code !== 'session/fork-unavailable' || !Number.isSafeInteger(messageSeq) || messageSeq === atSeq) throw error
        value = await fork(messageSeq)
      }
      const created = typeof value?.sessionId === 'string' ? value.sessionId : undefined
      return { ok: true, ...(created === undefined ? {} : { sessionId: created }) }
    },

    /**
     * Answer a pending approval with one of the app's four choices.
     *
     * All three allow choices resolve the ask with 'allowed-once' (the only
     * grant DeepSeek Harness accepts); "session"/"always" also leave a standing
     * grant so later asks for the same tool are answered automatically. An
     * already-resolved (or timed-out) id reports stale, which the HTTP layer
     * turns into the 409 the app reads as "that prompt already expired".
     * @param {object} input input.
     * @param {string} input.approvalId approval id.
     * @param {string} input.choice once|session|always|deny.
     * @returns {{ok: boolean, stale?: boolean, choice?: string, outcome?: string, error?: string}} outcome.
     */
    respondApproval({ approvalId, choice }) {
      const entry = pendingApprovals.get(approvalId)
      if (entry === undefined) return { ok: false, stale: true }
      const decision = approvalDecision(choice)
      // A choice we cannot name is not a grant: keep the card up rather than
      // answering "allowed-once" on the user's behalf.
      if (decision === undefined) return { ok: false, error: 'unknown approval choice: ' + String(choice) }
      entry.resolve(decision.outcome)
      rememberGrant(entry.sessionId, entry.toolName, decision.scope)
      notify({ kind: 'approval-resolved', sessionId: entry.sessionId, approvalId, reason: 'answered' })
      return { ok: true, choice: decision.scope, outcome: decision.outcome }
    },

    /**
     * Answer a pending clarification.
     * @param {object} input input.
     * @param {string} input.clarifyId clarification id.
     * @param {string} input.response free-text or chosen label.
     * @param {string} input.sessionId session id.
     * @returns {{ok: boolean, stale?: boolean}} outcome.
     */
    respondClarification({ clarifyId, response, sessionId }) {
      const entry = pendingQuestions.get(clarifyId)
      if (entry === undefined) return { ok: false, stale: true }
      // The answer batch names the question it answers: the host schema
      // (AskUserQuestionAnswerItem) requires the id echoed in the request.
      entry.resolve({
        answers: [{
          ...(entry.questionId === undefined ? {} : { id: entry.questionId }),
          selected: [response],
        }],
      })
      notify({ kind: 'clarify-resolved', sessionId: entry.sessionId, clarifyId, reason: 'answered' })
      return { ok: true }
    },

    pendingApproval,
    pendingClarification,

    /**
     * Dispose host hooks.
     * @returns {void}
     */
    dispose() {
      disposeApproval?.()
      disposeAsideGate?.()
      disposeQuestions?.()
      changeSources?.()
      changeSources = undefined
      changeListeners.clear()
      for (const entry of pendingApprovals.values()) entry.reject(new Error('facade shutting down'))
      for (const entry of pendingQuestions.values()) entry.reject(new Error('facade shutting down'))
      pendingApprovals.clear()
      pendingQuestions.clear()
      sessionGrants.clear()
      alwaysGrants.clear()
    },
  }
}
