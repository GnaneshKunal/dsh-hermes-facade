import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createDshHost } from '../src/host.mjs'

/**
 * The catalog shape the real host returns, with per-model effort levels.
 * @returns {object} ModelCatalog.
 */
function defaultCatalog() {
  return {
    default: { provider: 'p', model: 'm', reasoningEffort: 'medium' },
    groups: [{
      id: 'p',
      name: 'P',
      models: [{
        id: 'm',
        name: 'M',
        reasoning: {
          efforts: [{ id: 'off' }, { id: 'low' }, { id: 'medium' }, { id: 'high' }, { id: 'max' }],
          defaultEffort: 'medium',
        },
      }],
    }],
    failures: [],
  }
}

/**
 * Two providers, so @provider: parsing and provider resets are exercised.
 * @returns {object} ModelCatalog.
 */
function twoProviderCatalog() {
  return {
    default: { provider: 'p', model: 'm', reasoningEffort: 'medium' },
    groups: [
      {
        id: 'p',
        name: 'P',
        models: [
          { id: 'm', name: 'M', reasoning: { efforts: ['off', 'low', 'medium', 'high', 'max'], defaultEffort: 'medium' } },
          { id: 'm-nodefault', name: 'M2', reasoning: { efforts: ['off', 'low'], defaultEffort: 'max' } },
        ],
      },
      {
        id: 'q',
        name: 'Q',
        models: [{ id: 'm', name: 'M Q', reasoning: { efforts: ['low', 'high'], defaultEffort: 'high' } }],
      },
    ],
    failures: [],
  }
}

/**
 * Build a host adapter over a fake gateway.
 * @returns {{host: object, calls: Array<object>}} adapter and recorded calls.
 */
function build(existingWorkspaces = {}, options = {}) {
  const calls = []
  const selection = options.selection ?? {
    lastUsed: { provider: 'deepseek-official', model: 'deepseek-v4-pro', reasoningEffort: 'medium' },
    pending: null,
  }
  const rows = options.noSessions === true ? [] : [{
    sessionId: 's1',
    updatedAt: options.updatedAt ?? 1700000000000,
    running: false,
    ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
    projections: { values: { modelSelection: selection, tokenUsage: { uncachedInputTokens: 100, outputTokens: 50, cacheReadTokens: 10, cacheWriteTokens: 0 } } },
  }, ...(options.extraRows ?? [])]
  const gateway = {
    async invoke(request) {
      calls.push(request)
      if (request.namespace === 'session' && request.method === 'list') return { items: rows }
      if (request.namespace === 'session' && request.method === 'projections') {
        return options.projections ?? { values: {} }
      }
      if (request.method === 'create' && request.namespace === 'workspace') {
        return { workspace: { workspaceId: 'ws-1', path: '/tmp', title: 'tmp', sessionIds: [] }, created: true }
      }
      if (request.namespace === 'session' && request.method === 'create') return { sessionId: 'created-1' }
      if (request.method === 'prompt') return { accepted: true }
      if (request.method === 'cancel') return { accepted: true }
      if (request.namespace === 'costMeter' && request.method === 'getBillingStatistics') return options.costStats
      if (request.namespace === 'skills' && request.method === 'list') {
        return { skills: options.skills ?? [{ name: 'demo', description: 'D', path: options.skillPath ?? '/nonexistent/SKILL.md' }] }
      }
      if (request.namespace === 'schedule') {
        if (request.method === 'list') return { items: [{ id: 's1' }], shown: 1, total: 1, limit: 100, offset: 0 }
        if (request.method === 'create') return { id: 's2', ...request.args?.request }
        if (request.method === 'edit') return { id: request.args?.request?.id }
        if (request.method === 'run') return { id: request.args?.request?.id, status: 'active' }
        if (request.method === 'history') return { id: request.args?.request?.id, records: [] }
      }
      if (request.namespace === 'settings' && request.method === 'describe') {
        return options.settingsDescribe ?? {
          writable: true,
          hasDocument: true,
          namespaces: [{ ns: 'agent-default-model', value: { provider: 'p', model: 'm', reasoningEffort: 'off' }, revision: 7 }],
        }
      }
      if (request.namespace === 'settings' && request.method === 'update') return { ns: request.args?.ns }
      if (request.namespace === 'settings' && request.method === 'mutate') return { ns: request.args?.ns }
      if (request.namespace === 'mcpManager' && request.method === 'probe') {
        if (options.mcpProbe === 'throw') throw new Error('unknown MCP server "' + request.args?.name + '"')
        return options.mcpProbe
      }
      if (request.method === 'modelCatalog') {
        if (options.catalogAt === 'models') throw Object.assign(new Error('no active Remote method exports this endpoint'), { code: 'remote/not-found' })
        return options.catalog ?? defaultCatalog()
      }
      if (request.namespace === 'models' && request.method === 'catalog') {
        // DSH 0.3 serves the catalog here; a 0.2 host has no `models` namespace.
        if (options.catalogAt !== 'models') throw Object.assign(new Error('no active Remote method exports this endpoint'), { code: 'remote/not-found' })
        return options.catalog ?? defaultCatalog()
      }
      if (request.namespace === 'speech' && request.method === 'transcribe') {
        // A fake speech Remote: the shape of failure is what the listener maps,
        // so the test picks it with `speech`.
        if (options.speech === 'invalid') {
          throw Object.assign(new Error('Audio must be a canonical 16 kHz mono PCM16 WAV recording'), {
            code: 'speech/invalid-audio',
            details: { reason: 'encoding-or-size' },
          })
        }
        if (options.speech === 'failed') {
          throw Object.assign(new Error('Speech provider is unavailable: sensevoice'), {
            code: 'speech/transcription-failed',
            details: { reason: 'Speech provider is unavailable: sensevoice' },
          })
        }
        if (options.speech === 'no-remote') {
          throw Object.assign(new Error('no active Remote method exports this endpoint'), {
            code: 'gateway/invocation-unavailable',
          })
        }
        if (options.speech === 'no-text') return { audioSeconds: 1.5, inferenceSeconds: 0.2 }
        return options.transcript ?? { text: 'plan the Nimbus migration', audioSeconds: 2.5, inferenceSeconds: 0.4 }
      }
      if (request.namespace === 'speech' && request.method === 'catalog') {
        if (options.speechCatalog === 'failed') throw new Error('speech catalog unavailable')
        return options.speechCatalog ?? { providers: [], selection: { providerId: 'fake-recognizer', language: 'auto' } }
      }
      if (request.namespace === 'commands' && request.method === 'execute') {
        if (options.command === 'unknown') return undefined
        if (options.command === 'error') return { commandId: 'cmd-1', result: { kind: 'error', text: 'A goal is already active.' } }
        return options.commandResult ?? { commandId: 'cmd-1', result: { kind: 'success', text: 'Goal created' } }
      }
      if (request.namespace === 'session' && request.method === 'selectModel') {
        return { selected: request.args?.request ?? {} }
      }
      if (request.namespace === 'pluginManager' && request.method === 'listBundles') {
        // 'missing' is the host-capability refusal a stock host without the
        // Remote answers; 'transient' is a failure that proves nothing about it.
        if (options.plugins === 'missing') {
          throw Object.assign(new Error('no active Remote method exports this endpoint'), {
            code: 'gateway/method-unavailable',
          })
        }
        if (options.plugins === 'transient') throw new Error('bundle read failed')
        if (options.plugins === 'not-a-list') return { bundles: [] }
        return options.plugins ?? []
      }
      if (request.namespace === 'pluginManager' && request.method === 'setBundleEnabled') {
        return options.pluginChange ?? { changed: true, application: 'applied', target: request.args?.name }
      }
      if (request.namespace === 'pluginManager' && request.method === 'listVersions') {
        return options.versions ?? {
          status: 'listed',
          installed: '1.2.0',
          registry: 'https://registry.npmjs.org',
          attempts: [],
          versions: [],
          omitted: 0,
        }
      }
      if (request.namespace === 'pluginManager' && request.method === 'updateBundle') {
        return options.update ?? {
          from: '1.2.0',
          to: request.args?.version,
          step: 'install',
          result: { changed: true, application: 'applied', stage: 'install', target: request.args?.name, enabled: true },
        }
      }
      return {}
    },
    // The real gateway resolves to an AsyncIterable: mimic that, including the
    // Promise wrapper that used to break the for-await consumer.
    stream(request) {
      calls.push(request)
      if (request.namespace === 'session' && request.method === 'follow'
        && request.args?.request?.address?.kind === 'session'
        && request.args?.request?.address?.sessionId === 'sub-1') {
        throw new Error('subagent Sessions require their durable parent address')
      }
      if (request.namespace === 'mcpManager' && request.method === 'watch') {
        if (options.mcpMissing === true) return Promise.reject(Object.assign(new Error('no mcpManager'), { code: 'gateway/service-unavailable' }))
        const views = options.mcpViews ?? []
        return Promise.resolve((async function* watch() { yield views })())
      }
      if (request.namespace === 'workspace' && request.method === 'follow') {
        const items = Object.entries(existingWorkspaces).map(([path, workspaceId]) => ({
          workspaceId,
          path,
          title: path,
          sessionIds: [],
        }))
        return Promise.resolve((async function* frames() {
          yield {
            type: 'baseline',
            value: {
              items,
              archivedSessionIds: options.archivedSessionIds ?? [],
              pinnedSessionIds: options.pinnedSessionIds ?? [],
            },
          }
        })())
      }
      return Promise.resolve((async function* frames() {
        yield { type: 'snapshot', cursor: 0, records: [{ type: 'event', event: { type: 'user/message', seq: 0, time: 1700000000000, data: { content: [{ type: 'text', text: 'hi' }] } } }], hasMore: false, projections: {} }
        yield { type: 'assistant-stream', frame: { type: 'chunk', chunk: { type: 'text', text: 'ok' } } }
        yield { type: 'event', event: { type: 'turn/end', seq: 1, time: 1700000001000, data: { turn: 1 } } }
      })())
    },
  }
  const ctx = {
    typertGateway: gateway,
    connection: { createPeer: () => ({ principal: 'owner' }) },
    on: () => () => {},
    logger: { info() {}, warn() {} },
    ...(options.services === undefined ? {} : { get: name => options.services[name] }),
  }
  return { host: createDshHost({ ctx, logger: { info() {}, warn() {} } }), calls }
}


/**
 * Build a host adapter whose cordis waterfalls the test can fire.
 *
 * `build()` keeps `on()` inert; approvals and questions arrive as waterfalls,
 * so they need a fake ctx that records the listeners and a way to fire them.
 * @param {object} [options] options.
 * @param {boolean} [options.client] whether a phone is attached.
 * @returns {object} harness with the host, its notices and fire helpers.
 */
function buildInteractions(options = {}) {
  const handlers = new Map()
  const gateway = {
    async invoke() { return {} },
    stream() { return Promise.resolve((async function* empty() {})()) },
  }
  const ctx = {
    typertGateway: gateway,
    connection: { createPeer: () => ({ principal: 'owner' }) },
    on(event, handler) {
      handlers.set(event, handler)
      return () => handlers.delete(event)
    },
  }
  const host = createDshHost({
    ctx, logger: { info() {}, warn() {} },
    ...(options.interactionTimeoutMs === undefined ? {} : { interactionTimeoutMs: options.interactionTimeoutMs }),
  })
  host.setClientPredicate(() => options.client !== false)
  const notices = []
  host.onInteraction(notice => notices.push(notice))
  return {
    host,
    notices,
    /**
     * Fire one approval request.
     * @param {object} request approval request.
     * @returns {Promise<string>} the outcome the waterfall settles on.
     */
    ask(request) {
      return handlers.get('approval/request')(request, () => Promise.resolve('unavailable'))
    },
    /**
     * Fire one user-questions request.
     * @param {object} request question request.
     * @returns {Promise<object>} the answer batch the waterfall settles on.
     */
    askQuestion(request) {
      return handlers.get('user-questions/request')(request, () => Promise.resolve({ answers: [] }))
    },
  }
}

test('listSessions uses the literal _request argument', async () => {
  const { host, calls } = build()
  const items = await host.listSessions()
  assert.equal(items.length, 1)
  assert.deepEqual(calls[0].args, { _request: {} })
  assert.equal(calls[0].namespace, 'session')
})

test('ensureSession returns the id the host created', async () => {
  const { host } = build()
  assert.equal(await host.ensureSession(), 'created-1')
})

test('ensureSession joins a workspace so the GUI groups the session', async () => {
  const { host, calls } = build()
  await host.ensureSession(undefined, '/tmp')
  const { realpathSync } = await import('node:fs')
  const workspace = calls.find(entry => entry.namespace === 'workspace' && entry.method === 'create')
  assert.equal(workspace.args.request.path, realpathSync('/tmp'), 'the path is canonicalised before create')
  const session = calls.find(entry => entry.namespace === 'session' && entry.method === 'create')
  assert.equal(session.args.request.workspaceId, 'ws-1')
  assert.ok(!('cwd' in session.args.request), 'cwd and workspaceId are exclusive')
})

test('ensureSession reuses an existing workspace for the same path', async () => {
  const { host, calls } = build({'/tmp/': 'ws-existing'})
  await host.ensureSession(undefined, '/tmp')
  assert.ok(!calls.some(entry => entry.namespace === 'workspace' && entry.method === 'create'), 'no duplicate workspace')
  const session = calls.find(entry => entry.namespace === 'session' && entry.method === 'create')
  assert.equal(session.args.request.workspaceId, 'ws-existing')
})

test('prompt sends an idempotent request envelope', async () => {
  const { host, calls } = build()
  const result = await host.prompt({ sessionId: 's1', text: 'hello' })
  assert.deepEqual(result, { accepted: true })
  const call = calls.find(entry => entry.method === 'prompt')
  assert.equal(call.args.request.sessionId, 's1')
  assert.equal(call.args.request.mode, 'queue')
  assert.deepEqual(call.args.request.content, [{ type: 'text', text: 'hello' }])
  assert.equal(typeof call.args.request.requestId, 'string')
})

test('prompt attaches native image parts', async () => {
  const { host, calls } = build()
  const result = await host.prompt({
    sessionId: 's1',
    text: 'look',
    images: [{ mediaType: 'image/png', data: 'AAAA', name: 'pixel.png' }],
  })
  assert.deepEqual(result, { accepted: true })
  const call = calls.find(entry => entry.method === 'prompt')
  assert.deepEqual(call.args.request.content, [
    { type: 'text', text: 'look' },
    { type: 'image', mediaType: 'image/png', data: 'AAAA', name: 'pixel.png' },
  ])
})

test('prompt reads a staged image path and sends base64 data', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'prompt-image-'))
  const file = join(dir, 'pixel.png')
  writeFileSync(file, Buffer.from('AAAA'))
  const { host, calls } = build()
  await host.prompt({
    sessionId: 's1',
    text: '',
    images: [{ mediaType: 'image/png', path: file, name: 'pixel.png' }],
  })
  const call = calls.find(entry => entry.method === 'prompt')
  assert.deepEqual(call.args.request.content, [
    { type: 'image', mediaType: 'image/png', data: 'QUFBQQ==', name: 'pixel.png' },
  ])
})

test('follow iterates a promise-wrapped stream', async () => {
  const { host } = build()
  const frames = []
  for await (const frame of host.follow('s1', { signal: new AbortController().signal })) frames.push(frame.type)
  assert.deepEqual(frames, ['snapshot', 'assistant-stream', 'event'])
})

test('readSession returns the snapshot events', async () => {
  const { host } = build()
  const snapshot = await host.readSession('s1', { maxMessages: 10 })
  assert.equal(snapshot.events.length, 1)
  assert.equal(snapshot.events[0].type, 'user/message')
})

test('readSession omits assistantStream (const-true field in the host schema)', async () => {
  const { host, calls } = build()
  await host.readSession('s1', { maxMessages: 10 })
  const call = calls.find(entry => entry.method === 'follow')
  assert.equal(call.args.request.address.sessionId, 's1')
  assert.equal(call.args.request.maxMessages, 10)
  assert.ok(!('assistantStream' in call.args.request), 'sending false fails strict boundary validation')
})

test('ensureSession accepts a project id as the workspace id', async () => {
  const { host, calls } = build({ '/private/tmp': 'ws-existing' })
  await host.ensureSession(undefined, undefined, 'ws-existing')
  const session = calls.find(entry => entry.namespace === 'session' && entry.method === 'create')
  assert.equal(session.args.request.workspaceId, 'ws-existing', 'the project lane names the workspace by id')
  assert.ok(!calls.some(entry => entry.namespace === 'workspace' && entry.method === 'create'), 'no workspace is created')
})

test('an unknown project id falls back to the workspace path', async () => {
  const { host, calls } = build({ '/private/tmp': 'ws-existing' })
  await host.ensureSession(undefined, '/private/tmp', 'not-a-workspace')
  const session = calls.find(entry => entry.namespace === 'session' && entry.method === 'create')
  assert.equal(session.args.request.workspaceId, 'ws-existing')
})

test('adoptSession files an existing session under the workspace', async () => {
  const { host, calls } = build()
  const result = await host.adoptSession({ sessionId: 's1', workspacePath: '/tmp' })
  assert.equal(result.ok, true)
  const adopt = calls.find(entry => entry.namespace === 'workspace' && entry.method === 'insertSessionBefore')
  assert.deepEqual(adopt.args.request, { workspaceId: 'ws-1', sessionId: 's1' })
})

test('setReasoningEffort replays the provider and model with the new effort', async () => {
  const { host, calls } = build()
  const result = await host.setReasoningEffort({ sessionId: 's1', effort: 'high' })
  const call = calls.find(entry => entry.method === 'selectModel')
  assert.deepEqual(call.args.request, {
    sessionId: 's1',
    reasoningEffort: 'high',
    provider: 'deepseek-official',
    model: 'deepseek-v4-pro',
  })
  assert.equal(result.effort, 'high')
  assert.deepEqual(result.supportedEfforts, ['off', 'low', 'medium', 'high', 'max'])
})

test('modelSelection reads the recorded projection, not an empty top level', async () => {
  const { host } = build()
  const selection = await host.modelSelection('s1')
  assert.deepEqual(selection, {
    provider: 'deepseek-official',
    model: 'deepseek-v4-pro',
    reasoningEffort: 'medium',
  })
})

test('modelSelection accepts next and the legacy flat projection', async () => {
  const next = build({}, {
    selection: { lastUsed: null, next: { provider: 'p', model: 'm', reasoningEffort: 'low' } },
  })
  assert.equal((await next.host.modelSelection('s1')).reasoningEffort, 'low')
  const legacy = build({}, {
    selection: { provider: 'deepseek-official', model: 'deepseek-v4-pro', reasoningEffort: 'high' },
  })
  assert.equal((await legacy.host.modelSelection('s1')).reasoningEffort, 'high')
})

test('reasoning reports the effort in force and the levels the model offers', async () => {
  const { host } = build()
  const state = await host.reasoning({ sessionId: 's1' })
  assert.equal(state.effort, 'medium', 'the session selection wins over the catalog default')
  assert.equal(state.model, 'deepseek-v4-pro')
  assert.deepEqual(state.supportedEfforts, ['off', 'low', 'medium', 'high', 'max'])
})

test('reasoning falls back to the catalog default before a session selects a model', async () => {
  const { host } = build()
  const state = await host.reasoning({})
  assert.equal(state.provider, 'p')
  assert.equal(state.model, 'm')
  assert.equal(state.effort, 'medium')
})

test('setReasoningEffort translates a level the model names differently', async () => {
  const { host, calls } = build()
  // The iOS picker still offers the OpenAI spellings; this model says "max".
  const result = await host.setReasoningEffort({ sessionId: 's1', effort: 'xhigh' })
  assert.equal(result.effort, 'max')
  assert.equal(calls.find(entry => entry.method === 'selectModel').args.request.reasoningEffort, 'max')
})

test('setReasoningEffort refuses a level the model does not offer, listing the real ones', async () => {
  const { host, calls } = build()
  await assert.rejects(
    () => host.setReasoningEffort({ sessionId: 's1', effort: 'ultra' }),
    error => {
      assert.match(error.message, /not offered by deepseek-official/)
      assert.match(error.message, /use one of off, low, medium, high, max/)
      return true
    },
  )
  assert.ok(!calls.some(entry => entry.method === 'selectModel'), 'nothing is sent to the host')
})

test('listDir lists an absolute directory with dirs, files and entries', async () => {
  const { mkdtempSync, mkdirSync, writeFileSync } = await import('node:fs')
  const { join } = await import('node:path')
  const { tmpdir } = await import('node:os')
  const root = mkdtempSync(join(tmpdir(), 'hermes-list-'))
  mkdirSync(join(root, 'src'))
  writeFileSync(join(root, 'readme.md'), 'hello\n')
  const { host } = build()
  const listing = await host.listDir('s1', root)
  assert.equal(listing.path, root)
  assert.deepEqual(listing.dirs, ['src'])
  assert.deepEqual(listing.files, ['readme.md'])
  assert.equal(listing.count, 2)
  assert.equal(listing.entries[0].is_dir, true, 'directories sort first')
})

test('readText returns content, name, language, size and lines', async () => {
  const { mkdtempSync, writeFileSync } = await import('node:fs')
  const { join } = await import('node:path')
  const { tmpdir } = await import('node:os')
  const root = mkdtempSync(join(tmpdir(), 'hermes-file-'))
  const file = join(root, 'notes.md')
  writeFileSync(file, 'one\ntwo\n')
  const { host } = build()
  const payload = await host.readText('s1', file)
  assert.equal(payload.content, 'one\ntwo\n')
  assert.equal(payload.name, 'notes.md')
  assert.equal(payload.language, 'md')
  assert.equal(payload.size, 8)
  assert.equal(payload.lines, 3)
})

test('readText refuses a binary file so the client uses file/raw', async () => {
  const { mkdtempSync, writeFileSync } = await import('node:fs')
  const { join } = await import('node:path')
  const { tmpdir } = await import('node:os')
  const root = mkdtempSync(join(tmpdir(), 'hermes-bin-'))
  const file = join(root, 'pic.png')
  writeFileSync(file, Buffer.from([0x89, 0x50, 0x00, 0x0a]))
  const { host } = build()
  assert.equal(await host.readText('s1', file), undefined)
})

test('a relative path resolves against the session cwd', async () => {
  const { mkdtempSync, writeFileSync } = await import('node:fs')
  const { join } = await import('node:path')
  const { tmpdir } = await import('node:os')
  const root = mkdtempSync(join(tmpdir(), 'hermes-rel-'))
  writeFileSync(join(root, 'a.txt'), 'x\n')
  const { host } = build({}, { cwd: root })
  const payload = await host.readText('s1', 'a.txt')
  assert.equal(payload.content, 'x\n')
  assert.equal((await host.listDir('s1', '')).path, root, 'an empty path means the session cwd')
})

test('creating a session drops the cached workspace baseline', async () => {
  const { host, calls } = build()
  const baselineReads = () => calls.filter(entry => entry.namespace === 'workspace' && entry.method === 'follow').length

  await host.workspaces()
  const before = baselineReads()
  await host.workspaces()
  assert.equal(baselineReads(), before, 'the second read is served from cache')

  await host.ensureSession(undefined, '/tmp')
  await host.workspaces()
  assert.equal(baselineReads(), before + 1, 'the baseline is refetched after a create')
})

test('listSessions hides DSH subagent sessions', async () => {
  const { host } = build({}, { extraRows: [{ sessionId: 'sub-1', origin: 'subagent', parentSessionId: 's1' }] })
  const rows = await host.listSessions()
  assert.deepEqual(rows.map(row => row.sessionId), ['s1'], 'subagent rows stay internal for now')
})

test('readSession turns a DSH subagent rejection into a typed error', async () => {
  const { host } = build()
  await assert.rejects(
    () => host.readSession('sub-1'),
    error => error.code === 'subagent-session' && /parent chat/.test(error.message),
  )
})

test('models returns the raw ModelCatalog', async () => {
  const { host } = build()
  const catalog = await host.models()
  assert.equal(catalog.groups[0].models[0].id, 'm')
  assert.equal(catalog.default.model, 'm')
})

test('selectModel falls back to the new model declared default effort', async () => {
  const { host, calls } = build({}, {
    catalog: twoProviderCatalog(),
    selection: { lastUsed: { provider: 'p', model: 'm', reasoningEffort: 'ultra' }, pending: null },
  })
  const selected = await host.selectModel({ sessionId: 's1', model: 'm' })
  const request = calls.find(entry => entry.method === 'selectModel').args.request
  assert.equal(request.reasoningEffort, 'medium', 'not offered -> declared default, not the first level')
  assert.equal(selected.reasoningEffort, 'medium')
})

test('selectModel carries the current effort over when the new model offers it', async () => {
  const { host, calls } = build({}, {
    catalog: twoProviderCatalog(),
    selection: { lastUsed: { provider: 'p', model: 'm', reasoningEffort: 'low' }, pending: null },
  })
  const selected = await host.selectModel({ sessionId: 's1', model: 'm' })
  assert.equal(calls.find(entry => entry.method === 'selectModel').args.request.reasoningEffort, 'low')
  assert.equal(selected.reasoningEffort, 'low')
})

test('selectModel uses the first offered effort when the declared default is not offered', async () => {
  const { host, calls } = build({}, {
    catalog: twoProviderCatalog(),
    selection: { lastUsed: { provider: 'p', model: 'm', reasoningEffort: 'ultra' }, pending: null },
  })
  const selected = await host.selectModel({ sessionId: 's1', model: 'm-nodefault' })
  assert.equal(calls.find(entry => entry.method === 'selectModel').args.request.reasoningEffort, 'off')
  assert.equal(selected.reasoningEffort, 'off')
})

test('selectModel splits @provider: ids and switches provider on a shared model name', async () => {
  const { host, calls } = build({}, {
    catalog: twoProviderCatalog(),
    selection: { lastUsed: { provider: 'p', model: 'm', reasoningEffort: 'low' }, pending: null },
  })
  const selected = await host.selectModel({ sessionId: 's1', model: '@q:m' })
  const request = calls.find(entry => entry.method === 'selectModel').args.request
  assert.equal(request.provider, 'q')
  assert.equal(request.model, 'm')
  assert.equal(request.reasoningEffort, 'low')
  assert.equal(selected.provider, 'q')
})

test('selectModel reports an unknown model with the catalog error', async () => {
  const { host, calls } = build()
  await assert.rejects(
    () => host.selectModel({ sessionId: 's1', model: 'nope', provider: 'q' }),
    /model "nope" for provider "q" is not available in the model catalog/,
  )
  assert.ok(!calls.some(entry => entry.method === 'selectModel'))
})

test('workspaces() exposes the registry-global pin and archive sets', async () => {
  const { host } = build({}, { pinnedSessionIds: ['s1'], archivedSessionIds: ['s1', 's2'] })
  const value = await host.workspaces()
  assert.deepEqual(value.pinnedSessionIds, ['s1'])
  assert.deepEqual(value.archivedSessionIds, ['s1', 's2'])
})

test('workspaces() defaults both sets when the baseline omits them', async () => {
  const { host } = build()
  const value = await host.workspaces()
  assert.deepEqual(value.pinnedSessionIds, [])
  assert.deepEqual(value.archivedSessionIds, [])
})

test('pinSession drops the cached baseline so a new pin shows up immediately', async () => {
  const { host, calls } = build()
  await host.workspaces()
  await host.workspaces()
  const follows = () => calls.filter(entry => entry.namespace === 'workspace' && entry.method === 'follow').length
  assert.equal(follows(), 1, 'the second read is served from the cache')

  await host.pinSession({ sessionId: 's1', pinned: true })
  await host.workspaces()
  assert.equal(follows(), 2, 'the pin invalidated the baseline cache')
})


// ---- approvals & clarifications ---------------------------------------------

test('a pending approval keeps its command and description for a reconnect', async () => {
  const { host, ask } = buildInteractions()
  const outcome = ask({ agent: { id: 's1' }, toolName: 'bash', callId: 'call-1', reason: 'needs to run the tests' })

  // GET /api/approval/pending is served from this map: a bare approval_id is
  // what made the phone lose the command/description after a reconnect.
  assert.deepEqual(host.pendingApproval('s1'), {
    approval_id: 'call-1',
    command: 'bash',
    description: 'needs to run the tests',
  })

  assert.deepEqual(host.respondApproval({ approvalId: 'call-1', choice: 'once' }), {
    ok: true,
    choice: 'once',
    outcome: 'allowed-once',
  })
  assert.equal(await outcome, 'allowed-once')
  assert.equal(host.pendingApproval('s1'), undefined)
})

test('the localized displayReason is preferred over the raw reason', async () => {
  const { host, ask } = buildInteractions()
  ask({
    agent: { id: 's1' },
    toolName: 'bash',
    callId: 'call-1',
    reason: 'internal reason',
    displayReason: { en: 'Run the test suite', de: 'Testlauf starten' },
  })
  assert.equal(host.pendingApproval('s1').description, 'Run the test suite')
  host.respondApproval({ approvalId: 'call-1', choice: 'deny' })
})

test('deny rejects the ask and leaves no grant', async () => {
  const { host, ask } = buildInteractions()
  const outcome = ask({ agent: { id: 's1' }, toolName: 'bash', callId: 'call-1' })
  assert.deepEqual(host.respondApproval({ approvalId: 'call-1', choice: 'deny' }), {
    ok: true,
    choice: 'deny',
    outcome: 'rejected',
  })
  assert.equal(await outcome, 'rejected')
  // The same tool asks again next time: deny is not remembered.
  ask({ agent: { id: 's1' }, toolName: 'bash', callId: 'call-2' })
  assert.notEqual(host.pendingApproval('s1'), undefined)
  host.respondApproval({ approvalId: 'call-2', choice: 'deny' })
})

test('session grants the tool for the rest of that session only', async () => {
  const { host, ask } = buildInteractions()
  const first = ask({ agent: { id: 's1' }, toolName: 'bash', callId: 'call-1' })
  assert.equal(host.respondApproval({ approvalId: 'call-1', choice: 'session' }).choice, 'session')
  assert.equal(await first, 'allowed-once')

  // Same session and tool: answered with the one grant DSH accepts, no card.
  assert.equal(await ask({ agent: { id: 's1' }, toolName: 'bash', callId: 'call-2' }), 'allowed-once')
  assert.equal(host.pendingApproval('s1'), undefined)

  // A different tool still asks.
  const write = ask({ agent: { id: 's1' }, toolName: 'write', callId: 'call-3' })
  assert.equal(host.pendingApproval('s1').command, 'write')
  host.respondApproval({ approvalId: 'call-3', choice: 'deny' })
  assert.equal(await write, 'rejected')

  // Another session still asks for the same tool.
  const other = ask({ agent: { id: 's2' }, toolName: 'bash', callId: 'call-4' })
  assert.notEqual(host.pendingApproval('s2'), undefined)
  host.respondApproval({ approvalId: 'call-4', choice: 'deny' })
  assert.equal(await other, 'rejected')
})

test('always grants the tool in every session', async () => {
  const { host, ask } = buildInteractions()
  const first = ask({ agent: { id: 's1' }, toolName: 'bash', callId: 'call-1' })
  assert.equal(host.respondApproval({ approvalId: 'call-1', choice: 'always' }).choice, 'always')
  assert.equal(await first, 'allowed-once')
  assert.equal(await ask({ agent: { id: 's2' }, toolName: 'bash', callId: 'call-2' }), 'allowed-once')
  assert.equal(host.pendingApproval('s2'), undefined)
})

test('an unknown approval choice is refused instead of granted', async () => {
  const { host, ask } = buildInteractions()
  const outcome = ask({ agent: { id: 's1' }, toolName: 'bash', callId: 'call-1' })
  assert.deepEqual(host.respondApproval({ approvalId: 'call-1', choice: 'sometimes' }), {
    ok: false,
    error: 'unknown approval choice: sometimes',
  })
  // The card stays up so the user can choose again.
  assert.notEqual(host.pendingApproval('s1'), undefined)
  host.respondApproval({ approvalId: 'call-1', choice: 'deny' })
  assert.equal(await outcome, 'rejected')
})

test('answering an already-resolved approval reports stale', async () => {
  const { host, ask } = buildInteractions()
  const outcome = ask({ agent: { id: 's1' }, toolName: 'bash', callId: 'call-1' })
  assert.equal(host.respondApproval({ approvalId: 'c1', choice: 'once' }).stale, true, 'unknown id')
  host.respondApproval({ approvalId: 'call-1', choice: 'once' })
  await outcome
  assert.deepEqual(host.respondApproval({ approvalId: 'call-1', choice: 'once' }), { ok: false, stale: true })
})

test('a timed-out approval is retracted before it is handed to the GUI', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { host, ask, notices } = buildInteractions()
  const outcome = ask({ agent: { id: 's1' }, toolName: 'bash', callId: 'call-1' })
  assert.notEqual(host.pendingApproval('s1'), undefined)

  t.mock.timers.tick(10 * 60 * 1000)
  assert.equal(await outcome, 'unavailable', 'the GUI is asked after the phone card is withdrawn')
  assert.equal(host.pendingApproval('s1'), undefined)
  assert.ok(
    notices.some(notice => notice.kind === 'approval-resolved' && notice.reason === 'timeout'),
    'the phone is told to clear the card',
  )
})

test('a cancelled turn clears the approval card', async () => {
  const { host, ask, notices } = buildInteractions()
  const controller = new AbortController()
  const outcome = ask({ agent: { id: 's1' }, toolName: 'bash', callId: 'call-1', signal: controller.signal })
  controller.abort()
  assert.equal(await outcome, 'cancelled')
  assert.equal(host.pendingApproval('s1'), undefined)
  assert.ok(notices.some(notice => notice.kind === 'approval-resolved' && notice.reason === 'cancelled'))
})

test('a delegated approval reports resolved so a stale card clears', async () => {
  const { host, ask, notices } = buildInteractions({ client: false })
  assert.equal(await ask({ agent: { id: 's1' }, toolName: 'bash' }), 'unavailable')
  assert.equal(host.pendingApproval('s1'), undefined)
  assert.ok(notices.some(notice => notice.kind === 'approval-resolved' && notice.reason === 'delegated'))
})

test('a pending clarification keeps its question and choices for a reconnect', async () => {
  const { host, askQuestion } = buildInteractions()
  const answer = askQuestion({
    agent: { id: 's1' },
    id: 'q-1',
    questions: [{
      id: 'q-1',
      question: 'Which database should I use?',
      options: [{ label: 'SQLite' }, { label: 'Postgres' }],
    }],
  })

  const pending = host.pendingClarification('s1')
  assert.equal(pending.clarify_id, 'q-1')
  assert.equal(pending.question, 'Which database should I use?')
  assert.deepEqual(pending.choices_offered, ['SQLite', 'Postgres'])
  assert.equal(pending.session_id, 's1')
  assert.equal(typeof pending.requested_at, 'number')

  assert.deepEqual(host.respondClarification({ clarifyId: 'q-1', response: 'Postgres', sessionId: 's1' }), { ok: true })
  // The answer batch names the question id the host echoed in the request.
  assert.deepEqual(await answer, { answers: [{ id: 'q-1', selected: ['Postgres'] }] })
  assert.equal(host.pendingClarification('s1'), undefined)
})

test('a clarification always carries a question marker, even without options', async () => {
  const { host, askQuestion } = buildInteractions()
  askQuestion({ agent: { id: 's1' }, id: 'q-2', questions: [{ id: 'q-2', question: 'What should I name it?' }] })
  const pending = host.pendingClarification('s1')
  assert.equal(pending.question, 'What should I name it?')
  assert.ok(!('choices_offered' in pending), 'no options means no choices_offered key')
  host.respondClarification({ clarifyId: 'q-2', response: 'Facade', sessionId: 's1' })
})

test('answering an already-resolved clarification reports stale', async () => {
  const { host, askQuestion } = buildInteractions()
  const answer = askQuestion({ agent: { id: 's1' }, id: 'q-3', questions: [{ id: 'q-3', question: 'Well?' }] })
  host.respondClarification({ clarifyId: 'q-3', response: 'yes', sessionId: 's1' })
  await answer
  assert.deepEqual(host.respondClarification({ clarifyId: 'q-3', response: 'yes', sessionId: 's1' }), {
    ok: false,
    stale: true,
  })
})

test('a timed-out clarification is retracted', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { host, askQuestion, notices } = buildInteractions()
  const answer = askQuestion({ agent: { id: 's1' }, id: 'q-4', questions: [{ id: 'q-4', question: 'Well?' }] })
  t.mock.timers.tick(10 * 60 * 1000)
  assert.deepEqual(await answer, { answers: [] }, 'the GUI is asked after the phone card is withdrawn')
  assert.equal(host.pendingClarification('s1'), undefined)
  assert.ok(notices.some(notice => notice.kind === 'clarify-resolved' && notice.reason === 'timeout'))
})

test('interactionTimeoutMs 0 keeps an ask until it is answered or its turn is cancelled', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { host, ask, askQuestion } = buildInteractions({ interactionTimeoutMs: 0 })
  const controller = new AbortController()
  const outcome = ask({ agent: { id: 's1' }, toolName: 'bash', callId: 'call-1', signal: controller.signal })
  const answer = askQuestion({ agent: { id: 's1' }, id: 'q-5', questions: [{ id: 'q-5', question: 'Well?' }] })
  t.mock.timers.tick(24 * 3600 * 1000)
  assert.equal(host.pendingApproval('s1').approval_id, 'call-1')
  assert.equal(host.pendingClarification('s1').clarify_id, 'q-5')
  controller.abort()
  assert.equal(await outcome, 'cancelled')
  host.respondClarification({ clarifyId: 'q-5', response: 'yes', sessionId: 's1' })
  assert.deepEqual(await answer, { answers: [{ id: 'q-5', selected: ['yes'] }] })
})

test('sessionUsage maps token and context projections', async () => {
  const { host } = build({}, {
    projections: {
      values: {
        tokenUsage: { uncachedInputTokens: 100, cacheReadTokens: 20, cacheWriteTokens: 5, outputTokens: 40 },
        contextPressure: { contextWindow: 200000, pressureTokens: 5000, projectedTokens: 6000 },
      },
    },
  })
  assert.deepEqual(await host.sessionUsage('s1'), {
    input_tokens: 125, output_tokens: 40, context_length: 200000, last_prompt_tokens: 5000,
  })
})

test('sessionUsage omits what the projections do not report', async () => {
  const empty = build({}, { projections: null })
  assert.deepEqual(await empty.host.sessionUsage('s1'), {})
  const tokensOnly = build({}, {
    projections: { values: { tokenUsage: { uncachedInputTokens: 7, outputTokens: 3 } } },
  })
  assert.deepEqual(await tokensOnly.host.sessionUsage('s1'), { input_tokens: 7, output_tokens: 3 })
})

test('schedule remotes translate to host calls', async () => {
  const { host, calls } = build()
  assert.deepEqual(await host.listSchedules(), [{ id: 's1' }])
  assert.deepEqual(await host.createSchedule({ title: 'T', prompt: 'P', timing: { kind: 'every', every_seconds: 300 } }), { id: 's2', title: 'T', prompt: 'P', timing: { kind: 'every', every_seconds: 300 } })
  await host.editSchedule({ id: 's1', action: 'update', patch: { active: false } })
  await host.runSchedule('s1')
  await host.scheduleHistory('s1', 100)
  const scheduleCalls = calls.filter(call => call.namespace === 'schedule')
  assert.deepEqual(scheduleCalls.map(call => call.method), ['list', 'create', 'edit', 'run', 'history'])
  assert.deepEqual(scheduleCalls[0].args, { request: { limit: 100 } })
  assert.deepEqual(scheduleCalls[1].args, { request: { title: 'T', prompt: 'P', timing: { kind: 'every', every_seconds: 300 } } })
  assert.deepEqual(scheduleCalls[2].args, { request: { id: 's1', action: 'update', patch: { active: false } } })
  assert.deepEqual(scheduleCalls[4].args, { request: { id: 's1', limit: 100 } })
})

test('skills come from the newest session catalog and read only its SKILL.md', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-skill-'))
  const skillPath = join(dir, 'SKILL.md')
  writeFileSync(skillPath, '# Demo\n')
  const { host, calls } = build({}, { skillPath })
  assert.deepEqual(await host.listSkills(), [{ name: 'demo', description: 'D', path: skillPath }])
  assert.deepEqual(await host.readSkill('demo'), { name: 'demo', content: '# Demo\n', path: skillPath })
  assert.equal(await host.readSkill('missing'), null)
  const call = calls.find(entry => entry.namespace === 'skills' && entry.method === 'list')
  assert.deepEqual(call.args, { request: { sessionId: 's1' } })
})

test('a package-provided skill reads its assets markdown instead of 404ing', async () => {
  const home = mkdtempSync(join(tmpdir(), 'dsh-skills-'))
  mkdirSync(join(home, 'profiles', 'web', 'node_modules', 'demo-package', 'assets'), { recursive: true })
  writeFileSync(join(home, 'profiles', 'web', 'node_modules', 'demo-package', 'assets', 'demo-package.md'), 'package body')
  const previous = process.env.DSH_HOME
  process.env.DSH_HOME = home
  try {
    const { host } = build({}, { skills: [{ name: 'demo-package', description: 'package skill' }] })
    assert.deepEqual(await host.readSkill('demo-package'), {
      name: 'demo-package',
      content: 'package body',
      path: join(home, 'profiles', 'web', 'node_modules', 'demo-package', 'assets', 'demo-package.md'),
    })
  } finally {
    if (previous === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = previous
  }
})

test('a pathless skill with no asset falls back to its description', async () => {
  const { host } = build({}, { skills: [{ name: 'no-asset-skill', description: 'what it does' }] })
  assert.deepEqual(await host.readSkill('no-asset-skill'), {
    name: 'no-asset-skill',
    content: 'what it does',
    path: '',
  })
})

test('usage merges dsh-cost-meter billing statistics, including cost-only rows', async () => {
  const now = Date.now()
  const localDay = date => String(date.getFullYear()) + '-' + String(date.getMonth() + 1).padStart(2, '0') + '-' + String(date.getDate()).padStart(2, '0')
  const day = localDay(new Date(now))
  const older = localDay(new Date(now - 100 * 86400000))
  const costStats = {
    totals: { cost: 3.5 },
    days: [{ date: day, cost: 1.5 }, { date: older, cost: 2 }],
    models: [
      { provider: 'deepseek-official', model: 'deepseek-v4-pro', cost: 1.5 },
      { provider: 'openrouter', model: 'vendor:variant', cost: 2 },
    ],
  }
  const { host, calls } = build({}, { updatedAt: now, costStats })
  const report = await host.usageReport(120)
  assert.equal(report.usage.totals.total_estimated_cost, 3.5)
  assert.equal(report.usage.daily.find(row => row.day === day).estimated_cost, 1.5)
  const extraDay = report.usage.daily.find(row => row.day === older)
  assert.equal(extraDay.estimated_cost, 2)
  assert.equal(extraDay.input_tokens, 0)
  assert.equal(report.models.models[0].estimated_cost, 1.5)
  const extraModel = report.models.models.find(row => row.model === 'vendor:variant')
  assert.equal(extraModel.estimated_cost, 2)
  assert.equal(extraModel.input_tokens, 0)
  const call = calls.find(entry => entry.namespace === 'costMeter' && entry.method === 'getBillingStatistics')
  assert.equal(call.args.query.basis, 'total')
  assert.equal(call.args.query.to, day)
  assert.equal(call.args.query.from, localDay(new Date(now - 120 * 86400000)))
})

test('zero cost entries from dsh-cost-meter add no daily or model rows', async () => {
  const now = Date.now()
  const localDay = date => String(date.getFullYear()) + '-' + String(date.getMonth() + 1).padStart(2, '0') + '-' + String(date.getDate()).padStart(2, '0')
  const costStats = {
    totals: { cost: 0 },
    days: [{ date: localDay(new Date(now)), cost: 0 }, { date: localDay(new Date(now - 2 * 86400000)), cost: 0 }],
    models: [{ provider: 'openrouter', model: 'free-model', cost: 0 }],
  }
  const { host } = build({}, { updatedAt: now, costStats })
  const report = await host.usageReport(30)
  assert.equal(report.usage.totals.total_estimated_cost, 0)
  assert.equal(report.usage.daily.length, 1)
  assert.equal(report.models.models.length, 1)
})

test('usage stays token-only when dsh-cost-meter is absent', async () => {
  const { host } = build({}, { updatedAt: Date.now() })
  const report = await host.usageReport(30)
  assert.equal('total_estimated_cost' in report.usage.totals, false)
  assert.equal('estimated_cost' in report.usage.daily[0], false)
})

test('usage includes subagent sessions, excludes the window and attributes last-prompt days', async () => {
  const now = Date.now()
  const old = now - 40 * 86400000
  const localDay = date => String(date.getFullYear()) + '-' + String(date.getMonth() + 1).padStart(2, '0') + '-' + String(date.getDate()).padStart(2, '0')
  const promptAt = now - 3 * 86400000
  const { host } = build({}, {
    updatedAt: now,
    extraRows: [
      {
        sessionId: 'sub', updatedAt: now, running: false, origin: 'subagent',
        projections: { values: {
          tokenUsage: { uncachedInputTokens: 200, outputTokens: 100, cacheReadTokens: 20, cacheWriteTokens: 0 },
          modelSelection: { lastUsed: { model: 'sub-model', provider: 'p2' } },
          sessionListMetadata: { lastPromptAt: promptAt },
        } },
      },
      {
        sessionId: 'old', updatedAt: old, running: false,
        projections: { values: { tokenUsage: { uncachedInputTokens: 999, outputTokens: 999, cacheReadTokens: 0 } } },
      },
      {
        sessionId: 'blank', updatedAt: now, running: false,
        projections: { values: { tokenUsage: { uncachedInputTokens: 10, outputTokens: 1, cacheReadTokens: 0 } } },
      },
    ],
  })
  const report = await host.usageReport(30)
  assert.deepEqual(report.usage.totals, {
    total_input: 310, total_output: 151, total_cache_read: 30, total_sessions: 3,
  })
  assert.deepEqual(report.usage.daily.map(row => row.day), [localDay(new Date(promptAt)), localDay(new Date(now))])
  const promptDay = report.usage.daily.find(row => row.day === localDay(new Date(promptAt)))
  assert.equal(promptDay.input_tokens, 200)
  assert.equal(promptDay.output_tokens, 100)
  assert.equal(promptDay.cache_read_tokens, 20)
  const subModel = report.models.models.find(row => row.model === 'sub-model')
  assert.equal(subModel.input_tokens, 200)
  assert.equal(subModel.output_tokens, 100)
  assert.equal(subModel.cache_read_tokens, 20)
  assert.equal(subModel.provider, 'p2')
  assert.equal(subModel.sessions, 1)
  assert.deepEqual(report.models.models.map(row => row.model).sort(), ['deepseek-v4-pro', 'sub-model'])
})

test('days=1 is a rolling 24 hours with host-local daily rows inside it', async () => {
  const now = Date.now()
  const localDay = date => String(date.getFullYear()) + '-' + String(date.getMonth() + 1).padStart(2, '0') + '-' + String(date.getDate()).padStart(2, '0')
  const costStats = {
    totals: { cost: 0.75 },
    days: [{ date: localDay(new Date(now)), cost: 0.75 }],
    models: [{ provider: 'deepseek-official', model: 'deepseek-v4-pro', cost: 0.75 }],
  }
  const { host, calls } = build({}, {
    updatedAt: now,
    costStats,
    extraRows: [
      // Prompted 23 hours ago: inside the window, on that prompt's local day.
      {
        sessionId: 'recent', updatedAt: now - 23 * 3600000, running: false,
        projections: { values: {
          tokenUsage: { uncachedInputTokens: 7, outputTokens: 3, cacheReadTokens: 0 },
          sessionListMetadata: { lastPromptAt: now - 23 * 3600000 },
        } },
      },
      // Last touched 25 hours ago: outside the rolling 24 hours.
      {
        sessionId: 'yesterday', updatedAt: now - 25 * 3600000, running: false,
        projections: { values: { tokenUsage: { uncachedInputTokens: 900, outputTokens: 900, cacheReadTokens: 0 } } },
      },
      // Active now but last prompted three days ago (a long goal run): counted,
      // and on the activity's day, never on a day before the window.
      {
        sessionId: 'goal', updatedAt: now, running: true,
        projections: { values: {
          tokenUsage: { uncachedInputTokens: 20, outputTokens: 2, cacheReadTokens: 0 },
          sessionListMetadata: { lastPromptAt: now - 3 * 86400000 },
        } },
      },
    ],
  })
  const report = await host.usageReport(1)
  assert.equal(report.usage.period_days, 1)
  assert.equal(report.models.period_days, 1)
  assert.deepEqual(report.usage.totals, {
    total_input: 127, total_output: 55, total_cache_read: 10, total_sessions: 3, total_estimated_cost: 0.75,
  })
  const window = new Set([localDay(new Date(now - 86400000)), localDay(new Date(now))])
  assert.ok(report.usage.daily.length >= 1 && report.usage.daily.length <= 2)
  for (const row of report.usage.daily) assert.ok(window.has(row.day), row.day + ' is outside the 24-hour window')
  assert.equal(report.usage.daily.reduce((sum, row) => sum + row.input_tokens, 0), 127)
  // Today's tokens and today's ledger cost share one host-local row.
  assert.equal(report.usage.daily.find(row => row.day === localDay(new Date(now))).estimated_cost, 0.75)
  const call = calls.find(entry => entry.namespace === 'costMeter' && entry.method === 'getBillingStatistics')
  assert.equal(call.args.query.from, localDay(new Date(now - 86400000)))
  assert.equal(call.args.query.to, localDay(new Date(now)))
})

test('usage in a window with no sessions is an honest empty state', async () => {
  const { host } = build({}, { noSessions: true })
  const report = await host.usageReport(7)
  assert.deepEqual(report.usage.totals, { total_input: 0, total_output: 0, total_cache_read: 0, total_sessions: 0 })
  assert.deepEqual(report.usage.daily, [])
  assert.deepEqual(report.models.models, [])
})

test('usage reports tokens by day and model from session projections', async () => {
  const { host } = build({}, { updatedAt: Date.now() })
  const report = await host.usageReport(30)
  assert.deepEqual(report.usage.totals, {
    total_input: 100, total_output: 50, total_cache_read: 10, total_sessions: 1,
  })
  assert.equal(report.usage.period_days, 30)
  assert.equal(report.usage.daily.length, 1)
  assert.equal(report.usage.daily[0].sessions, 1)
  assert.equal(report.usage.daily[0].input_tokens, 100)
  assert.equal(report.models.models[0].model, 'deepseek-v4-pro')
  assert.equal(report.models.models[0].provider, 'deepseek-official')
  assert.equal(report.models.models[0].sessions, 1)
})

test('skills are empty when the host has no sessions', async () => {
  const { host, calls } = build({}, { noSessions: true })
  assert.deepEqual(await host.listSkills(), [])
  assert.equal(calls.some(entry => entry.namespace === 'skills'), false)
})

test('transcribe forwards one recording to the speech Remote', async () => {
  const { host, calls } = build()
  const result = await host.transcribe({ audioBase64: 'UklGRg==' })
  assert.deepEqual(result, { text: 'plan the Nimbus migration', provider: 'fake-recognizer' })
  const call = calls.find(entry => entry.namespace === 'speech' && entry.method === 'transcribe')
  assert.deepEqual(call.args, { request: { audioBase64: 'UklGRg==' } })
  assert.equal('providerId' in call.args.request, false, 'an unselected recognizer stays the host default')
  assert.equal('language' in call.args.request, false)
})

test('transcribe passes an explicit recognizer and language through', async () => {
  const { host, calls } = build()
  const result = await host.transcribe({ audioBase64: 'UklGRg==', providerId: 'sensevoice', language: 'en' })
  const call = calls.find(entry => entry.namespace === 'speech' && entry.method === 'transcribe')
  assert.deepEqual(call.args.request, { audioBase64: 'UklGRg==', providerId: 'sensevoice', language: 'en' })
  // The reply names the recognizer that was asked for without a second read.
  assert.deepEqual(result, { text: 'plan the Nimbus migration', provider: 'sensevoice' })
  assert.equal(calls.some(entry => entry.namespace === 'speech' && entry.method === 'catalog'), false)
})

test('transcribe keeps a provider-returned empty transcript as silence', async () => {
  const { host } = build({}, { transcript: { text: '', audioSeconds: 0.5, inferenceSeconds: 0.1 } })
  assert.deepEqual(await host.transcribe({ audioBase64: 'UklGRg==' }), { text: '', provider: 'fake-recognizer' })
})

test('transcribe never invents a transcript when the reply carries no text', async () => {
  const { host } = build({}, { speech: 'no-text' })
  await assert.rejects(host.transcribe({ audioBase64: 'UklGRg==' }), /returned no transcript/)
})

test('transcribe forwards the speech controller refusal unchanged', async () => {
  const { host } = build({}, { speech: 'invalid' })
  await assert.rejects(host.transcribe({ audioBase64: 'UklGRg==' }), error => {
    assert.equal(error.code, 'speech/invalid-audio')
    assert.match(error.message, /canonical 16 kHz mono PCM16 WAV/)
    return true
  })
})

test('transcribe omits the recognizer when the catalog cannot name it', async () => {
  const { host } = build({}, { speechCatalog: 'failed' })
  // The transcript already succeeded; a failed label read must not fail it or
  // invent a provider that did not run.
  assert.deepEqual(await host.transcribe({ audioBase64: 'UklGRg==' }), { text: 'plan the Nimbus migration' })
})

test('executeCommand runs the host command Remote for the session agent', async () => {
  const { host, calls } = build()
  const execution = await host.executeCommand({ sessionId: 's1', line: '/goal pause' })
  assert.deepEqual(execution, { commandId: 'cmd-1', result: { kind: 'success', text: 'Goal created' } })
  const call = calls.find(entry => entry.namespace === 'commands' && entry.method === 'execute')
  // The Remote takes the receiving agent as a lookup identity: the session id
  // travels as agentId, and the attachment list is always present on the wire.
  assert.deepEqual(call.args, { agentId: 's1', line: '/goal pause', submittedAttachments: [] })
})

test('executeCommand keeps a host refusal instead of turning it into success', async () => {
  const { host } = build({}, { command: 'error' })
  assert.deepEqual(await host.executeCommand({ sessionId: 's1', line: '/goal pause' }), {
    commandId: 'cmd-1',
    result: { kind: 'error', text: 'A goal is already active.' },
  })
})

test('executeCommand reports an unknown command as undefined', async () => {
  const { host } = build({}, { command: 'unknown' })
  assert.equal(await host.executeCommand({ sessionId: 's1', line: '/nope' }), undefined)
})

test('sessionGoal reads the durable goal projection', async () => {
  const projection = {
    goal: { id: 'g1', revision: 1, objective: 'Ship the facade', phase: 'active', maxGoalRounds: 8 },
    roundsStarted: 2,
    createdAt: 1,
    updatedAt: 3,
  }
  const { host, calls } = build({}, { projections: { values: { goal: projection } } })
  assert.deepEqual(await host.sessionGoal('s1'), projection)
  const call = calls.find(entry => entry.namespace === 'session' && entry.method === 'projections')
  assert.deepEqual(call.args, { request: { sessionId: 's1' } })
})

test('sessionGoal is absent for a session with no current goal', async () => {
  assert.equal(await build().host.sessionGoal('s1'), undefined)
  const cleared = build({}, { projections: { values: { goal: null } } })
  assert.equal(await cleared.host.sessionGoal('s1'), undefined)
})

test('the plugin surface reads bundles and pins every remote call', async () => {
  const bundles = [{
    name: '@acme/dsh-terminal',
    official: false,
    availability: 'profile',
    version: '1.2.0',
    enabled: true,
    installed: true,
    optional: true,
    removable: true,
    update: 'registry',
    rows: [],
    overrides: [],
  }]
  const { host, calls } = build({}, { plugins: bundles })
  assert.equal(await host.plugins.available(), true)
  assert.deepEqual(await host.plugins.listBundles(), bundles)
  await host.plugins.setBundleEnabled('@acme/dsh-terminal', false)
  const versions = await host.plugins.listVersions('@acme/dsh-terminal')
  assert.equal(versions.status, 'listed')
  const updated = await host.plugins.updateBundle('@acme/dsh-terminal', '1.3.0', { registry: versions.registry })
  assert.equal(updated.to, '1.3.0')
  // Every Remote takes ONE argument object, so a bare (name, enabled) pair is a
  // mismatched-argument refusal rather than a toggle.
  const pluginCalls = calls.filter(entry => entry.namespace === 'pluginManager')
  assert.deepEqual(
    pluginCalls.map(entry => entry.method),
    ['listBundles', 'listBundles', 'setBundleEnabled', 'listVersions', 'updateBundle'],
  )
  assert.deepEqual(pluginCalls[2].args, { name: '@acme/dsh-terminal', enabled: false })
  assert.deepEqual(pluginCalls[3].args, { name: '@acme/dsh-terminal' })
  assert.deepEqual(pluginCalls[4].args, {
    name: '@acme/dsh-terminal',
    version: '1.3.0',
    options: { registry: 'https://registry.npmjs.org' },
  })
})

test('a capability refusal is remembered, a transient failure is retried', async () => {
  const missing = build({}, { plugins: 'missing' })
  assert.equal(await missing.host.plugins.available(), false)
  assert.equal(await missing.host.plugins.available(), false)
  const probes = () => missing.calls.filter(entry => entry.method === 'listBundles').length
  assert.equal(probes(), 1, 'a remembered refusal must not be re-probed')

  const transient = build({}, { plugins: 'transient' })
  await assert.rejects(() => transient.host.plugins.available(), /bundle read failed/)
  // Nothing was pinned: the next call probes the Remote again instead of
  // reporting "this host can manage no plugins" for the rest of the process.
  await assert.rejects(() => transient.host.plugins.available(), /bundle read failed/)
  assert.equal(transient.calls.filter(entry => entry.method === 'listBundles').length, 2)
})

test('a broken bundle reply is an error, never an empty bundle list', async () => {
  const { host } = build({}, { plugins: 'not-a-list' })
  await assert.rejects(() => host.plugins.listBundles(), /no bundle list/)
  await assert.rejects(() => host.plugins.available())
})

/**
 * A host whose cordis events and workspace/follow stream the test drives.
 * @returns {object} harness.
 */
function buildChanges() {
  const handlers = new Map()
  const streams = []
  let baselineItems = [{ workspaceId: 'ws-1', path: '/w/one', title: 'One', sessionIds: ['s1'] }]
  const gateway = {
    async invoke() { return {} },
    stream(request) {
      if (request.namespace !== 'workspace' || request.method !== 'follow') {
        return Promise.resolve((async function* empty() {})())
      }
      const queue = []
      let wake
      let ended = false
      const channel = {
        push(frame) { queue.push(frame); wake?.() },
        end() { ended = true; wake?.() },
      }
      streams.push(channel)
      request.signal?.addEventListener('abort', () => channel.end(), { once: true })
      queue.push({ type: 'baseline', value: { items: baselineItems, archivedSessionIds: [], pinnedSessionIds: [] } })
      return Promise.resolve((async function* frames() {
        while (true) {
          if (queue.length > 0) { yield queue.shift(); continue }
          if (ended) return
          await new Promise(resolve => { wake = resolve })
          wake = undefined
        }
      })())
    },
  }
  const ctx = {
    typertGateway: gateway,
    connection: { createPeer: () => ({ principal: 'owner' }) },
    on(event, handler) {
      handlers.set(event, handler)
      return () => handlers.delete(event)
    },
  }
  const host = createDshHost({ ctx, logger: { info() {}, warn() {} } })
  return {
    host,
    handlers,
    streams,
    setBaseline(items) { baselineItems = items },
  }
}

/**
 * Let queued stream frames and microtasks run.
 * @returns {Promise<void>} resolves after a tick.
 */
const settle = () => new Promise(resolve => setTimeout(resolve, 20))

test('onChange follows schedule/changed, skills/change and workspace increments', async () => {
  const harness = buildChanges()
  assert.equal(harness.handlers.has('schedule/changed') || harness.handlers.has('skills/change'), false,
    'nothing is attached before anyone listens')
  assert.equal(harness.streams.length, 0)

  const kinds = []
  const stop = harness.host.onChange(kind => kinds.push(kind))
  await settle()
  assert.ok(harness.handlers.has('schedule/changed'))
  assert.ok(harness.handlers.has('skills/change'))
  assert.equal(harness.streams.length, 1, 'one workspace/follow stream is held open')
  assert.deepEqual(kinds, [], 'the first baseline is not a change')

  harness.handlers.get('schedule/changed')()
  harness.handlers.get('skills/change')()
  assert.deepEqual(kinds, ['cron', 'skills'])

  // Lane-shaping increments announce projects; pin/archive sets do not.
  const stream = harness.streams[0]
  stream.push({ type: 'upsert', workspace: { workspaceId: 'ws-1', path: '/w/one', title: 'One', sessionIds: ['s1', 's2'] } })
  stream.push({ type: 'pinned', pinnedSessionIds: ['s1'] })
  stream.push({ type: 'archived', archivedSessionIds: ['s2'] })
  stream.push({ type: 'order', workspaceIds: ['ws-1'] })
  stream.push({ type: 'remove', workspaceId: 'ws-1' })
  await settle()
  assert.deepEqual(kinds, ['cron', 'skills', 'projects', 'projects', 'projects'])

  stop()
  assert.equal(harness.handlers.has('schedule/changed') || harness.handlers.has('skills/change'), false,
    'the last listener releases the DSH events')
  await settle()
  harness.host.dispose()
})

test('a workspace increment invalidates the cached baseline projects.tree reads', async () => {
  const harness = buildChanges()
  const before = await harness.host.workspaces()
  assert.deepEqual(before.workspaces.map(row => row.name), ['One'])
  const kinds = []
  harness.host.onChange(kind => kinds.push(kind))
  await settle()
  // DSH renamed the workspace: without invalidation the 5 s cache would hand
  // the phone's re-read the old label right after projects.changed.
  const follower = harness.streams.at(-1)
  harness.setBaseline([{ workspaceId: 'ws-1', path: '/w/one', title: 'Renamed', sessionIds: ['s1'] }])
  follower.push({ type: 'upsert', workspace: { workspaceId: 'ws-1', path: '/w/one', title: 'Renamed', sessionIds: ['s1'] } })
  await settle()
  assert.deepEqual(kinds, ['projects'])
  const after = await harness.host.workspaces()
  assert.deepEqual(after.workspaces.map(row => row.name), ['Renamed'])
  harness.host.dispose()
})

test('a dropped workspace stream reopens and announces the fresh baseline', async () => {
  const harness = buildChanges()
  const kinds = []
  harness.host.onChange(kind => kinds.push(kind))
  await settle()
  harness.streams[0].end()
  // The follower waits about a second before reopening.
  const deadline = Date.now() + 3000
  while (harness.streams.length < 2 && Date.now() < deadline) await settle()
  assert.equal(harness.streams.length, 2, 'the stream is reopened')
  await settle()
  assert.deepEqual(kinds, ['projects'], 'changes missed in the gap are announced once')
  harness.host.dispose()
  assert.equal(harness.handlers.has('schedule/changed') || harness.handlers.has('skills/change'), false,
    'dispose releases the DSH events')
})

test('the model catalog is read from DSH 0.3 models/catalog, falling back to session/modelCatalog', async () => {
  // DSH 0.3 moved the catalog to the settings controller's `models` namespace.
  const current = build({}, { catalog: twoProviderCatalog(), catalogAt: 'models' })
  const fromModels = await current.host.models()
  assert.deepEqual(fromModels.groups.map(group => group.id), twoProviderCatalog().groups.map(group => group.id))
  assert.equal(current.calls.some(entry => entry.method === 'modelCatalog'), false, 'the old address is not asked when the new one answers')

  // A 0.2 host has no `models` namespace: the old address still serves it.
  const legacy = build({}, { catalog: twoProviderCatalog() })
  const fromSession = await legacy.host.models()
  assert.deepEqual(fromSession.groups.map(group => group.id), twoProviderCatalog().groups.map(group => group.id))
  assert.ok(legacy.calls.some(entry => entry.namespace === 'models' && entry.method === 'catalog'), 'the new address is tried first')
})

test('setDefaultModel writes agent-default-model through settings/update, carrying the effort', async () => {
  const { host, calls } = build({}, { catalogAt: 'models' })
  const outcome = await host.setDefaultModel({ model: 'm', provider: 'p' })
  assert.deepEqual(outcome, { ok: true, provider: 'p', model: 'm', reasoningEffort: 'off' })
  const update = calls.find(call => call.namespace === 'settings' && call.method === 'update')
  assert.deepEqual(update.args, { ns: 'agent-default-model', patch: { provider: 'p', model: 'm', reasoningEffort: 'off' }, expectedRevision: 7 })
})

test('setDefaultModel refuses an unknown model, a read-only profile and a missing entry without writing', async () => {
  const unknown = build({}, { catalogAt: 'models' })
  assert.equal((await unknown.host.setDefaultModel({ model: 'nope', provider: 'p' })).ok, false)
  const readOnly = build({}, { catalogAt: 'models', settingsDescribe: { writable: false, namespaces: [] } })
  assert.equal((await readOnly.host.setDefaultModel({ model: 'm', provider: 'p' })).ok, false)
  const missing = build({}, { catalogAt: 'models', settingsDescribe: { writable: true, namespaces: [] } })
  assert.equal((await missing.host.setDefaultModel({ model: 'm', provider: 'p' })).ok, false)
  for (const { calls } of [unknown, readOnly, missing]) {
    assert.equal(calls.some(call => call.namespace === 'settings' && call.method === 'update'), false)
  }
})

const MCP_SETTINGS = {
  writable: true,
  hasDocument: true,
  namespaces: [{
    ns: 'mcp-manager',
    revision: 4,
    value: {
      servers: {
        github: { transport: 'stdio', command: 'npx', args: ['-y', 'server-github'], env: { GITHUB_TOKEN: '***' } },
        docs: { transport: 'streamable-http', url: 'https://docs.example/mcp', enabled: false },
      },
    },
  }],
}

test('mcpServers lists built-in servers with status, transport and plugin-registered rows', async () => {
  const { host } = build({}, {
    settingsDescribe: MCP_SETTINGS,
    mcpViews: [
      { name: 'github', configured: true, status: { state: 'connected' } },
      { name: 'docs', configured: true, status: { state: 'disabled' } },
      { name: 'from-plugin', configured: true, status: { state: 'connected' } },
      { name: 'removed', configured: false, status: { state: 'failed', reason: 'cleanup' } },
    ],
  })
  const { servers } = await host.mcpServers()
  assert.deepEqual(servers, [
    { name: 'github', status: 'connected', transport: 'stdio', enabled: true, command: 'npx', args: ['-y', 'server-github'] },
    { name: 'docs', status: 'disabled', transport: 'http', enabled: false, url: 'https://docs.example/mcp' },
    { name: 'from-plugin', status: 'connected', enabled: true, plugin: 'plugin' },
  ])
  // No env, headers or other secret-bearing field reaches the phone.
  assert.equal(JSON.stringify(servers).includes('GITHUB_TOKEN'), false)
  const missing = build({}, { mcpMissing: true })
  assert.deepEqual(await missing.host.mcpServers(), { servers: [] })
})

test('setMcpServerEnabled sets one path through settings/mutate and refuses plugin servers', async () => {
  const { host, calls } = build({}, { settingsDescribe: MCP_SETTINGS })
  assert.deepEqual(await host.setMcpServerEnabled('docs', true), { ok: true })
  const mutate = calls.find(call => call.namespace === 'settings' && call.method === 'mutate')
  assert.deepEqual(mutate.args, { ns: 'mcp-manager', ops: [{ op: 'set', path: ['servers', 'docs', 'enabled'], value: true }], expectedRevision: 4 })
  const unknown = await host.setMcpServerEnabled('from-plugin', false)
  assert.equal(unknown.status, 404)
  const listed = build({}, { settingsDescribe: MCP_SETTINGS, mcpViews: [{ name: 'from-plugin', configured: true, status: { state: 'connected' } }] })
  const plugin = await listed.host.setMcpServerEnabled('from-plugin', false)
  assert.equal(plugin.ok, false)
  assert.equal(plugin.status, 409)
  const none = build({}, { settingsDescribe: { writable: true, namespaces: [] } })
  assert.equal((await none.host.setMcpServerEnabled('docs', true)).status, 404)
  const readOnly = build({}, { settingsDescribe: { ...MCP_SETTINGS, writable: false } })
  assert.equal((await readOnly.host.setMcpServerEnabled('docs', true)).status, 409)
  assert.equal(calls.filter(call => call.method === 'mutate').length, 1)
})

test('probeMcpServer maps the probe result to Redde\'s test reply', async () => {
  const ok = build({}, { mcpProbe: { ok: true, toolNames: ['search', 'fetch'], truncated: false } })
  assert.deepEqual(await ok.host.probeMcpServer('docs'), { ok: true, tools: [{ name: 'search' }, { name: 'fetch' }] })
  assert.deepEqual(ok.calls.find(call => call.method === 'probe').args, { name: 'docs' })
  const thrown = build({}, { mcpProbe: 'throw' })
  assert.deepEqual(await thrown.host.probeMcpServer('nope'), { ok: false, tools: [], error: 'unknown MCP server "nope"' })
  const failed = build({}, { mcpProbe: { ok: false, stage: 'connect', message: 'ECONNREFUSED', durationMs: 12 } })
  assert.deepEqual(await failed.host.probeMcpServer('docs'), { ok: false, tools: [], error: 'ECONNREFUSED' })
})

test('promptSection registers one section that answers per DSH session', () => {
  const sections = []
  let disposed = false
  const ctx = {
    typertGateway: { async invoke() { return {} }, async stream() { return (async function* empty() {})() } },
    connection: { createPeer: () => ({ principal: 'owner' }) },
    on: () => () => {},
    inject(names, callback) {
      assert.deepEqual(names, ['systemPrompt'])
      callback({ systemPrompt: { getSectionOrder: () => 0, section: section => { sections.push(section) } } })
      return { dispose() { disposed = true } }
    },
  }
  const host = createDshHost({ ctx, logger: { info() {}, warn() {} } })
  const dispose = host.promptSection(id => (id === 'bot-chat' ? 'You are Pelly.' : ''))
  assert.equal(sections.length, 1)
  const [section] = sections
  assert.equal(section.name, 'hermes-facade/bot-soul')
  assert.equal(section.order, 1)
  assert.equal(section.interpolate, false)
  assert.equal(section.text({ session: { id: 'bot-chat' } }), 'You are Pelly.')
  assert.equal(section.text({ session: { id: 'other' } }), '')
  assert.equal(section.text({}), '')
  const throwing = createDshHost({ ctx, logger: { info() {}, warn() {} } })
  throwing.promptSection(() => { throw new Error('boom') })
  assert.equal(sections[1].text({ session: { id: 'x' } }), '')
  dispose()
  assert.equal(disposed, true)
  // A host without inject (older composition) registers nothing.
  const bare = createDshHost({ ctx: { ...ctx, inject: undefined }, logger: { info() {}, warn() {} } })
  assert.equal(typeof bare.promptSection(() => ''), 'function')
})

test('agentTool registers message_agent as a plain DSH tool that delivers for the calling session', async () => {
  const tools = []
  let disposed = false
  const ctx = {
    typertGateway: { async invoke() { return {} }, async stream() { return (async function* empty() {})() } },
    connection: { createPeer: () => ({ principal: 'owner' }) },
    on: () => () => {},
    inject(names, callback) {
      assert.deepEqual(names, ['tools'])
      callback({ tools: { register: tool => { tools.push(tool) } } })
      return { dispose() { disposed = true } }
    },
  }
  const host = createDshHost({ ctx, logger: { info() {}, warn() {} } })
  const calls = []
  const dispose = host.agentTool(async input => {
    calls.push(input)
    return input.to === 'checker' ? { delivered: true, to: 'checker', session_id: 'dsh-draft-9', status: 'queued' } : { delivered: false, to: input.to, reason: 'There is no agent @x.' }
  })
  assert.equal(tools.length, 1)
  const [tool] = tools
  assert.equal(tool.name, 'message_agent')
  assert.deepEqual(tool.parameters.required, ['to', 'text'])
  const ok = await tool.execute({ to: 'checker', text: 'hi' }, { agent: { session: { id: 'session-a' } } })
  assert.deepEqual(calls[0], { fromSessionId: 'session-a', to: 'checker', text: 'hi' })
  assert.match(tool.output.render({}, ok)[0].text, /^delivered to @checker \(queued/)
  await tool.execute({ to: 'checker', text: 'hi', session_id: 'dsh-draft-1' }, {})
  assert.deepEqual(calls[1], { to: 'checker', text: 'hi', sessionId: 'dsh-draft-1' })
  const refused = await tool.execute({ to: 'x', text: 'hi' }, { agent: { session: { id: 'session-a' } } })
  assert.equal(tool.output.render({}, refused)[0].text, 'not delivered: There is no agent @x.')
  dispose()
  assert.equal(disposed, true)
  const bare = createDshHost({ ctx: { ...ctx, inject: undefined }, logger: { info() {}, warn() {} } })
  assert.equal(typeof bare.agentTool(async () => ({})), 'function')
})

test('sessionPermission tells an unknown preset from a known one', async () => {
  const read = projections => build({}, { projections }).host.sessionPermission('s1')
  assert.equal(await read({ kind: 'sequenced', values: { permissions: { currentValue: 'danger-full-access' } } }), 'danger-full-access')
  assert.equal(await read({ kind: 'sequenced', values: {} }), undefined)
  assert.equal(await read(null), undefined)
  // Cached hints from an older log format do not prove the current permission.
  assert.equal(await read({ kind: 'migration-required', values: { permissions: { currentValue: 'workspace-write' } } }), undefined)
})

test('setSessionPermission runs /permission and confirms the result', async () => {
  const permissions = currentValue => ({ projections: { values: { permissions: { currentValue } } } })
  const { host, calls } = build({}, permissions('auto'))
  assert.equal(await host.setSessionPermission('s1', 'auto'), 'auto')
  assert.equal(calls.find(entry => entry.method === 'execute').args.line, '/permission auto')
  // The profile default is never written.
  assert.equal(calls.some(entry => entry.namespace === 'settings'), false)
  await assert.rejects(host.setSessionPermission('s1', 'workspace-write'), /still reports auto/)
  await assert.rejects(build().host.setSessionPermission('s1', 'auto'), /could not be confirmed/)
  await assert.rejects(build({}, { command: 'error' }).host.setSessionPermission('s1', 'auto'), /already active/)
  await assert.rejects(build({}, { command: 'unknown' }).host.setSessionPermission('s1', 'auto'), /no \/permission command/)
})

test('credential reads the DSH credential store, and the environment only without one', async () => {
  const { host } = build()
  process.env.FACADE_TEST_REF = 'from-env'
  try {
    assert.equal(await host.credential('FACADE_TEST_REF'), 'from-env')
    const stored = value => build({}, { services: { credentials: { resolve: async () => value } } }).host
    assert.equal(await stored({ value: 'kept', source: 'file' }).credential('FACADE_TEST_REF'), 'kept')
    // DSH saying "not set" is the answer, not a reason to look elsewhere.
    assert.equal(await stored(undefined).credential('FACADE_TEST_REF'), undefined)
  } finally { delete process.env.FACADE_TEST_REF }
})

test('speechProviders lists the OpenAI-compatible providers with an address', async () => {
  const { host } = build({}, { settingsDescribe: { namespaces: [{ ns: 'llm-pi-ai', value: { providers: {
    openrouter: { apiKeyEnv: 'OPENROUTER_API_KEY', baseURL: 'http://127.0.0.1:1/v1/', api: 'openai-completions' },
    claude: { apiKeyEnv: 'ANTHROPIC_API_KEY', baseURL: 'https://api.anthropic.com', api: 'anthropic-messages' },
    bare: { apiKeyEnv: 'SOME_KEY', api: 'openai-completions' },
    local: { displayName: 'My server', baseURL: 'http://127.0.0.1:2/v1', api: 'openai-completions' },
  } } }] } })
  assert.deepEqual(await host.speechProviders(), [
    { id: 'openrouter', name: 'openrouter', baseUrl: 'http://127.0.0.1:1/v1', keyEnv: 'OPENROUTER_API_KEY' },
    { id: 'local', name: 'My server', baseUrl: 'http://127.0.0.1:2/v1' },
  ])
})

/**
 * A host over a gateway whose search and fork answers the test chooses.
 * @param {{invoke?: Function, stream?: Function}} gateway fake gateway parts.
 * @returns {object} host adapter.
 */
function hostOver({ invoke = async () => ({}), stream = async () => (async function* none() {})() }) {
  return createDshHost({
    ctx: { typertGateway: { invoke, stream }, connection: { createPeer: () => ({}) }, on: () => () => {} },
    logger: { info() {}, warn() {} },
  })
}

test('content search reads the DSH 0.4 stream, archived chats included', async () => {
  let asked
  const host = hostOver({
    async stream(request) {
      asked = request
      return (async function* frames() {
        yield { type: 'matches', items: [{ sessionId: 'a', snippet: 'one' }] }
        yield { type: 'matches', items: [{ sessionId: 'b', snippet: 'two' }, { snippet: 'no id' }] }
        yield { type: 'done', hasMore: true, available: true, complete: true }
      })()
    },
  })
  assert.deepEqual(await host.searchSessions('x'), {
    items: [{ sessionId: 'a', snippet: 'one' }, { sessionId: 'b', snippet: 'two' }], hasMore: true,
  })
  assert.equal(asked.method, 'searchStream')
  assert.deepEqual(asked.args, { request: { query: 'x', archived: 'include' } })
})

test('content search asks an older DSH the old way, and reports the current error when both fail', async () => {
  const stream = async () => { throw new Error('no searchStream') }
  const old = hostOver({ stream, invoke: async () => ({ items: [{ sessionId: 'a', snippet: 's' }], hasMore: false }) })
  assert.deepEqual(await old.searchSessions('x'), { items: [{ sessionId: 'a', snippet: 's' }], hasMore: false })
  const broken = hostOver({ stream, invoke: async () => { throw new Error('no search') } })
  await assert.rejects(broken.searchSessions('x'), /no searchStream/)
})

test('a content search that breaks midway is an error, not a short answer', async () => {
  const host = hostOver({ stream: async () => (async function* frames() {
    yield { type: 'matches', items: [{ sessionId: 'a', snippet: 's' }] }
    throw new Error('index closed')
  })() })
  await assert.rejects(host.searchSessions('x'), /index closed/)
})

test('a branch sends the cut, and falls back to the message when the turn end is not stored', async () => {
  const sent = []
  const host = hostOver({
    async invoke({ args }) {
      sent.push(args.request)
      if (args.request.atSeq === 10) throw Object.assign(new Error('not stored'), { code: 'session/fork-unavailable' })
      return { sessionId: 'child' }
    },
  })
  assert.equal((await host.forkSession({ sessionId: 's', atSeq: 10, messageSeq: 8 })).sessionId, 'child')
  assert.deepEqual(sent, [{ sessionId: 's', atSeq: 10 }, { sessionId: 's', atSeq: 8 }])
  sent.length = 0
  await host.forkSession({ sessionId: 's' })
  assert.deepEqual(sent, [{ sessionId: 's' }])
  await assert.rejects(host.forkSession({ sessionId: 's', atSeq: 10, messageSeq: 10 }), /not stored/)
})

/**
 * A host whose DSH has a workspace registry, over fixed session rows.
 * @param {Array<object>} items session/list rows.
 * @param {Function} [remove] the registry's deleteSession.
 * @param {string[]} [loaded] sessions DSH holds an Agent for.
 * @returns {{host: object, deleted: string[]}} adapter and deleted ids.
 */
function hostWithRegistry(items, remove, loaded = []) {
  const deleted = []
  const host = createDshHost({
    ctx: {
      typertGateway: { async invoke() { return { items } }, async stream() { return (async function* none() {})() } },
      connection: { createPeer: () => ({}) },
      on: () => () => {},
      get: name => (name === 'workspaceRegistry' ? { deleteSession: remove ?? (async id => { deleted.push(id); return [id] }) }
        : name === 'sessions' ? { get: id => (loaded.includes(id) ? { id } : undefined) } : undefined),
    },
    logger: { info() {}, warn() {} },
  })
  return { host, deleted }
}

test('deleting a chat refuses while it or any chat under it runs', async () => {
  const rows = running => [
    { sessionId: 'root', running: running === 'root' },
    { sessionId: 'child', parentSessionId: 'root', origin: 'subagent', running: running === 'child' },
    { sessionId: 'grandchild', parentSessionId: 'child', origin: 'subagent', running: running === 'grandchild' },
    { sessionId: 'other', running: true },
    // Kept by DSH when its source is deleted, so it does not hold the delete up.
    { sessionId: 'rewound', parentSessionId: 'root', origin: 'rewind', running: true },
  ]
  for (const busy of ['root', 'child', 'grandchild']) {
    const { host, deleted } = hostWithRegistry(rows(busy))
    await assert.rejects(host.deleteSession('root'), { code: 'busy' }, busy)
    assert.deepEqual(deleted, [])
  }
  const { host, deleted } = hostWithRegistry(rows())
  await host.deleteSession('root')
  assert.deepEqual(deleted, ['root'])
})

test('a chat DSH still holds is refused before DSH drops its schedules and jobs', async () => {
  const rows = [
    { sessionId: 'root' },
    { sessionId: 'worker', parentSessionId: 'root', origin: 'subagent' },
    { sessionId: 'aside', parentSessionId: 'root', origin: 'side' },
  ]
  const asked = []
  const over = loaded => hostWithRegistry(rows, async id => { asked.push(id); return [id] }, loaded).host
  await assert.rejects(over(['root']).deleteSession('root'), { code: 'loaded', message: /Restart DSH/ })
  await assert.rejects(over(['aside']).deleteSession('root'), { code: 'loaded' })
  assert.deepEqual(asked, [])
  // DSH unloads a chat's subagents itself.
  await over(['worker', 'elsewhere']).deleteSession('root')
  assert.deepEqual(asked, ['root'])
})

test('deleting a chat says why DSH could not', async () => {
  const named = name => async () => { throw Object.assign(new Error('raw'), { name }) }
  const reject = (name, expected) => assert.rejects(hostWithRegistry([], named(name)).host.deleteSession('s'), expected)
  await reject('WorkspaceSessionDeleteUnsupportedError', { code: 'unsupported' })
  await reject('SessionAlreadyOwnedError', { code: 'stopped', message: /kept.*were stopped/ })
  await reject('WorkspaceSessionReleaseTimeoutError', { code: 'stopped' })
  await reject('WorkspaceUnknownSessionError', /raw/)
  await assert.rejects(hostOver({}).deleteSession('s'), { code: 'unsupported' })
})

test('the context breakdown needs all three DSH counts', async () => {
  const over = values => hostOver({ invoke: async () => ({ values }) }).contextBreakdown('s')
  const contextBreakdown = { systemTokens: 1, toolsTokens: 2, messageTokens: 3 }
  assert.deepEqual(await over({ contextBreakdown, contextPressure: { pressureTokens: 9, contextWindow: 100 } }),
    { system: 1, tools: 2, messages: 3, used: 9, max: 100 })
  assert.deepEqual(await over({ contextBreakdown }), { system: 1, tools: 2, messages: 3 })
  assert.equal(await over({ contextBreakdown: { systemTokens: 1 } }), undefined)
  assert.equal(await over({}), undefined)
})

/**
 * A host over a fake DSH that can fork and run a side chat.
 * @param {object} [options] options.
 * @param {Array<object>} [options.frames] frames `session/follow` yields after its snapshot.
 * @param {Array<object>} [options.sessions] session/list rows.
 * @param {object} [options.services] ctx services.
 * @param {string} [options.preset] preset the side chat reports.
 * @param {Array<string>} [options.presets] presets DSH offers.
 * @returns {{host: object, calls: Array<Array>, ask: Function}} adapter, invocations, and approval/request.
 */
function asideHost({ frames = [], sessions = [], services = {}, preset = 'read-only', presets = ['read-only', 'danger-full-access'] } = {}) {
  const calls = []
  const handlers = new Map()
  const host = createDshHost({
    ctx: {
      typertGateway: {
        async invoke({ namespace, method, args }) {
          calls.push([namespace + '/' + method, args])
          if (method === 'list') return { items: sessions }
          if (method === 'catalog') return { options: presets.map(value => ({ value })) }
          if (method === 'projections') return { values: { permissions: { currentValue: preset } } }
          if (namespace === 'commands') return { result: { kind: 'success', text: '' }, kind: 'success' }
          return { accepted: true }
        },
        async stream({ signal }) {
          return (async function* follow() {
            yield { type: 'snapshot', records: [] }
            for (const frame of frames) yield { type: 'event', event: frame }
            if (frames.length === 0) await new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(new Error('gone'))))
          })()
        },
      },
      connection: { createPeer: () => ({}) },
      on: (name, handler) => { handlers.set(name, handler); return () => {} },
      get: name => services[name],
    },
    logger: { info() {}, warn() {} },
  })
  return { host, calls, handlers }
}

test('a side question is asked, and its answer returned or its failure told', async () => {
  const end = { type: 'turn/end', data: { reason: { kind: 'completed' } } }
  const says = text => ({ type: 'assistant/message', data: { message: { content: [{ type: 'text', text }] } } })
  const { host, calls } = asideHost({ frames: [says('Looking.'), says(''), says('A walrus.'), end] })
  assert.equal(await host.askAside('side', 'what animal?'), 'A walrus.')
  const prompt = calls.find(([name]) => name === 'session/prompt')[1].request
  assert.match(prompt.content[0].text, /side question[^]*what animal\?$/)
  assert.equal(calls.some(([name]) => name === 'session/cancel'), false)

  const failed = asideHost({ frames: [{ type: 'turn/end', data: { reason: { kind: 'error', error: { message: 'no key' } } } }] })
  await assert.rejects(failed.host.askAside('side', 'q'), /failed/)

  const slow = asideHost()
  const waiting = slow.host.askAside('side', 'q', { timeoutMs: 60 })
  await assert.rejects(waiting, /took too long/)
  assert.ok(slow.calls.some(([name]) => name === 'session/cancel'), 'an abandoned answer is stopped')
})

test('a side chat drops what its source had standing, and is never used unless read-only', async () => {
  const appended = []
  const agent = { inbox: { clear: () => appended.push('inbox') }, session: { append: (type, data) => appended.push([type, data.operation ?? data.active ?? data.title]) } }
  const projections = { todos: [{ status: 'pending' }], plan: { active: true }, goal: { goal: { id: 'g', revision: 2 }, updatedAt: 1 } }
  const sessionController = {
    async forkSession(sessionId, planner) {
      const plan = await planner({ header: { id: sessionId } })
      assert.deepEqual([plan.cut, plan.meta], [{ kind: 'latest-started' }, { origin: 'side', parentSession: 'chat' }])
      plan.beforePresetMount({}, agent)
      await plan.afterPresetMount({ sessionProjections: { getProjections: () => ({ values: projections }) } }, agent)
      await assert.rejects(async () => planner({ header: { origin: 'subagent' } }), /cannot be asked/)
      return { sessionId: 'side' }
    },
  }
  const open = preset => asideHost({ services: { sessionController }, preset }).host.openAside('chat')
  const { host, handlers } = asideHost({ services: { sessionController } })
  assert.equal(await host.openAside('chat'), 'side')
  assert.deepEqual(appended, ['inbox', ['session/title', 'Side question'], ['todo/write', undefined], ['plan/mode', false], ['goal/change', 'clear']])
  // Asking is over here: the refusals outlive the answer, as the fork does.
  const gate = (id, name) => handlers.get('tools/pre-execute')({ agent: { id }, name }, async () => 'next')
  assert.equal(await gate('side', 'read'), 'next')
  for (const name of ['bash', 'write', 'subagent', 'message_agent', 'mcp__github__merge']) assert.equal((await gate('side', name)).kind, 'deny', name)
  assert.equal(await gate('chat', 'bash'), 'next')
  const approval = handlers.get('approval/request')
  assert.equal(await approval({ agent: { id: 'side' }, toolName: 'bash' }, async () => 'gui'), 'rejected')
  assert.equal(await approval({ agent: { id: 'else' }, toolName: 'bash' }, async () => 'gui'), 'gui')
  await assert.rejects(handlers.get('user-questions/request')({ agent: { id: 'side' } }, async () => 'gui'), { code: 'ASK_CANCELLED' })

  await assert.rejects(open('danger-full-access'), /still reports danger-full-access/)
  let forks = 0
  const without = asideHost({ presets: ['workspace-write'], services: { sessionController: { forkSession: async () => { forks += 1 } } } })
  await assert.rejects(without.host.openAside('chat'), /read-only permission preset/)
  assert.equal(forks, 0, 'nothing is left behind')
  await assert.rejects(asideHost().host.openAside('chat'), { code: 'unsupported' })
})

test('working subagents are those DSH lists under the chat that run now', async () => {
  const sessions = [
    { sessionId: 'chat', running: true },
    { sessionId: 'w1', parentSessionId: 'chat', origin: 'subagent', running: true },
    { sessionId: 'w2', parentSessionId: 'w1', origin: 'subagent', running: true },
    { sessionId: 'idle', parentSessionId: 'chat', origin: 'subagent', running: false },
    { sessionId: 'aside', parentSessionId: 'chat', origin: 'side', running: false },
  ]
  const child = (id, parentId, depth) => ({ kind: 'child', id, parentId, depth, mode: 'continuable', label: id })
  const services = {
    subagents: { listDescendants: async () => [child('w1', 'chat', 1), child('w2', 'w1', 2), child('idle', 'chat', 1), { kind: 'diagnostic', id: 'bad' }] },
    sessions: { get: id => ({ header: { createdAt: id === 'w1' ? 5 : 6 } }) },
  }
  const { host, handlers } = asideHost({ sessions, services })
  assert.deepEqual((await host.runningSubagents('chat')).map(row => [row.id, row.parentId, row.depth, row.createdAt]), [['w1', 'chat', 1, 5], ['w2', 'w1', 2, 6]])
  assert.deepEqual([...await host.subagentCounts()], [['chat', 2]])
  assert.deepEqual((await host.listSessions()).map(row => row.sessionId), ['chat'])
  const heard = []
  host.onSubagent((...args) => heard.push(args))
  const status = (origin, value) => handlers.get('agent/status')({ status: value, agent: { session: { header: { origin, parentSession: 'chat' } } } })
  status('subagent', 'running'); status(undefined, 'running'); status('subagent', 'idle')
  assert.deepEqual(heard, [[true, 'chat'], [false, 'chat']])
})
