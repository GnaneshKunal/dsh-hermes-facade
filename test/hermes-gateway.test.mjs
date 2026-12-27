import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { closeSync, existsSync, ftruncateSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { createFacadeServer } from '../src/server.mjs'
import { latestTranscriptWindow } from '../src/hermes/shapes.mjs'
import { createGatewayServer } from '../src/hermes/server.mjs'
import { compressReplyOf, createMethods, displayStatusOf, setupStatusOf } from '../src/hermes/methods.mjs'
import { openTurnOf } from '../src/hermes/foreign.mjs'
import { createMockHost } from '../scripts/standalone.mjs'
import { installFakeGh } from './fake-gh.mjs'

/**
 * Boot the facade and the gateway on ephemeral ports.
 * @returns {Promise<object>} harness.
 */
async function boot({ hostCwd, convertAudio, replayRetain, turnRetain } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'hermes-gateway-'))
  const host = hostCwd === undefined ? createMockHost() : createMockHost({ cwd: hostCwd })
  const config = {
    enabled: true,
    port: 0,
    bindHost: '127.0.0.1',
    dir,
    tokenTtlSeconds: 3600,
    logRequests: false,
    gatewayEnabled: true,
    gatewayPort: 0,
    gatewayBindHost: '127.0.0.1',
    internalToken: 'test-internal-token-0123456789abcdef',
    historyWindow: 800,
    historyPage: 200,
  }
  const facade = createFacadeServer({ config, host })
  const address = await facade.listen()
  const gateway = createGatewayServer({
    config,
    facadeUrl: 'http://127.0.0.1:' + address.port,
    facadeAuth: facade.auth,
    host,
    ...(convertAudio === undefined ? {} : { convertAudio }),
    memoryHome: dir,
    uploadsDir: dir + '-uploads',
    botsDir: dir + '-bots',
    ...(replayRetain === undefined ? {} : { replayRetain }),
    ...(turnRetain === undefined ? {} : { turnRetain }),
  })
  const gatewayAddress = await gateway.listen()
  return {
    host,
    facade,
    gateway,
    dir,
    uploadsDir: dir + '-uploads',
    botsDir: dir + '-bots',
    base: 'http://127.0.0.1:' + gatewayAddress.port,
    facadeBase: 'http://127.0.0.1:' + address.port,
    password: facade.auth.generatedPassword,
  }
}

/**
 * One request against the gateway.
 * @param {string} base base url.
 * @param {string} path path.
 * @param {object} [options] options.
 * @returns {Promise<{status: number, json: any, headers: Headers}>} reply.
 */
async function api(base, path, options = {}) {
  const response = await fetch(base + path, {
    method: options.method ?? 'GET',
    headers: {
      ...(options.headers ?? {}),
      ...(options.cookie === undefined ? {} : { cookie: options.cookie }),
      ...(options.body === undefined ? {} : { 'content-type': 'application/json' }),
    },
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
  })
  const text = await response.text()
  let json
  try { json = text.length > 0 ? JSON.parse(text) : undefined } catch { json = undefined }
  return { status: response.status, json, text, headers: response.headers }
}

/**
 * Sign in and return the cookie header.
 * @param {string} base base url.
 * @param {string} password password.
 * @returns {Promise<string>} cookie header.
 */
async function signIn(base, password) {
  const reply = await api(base, '/auth/password-login', { method: 'POST', body: { provider: 'basic', username: 'dsh', password } })
  assert.equal(reply.status, 200, 'login must succeed')
  const cookies = reply.headers.getSetCookie()
  assert.ok(cookies.length >= 1, 'login must set a cookie')
  return cookies.map(cookie => cookie.split(';')[0]).join('; ')
}

/**
 * The UTF-8 text behind a `data:text/plain;base64` URL.
 * @param {string} url data URL.
 * @returns {string} text.
 */
function memoryText(url) {
  return Buffer.from(String(url ?? '').split(',')[1] ?? '', 'base64').toString('utf8')
}

/**
 * The data URL the Memory screen sends for a save.
 * @param {string} text memory text.
 * @returns {string} data URL.
 */
function textDataUrl(text) {
  return 'data:text/plain;base64,' + Buffer.from(text, 'utf8').toString('base64')
}

/**
 * Open the socket and collect frames.
 * @param {string} base base url.
 * @param {string} cookie cookie header.
 * @param {object} [options] options.
 * @param {boolean} [options.advertise] send client.capabilities (as the app does).
 * @returns {Promise<object>} socket harness.
 */
async function openSocket(base, cookie, { advertise = true } = {}) {
  const ticketReply = await api(base, '/api/auth/ws-ticket', { method: 'POST', cookie, body: {} })
  assert.equal(ticketReply.status, 200)
  const ticket = ticketReply.json.ticket
  assert.ok(typeof ticket === 'string' && ticket.length > 0)
  const url = base.replace('http://', 'ws://') + '/api/ws'
  const ws = new WebSocket(url, ['hermes-gateway-v1', 'hermes-gateway-ticket.' + ticket])
  const frames = []
  const waiters = []
  ws.addEventListener('message', event => {
    const value = JSON.parse(event.data)
    frames.push(value)
    for (const waiter of [...waiters]) {
      if (waiter.test(value) !== true) continue
      waiters.splice(waiters.indexOf(waiter), 1)
      waiter.resolve(value)
    }
  })
  await new Promise((resolve, reject) => {
    ws.addEventListener('open', resolve, { once: true })
    ws.addEventListener('error', reject, { once: true })
  })
  /**
   * Wait for the first frame matching a predicate, including already-received ones.
   * @param {(frame: object) => boolean} predicate test.
   * @param {number} [timeoutMs] deadline.
   * @returns {Promise<object>} frame.
   */
  function waitFor(predicate, timeoutMs = 5000) {
    const seen = frames.find(frame => predicate(frame))
    if (seen !== undefined) return Promise.resolve(seen)
    return new Promise((resolve, reject) => {
      const waiter = { test: predicate, resolve: value => { clearTimeout(timer); resolve(value) } }
      const timer = setTimeout(() => {
        waiters.splice(waiters.indexOf(waiter), 1)
        reject(new Error('timed out waiting for a frame; saw: ' + JSON.stringify(frames)))
      }, timeoutMs)
      waiters.push(waiter)
    })
  }
  // The stock client advertises server-request support immediately after
  // gateway.ready; reverse requests are only delivered to a socket that did.
  if (advertise) {
    const identify = 'caps-' + Math.random().toString(36).slice(2, 8)
    ws.send(JSON.stringify({ jsonrpc: '2.0', id: identify, method: 'client.capabilities', params: { server_requests: true } }))
    await waitFor(frame => frame.id === identify)
  }
  /**
   * Send one JSON-RPC request.
   * @param {string} method method.
   * @param {object} params params.
   * @returns {Promise<object>} reply frame.
   */
  async function call(method, params = {}) {
    const id = 'test-' + Math.random().toString(36).slice(2, 8)
    ws.send(JSON.stringify({ jsonrpc: '2.0', id, method, params }))
    return waitFor(frame => frame.id === id)
  }
  return { ws, frames, waitFor, call }
}

test('status document, password login and session cookies', async () => {
  const harness = await boot()
  try {
    const status = await api(harness.base, '/api/status')
    assert.equal(status.status, 200)
    assert.equal(status.json.version, '0.22.5')
    assert.equal(status.json.auth_required, true)
    assert.deepEqual(status.json.auth_providers, ['basic'])
    assert.ok(String(status.json.install_id).length >= 8)
    assert.equal(status.json.session_authority, undefined)

    const unauthorized = await api(harness.base, '/api/auth/me')
    assert.equal(unauthorized.status, 401)

    const cookie = await signIn(harness.base, harness.password)
    const me = await api(harness.base, '/api/auth/me', { cookie })
    assert.equal(me.status, 200)
    assert.equal(me.json.provider, 'basic')
    assert.ok(me.json.expires_at > Math.floor(Date.now() / 1000))
  } finally {
    await harness.gateway.close()
    await harness.facade.close()
  }
})

test('websocket handshake, capabilities and session list', async () => {
  const harness = await boot()
  try {
    const cookie = await signIn(harness.base, harness.password)
    const socket = await openSocket(harness.base, cookie)
    try {
      const ready = await socket.waitFor(frame => frame.params?.type === 'gateway.ready')
      assert.ok(String(ready.params.payload.replay_epoch).length > 0)
      assert.notEqual(ready.params.payload.session_authority, true)

      const capabilities = await socket.call('client.capabilities', { server_requests: true })
      assert.equal(capabilities.result.ok, true)

      const list = await socket.call('session.list', { profile: 'default' })
      assert.equal(list.result.sessions[0].id, 'sess-mock')

      const insights = await socket.call('insights.get', {})
      assert.deepEqual(insights.result, { messages: 0 })
    } finally {
      socket.ws.close()
    }
  } finally {
    await harness.gateway.close()
    await harness.facade.close()
  }
})

test('a reopened transcript pages over display rows, not raw messages', async () => {
  const harness = await boot()
  try {
    const cookie = await signIn(harness.base, harness.password)
    for (let index = 1; index <= 8; index += 1) {
      harness.host.seed('sess-mock', [
        { type: 'assistant/message', seq: index * 2, time: Date.now(), data: { turn: 1, step: index, message: { role: 'assistant', content: [{ type: 'text', text: 'reply ' + index }] } } },
        { type: 'tool/call', seq: index * 2 + 1, time: Date.now(), data: { turn: 1, step: index, callId: 'call-page-' + index, name: 'bash', arguments: '{}' } },
      ])
    }
    const all = await api(harness.base, '/api/sessions/sess-mock/messages?order=latest&limit=500&offset=0', { cookie })
    assert.equal(all.status, 200)
    assert.equal(all.json.messages.length, 16)
    assert.equal(all.json.messages.filter(row => row.role === 'tool').length, 8)
    const first = await api(harness.base, '/api/sessions/sess-mock/messages?order=latest&limit=5&offset=0', { cookie })
    assert.equal(first.status, 200)
    assert.equal(first.json.messages.length, 5)
    const second = await api(harness.base, '/api/sessions/sess-mock/messages?order=latest&limit=5&offset=' + first.json.messages.length, { cookie })
    assert.equal(second.status, 200)
    assert.equal(second.json.messages.length, 5)
    // The app's next offset is the number of display rows it received; the
    // second page must be the five rows immediately before the first, with no
    // skipped real message and no duplicate ids.
    const allIDs = all.json.messages.map(row => row.id)
    assert.deepEqual(first.json.messages.map(row => row.id), allIDs.slice(-5))
    assert.deepEqual(second.json.messages.map(row => row.id), allIDs.slice(-10, -5))
    const union = [...first.json.messages, ...second.json.messages]
    assert.equal(new Set(union.map(row => row.id)).size, union.length)
  } finally {
    await harness.gateway.close()
    await harness.facade.close()
  }
})


// Redde opens a chat with session.resume {omit_messages:false} and renders the
// resume's own rows; Hermex sends omit_messages:true and reads REST instead.
test('session.resume carries the transcript only when omit_messages is false', async () => {
  const harness = await boot()
  try {
    const cookie = await signIn(harness.base, harness.password)
    harness.host.seed('sess-mock', [
      { type: 'assistant/message', seq: 2, time: Date.now(), data: { turn: 1, step: 1, message: { role: 'assistant', content: [{ type: 'text', text: 'hello redde' }] } } },
      { type: 'tool/call', seq: 3, time: Date.now(), data: { turn: 1, step: 1, callId: 'call-resume-1', name: 'bash', arguments: '{}' } },
    ])
    const rest = await api(harness.base, '/api/sessions/sess-mock/messages?order=latest&limit=500&offset=0', { cookie })
    const socket = await openSocket(harness.base, cookie)
    try {
      const omitted = await socket.call('session.resume', { session_id: 'sess-mock', omit_messages: true })
      assert.equal(omitted.result.messages_omitted, true)
      assert.deepEqual(omitted.result.messages, [])
      const bare = await socket.call('session.resume', { session_id: 'sess-mock' })
      assert.equal(bare.result.messages_omitted, true)
      assert.deepEqual(bare.result.messages, [])
      const full = await socket.call('session.resume', { session_id: 'sess-mock', omit_messages: false })
      assert.equal(full.result.messages_omitted, false)
      assert.deepEqual(full.result.messages, rest.json.messages)
      assert.ok(full.result.messages.some(row => row.role === 'tool' && row.tool_call_id === 'call-resume-1'))
      assert.equal(full.result.session_id, 'sess-mock')
    } finally {
      socket.ws.close()
    }
  } finally {
    await harness.gateway.close()
    await harness.facade.close()
  }
})

test('profiles/sessions lists the one profile for all and default, nothing for others', async () => {
  const harness = await boot()
  try {
    const cookie = await signIn(harness.base, harness.password)
    const plain = await api(harness.base, '/api/sessions?order=recent&limit=50', { cookie })
    const all = await api(harness.base, '/api/profiles/sessions?profile=all&order=recent&limit=50', { cookie })
    assert.equal(all.status, 200)
    assert.deepEqual(all.json.sessions.map(row => row.id), plain.json.sessions.map(row => row.id))
    assert.ok(all.json.sessions.every(row => row.profile === 'default'))
    const archived = await api(harness.base, '/api/profiles/sessions?profile=default&archived=only&order=recent&limit=100', { cookie })
    assert.equal(archived.status, 200)
    assert.ok(archived.json.sessions.every(row => row.archived === true))
    const other = await api(harness.base, '/api/profiles/sessions?profile=work&order=recent&limit=50', { cookie })
    assert.equal(other.status, 200)
    assert.deepEqual(other.json.sessions, [])
    const anonymous = await api(harness.base, '/api/profiles/sessions?profile=all')
    assert.equal(anonymous.status, 401)
  } finally {
    await harness.gateway.close()
    await harness.facade.close()
  }
})

// Redde's socket: /api/ws?ticket=… with no subprotocol, as stock hermes serve takes it.
test('the socket opens with a query-string ticket and no subprotocol', async () => {
  const harness = await boot()
  try {
    const cookie = await signIn(harness.base, harness.password)
    const mint = async () => (await api(harness.base, '/api/auth/ws-ticket', { method: 'POST', cookie, body: {} })).json.ticket
    const open = url => new Promise(resolve => {
      const ws = new WebSocket(url)
      ws.addEventListener('open', () => resolve({ ws, opened: true }))
      ws.addEventListener('error', () => resolve({ ws, opened: false }))
    })
    const base = harness.base.replace('http://', 'ws://') + '/api/ws'
    const ticket = await mint()
    const first = await open(base + '?ticket=' + ticket)
    assert.equal(first.opened, true)
    const ready = await new Promise(resolve => first.ws.addEventListener('message', event => resolve(JSON.parse(event.data)), { once: true }))
    assert.equal(ready.params.type, 'gateway.ready')
    first.ws.close()
    // Single use: the same ticket does not open a second socket.
    assert.equal((await open(base + '?ticket=' + ticket)).opened, false)
    assert.equal((await open(base + '?ticket=bogus')).opened, false)
    assert.equal((await open(base)).opened, false)
  } finally {
    await harness.gateway.close()
    await harness.facade.close()
  }
})

test('sessions REST: list, row, messages and rename', async () => {
  const harness = await boot()
  try {
    const cookie = await signIn(harness.base, harness.password)
    const listing = await api(harness.base, '/api/sessions?profile=default&order=recent&archived=exclude&limit=20&offset=0', { cookie })
    assert.equal(listing.status, 200)
    assert.equal(listing.json.sessions[0].id, 'sess-mock')
    assert.equal(listing.json.sessions[0].source, 'gui')

    // The facade folds tool results into the top-level `tool_calls` array and
    // emits no role:"tool" rows; the gateway re-materializes one row per call so
    // Hermex's canonical transcript projection can rebuild the tool cards.
    harness.host.seed('sess-mock', [{
      type: 'tool/call', seq: 1, time: Date.now(), data: { turn: 1, step: 1, callId: 'call-rest-1', name: 'bash', arguments: '{}' },
    }])
    const row = await api(harness.base, '/api/sessions/sess-mock', { cookie })
    assert.equal(row.status, 200)
    assert.equal(row.json.id, 'sess-mock')

    const messages = await api(harness.base, '/api/sessions/sess-mock/messages?profile=default&order=latest&limit=50&offset=0', { cookie })
    assert.equal(messages.status, 200)
    assert.equal(messages.json.session_id, 'sess-mock')
    assert.ok(Array.isArray(messages.json.messages))
    const toolRow = messages.json.messages.find(message => message.role === 'tool')
    assert.ok(toolRow, 'the transcript carries a tool row for the persisted call')
    assert.equal(toolRow.tool_call_id, 'call-rest-1')
    assert.equal(toolRow.tool_name, 'bash')

    // The phone reads the mutation snapshot before every write and answers it
    // with expected_revision; a route that 404s makes rename/pin/archive fail.
    const snapshot = await api(harness.base, '/api/sessions/sess-mock/mutation-snapshot', { cookie })
    assert.equal(snapshot.status, 200)
    assert.equal(snapshot.json.session_id, 'sess-mock')
    assert.equal(snapshot.json.exists, true)
    assert.ok(Number.isInteger(snapshot.json.runtime_revision) && snapshot.json.runtime_revision >= 0)

    const renamed = await api(harness.base, '/api/sessions/sess-mock', {
      cookie,
      method: 'PATCH',
      body: { profile: 'default', title: 'Renamed by test', request_id: 'r-1', expected_revision: snapshot.json.runtime_revision },
    })
    assert.equal(renamed.status, 200)
    assert.equal(renamed.json.title, 'Renamed by test')

    // A write that read an older revision is refused with the host's wording, so
    // the phone says the session changed instead of overwriting another device.
    const stale = await api(harness.base, '/api/sessions/sess-mock', {
      cookie,
      method: 'PATCH',
      body: { profile: 'default', title: 'Stale', request_id: 'r-2', expected_revision: snapshot.json.runtime_revision - 1 },
    })
    assert.equal(stale.status, 409)
    assert.equal(stale.json.detail, 'revision_conflict')

    // Half an identity is the host's separate refusal.
    const half = await api(harness.base, '/api/sessions/sess-mock', {
      cookie,
      method: 'PATCH',
      body: { profile: 'default', title: 'Half', request_id: 'r-3' },
    })
    assert.equal(half.status, 409)
    assert.equal(half.json.detail, 'mutation_identity_required')

    // A client from before the fence writes bare, as it always could.
    const bare = await api(harness.base, '/api/sessions/sess-mock', {
      cookie,
      method: 'PATCH',
      body: { profile: 'default', title: 'Bare write' },
    })
    assert.equal(bare.status, 200)
    assert.equal(bare.json.title, 'Bare write')

    const unknown = await api(harness.base, '/api/sessions/no-such-session/mutation-snapshot', { cookie })
    assert.equal(unknown.status, 200)
    assert.equal(unknown.json.exists, false)

    // DSH has no unread flag; a 200 would clear the phone's badge for nothing.
    const unread = await api(harness.base, '/api/sessions/sess-mock', {
      cookie,
      method: 'PATCH',
      body: { profile: 'default', unread: true },
    })
    assert.equal(unread.status, 400)
    assert.match(unread.json.detail, /unread/i)
  } finally {
    await harness.gateway.close()
    await harness.facade.close()
  }
})

test('image upload stages bytes and prompt.submit sends them as a native image', async () => {
  const harness = await boot()
  const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAFgwJ/lK9GkAAAAABJRU5ErkJggg=='
  try {
    const cookie = await signIn(harness.base, harness.password)
    const uploaded = await api(harness.base, '/api/chat/image-upload', {
      method: 'POST',
      cookie,
      body: { filename: 'pixel.png', data_url: 'data:image/png;base64,' + png },
    })
    assert.equal(uploaded.status, 200)
    assert.equal(uploaded.json.ok, true)
    assert.equal(uploaded.json.mime_type, 'image/png')
    assert.ok(uploaded.json.path.startsWith(harness.uploadsDir + '/'))
    assert.ok(existsSync(uploaded.json.path))

    const socket = await openSocket(harness.base, cookie)
    try {
      await socket.waitFor(frame => frame.params?.type === 'gateway.ready')
      await socket.call('session.create', { profile: 'default' })
      const text = 'what is this?\n\n[The user attached an image: pixel.png]\n[Examine it with the vision_analyze tool using image_url: ' + uploaded.json.path + ']'
      await socket.call('prompt.submit', { session_id: 'sess-mock', text })
      await socket.waitFor(frame => frame.params?.type === 'message.complete')
      const prompt = harness.host.lastPrompt()
      assert.equal(prompt.images.length, 1)
      assert.equal(prompt.images[0].mediaType, 'image/png')
      assert.equal(prompt.images[0].path, realpathSync(uploaded.json.path))
      // The app's own two-line reference stays in the history text; Hermex turns
      // it back into the attachment chip, so the bubble never shows raw markdown.
      assert.equal(prompt.text, text)

      const history = await api(harness.base, '/api/sessions/sess-mock/messages?profile=default&order=latest&limit=50&offset=0', { cookie })
      assert.equal(history.status, 200)
      const user = history.json.messages.find(message => message.role === 'user')
      assert.ok(user.content.includes('[The user attached an image: pixel.png]'))
      assert.ok(user.content.includes(uploaded.json.path))

      const preview = await api(harness.base, '/api/fs/download?path=' + encodeURIComponent(uploaded.json.path), { cookie })
      assert.equal(preview.status, 200)

      // A cookie client must not name a host path; only the loopback Hermes
      // listener's internal request may use the staged-path form.
      const facadeLogin = await api(harness.facadeBase, '/api/auth/login', { method: 'POST', body: { password: harness.password } })
      assert.equal(facadeLogin.status, 200)
      const facadeCookie = facadeLogin.headers.getSetCookie().map(cookie => cookie.split(';')[0]).join('; ')
      const refused = await api(harness.facadeBase, '/api/chat/start', {
        method: 'POST',
        cookie: facadeCookie,
        body: { message: 'look', images: [{ mediaType: 'image/png', path: uploaded.json.path }] },
      })
      assert.equal(refused.status, 400)
    } finally {
      socket.ws.close()
    }
  } finally {
    await harness.gateway.close()
    await harness.facade.close()
  }
})

test('image upload follows the declared MIME and carries multi-megabyte image bytes', async () => {
  const harness = await boot()
  const bytes = Buffer.alloc(3 * 1024 * 1024, 3)
  try {
    const cookie = await signIn(harness.base, harness.password)
    const uploaded = await api(harness.base, '/api/chat/image-upload', {
      method: 'POST',
      cookie,
      body: { filename: 'photo.png', data_url: 'data:image/jpeg;base64,' + bytes.toString('base64') },
    })
    assert.equal(uploaded.status, 200)
    assert.equal(uploaded.json.mime_type, 'image/jpeg')
    assert.ok(uploaded.json.path.endsWith('.jpg'))
    assert.equal(uploaded.json.bytes, bytes.length)

    const socket = await openSocket(harness.base, cookie)
    try {
      await socket.waitFor(frame => frame.params?.type === 'gateway.ready')
      await socket.call('session.create', { profile: 'default' })
      const text = 'big image\n\n[The user attached an image: photo.png]\n[Examine it with the vision_analyze tool using image_url: ' + uploaded.json.path + ']'
      await socket.call('prompt.submit', { session_id: 'sess-mock', text })
      await socket.waitFor(frame => frame.params?.type === 'message.complete')
      const prompt = harness.host.lastPrompt()
      assert.equal(prompt.images[0].path, realpathSync(uploaded.json.path))
      assert.equal(prompt.images[0].mediaType, 'image/jpeg')
    } finally {
      socket.ws.close()
    }
  } finally {
    await harness.gateway.close()
    await harness.facade.close()
  }
})

test('multiple image references resolve and a prompt without one is untouched', async () => {
  const harness = await boot()
  const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAFgwJ/lK9GkAAAAABJRU5ErkJggg=='
  try {
    const cookie = await signIn(harness.base, harness.password)
    const first = await api(harness.base, '/api/chat/image-upload', { method: 'POST', cookie, body: { filename: 'one.png', data_url: 'data:image/png;base64,' + png } })
    const second = await api(harness.base, '/api/chat/image-upload', { method: 'POST', cookie, body: { filename: 'two.png', data_url: 'data:image/png;base64,' + png } })
    const socket = await openSocket(harness.base, cookie)
    try {
      await socket.waitFor(frame => frame.params?.type === 'gateway.ready')
      await socket.call('session.create', { profile: 'default' })
      const plain = 'keep  $&  spaces\n\n\n  indented code'
      await socket.call('prompt.submit', { session_id: 'sess-mock', text: plain })
      await socket.waitFor(frame => frame.params?.type === 'message.complete')
      assert.equal(harness.host.lastPrompt().text, plain)
      assert.equal(harness.host.lastPrompt().images.length, 0)

      const text = 'two images\n\n[The user attached an image: one.png]\n[Examine it with the vision_analyze tool using image_url: ' + first.json.path + ']\n\n[The user attached an image: two.png]\n[Examine it with the vision_analyze tool using image_url: ' + second.json.path + ']'
      await socket.call('prompt.submit', { session_id: 'sess-mock', text })
      await socket.waitFor(frame => frame.params?.type === 'message.complete')
      const prompt = harness.host.lastPrompt()
      assert.equal(prompt.text, text)
      assert.deepEqual(prompt.images.map(image => image.path), [realpathSync(first.json.path), realpathSync(second.json.path)])
    } finally {
      socket.ws.close()
    }
  } finally {
    await harness.gateway.close()
    await harness.facade.close()
  }
})

test('a staged image outside the uploads root (symlink) is not sent to the model', async () => {
  const harness = await boot()
  try {
    const cookie = await signIn(harness.base, harness.password)
    mkdirSync(harness.uploadsDir, { recursive: true })
    const secret = join(harness.dir, 'secret.txt')
    writeFileSync(secret, 'secret')
    const link = join(harness.uploadsDir, 'link.png')
    symlinkSync(secret, link)
    const socket = await openSocket(harness.base, cookie)
    try {
      await socket.waitFor(frame => frame.params?.type === 'gateway.ready')
      await socket.call('session.create', { profile: 'default' })
      const text = 'look\n\n[The user attached an image: link.png]\n[Examine it with the vision_analyze tool using image_url: ' + link + ']'
      await socket.call('prompt.submit', { session_id: 'sess-mock', text })
      await socket.waitFor(frame => frame.params?.type === 'message.complete')
      assert.equal(harness.host.lastPrompt().images.length, 0)
      assert.equal(harness.host.lastPrompt().text, text)
    } finally {
      socket.ws.close()
    }
  } finally {
    await harness.gateway.close()
    await harness.facade.close()
  }
})

test('file.attach carries a document larger than the old 8 MiB frame cap', async () => {
  const harness = await boot()
  const bytes = Buffer.alloc(6 * 1024 * 1024, 5)
  try {
    const cookie = await signIn(harness.base, harness.password)
    const socket = await openSocket(harness.base, cookie)
    try {
      await socket.waitFor(frame => frame.params?.type === 'gateway.ready')
      const reply = await socket.call('file.attach', {
        session_id: 'sess-mock',
        name: 'big.bin',
        data_url: 'data:application/octet-stream;base64,' + bytes.toString('base64'),
      })
      assert.equal(reply.result.attached, true)
      assert.equal(statSync(reply.result.path).size, bytes.length)
    } finally {
      socket.ws.close()
    }
  } finally {
    await harness.gateway.close()
    await harness.facade.close()
  }
})

test('image.attach_bytes queues an image for the chat\'s next prompt only', async () => {
  const harness = await boot()
  const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAFgwJ/lK9GkAAAAABJRU5ErkJggg=='
  try {
    const cookie = await signIn(harness.base, harness.password)
    const socket = await openSocket(harness.base, cookie)
    const send = async text => {
      const reply = await socket.call('prompt.submit', { session_id: sessionId, text })
      assert.equal(reply.result?.status, 'streaming', JSON.stringify(reply.error))
      await socket.waitFor(frame => frame.params?.type === 'message.complete')
      return harness.host.lastPrompt()
    }
    let sessionId
    try {
      await socket.waitFor(frame => frame.params?.type === 'gateway.ready')
      // A new chat is a draft: the attach comes before its DSH session exists.
      sessionId = (await socket.call('session.create', { profile: 'default' })).result.session_id
      // The bytes decide the type; this name lies.
      const first = await socket.call('image.attach_bytes', { session_id: sessionId, content_base64: png, filename: 'my photo.jpg' })
      assert.equal(first.result.attached, true)
      assert.equal(first.result.count, 1)
      assert.ok(first.result.path.startsWith(harness.uploadsDir + '/'))
      assert.ok(first.result.path.endsWith('-my_photo.png'))
      const second = await socket.call('image.attach_bytes', { session_id: sessionId, data: 'data:image/png;base64,' + png })
      assert.equal(second.result.count, 2)
      const other = await socket.call('image.attach_bytes', { session_id: 'another-chat', content_base64: png })
      assert.equal(other.result.count, 1)

      const detached = await socket.call('image.detach', { session_id: sessionId, path: second.result.path })
      assert.deepEqual(detached.result, { detached: true, count: 1 })

      const prompt = await send('what is this?')
      assert.equal(prompt.text, 'what is this?')
      assert.deepEqual(prompt.images.map(image => [image.path, image.mediaType]), [[realpathSync(first.result.path), 'image/png']])
    } finally {
      socket.ws.close()
    }
  } finally {
    await harness.gateway.close()
    await harness.facade.close()
  }
})

test('an attached image sends once, and alone it still has text for history', async () => {
  const harness = await boot()
  const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAFgwJ/lK9GkAAAAABJRU5ErkJggg=='
  try {
    const cookie = await signIn(harness.base, harness.password)
    const socket = await openSocket(harness.base, cookie)
    try {
      await socket.waitFor(frame => frame.params?.type === 'gateway.ready')
      const attached = await socket.call('image.attach_bytes', { session_id: 'sess-mock', content_base64: png })
      await socket.call('prompt.submit', { session_id: 'sess-mock', text: '' })
      await socket.waitFor(frame => frame.params?.type === 'message.complete')
      assert.equal(harness.host.lastPrompt().images.length, 1)
      assert.equal(harness.host.lastPrompt().text, attached.result.text)
      const empty = await socket.call('prompt.submit', { session_id: 'sess-mock', text: '' })
      assert.equal(empty.error.code, -32602)
    } finally {
      socket.ws.close()
    }
  } finally {
    await harness.gateway.close()
    await harness.facade.close()
  }
})

test('image.attach_bytes refuses what is not an image DSH takes', async () => {
  const harness = await boot()
  try {
    const cookie = await signIn(harness.base, harness.password)
    const socket = await openSocket(harness.base, cookie)
    try {
      await socket.waitFor(frame => frame.params?.type === 'gateway.ready')
      const code = async params => (await socket.call('image.attach_bytes', { session_id: 'sess-mock', ...params })).error?.code
      assert.equal(await code({}), 4015)
      assert.equal(await code({ content_base64: 'not base64!' }), 4017)
      assert.equal(await code({ content_base64: Buffer.from('plain text').toString('base64'), filename: 'x.png' }), 4016)
    } finally {
      socket.ws.close()
    }
  } finally {
    await harness.gateway.close()
    await harness.facade.close()
  }
})

test('a refused prompt keeps its attached image for the next try', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hermes-attach-'))
  const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAFgwJ/lK9GkAAAAABJRU5ErkJggg=='
  const sent = []
  const methods = createMethods({
    uploadsDir: dir,
    sessions: { resolve: id => id, promote: async id => id, draft: () => undefined, isDraft: () => false, ownerOf: () => undefined },
    runner: {
      async start(input) {
        sent.push(input)
        if (sent.length === 1) throw new Error('DSH refused')
        return { status: 'streaming' }
      },
    },
  })
  await methods.dispatch('image.attach_bytes', { session_id: 's', content_base64: png })
  await assert.rejects(methods.dispatch('prompt.submit', { session_id: 's', text: 'look' }), /DSH refused/)
  await methods.dispatch('prompt.submit', { session_id: 's', text: 'look' })
  assert.deepEqual(sent.map(input => input.images.length), [1, 1])
})

test('file.attach stages a document and returns its @file reference', async () => {
  const harness = await boot()
  try {
    const cookie = await signIn(harness.base, harness.password)
    const socket = await openSocket(harness.base, cookie)
    try {
      await socket.waitFor(frame => frame.params?.type === 'gateway.ready')
      const reply = await socket.call('file.attach', {
        session_id: 'sess-mock',
        name: 'notes.txt',
        data_url: 'data:text/plain;base64,' + Buffer.from('hello file').toString('base64'),
      })
      assert.equal(reply.result.attached, true)
      assert.ok(reply.result.path.startsWith(harness.uploadsDir + '/'))
      assert.equal(reply.result.ref_text, '@file:' + reply.result.path)
      assert.equal(readFileSync(reply.result.path, 'utf8'), 'hello file')
    } finally {
      socket.ws.close()
    }
  } finally {
    await harness.gateway.close()
    await harness.facade.close()
  }
})

test('prompt.submit streams a completed turn', async () => {
  const harness = await boot()
  try {
    const cookie = await signIn(harness.base, harness.password)
    const socket = await openSocket(harness.base, cookie)
    try {
      await socket.waitFor(frame => frame.params?.type === 'gateway.ready')
      await socket.call('session.create', { profile: 'default' })
      const submitted = await socket.call('prompt.submit', { session_id: 'sess-mock', text: 'hello there' })
      // The client maps "streaming"/"queued" to a started/queued turn; anything
      // else rolls the optimistic message back into the composer.
      assert.equal(submitted.result.status, 'streaming')

      await socket.waitFor(frame => frame.params?.type === 'message.start')
      const delta = await socket.waitFor(frame => frame.params?.type === 'message.delta')
      assert.ok(delta.params.payload.text.length > 0)
      const complete = await socket.waitFor(frame => frame.params?.type === 'message.complete')
      assert.equal(complete.params.payload.status, 'complete')
      assert.ok(complete.params.payload.text.startsWith('Echo: hello there'))
      const info = await socket.waitFor(frame => frame.params?.type === 'session.info' && frame.params.payload.running === false)
      assert.equal(info.params.payload.running, false)

      // The transcript the client reads after reattaching carries the turn.
      const messages = await api(harness.base, '/api/sessions/sess-mock/messages?profile=default&order=latest&limit=50&offset=0', { cookie })
      // The mock stream never persists assistant rows; the user row proves the
      // transcript mapping works end to end.
      assert.deepEqual(messages.json.messages.map(message => message.role), ['user'])
      assert.equal(messages.json.messages[0].content, 'hello there')
    } finally {
      socket.ws.close()
    }
  } finally {
    await harness.gateway.close()
    await harness.facade.close()
  }
})

test('an approval arrives as a reverse request and is answered', async () => {
  const harness = await boot()
  harness.host.setTurnDelay(600)
  try {
    const cookie = await signIn(harness.base, harness.password)
    const socket = await openSocket(harness.base, cookie)
    try {
      await socket.waitFor(frame => frame.params?.type === 'gateway.ready')
      await socket.call('prompt.submit', { session_id: 'sess-mock', text: 'run the tests' })
      await socket.waitFor(frame => frame.params?.type === 'message.start')

      const pending = harness.host.simulateApproval('sess-mock', { command: 'bash', description: 'Run npm test' })
      const request = await socket.waitFor(frame => frame.method === 'approval')
      assert.equal(request.params.session_id, 'sess-mock')
      assert.equal(request.params.request_id, pending.approval_id)
      assert.deepEqual(request.params.choices, ['once', 'session', 'always', 'deny'])
      assert.equal(request.params.command, 'bash')

      const answered = await socket.call('approval.respond', {
        session_id: 'sess-mock',
        request_id: pending.approval_id,
        choice: 'once',
      })
      assert.equal(answered.result.resolved, 1)
      await socket.waitFor(frame => frame.params?.type === 'message.complete')
      assert.equal(harness.host.lastApprovalOutcome, 'allowed-once')
    } finally {
      socket.ws.close()
    }
  } finally {
    await harness.gateway.close()
    await harness.facade.close()
  }
})

test('an open approval survives a reconnect and is listed in open_requests', async () => {
  const harness = await boot()
  harness.host.setTurnDelay(2500)
  try {
    const cookie = await signIn(harness.base, harness.password)
    const first = await openSocket(harness.base, cookie)
    let pending
    try {
      await first.waitFor(frame => frame.params?.type === 'gateway.ready')
      await first.call('prompt.submit', { session_id: 'sess-mock', text: 'hold the turn' })
      await first.waitFor(frame => frame.params?.type === 'message.start')
      pending = harness.host.simulateApproval('sess-mock', { command: 'bash', description: 'waiting' })
      await first.waitFor(frame => frame.method === 'approval')
    } finally {
      first.ws.close()
    }
    await new Promise(resolve => setTimeout(resolve, 80))

    const second = await openSocket(harness.base, cookie)
    try {
      await second.waitFor(frame => frame.params?.type === 'gateway.ready')
      const resumed = await second.call('session.resume', {
        session_id: 'sess-mock', profile: 'default', omit_messages: true,
      })
      const open = resumed.result.open_requests
      assert.equal(open.length, 1)
      assert.equal(open[0].method, 'approval')
      assert.equal(open[0].params.request_id, pending.approval_id)

      const replay = await second.call('session.events.since', { session_id: 'sess-mock', last_seen: 0 })
      assert.deepEqual(replay.result.open_requests.map(row => row.id), open.map(row => row.id))

      const answered = await second.call('approval.respond', {
        session_id: 'sess-mock', request_id: pending.approval_id, choice: 'once',
      })
      assert.equal(answered.result.resolved, 1)
      // The answer settles our pending request; the runner then posts it to the
      // facade, so give that round trip a moment.
      const deadline = Date.now() + 3000
      while (harness.host.lastApprovalOutcome !== 'allowed-once' && Date.now() < deadline) {
        await new Promise(resolve => setTimeout(resolve, 20))
      }
      assert.equal(harness.host.lastApprovalOutcome, 'allowed-once')
    } finally {
      second.ws.close()
    }
  } finally {
    await harness.gateway.close()
    await harness.facade.close()
  }
})

test('a request raised with no socket is registered and replayed on attach', async () => {
  const harness = await boot()
  harness.host.setTurnDelay(2500)
  try {
    const cookie = await signIn(harness.base, harness.password)
    const socket = await openSocket(harness.base, cookie)
    try {
      await socket.waitFor(frame => frame.params?.type === 'gateway.ready')
      await socket.call('prompt.submit', { session_id: 'sess-mock', text: 'away' })
      await socket.waitFor(frame => frame.params?.type === 'message.start')
    } finally {
      socket.ws.close()
    }
    // No socket is connected here; the host asks anyway.
    harness.host.simulateApproval('sess-mock', { command: 'bash', description: 'no phone' })
    await new Promise(resolve => setTimeout(resolve, 80))

    const again = await openSocket(harness.base, cookie)
    try {
      const resumed = await again.call('session.resume', { session_id: 'sess-mock', profile: 'default', omit_messages: true })
      assert.equal(resumed.result.open_requests.length, 1)
      assert.equal(resumed.result.open_requests[0].method, 'approval')
    } finally {
      again.ws.close()
    }
  } finally {
    await harness.gateway.close()
    await harness.facade.close()
  }
})

test('interrupt withdraws an open request with the host frame shape', async () => {
  const harness = await boot()
  harness.host.setTurnDelay(4000)
  try {
    const cookie = await signIn(harness.base, harness.password)
    const socket = await openSocket(harness.base, cookie)
    try {
      await socket.waitFor(frame => frame.params?.type === 'gateway.ready')
      await socket.call('prompt.submit', { session_id: 'sess-mock', text: 'stop me' })
      await socket.waitFor(frame => frame.params?.type === 'message.start')
      const pending = harness.host.simulateApproval('sess-mock', { command: 'bash', description: 'stop me' })
      const card = await socket.waitFor(frame => frame.method === 'approval')

      const interrupted = await socket.call('session.interrupt', { session_id: 'sess-mock' })
      assert.equal(interrupted.result.interrupted, true)
      assert.equal(interrupted.result.status, 'interrupted', 'the contract vocabulary, not "ok"')

      const cancel = await socket.waitFor(frame => frame.params?.type === 'request.cancel')
      assert.equal(cancel.params.payload.id, card.id)
      assert.equal(cancel.params.payload.method, 'approval')
      assert.equal(cancel.params.payload.reason, 'interrupted')

      const settled = await socket.waitFor(frame =>
        frame.params?.type === 'session.info' && frame.params.payload.running === false)
      assert.equal(settled.params.payload.running, false)

      const late = await socket.call('approval.respond', {
        session_id: 'sess-mock', request_id: pending.approval_id, choice: 'once',
      })
      assert.equal(late.result.resolved, 0)
    } finally {
      socket.ws.close()
    }
  } finally {
    await harness.gateway.close()
    await harness.facade.close()
  }
})


test('a failed bind releases the listeners already bound', async () => {
  const { createServer } = await import('node:http')
  const probe = createServer()
  const freePort = await new Promise((resolve, reject) => {
    probe.once('error', reject)
    probe.listen(0, '127.0.0.1', () => resolve(probe.address().port))
  })
  await new Promise(resolve => probe.close(resolve))

  const dir = mkdtempSync(join(tmpdir(), 'hermes-gateway-bind-'))
  const config = {
    enabled: true,
    port: 0,
    bindHost: '127.0.0.1',
    dir,
    tokenTtlSeconds: 3600,
    logRequests: false,
    gatewayEnabled: true,
    gatewayPort: freePort,
    gatewayBindHost: '127.0.0.1',
    // TEST-NET-1 is not an address of this machine, so the second bind fails.
    gatewayLanHost: '192.0.2.1',
    internalToken: 'test-internal-token-0123456789abcdef',
    historyWindow: 800,
    historyPage: 200,
  }
  const gateway = createGatewayServer({
    config,
    facadeUrl: 'http://127.0.0.1:1',
    facadeAuth: {
      verifyCookie: () => false,
      verifyPassword: () => false,
      issueCookie: () => 'test-cookie',
    },
    logger: { info: () => {}, warn: () => {} },
  })
  await assert.rejects(gateway.listen(), /EADDRNOTAVAIL|EADDRINUSE|ENOTFOUND|EINVAL/)
  // The loopback listener from the successful first bind must be gone.
  const rebind = createServer()
  await new Promise((resolve, reject) => {
    rebind.once('error', reject)
    rebind.listen(freePort, '127.0.0.1', resolve)
  })
  await new Promise(resolve => rebind.close(resolve))
  await gateway.close()
})


test('projects.tree lists the DSH workspaces with their sessions', async () => {
  const harness = await boot()
  try {
    const cookie = await signIn(harness.base, harness.password)
    const socket = await openSocket(harness.base, cookie)
    try {
      await socket.waitFor(frame => frame.params?.type === 'gateway.ready')
      const tree = await socket.call('projects.tree', { profile: 'default' })
      assert.equal(tree.result.projects.length, 1)
      assert.equal(tree.result.projects[0].id, 'ws-mock')
      assert.equal(tree.result.projects[0].label, 'mock workspace')
      assert.deepEqual(tree.result.projects[0].sessionIds, ['sess-mock'])
      assert.equal(tree.result.projects[0].isAuto, false)
    } finally {
      socket.ws.close()
    }
  } finally {
    await harness.gateway.close()
    await harness.facade.close()
  }
})

// Redde opens a project with projects.project_sessions and reads its lanes
// from repos[].groups[].sessions; Hermex never calls it.
test('projects.project_sessions returns the project with its sessions in one lane', async () => {
  const harness = await boot()
  try {
    const cookie = await signIn(harness.base, harness.password)
    const socket = await openSocket(harness.base, cookie)
    try {
      const tree = await socket.call('projects.tree', {})
      const first = tree.result.projects[0]
      const reply = await socket.call('projects.project_sessions', { project_id: first.id })
      const project = reply.result.project
      assert.equal(project.id, first.id)
      assert.equal(project.label, first.label)
      assert.equal(project.isAuto, false)
      const lane = project.repos[0].groups[0]
      assert.equal(lane.id, 'main')
      assert.deepEqual(lane.sessions.map(row => row.id), first.sessionIds)
      assert.ok(lane.sessions.every(row => row.profile === 'default' && typeof row.id === 'string'))
      const missing = await socket.call('projects.project_sessions', { project_id: 'no-such-project' })
      assert.equal(missing.error.code, -32602)
      const bare = await socket.call('projects.project_sessions', {})
      assert.equal(bare.error.code, -32602)
    } finally {
      socket.ws.close()
    }
  } finally {
    await harness.gateway.close()
    await harness.facade.close()
  }
})

// Redde-only methods: Make Default, slash commands, the slash completion and
// a clarify answered by method call.
test('bots: create, list, open the Bot Chat, edit, avatar, soul and delete, as Redde and Hermex do', async () => {
  const harness = await boot()
  try {
    const cookie = await signIn(harness.base, harness.password)
    const socket = await openSocket(harness.base, cookie)
    try {
      // Hermex's creator sends clone_from/share_auth/no_skills; Redde no_alias.
      const made = await socket.call('profiles.create', {
        name: 'pelly', description: 'Knows a codeword.', soul: 'You are Pelly.', model: 'deepseek-v4-pro',
        provider: 'deepseek-official', clone_from: 'default', share_auth: true, no_alias: true,
      })
      assert.equal(made.result.ok, true)
      assert.equal(made.result.model_set, true)
      assert.equal((await socket.call('profiles.create', { name: 'pelly' })).error.code, 4062)
      assert.equal((await socket.call('profiles.create', { name: 'hermes' })).error.code, 4062)
      const noModel = await socket.call('profiles.create', { name: 'quill', model: 'no-such-model' })
      assert.equal(noModel.result.model_set, false)
      assert.equal(noModel.result.mirrored.model_inherited, false)
      assert.equal(made.result.mirrored.model_inherited, false)
      const inherits = await socket.call('profiles.create', { name: 'plain' })
      assert.equal(inherits.result.mirrored.model_inherited, true)
      await api(harness.base, '/api/profiles/plain', { method: 'DELETE', cookie })

      // Every row is a bot to the apps; the main profile stays first and active.
      const listed = await socket.call('profiles.list', { include_sessions: true })
      assert.deepEqual(listed.result.profiles.map(row => row.name), ['default', 'pelly', 'quill'])
      assert.equal(listed.result.current, 'default')
      const pellyRow = listed.result.profiles[1]
      assert.equal(pellyRow.is_default, false)
      assert.equal(pellyRow.model, 'deepseek-v4-pro')
      assert.equal(pellyRow.has_avatar, false)
      // No Bot Chat yet: null, as Hermes sends a ProfileRow without one.
      assert.equal(pellyRow.canonical_session, null)
      assert.equal(pellyRow.path.endsWith('/pelly'), true)

      // The look, revision-checked: a stale write is a conflict, not an overwrite.
      const look = await socket.call('profiles.configure', {
        name: 'pelly', ui_meta: { 'hermes-bots': { title: 'Pelly' } }, ui_meta_expected_revisions: { 'hermes-bots': 0 },
      })
      assert.equal(look.result.applied.ui_meta, true)
      assert.equal(look.result.applied.ui_meta_revisions['hermes-bots'], 1)
      const stale = await socket.call('profiles.configure', {
        name: 'pelly', ui_meta: { 'hermes-bots': { title: 'Old' } }, ui_meta_expected_revisions: { 'hermes-bots': 0 },
      })
      assert.equal(stale.result.applied.ui_meta, false)
      assert.deepEqual(stale.result.applied.ui_meta_conflicts, { 'hermes-bots': 1 })
      const edit = await socket.call('profiles.configure', {
        name: 'pelly', soul: 'You are Pelly. Codeword PELICAN.', description: 'Bird.', enabled_toolsets: ['web'],
      })
      assert.deepEqual(edit.result.applied, { soul: true, description: true, toolsets: false })
      const described = await socket.call('profiles.describe', { name: 'pelly' })
      assert.equal(described.result.name, 'pelly')
      assert.equal(described.result.soul, 'You are Pelly. Codeword PELICAN.')
      assert.deepEqual(described.result.model, { default: 'deepseek-v4-pro', provider: 'deepseek-official' })
      assert.equal(described.result.display_name, 'Pelly')
      assert.equal((await socket.call('profiles.describe', { name: 'nobody' })).error.code, 4001)
      // Redde's messaging switch writes the main profile's ui_meta.
      const main = await socket.call('profiles.configure', { name: 'default', ui_meta: { 'hermes-bots': {} }, ui_meta_expected_revisions: { 'hermes-bots': 0 } })
      assert.equal(main.result.applied.ui_meta, true)

      // Opening the bot: a hidden "Bot Chat" on its profile, found again by lookup.
      const chat = await socket.call('session.create', { profile: 'pelly', title: 'Bot Chat', hidden: true, follow_profile_config: true, source: 'gui' })
      const chatId = chat.result.session_id
      // The app names no folder: the chat starts in the bot's own folder, not
      // DSH's last workspace (a repository the bot has no business in).
      assert.equal(chat.result.info.cwd, join(harness.dir + '-bots', 'pelly'))
      assert.equal(statSync(chat.result.info.cwd).isDirectory(), true)
      const named = await socket.call('session.create', { profile: 'pelly', cwd: harness.dir, source: 'gui' })
      assert.equal(named.result.info.cwd, harness.dir)
      await socket.call('session.archive', { session_id: named.result.session_id, profile: 'pelly', archived: true })
      const lookup = await socket.call('session.list', { profile: 'pelly', title: 'Bot Chat', include_hidden: true, limit: 200 })
      assert.equal(lookup.result.sessions.length, 1)
      assert.equal(lookup.result.sessions[0].id, chatId)
      assert.equal(lookup.result.sessions[0].resolved_id, chatId)
      assert.equal(lookup.result.sessions[0].profile, 'pelly')
      assert.equal((await socket.call('session.list', { profile: 'pelly', title: 'Bot Chat' })).result.sessions.length, 0)
      assert.equal((await socket.call('session.list', { profile: 'default', title: 'Bot Chat', include_hidden: true })).result.sessions.length, 0)
      assert.equal((await socket.call('session.list', {})).result.sessions.some(row => row.id === chatId), false)
      assert.equal((await socket.call('session.list', { profile: 'nobody' })).error.code, 4001)
      assert.equal((await socket.call('profiles.list', {})).result.profiles[1].canonical_session.resolved_id, chatId)
      // It starts on the bot's model, and the soul section answers for it only.
      const resumed = await socket.call('session.resume', { session_id: chatId, profile: 'pelly', omit_messages: true })
      assert.equal(resumed.result.session_key, chatId)
      assert.equal(harness.host.soulFor(chatId), 'You are Pelly. Codeword PELICAN.')
      const plain = await socket.call('session.create', {})
      assert.equal(harness.host.soulFor(plain.result.session_id), '')
      // Redde's Start Fresh: an unwritten chat is simply dropped.
      const aside = await socket.call('session.archive', { session_id: chatId, profile: 'pelly', archived: true })
      assert.equal(aside.result.archived, true)
      assert.equal((await socket.call('session.list', { profile: 'pelly', title: 'Bot Chat', include_hidden: true })).result.sessions.length, 0)

      // Avatar: a data URL in, the same out; ok + asset back as Hermex checks.
      const set = await socket.call('profiles.set_asset', { name: 'pelly', asset: 'avatar', data: 'data:image/jpeg;base64,/9j/AA==' })
      assert.deepEqual(set.result, { ok: true, asset: 'avatar', name: 'pelly' })
      const got = await socket.call('profiles.get_asset', { name: 'pelly', asset: 'avatar' })
      assert.equal(got.result.found, true)
      assert.equal(got.result.data, 'data:image/jpeg;base64,/9j/AA==')
      assert.equal((await socket.call('profiles.list', {})).result.profiles[1].has_avatar, true)
      await socket.call('profiles.set_asset', { name: 'pelly', asset: 'avatar', clear: true })
      assert.equal((await socket.call('profiles.get_asset', { name: 'pelly', asset: 'avatar' })).result.found, false)

      // REST: the soul file, the profile list, and delete (never the main one).
      assert.equal((await api(harness.base, '/api/profiles/pelly/soul', { cookie })).json.content, 'You are Pelly. Codeword PELICAN.')
      assert.equal((await api(harness.base, '/api/profiles/pelly/soul', { method: 'PUT', cookie, body: { content: 'New soul.' } })).status, 200)
      assert.equal(harness.host.soulFor(chatId), '')
      // Rows as Hermes sends them (`_profile_to_dict`), not bare names.
      const httpProfiles = (await api(harness.base, '/api/profiles', { cookie })).json.profiles
      assert.deepEqual(httpProfiles.map(row => row.name), ['default', 'pelly', 'quill'])
      assert.deepEqual(httpProfiles.map(row => row.is_default), [true, false, false])
      assert.equal(httpProfiles[1].path.endsWith('/pelly'), true)
      assert.equal((await api(harness.base, '/api/profiles/default', { method: 'DELETE', cookie })).status, 400)
      assert.equal((await api(harness.base, '/api/profiles/pelly', { method: 'DELETE', cookie })).json.ok, true)
      assert.equal((await api(harness.base, '/api/profiles/pelly', { method: 'DELETE', cookie })).status, 404)
      assert.deepEqual((await socket.call('profiles.list', {})).result.profiles.map(row => row.name), ['default', 'quill'])
    } finally {
      socket.ws.close()
    }
  } finally {
    await harness.gateway.close()
    await harness.facade.close()
  }
})

test('Hermes logout ends the session on the server', async () => {
  const harness = await boot()
  try {
    const cookie = await signIn(harness.base, harness.password)
    assert.equal((await api(harness.base, '/api/auth/ws-ticket', { method: 'POST', cookie, body: {} })).status, 200)
    const out = await fetch(harness.base + '/auth/logout', { method: 'POST', headers: { cookie }, redirect: 'manual' })
    assert.equal(out.status, 302)
    assert.equal((await api(harness.base, '/api/auth/ws-ticket', { method: 'POST', cookie, body: {} })).status, 401)
  } finally {
    await harness.gateway.close()
    await harness.facade.close()
  }
})

test('message_agent: a chat messages a bot, the bot answers back, and nothing else gets through', async () => {
  const harness = await boot()
  try {
    const cookie = await signIn(harness.base, harness.password)
    const socket = await openSocket(harness.base, cookie)
    try {
      await socket.waitFor(frame => frame.params?.type === 'gateway.ready')
      assert.equal(typeof harness.host.messageAgent, 'function')
      assert.equal((await socket.call('profiles.create', { name: 'checker', soul: 'You check things.' })).result.ok, true)
      const send = input => harness.host.messageAgent(input)

      // The main chat the user typed "@checker" in.
      const main = (await socket.call('session.create', {})).result.session_id
      await socket.call('prompt.submit', { session_id: main, text: 'ask @checker' })
      await socket.waitFor(frame => frame.params?.type === 'message.complete' && frame.params?.session_id === main)
      const mainBackend = harness.host.lastPrompt().sessionId

      // Refusals: no chat, unknown agent, empty text, itself.
      assert.equal((await send({ to: 'checker', text: 'hi' })).delivered, false)
      const unknown = await send({ fromSessionId: mainBackend, to: 'nobody', text: 'hi' })
      assert.equal(unknown.delivered, false)
      assert.match(unknown.reason, /@hermes, @checker/)
      assert.equal((await send({ fromSessionId: mainBackend, to: 'checker', text: '  ' })).delivered, false)
      assert.equal((await send({ fromSessionId: mainBackend, to: 'hermes', text: 'me?' })).delivered, false)

      // Delivered: a chat on checker, titled after the sender, gets the message
      // with the exact call that answers it, and checker's soul.
      const sent = await send({ fromSessionId: mainBackend, to: '@checker', text: 'What does Gmail DLP hide?' })
      assert.equal(sent.delivered, true)
      assert.equal(sent.to, 'checker')
      const thread = sent.session_id
      assert.notEqual(thread, main)
      await waitUntil(() => harness.host.lastPrompt().text.endsWith('DLP hide?'), 'the message reaches checker')
      const delivered = harness.host.lastPrompt()
      assert.match(delivered.text, /^\[Message from @hermes via message_agent\. To answer, call message_agent with to: "hermes" and session_id: "dsh-draft-/)
      assert.match(delivered.text, /What does Gmail DLP hide\?$/)
      assert.equal(harness.host.soulFor(delivered.sessionId), 'You check things.')
      const listed = await socket.call('session.list', { profile: 'checker' })
      assert.equal(listed.result.sessions.find(row => row.id === delivered.sessionId)?.title, 'Messages from @hermes')

      // The same pair reuses its chat.
      const again = await send({ fromSessionId: mainBackend, to: 'checker', text: 'And one more thing.' })
      assert.equal(again.session_id, thread)
      await waitUntil(() => harness.host.prompts().some(prompt => prompt.text.endsWith('one more thing.')), 'the second message reaches checker')

      // checker answers into the chat that wrote to it, by the id it was given.
      const answer = await send({ fromSessionId: delivered.sessionId, to: 'hermes', text: 'It hides sensitive mail.', sessionId: main })
      assert.equal(answer.delivered, true)
      assert.equal(answer.session_id, main)
      await waitUntil(() => harness.host.lastPrompt().text.endsWith('sensitive mail.'), 'the answer reaches the main chat')
      assert.equal(harness.host.lastPrompt().sessionId, mainBackend)
      assert.match(harness.host.lastPrompt().text, /^\[Message from @checker via message_agent\. To answer, call message_agent with to: "checker" and session_id: "/)

      // No chat may be prompted by id unless it wrote to the sender.
      const other = (await socket.call('session.create', {})).result.session_id
      const stray = await send({ fromSessionId: delivered.sessionId, to: 'hermes', text: 'hi', sessionId: other })
      assert.equal(stray.delivered, false)
      assert.match(stray.reason, /is not a chat of @hermes that wrote to this one/)

      // A chat may send six messages per window, so two bots cannot loop forever.
      let last
      for (let count = 0; count < 5; count += 1) last = await send({ fromSessionId: mainBackend, to: 'checker', text: 'ping ' + count })
      assert.equal(last.delivered, false)
      assert.match(last.reason, /sent 6 messages in the last 10 minutes/)
    } finally {
      socket.ws.close()
    }
  } finally {
    await harness.gateway.close()
    await harness.facade.close()
  }
})

test('profiles.configure, slash.exec, complete.slash and clarify.respond answer as Redde and Hermex expect', async () => {
  const harness = await boot()
  try {
    const cookie = await signIn(harness.base, harness.password)
    const socket = await openSocket(harness.base, cookie)
    try {
      const made = await socket.call('profiles.configure', { name: 'default', model: 'deepseek-v4-pro', provider: 'deepseek-official' })
      assert.equal(made.result.applied.model, true)
      assert.deepEqual(harness.host.defaultModelWrites, [{ provider: 'deepseek-official', model: 'deepseek-v4-pro' }])
      const unknown = await socket.call('profiles.configure', { name: 'default', model: 'no-such-model', provider: 'deepseek-official' })
      assert.equal(unknown.error.code, -32000)
      const other = await socket.call('profiles.configure', { name: 'work', model: 'deepseek-v4-pro' })
      assert.equal(other.error.code, 4001)
      const soul = await socket.call('profiles.configure', { name: 'default', soul: 'be terse', enabled_toolsets: ['web'] })
      assert.deepEqual(soul.result.applied, { soul: false, toolsets: false })
      assert.equal(harness.host.defaultModelWrites.length, 1)

      // slash.exec runs the line through the host, as command.dispatch does:
      // Hermex sends "/name args", Redde "name args".
      const forwarded = []
      harness.host.executeCommand = async input => {
        forwarded.push(input)
        return { commandId: 'cmd-1', result: { kind: 'success', text: 'ran ' + input.line } }
      }
      const fromRedde = await socket.call('slash.exec', { session_id: 'sess-mock', command: 'compact now' })
      assert.deepEqual(fromRedde.result, { type: 'exec', output: 'ran /compact now' })
      const fromHermex = await socket.call('slash.exec', { session_id: 'sess-mock', command: '/goal ship it' })
      assert.deepEqual(fromHermex.result, { type: 'exec', output: 'ran /goal ship it' })
      const bareName = await socket.call('slash.exec', { session_id: 'sess-mock', command: '/help' })
      assert.deepEqual(bareName.result, { type: 'exec', output: 'ran /help' })
      assert.deepEqual(forwarded.map(entry => entry.line), ['/compact now', '/goal ship it', '/help'])
      assert.equal((await socket.call('slash.exec', { session_id: 'sess-mock', command: '/' })).error.code, -32602)
      assert.equal((await socket.call('slash.exec', { command: '/help' })).error.code, -32602)
      harness.host.executeCommand = async () => ({ commandId: 'cmd-2', result: { kind: 'error', text: 'Unknown command' } })
      const refused = await socket.call('slash.exec', { session_id: 'sess-mock', command: '/nope' })
      assert.equal(refused.error.code, -32000)

      const completion = await socket.call('complete.slash', { text: '/go' })
      assert.equal(completion.result.replace_from, 1)
      assert.ok(completion.result.items.some(item => item.text === 'goal' && item.display.startsWith('/goal') && item.kind === 'command'))
      assert.deepEqual((await socket.call('complete.slash', { text: '/goal some objective' })).result.items, [])
      assert.deepEqual((await socket.call('complete.slash', { text: 'hello' })).result.items, [])

      const stale = await socket.call('clarify.respond', { session_id: 'sess-mock', request_id: 'no-such-request', answer: 'yes' })
      assert.equal(stale.result.status, 'expired')
      const bare = await socket.call('clarify.respond', { session_id: 'sess-mock' })
      assert.equal(bare.error.code, -32602)
    } finally {
      socket.ws.close()
    }
  } finally {
    await harness.gateway.close()
    await harness.facade.close()
  }
})

test('blueprints and toolsets answer empty, and their writes are refused', async () => {
  const harness = await boot()
  try {
    const cookie = await signIn(harness.base, harness.password)
    const blueprints = await api(harness.base, '/api/cron/blueprints', { cookie })
    assert.equal(blueprints.status, 200)
    assert.deepEqual(blueprints.json, { blueprints: [] })
    const instantiate = await api(harness.base, '/api/cron/blueprints/instantiate', { method: 'POST', cookie, body: { blueprint: 'x', values: {} } })
    assert.equal(instantiate.status, 400)
    const toolsets = await api(harness.base, '/api/tools/toolsets', { cookie })
    assert.equal(toolsets.status, 200)
    assert.deepEqual(toolsets.json, [])
    const toggle = await api(harness.base, '/api/tools/toolsets/web', { method: 'PUT', cookie, body: { enabled: false } })
    assert.equal(toggle.status, 400)
    assert.equal((await api(harness.base, '/api/tools/toolsets')).status, 401)
  } finally {
    await harness.gateway.close()
    await harness.facade.close()
  }
})

test('MCP servers: list, switch and test through the host, behind auth', async () => {
  const harness = await boot()
  try {
    const cookie = await signIn(harness.base, harness.password)
    const list = await api(harness.base, '/api/mcp/servers', { cookie })
    assert.equal(list.status, 200)
    assert.equal(list.json.servers[0].name, 'docs')
    const off = await api(harness.base, '/api/mcp/servers/docs/enabled', { method: 'PUT', cookie, body: { enabled: false } })
    assert.equal(off.status, 200)
    assert.equal((await api(harness.base, '/api/mcp/servers', { cookie })).json.servers[0].enabled, false)
    const bad = await api(harness.base, '/api/mcp/servers/docs/enabled', { method: 'PUT', cookie, body: { enabled: 'no' } })
    assert.equal(bad.status, 400)
    const plugin = await api(harness.base, '/api/mcp/servers/from-plugin/enabled', { method: 'PUT', cookie, body: { enabled: false } })
    assert.equal(plugin.status, 409)
    const probe = await api(harness.base, '/api/mcp/servers/docs/test', { method: 'POST', cookie, body: {} })
    assert.deepEqual(probe.json, { ok: true, tools: [{ name: 'search' }] })
    assert.equal((await api(harness.base, '/api/mcp/servers/docs/other', { cookie })).status, 404)
    assert.equal((await api(harness.base, '/api/mcp/servers')).status, 401)
  } finally {
    await harness.gateway.close()
    await harness.facade.close()
  }
})

test('config.set applies a model and an effort and echoes the host fields', async () => {
  const harness = await boot()
  try {
    const cookie = await signIn(harness.base, harness.password)
    const socket = await openSocket(harness.base, cookie)
    try {
      await socket.waitFor(frame => frame.params?.type === 'gateway.ready')

      const model = await socket.call('config.set', {
        session_id: 'sess-mock',
        profile: 'default',
        scope: 'session',
        key: 'model',
        value: 'deepseek-v4-pro --provider deepseek-official --session',
        confirm_expensive_model: false,
      })
      assert.equal(model.result.ok, true)
      assert.equal(model.result.key, 'model')
      assert.equal(model.result.scope, 'session')
      assert.equal(model.result.value, 'deepseek-v4-pro --provider deepseek-official --session')
      assert.equal(model.result.confirm_required, false)

      const effort = await socket.call('config.set', {
        session_id: 'sess-mock',
        profile: 'default',
        scope: 'session',
        key: 'reasoning',
        value: 'high',
      })
      assert.equal(effort.result.key, 'reasoning')
      assert.equal(effort.result.value, 'high')

      // The picker's state is restored from the resume snapshot.
      const resumed = await socket.call('session.resume', { session_id: 'sess-mock', profile: 'default', omit_messages: true })
      assert.equal(resumed.result.info.reasoning_effort, 'high')

      // Fast is not a DSH setting. Without dsh-openrouter-plus a 200 would
      // show a state nothing stored; a key-level refusal lets the control
      // revert, keeps config.set available, and names the plugin that adds it.
      const fast = await socket.call('config.set', { session_id: 'sess-mock', key: 'fast', value: 'on' })
      assert.equal(fast.error.code, -32000)
      assert.match(fast.error.message, /dsh-openrouter-plus/)

      // A key DSH cannot write fails alone; -32601 would mark config.set itself
      // unavailable and take the model/effort/Fast controls with it.
      const refused = await socket.call('config.set', { session_id: 'sess-mock', key: 'personality', value: 'x' })
      assert.equal(refused.error.code, -32000)
    } finally {
      socket.ws.close()
    }
  } finally {
    await harness.gateway.close()
    await harness.facade.close()
  }
})


test('transcript pages carry the host row id and keep it stable across pages', async () => {
  const harness = await boot()
  harness.host.setTurnDelay(5)
  try {
    const cookie = await signIn(harness.base, harness.password)
    const socket = await openSocket(harness.base, cookie)
    try {
      await socket.waitFor(frame => frame.params?.type === 'gateway.ready')
      for (const text of ['one', 'two', 'three']) {
        const sent = await socket.call('prompt.submit', { session_id: 'sess-mock', text })
        assert.equal(sent.result.status, 'streaming')
        await socket.waitFor(frame =>
          frame.params?.type === 'message.complete' && String(frame.params.payload.text).includes('Echo: ' + text))
      }
    } finally {
      socket.ws.close()
    }
    const newest = await api(harness.base, '/api/sessions/sess-mock/messages?order=latest&limit=2&offset=0', { cookie })
    const older = await api(harness.base, '/api/sessions/sess-mock/messages?limit=2&offset=2&order=latest', { cookie })
    assert.ok(newest.json.messages.every(row => Number.isInteger(row.id)), 'every row needs the host id')
    assert.deepEqual(newest.json.messages.map(row => row.id), [2, 3])
    assert.deepEqual(older.json.messages.map(row => row.id), [1])
    assert.equal(newest.json.messages[0].content, 'two')
  } finally {
    await harness.gateway.close()
    await harness.facade.close()
  }
})


test('a submit while a turn runs is queued and starts one turn at a time', async () => {
  const harness = await boot()
  harness.host.setTurnDelay(250)
  try {
    const cookie = await signIn(harness.base, harness.password)
    const socket = await openSocket(harness.base, cookie)
    try {
      await socket.waitFor(frame => frame.params?.type === 'gateway.ready')
      const first = await socket.call('prompt.submit', { session_id: 'sess-mock', text: 'first' })
      assert.equal(first.result.status, 'streaming')
      const second = await socket.call('prompt.submit', { session_id: 'sess-mock', text: 'second' })
      assert.equal(second.result.status, 'queued')

      const firstComplete = await socket.waitFor(frame =>
        frame.params?.type === 'message.complete' && String(frame.params.payload.text).includes('Echo: first'), 5000)
      assert.ok(firstComplete)

      const secondComplete = await socket.waitFor(frame =>
        frame.params?.type === 'message.complete' && String(frame.params.payload.text).includes('Echo: second'), 5000)
      assert.ok(secondComplete)

      const starts = socket.frames.filter(frame => frame.params?.type === 'message.start')
      assert.equal(starts.length, 2, 'one start per turn, never a second stream for the same turn')
    } finally {
      socket.ws.close()
    }
  } finally {
    await harness.gateway.close()
    await harness.facade.close()
  }
})

test('session.steer answers the queued/rejected vocabulary', async () => {
  const harness = await boot()
  harness.host.setTurnDelay(400)
  try {
    const cookie = await signIn(harness.base, harness.password)
    const socket = await openSocket(harness.base, cookie)
    try {
      await socket.waitFor(frame => frame.params?.type === 'gateway.ready')
      await socket.call('prompt.submit', { session_id: 'sess-mock', text: 'busy' })
      const steered = await socket.call('session.steer', { session_id: 'sess-mock', text: 'guide it' })
      assert.equal(steered.result.status, 'queued')
    } finally {
      socket.ws.close()
    }
  } finally {
    await harness.gateway.close()
    await harness.facade.close()
  }
})


test('a new chat moves folder before its first message, and is created there', async () => {
  const harness = await boot()
  harness.host.setTurnDelay(5)
  try {
    const cookie = await signIn(harness.base, harness.password)
    const socket = await openSocket(harness.base, cookie)
    try {
      await socket.waitFor(frame => frame.params?.type === 'gateway.ready')
      const created = await socket.call('session.create', { profile: 'default' })
      const draftId = created.result.session_id
      assert.match(draftId, /^dsh-draft-/)

      // The attach a new chat performs has to answer for a session that does not exist yet,
      // and the composer's chips start populated from the host's defaults.
      const resumed = await socket.call('session.resume', { session_id: draftId, profile: 'default', omit_messages: true })
      assert.equal(resumed.result.session_id, draftId)
      assert.equal(resumed.result.info.running, false)
      assert.equal(resumed.result.info.cwd, process.cwd(), 'a new chat starts in DSH current workspace')
      assert.ok(resumed.result.info.model, 'the model chip has a value')
      assert.ok(resumed.result.info.reasoning_effort, 'the effort chip has a value')

      // Picks made before the first message are recorded on the draft, never sent
      // to a session that does not exist.
      const effort = await socket.call('config.set', {
        session_id: draftId, profile: 'default', scope: 'session', key: 'reasoning', value: 'medium',
      })
      assert.equal(effort.result.value, 'medium')
      const model = await socket.call('config.set', {
        session_id: draftId, profile: 'default', scope: 'session', key: 'model',
        value: 'deepseek-v4-pro --provider deepseek-official --session',
      })
      assert.equal(model.result.key, 'model')

      const moved = await socket.call('session.workspace.move', {
        profile: 'default', session_key: draftId, cwd: '/tmp',
      })
      assert.equal(moved.result.cwd, '/tmp')
      await socket.call('session.title', { session_id: draftId, title: 'moved chat' })

      const submitted = await socket.call('prompt.submit', { session_id: draftId, text: 'hello there' })
      assert.equal(submitted.result.status, 'streaming')
      // The DSH session is created at the chosen folder, and the frames the phone
      // sees still carry the id it holds.
      assert.equal(harness.host.lastEnsure.workspacePath, '/tmp')
      const delta = await socket.waitFor(frame => frame.params?.type === 'message.delta')
      assert.equal(delta.params.session_id, draftId)
      await socket.waitFor(frame => frame.params?.type === 'message.complete')

      // The draft's effort was applied to the real session before the turn.
      const promoted = await socket.call('session.resume', { session_id: draftId, profile: 'default', omit_messages: true })
      assert.equal(promoted.result.info.reasoning_effort, 'medium')
    } finally {
      socket.ws.close()
    }
  } finally {
    await harness.gateway.close()
    await harness.facade.close()
  }
})

test('moving a chat that already ran is refused instead of silently reverting', async () => {
  const harness = await boot()
  try {
    const cookie = await signIn(harness.base, harness.password)
    const socket = await openSocket(harness.base, cookie)
    try {
      await socket.waitFor(frame => frame.params?.type === 'gateway.ready')
      const moved = await socket.call('session.workspace.move', {
        profile: 'default', session_key: 'sess-mock', cwd: '/tmp/some-project',
      })
      assert.equal(moved.error.code, -32000)
      assert.match(String(moved.error.message), /cannot change a session's folder/i)
    } finally {
      socket.ws.close()
    }
  } finally {
    await harness.gateway.close()
    await harness.facade.close()
  }
})


test('session.title renames a real session through the facade', async () => {
  const harness = await boot()
  try {
    const cookie = await signIn(harness.base, harness.password)
    const socket = await openSocket(harness.base, cookie)
    try {
      await socket.waitFor(frame => frame.params?.type === 'gateway.ready')
      const renamed = await socket.call('session.title', { session_id: 'sess-mock', title: 'Renamed by socket' })
      assert.equal(renamed.result.title, 'Renamed by socket')
      const resumed = await socket.call('session.resume', { session_id: 'sess-mock', profile: 'default', omit_messages: true })
      assert.equal(resumed.result.info.title, 'Renamed by socket')
    } finally {
      socket.ws.close()
    }
  } finally {
    await harness.gateway.close()
    await harness.facade.close()
  }
})

test('a promoted draft still takes model writes under its draft id', async () => {
  const harness = await boot()
  harness.host.setTurnDelay(5)
  try {
    const cookie = await signIn(harness.base, harness.password)
    const socket = await openSocket(harness.base, cookie)
    try {
      await socket.waitFor(frame => frame.params?.type === 'gateway.ready')
      const created = await socket.call('session.create', { profile: 'default' })
      const draftId = created.result.session_id
      await socket.call('prompt.submit', { session_id: draftId, text: 'promote me' })
      await socket.waitFor(frame => frame.params?.type === 'message.complete')

      const changed = await socket.call('config.set', {
        session_id: draftId, profile: 'default', scope: 'session', key: 'model',
        value: 'deepseek-v4-pro --provider deepseek-official --session',
      })
      assert.equal(changed.result.key, 'model')

      const refused = await socket.call('config.set', {
        session_id: draftId, profile: 'default', scope: 'session', key: 'model',
        value: 'no-such-model --provider deepseek-official --session',
      })
      assert.equal(refused.error.code, -32000, 'the write reaches the real session')
    } finally {
      socket.ws.close()
    }
  } finally {
    await harness.gateway.close()
    await harness.facade.close()
  }
})

test('a draft mapping survives a gateway restart', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hermes-gateway-restart-'))
  const host = createMockHost()
  host.setTurnDelay(5)
  const config = {
    enabled: true,
    port: 0,
    bindHost: '127.0.0.1',
    dir,
    tokenTtlSeconds: 3600,
    logRequests: false,
    gatewayEnabled: true,
    gatewayPort: 0,
    gatewayBindHost: '127.0.0.1',
    internalToken: 'restart-internal-token-0123456789abcdef',
    historyWindow: 800,
    historyPage: 200,
  }
  const facade = createFacadeServer({ config, host })
  const address = await facade.listen()
  const openGateway = async () => {
    const gateway = createGatewayServer({
      config,
      facadeUrl: 'http://127.0.0.1:' + address.port,
      facadeAuth: facade.auth,
    })
    const bound = await gateway.listen()
    return { gateway, base: 'http://127.0.0.1:' + bound.port }
  }
  try {
    const first = await openGateway()
    const cookie = await signIn(first.base, facade.auth.generatedPassword)
    const socket = await openSocket(first.base, cookie)
    let draftId
    try {
      await socket.waitFor(frame => frame.params?.type === 'gateway.ready')
      const created = await socket.call('session.create', { profile: 'default' })
      draftId = created.result.session_id
      await socket.call('prompt.submit', { session_id: draftId, text: 'persist me' })
      await socket.waitFor(frame => frame.params?.type === 'message.complete')
    } finally {
      socket.ws.close()
    }
    await first.gateway.close()

    const second = await openGateway()
    const revived = await openSocket(second.base, cookie)
    try {
      const resumed = await revived.call('session.resume', { session_id: draftId, profile: 'default', omit_messages: true })
      assert.equal(resumed.result.session_id, draftId, 'the draft id still resolves after a restart')
      assert.equal(resumed.result.info.running, false)
    } finally {
      revived.ws.close()
      await second.gateway.close()
    }
  } finally {
    await facade.close()
  }
})

test('session.title reads the title when none is sent', async () => {
  const harness = await boot()
  try {
    const cookie = await signIn(harness.base, harness.password)
    const socket = await openSocket(harness.base, cookie)
    try {
      await socket.waitFor(frame => frame.params?.type === 'gateway.ready')
      const renamed = await socket.call('session.title', { session_id: 'sess-mock', title: 'Read me back' })
      assert.equal(renamed.result.title, 'Read me back')
      // The contract's read form: no title asks for the current one.
      const read = await socket.call('session.title', { session_id: 'sess-mock' })
      assert.equal(read.result.title, 'Read me back')
    } finally {
      socket.ws.close()
    }
  } finally {
    await harness.gateway.close()
    await harness.facade.close()
  }
})

test('session.list carries the row fields the list decodes', async () => {
  const harness = await boot()
  try {
    const cookie = await signIn(harness.base, harness.password)
    const socket = await openSocket(harness.base, cookie)
    try {
      const listed = await socket.call('session.list', {})
      const row = listed.result.sessions.find(entry => entry.id === 'sess-mock')
      assert.ok(row, 'the mock session is listed under its id')
      assert.equal(row.resolved_id, null)
      assert.equal(row.title, 'Mock session')
      assert.equal(row.source, 'gui')
      assert.equal(row.pinned, false)
      assert.equal(row.archived, false)
    } finally {
      socket.ws.close()
    }
  } finally {
    await harness.gateway.close()
    await harness.facade.close()
  }
})

test('session.info falls back to the catalog default when the session names no model', async () => {
  const harness = await boot()
  try {
    const cookie = await signIn(harness.base, harness.password)
    const socket = await openSocket(harness.base, cookie)
    try {
      await socket.waitFor(frame => frame.params?.type === 'gateway.ready')
      // sess-mock has never picked a model, so its row has no modelSelection
      // projection. Before the fallback this emitted session.info with no model
      // and the composer's chip went blank.
      await socket.call('prompt.submit', { session_id: 'sess-mock', text: 'model please' })
      const info = await socket.waitFor(frame =>
        frame.params?.type === 'session.info' && frame.params.payload.running === true)
      assert.equal(info.params.payload.model, 'deepseek-v4-pro')
      assert.equal(info.params.payload.provider, 'deepseek-official')
    } finally {
      socket.ws.close()
    }
  } finally {
    await harness.gateway.close()
    await harness.facade.close()
  }
})

test('PATCH applies every field it names', async () => {
  const harness = await boot()
  try {
    const cookie = await signIn(harness.base, harness.password)
    const snapshot = await api(harness.base, '/api/sessions/sess-mock/mutation-snapshot', { cookie })
    const patched = await api(harness.base, '/api/sessions/sess-mock', {
      cookie,
      method: 'PATCH',
      body: {
        profile: 'default',
        title: 'Both fields',
        pinned: true,
        request_id: 'r-both',
        expected_revision: snapshot.json.runtime_revision,
      },
    })
    assert.equal(patched.status, 200)
    assert.equal(patched.json.title, 'Both fields')
    assert.equal(patched.json.pinned, true)
    const listing = await api(harness.base, '/api/sessions?profile=default&limit=20', { cookie })
    const row = listing.json.sessions.find(entry => entry.id === 'sess-mock')
    assert.equal(row.title, 'Both fields')
    assert.equal(row.pinned, true)
  } finally {
    await harness.gateway.close()
    await harness.facade.close()
  }
})

test('the REST list honours limit=0 and exact source names', async () => {
  const harness = await boot()
  try {
    const cookie = await signIn(harness.base, harness.password)
    // 0 is a legal page size; the old parse turned it into the 20-row default.
    const zero = await api(harness.base, '/api/sessions?profile=default&limit=0', { cookie })
    assert.equal(zero.status, 200)
    assert.equal(zero.json.limit, 0)
    assert.deepEqual(zero.json.sessions, [])
    // `sources` is a CSV of names; only an exact "cron" means "no cron rows".
    const notCron = await api(harness.base, '/api/sessions?profile=default&sources=cronx', { cookie })
    assert.ok(notCron.json.sessions.length >= 1)
    const cron = await api(harness.base, '/api/sessions?profile=default&sources=cron', { cookie })
    assert.equal(cron.json.total, 0)
  } finally {
    await harness.gateway.close()
    await harness.facade.close()
  }
})

test('session search works; stats stays a plain 404', async () => {
  const harness = await boot()
  try {
    const cookie = await signIn(harness.base, harness.password)
    const search = await api(harness.base, '/api/sessions/search?q=x', { cookie })
    assert.equal(search.status, 200)
    assert.ok(Array.isArray(search.json.results))
    const stats = await api(harness.base, '/api/sessions/stats', { cookie })
    assert.equal(stats.status, 404)
    assert.equal(stats.json.detail, 'Not Found')
  } finally {
    await harness.gateway.close()
    await harness.facade.close()
  }
})

test('an empty prompt is refused before the draft is promoted', async () => {
  const harness = await boot()
  try {
    const cookie = await signIn(harness.base, harness.password)
    const socket = await openSocket(harness.base, cookie)
    try {
      await socket.waitFor(frame => frame.params?.type === 'gateway.ready')
      const created = await socket.call('session.create', { profile: 'default' })
      const draftId = created.result.session_id
      const refused = await socket.call('prompt.submit', { session_id: draftId, text: '   ' })
      assert.equal(refused.error.code, -32602)
      // The draft still has no messages and still starts a real turn afterwards.
      const resumed = await socket.call('session.resume', { session_id: draftId, profile: 'default', omit_messages: true })
      assert.equal(resumed.result.message_count, 0)
      const sent = await socket.call('prompt.submit', { session_id: draftId, text: 'after the refusal' })
      assert.equal(sent.result.status, 'streaming')
    } finally {
      socket.ws.close()
    }
  } finally {
    await harness.gateway.close()
    await harness.facade.close()
  }
})

test('a socket that never advertised server requests gets no cards', async () => {
  const harness = await boot()
  harness.host.setTurnDelay(600)
  try {
    const cookie = await signIn(harness.base, harness.password)
    const socket = await openSocket(harness.base, cookie, { advertise: false })
    try {
      await socket.waitFor(frame => frame.params?.type === 'gateway.ready')
      await socket.call('prompt.submit', { session_id: 'sess-mock', text: 'no cards' })
      await socket.waitFor(frame => frame.params?.type === 'message.start')
      const pending = harness.host.simulateApproval('sess-mock', { command: 'bash', description: 'silent' })
      await new Promise(resolve => setTimeout(resolve, 300))
      assert.equal(socket.frames.some(frame => frame.method === 'approval'), false)
      // The RPC still answers it; the frame is what the capability gates.
      const answered = await socket.call('approval.respond', {
        session_id: 'sess-mock', request_id: pending.approval_id, choice: 'once',
      })
      assert.equal(answered.result.resolved, 1)
      await socket.waitFor(frame => frame.params?.type === 'message.complete')
    } finally {
      socket.ws.close()
    }
  } finally {
    await harness.gateway.close()
    await harness.facade.close()
  }
})

test('a JSON-RPC answer to a card settles it and withdraws the frame', async () => {
  const harness = await boot()
  harness.host.setTurnDelay(400)
  try {
    const cookie = await signIn(harness.base, harness.password)
    const socket = await openSocket(harness.base, cookie)
    try {
      await socket.waitFor(frame => frame.params?.type === 'gateway.ready')
      await socket.call('prompt.submit', { session_id: 'sess-mock', text: 'answer raw' })
      await socket.waitFor(frame => frame.params?.type === 'message.start')
      harness.host.simulateApproval('sess-mock', { command: 'bash', description: 'raw answer' })
      const card = await socket.waitFor(frame => frame.method === 'approval')
      // An older client answers the request frame itself, not approval.respond.
      socket.ws.send(JSON.stringify({ jsonrpc: '2.0', id: card.id, result: { choice: 'once' } }))
      const cancel = await socket.waitFor(frame =>
        frame.params?.type === 'request.cancel' && frame.params.payload.id === card.id)
      assert.equal(cancel.params.payload.method, 'approval')
      assert.equal(cancel.params.payload.reason, 'resolved')
      await socket.waitFor(frame => frame.params?.type === 'message.complete')
    } finally {
      socket.ws.close()
    }
  } finally {
    await harness.gateway.close()
    await harness.facade.close()
  }
})

test('a forwarded client is rate-limited on its own address', async () => {
  const harness = await boot()
  try {
    const wrong = { provider: 'basic', username: 'dsh', password: 'not-the-password' }
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const refused = await api(harness.base, '/auth/password-login', {
        method: 'POST', headers: { 'x-forwarded-for': '203.0.113.9' }, body: wrong,
      })
      assert.equal(refused.status, 401)
    }
    // That client is locked out…
    const locked = await api(harness.base, '/auth/password-login', {
      method: 'POST',
      headers: { 'x-forwarded-for': '203.0.113.9' },
      body: { provider: 'basic', username: 'dsh', password: harness.password },
    })
    assert.equal(locked.status, 429)
    // …but another phone behind the same tailscale serve proxy is not.
    const other = await api(harness.base, '/auth/password-login', {
      method: 'POST',
      headers: { 'x-forwarded-for': '203.0.113.10' },
      body: { provider: 'basic', username: 'dsh', password: harness.password },
    })
    assert.equal(other.status, 200)
  } finally {
    await harness.gateway.close()
    await harness.facade.close()
  }
})

test('two concurrent submits on a fresh draft share one session and run in order', async () => {
  const harness = await boot()
  harness.host.setTurnDelay(150)
  try {
    const cookie = await signIn(harness.base, harness.password)
    const socket = await openSocket(harness.base, cookie)
    try {
      await socket.waitFor(frame => frame.params?.type === 'gateway.ready')
      const created = await socket.call('session.create', { profile: 'default' })
      const draftId = created.result.session_id
      // Two frames in flight before either promotion resolves: they must share
      // one DSH session, not create two and orphan one message.
      const first = socket.call('prompt.submit', { session_id: draftId, text: 'first' })
      const second = socket.call('prompt.submit', { session_id: draftId, text: 'second' })
      const [one, two] = await Promise.all([first, second])
      assert.deepEqual([one.result.status, two.result.status].sort(), ['queued', 'streaming'])

      await socket.waitFor(frame =>
        frame.params?.type === 'message.complete' && String(frame.params.payload.text).includes('first'))
      await socket.waitFor(frame =>
        frame.params?.type === 'message.complete' && String(frame.params.payload.text).includes('second'))

      // The second turn starts only after the first settles.
      const sequence = socket.frames
        .filter(frame => frame.params?.session_id === draftId)
        .filter(frame => frame.params?.type === 'message.start' || frame.params?.type === 'message.complete')
        .map(frame => frame.params.type)
      assert.deepEqual(sequence, ['message.start', 'message.complete', 'message.start', 'message.complete'])

      const listing = await api(harness.base, '/api/sessions?profile=default&limit=100', { cookie })
      const promoted = listing.json.sessions.filter(row => row.id !== 'sess-mock')
      assert.equal(promoted.length, 1, 'the draft promoted exactly one DSH session')
    } finally {
      socket.ws.close()
    }
  } finally {
    await harness.gateway.close()
    await harness.facade.close()
  }
})

test('session.interrupt with no turn answers not_interrupted', async () => {
  const harness = await boot()
  try {
    const cookie = await signIn(harness.base, harness.password)
    const socket = await openSocket(harness.base, cookie)
    try {
      await socket.waitFor(frame => frame.params?.type === 'gateway.ready')
      const idle = await socket.call('session.interrupt', { session_id: 'sess-mock' })
      assert.equal(idle.result.status, 'not_interrupted')
      assert.equal(idle.result.interrupted, false)
    } finally {
      socket.ws.close()
    }
  } finally {
    await harness.gateway.close()
    await harness.facade.close()
  }
})

test('a turn advances the write-fence revision', async () => {
  const harness = await boot()
  try {
    const cookie = await signIn(harness.base, harness.password)
    const socket = await openSocket(harness.base, cookie)
    try {
      await socket.waitFor(frame => frame.params?.type === 'gateway.ready')
      const before = await api(harness.base, '/api/sessions/sess-mock/mutation-snapshot', { cookie })
      await socket.call('prompt.submit', { session_id: 'sess-mock', text: 'advance the fence' })
      await socket.waitFor(frame =>
        frame.params?.type === 'session.info' && frame.params.payload.running === false)
      const after = await api(harness.base, '/api/sessions/sess-mock/mutation-snapshot', { cookie })
      assert.ok(after.json.runtime_revision > before.json.runtime_revision,
        'a turn must move the revision a write compares against')
    } finally {
      socket.ws.close()
    }
  } finally {
    await harness.gateway.close()
    await harness.facade.close()
  }
})

test('the in-chat Files surface lists, previews and downloads inside a chat folder', async () => {
  // The mock session's folder is a fixture, not process.cwd(): a checkout under
  // $DSH_HOME must still pass, because the deny list would fence it out.
  const sessionFolder = mkdtempSync(join(tmpdir(), 'hermes-session-'))
  const harness = await boot({ hostCwd: sessionFolder })
  const folder = mkdtempSync(join(tmpdir(), 'hermes-files-'))
  const outside = mkdtempSync(join(tmpdir(), 'hermes-outside-'))
  try {
    writeFileSync(join(sessionFolder, 'session-root.txt'), 'root\n')
    writeFileSync(join(folder, 'demo.md'), 'hello files\n')
    // A NUL byte makes the facade's text read answer 404: the binary tell.
    writeFileSync(join(folder, 'pic.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01]))
    writeFileSync(join(folder, 'huge.log'), 'x'.repeat(512 * 1024 + 10))
    mkdirSync(join(folder, 'sub'))
    writeFileSync(join(folder, 'sub', 'deep.txt'), 'deep\n')
    writeFileSync(join(outside, 'secret.txt'), 'not yours\n')

    const cookie = await signIn(harness.base, harness.password)
    const socket = await openSocket(harness.base, cookie)
    try {
      await socket.waitFor(frame => frame.params?.type === 'gateway.ready')
      // A new chat in that folder: its draft folder is what the fence admits.
      const created = await socket.call('session.create', { profile: 'default', cwd: folder })
      assert.equal(created.result.info.terminal_backend, 'local')
      assert.equal(created.result.info.cwd, folder)

      const enc = value => encodeURIComponent(value)
      const list = await api(harness.base, '/api/fs/list?path=' + enc(folder), { cookie })
      assert.equal(list.status, 200)
      assert.deepEqual(list.json.entries.map(entry => entry.name).sort(), ['demo.md', 'huge.log', 'pic.png', 'sub'])
      assert.equal(list.json.entries.find(entry => entry.name === 'sub').isDirectory, true)
      assert.equal(list.json.entries.find(entry => entry.name === 'demo.md').isDirectory, false)

      const nested = await api(harness.base, '/api/fs/list?path=' + enc(join(folder, 'sub')), { cookie })
      assert.deepEqual(nested.json.entries.map(entry => entry.name), ['deep.txt'])

      const text = await api(harness.base, '/api/fs/read-text?path=' + enc(join(folder, 'demo.md')), { cookie })
      assert.equal(text.status, 200)
      assert.equal(text.json.binary, false)
      assert.equal(text.json.text, 'hello files\n')
      assert.equal(text.json.byteSize, 12)
      assert.equal(text.json.language, 'md')
      assert.equal(text.json.truncated, false)

      const binary = await api(harness.base, '/api/fs/read-text?path=' + enc(join(folder, 'pic.png')), { cookie })
      assert.equal(binary.status, 200)
      assert.equal(binary.json.binary, true)
      assert.equal(binary.json.byteSize, 6)

      // A preview returns the host's 512 KiB cap, flagged as truncated.
      const huge = await api(harness.base, '/api/fs/read-text?path=' + enc(join(folder, 'huge.log')), { cookie })
      assert.equal(huge.status, 200)
      assert.equal(huge.json.truncated, true)
      assert.equal(Buffer.byteLength(huge.json.text), 512 * 1024)

      const missing = await api(harness.base, '/api/fs/read-text?path=' + enc(join(folder, 'nope.txt')), { cookie })
      assert.equal(missing.status, 404)
      assert.equal(missing.json.detail, 'File not found')

      // The client maps this exact detail to its "this is a folder" error.
      const directory = await api(harness.base, '/api/fs/read-text?path=' + enc(join(folder, 'sub')), { cookie })
      assert.equal(directory.status, 400)
      assert.equal(directory.json.detail, 'Path points to a directory')

      const raw = await fetch(harness.base + '/api/fs/download?path=' + enc(join(folder, 'demo.md')), { headers: { cookie } })
      assert.equal(raw.status, 200)
      assert.match(raw.headers.get('content-type'), /text\/plain/)
      assert.equal(await raw.text(), 'hello files\n')

      const image = await fetch(harness.base + '/api/fs/download?path=' + enc(join(folder, 'pic.png')), { headers: { cookie } })
      assert.equal(image.status, 200)
      assert.equal(image.headers.get('content-type'), 'image/png')
      assert.deepEqual([...Buffer.from(await image.arrayBuffer())], [0x89, 0x50, 0x4e, 0x47, 0x00, 0x01])

      // The Hermes app resolves a Markdown image to /api/media and Quick Look
      // to /api/file/raw on the second listener; both must proxy the same bytes.
      for (const mediaPath of ['/api/media', '/api/file/raw']) {
        const media = await fetch(harness.base + mediaPath + '?session_id=sess-mock&path=' + enc(join(folder, 'pic.png')), { headers: { cookie } })
        assert.equal(media.status, 200)
        assert.equal(media.headers.get('content-type'), 'image/png')
        assert.deepEqual([...Buffer.from(await media.arrayBuffer())], [0x89, 0x50, 0x4e, 0x47, 0x00, 0x01])
      }

      // The chat folder is the boundary, and the facade's state is never served.
      const forbidden = await api(harness.base, '/api/fs/list?path=' + enc(outside), { cookie })
      assert.equal(forbidden.status, 403)
      assert.match(forbidden.json.detail, /outside the session workspace/)
      const forbiddenFile = await api(harness.base, '/api/fs/read-text?path=' + enc(join(outside, 'secret.txt')), { cookie })
      assert.equal(forbiddenFile.status, 403)
      const traversal = await api(harness.base, '/api/fs/list?path=' + enc(join(folder, '..', outside.split('/').pop())), { cookie })
      assert.equal(traversal.status, 403)

      // A symlink inside the folder cannot point out of it: the fence resolves it.
      symlinkSync(join(outside, 'secret.txt'), join(folder, 'escape.txt'))
      const linked = await api(harness.base, '/api/fs/read-text?path=' + enc(join(folder, 'escape.txt')), { cookie })
      assert.equal(linked.status, 403)

      // Even a draft opened on the state directory cannot read it: deny wins.
      await socket.call('session.create', { profile: 'default', cwd: harness.dir })
      writeFileSync(join(harness.dir, 'probe.txt'), 'token\n')
      const stateDir = await api(harness.base, '/api/fs/read-text?path=' + enc(join(harness.dir, 'probe.txt')), { cookie })
      assert.equal(stateDir.status, 403)

      // A relative path has no session to resolve against on this route.
      const relative = await api(harness.base, '/api/fs/list?path=demo.txt', { cookie })
      assert.equal(relative.status, 400)
      assert.match(relative.json.detail, /absolute/)

      // The session's own folder is a root too, not only the draft's.
      const workspace = await api(harness.base, '/api/fs/list?path=' + enc(sessionFolder), { cookie })
      assert.equal(workspace.status, 200)
      assert.ok(workspace.json.entries.some(entry => entry.name === 'session-root.txt'))
    } finally {
      socket.ws.close()
    }
  } finally {
    rmSync(folder, { recursive: true, force: true })
    rmSync(sessionFolder, { recursive: true, force: true })
    rmSync(outside, { recursive: true, force: true })
    await harness.gateway.close()
    await harness.facade.close()
  }
})

test('the Files guard refuses credentials, caps large sources and resolves relative MEDIA paths', async () => {
  const sessionFolder = mkdtempSync(join(tmpdir(), 'hermes-session-'))
  const harness = await boot({ hostCwd: sessionFolder })
  const folder = mkdtempSync(join(tmpdir(), 'hermes-files-'))
  const outside = mkdtempSync(join(tmpdir(), 'hermes-outside-'))
  try {
    writeFileSync(join(folder, '.env'), 'SECRET=1\n')
    writeFileSync(join(folder, '.git-credentials'), 'https://user:pass@example.invalid\n')
    writeFileSync(join(folder, 'credentials'), '{}\n')
    writeFileSync(join(folder, 'photon-sidecar.json'), '{"token":"x"}\n')
    mkdirSync(join(folder, '.git'))
    writeFileSync(join(folder, '.git', 'config'), '[core]\n')
    mkdirSync(join(folder, 'node_modules'))
    writeFileSync(join(folder, 'node_modules', 'index.js'), 'module.exports = 1\n')
    mkdirSync(join(folder, 'mcp-tokens'))
    writeFileSync(join(folder, 'mcp-tokens', 'server.json'), '{}\n')
    mkdirSync(join(folder, '.ssh'))
    writeFileSync(join(folder, '.ssh', 'config'), 'Host *\n')
    mkdirSync(join(folder, 'media'))
    writeFileSync(join(folder, 'media', 'clip.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01]))
    // A sparse file over the 64 MiB source cap, without writing 64 MiB.
    const huge = join(folder, 'huge.bin')
    const descriptor = openSync(huge, 'w')
    ftruncateSync(descriptor, 64 * 1024 * 1024 + 1)
    closeSync(descriptor)
    writeFileSync(join(outside, 'secret.txt'), 'not yours\n')

    const cookie = await signIn(harness.base, harness.password)
    const socket = await openSocket(harness.base, cookie)
    try {
      await socket.waitFor(frame => frame.params?.type === 'gateway.ready')
      const created = await socket.call('session.create', { profile: 'default', cwd: folder })
      const draftId = created.result.session_id
      const enc = value => encodeURIComponent(value)

      // The listing hides credential stores and the host's build/VCS caches.
      const list = await api(harness.base, '/api/fs/list?path=' + enc(folder), { cookie })
      assert.equal(list.status, 200)
      const names = list.json.entries.map(entry => entry.name)
      for (const hidden of ['.env', '.git-credentials', 'credentials', 'photon-sidecar.json', '.git', 'node_modules', 'mcp-tokens', '.ssh']) {
        assert.equal(names.includes(hidden), false, hidden + ' must not be listed')
      }
      assert.ok(names.includes('media'))

      // Credential material is refused wherever it sits, with the host's wording.
      for (const relative of ['.env', '.git-credentials', 'credentials', 'photon-sidecar.json', 'mcp-tokens/server.json', '.ssh/config']) {
        const denied = await api(harness.base, '/api/fs/read-text?path=' + enc(join(folder, relative)), { cookie })
        assert.equal(denied.status, 403, relative)
        assert.equal(denied.json.detail, 'Access to sensitive files is not allowed')
      }
      // A hidden VCS file is still readable when asked for: only the listing hides it.
      const gitConfig = await api(harness.base, '/api/fs/read-text?path=' + enc(join(folder, '.git', 'config')), { cookie })
      assert.equal(gitConfig.status, 200)

      // A directory is not a file, on either route (the client maps this detail).
      const dirRead = await api(harness.base, '/api/fs/read-text?path=' + enc(join(folder, 'media')), { cookie })
      assert.equal(dirRead.status, 400)
      assert.equal(dirRead.json.detail, 'Path points to a directory')
      const dirDownload = await api(harness.base, '/api/fs/download?path=' + enc(join(folder, 'media')), { cookie })
      assert.equal(dirDownload.status, 400)
      assert.equal(dirDownload.json.detail, 'Path points to a directory')

      // The 64 MiB source cap; a download over it is streamed (hermes-range.test.mjs).
      const hugeRead = await api(harness.base, '/api/fs/read-text?path=' + enc(huge), { cookie })
      assert.equal(hugeRead.status, 413)
      assert.equal(hugeRead.json.detail, 'File too large')

      // A relative MEDIA path resolves against the session, then the fence admits it.
      const media = await fetch(harness.base + '/api/fs/download?path=' + enc('media/clip.png') + '&session_id=' + enc(draftId), { headers: { cookie } })
      assert.equal(media.status, 200)
      assert.deepEqual([...Buffer.from(await media.arrayBuffer())], [0x89, 0x50, 0x4e, 0x47, 0x00, 0x01])

      // Without a session a relative path cannot resolve; attachment refs are not ours.
      const noSession = await api(harness.base, '/api/fs/download?path=' + enc('media/clip.png'), { cookie })
      assert.equal(noSession.status, 400)
      const attachment = await api(harness.base, '/api/fs/download?path=' + enc('attachment:abc') + '&session_id=' + enc(draftId), { cookie })
      assert.equal(attachment.status, 400)
      assert.equal(attachment.json.detail, 'attachment references are not supported')

      // A resolved relative path that lands outside the chat folder is fenced.
      const escape = await api(harness.base, '/api/fs/download?path=' + enc('..' + '/' + outside.split('/').pop() + '/secret.txt') + '&session_id=' + enc(draftId), { cookie })
      assert.equal(escape.status, 403)
    } finally {
      socket.ws.close()
    }
  } finally {
    rmSync(folder, { recursive: true, force: true })
    rmSync(sessionFolder, { recursive: true, force: true })
    rmSync(outside, { recursive: true, force: true })
    await harness.gateway.close()
    await harness.facade.close()
  }
})

test('session.info names the local terminal backend the Files entry needs', async () => {
  const harness = await boot()
  try {
    const cookie = await signIn(harness.base, harness.password)
    const socket = await openSocket(harness.base, cookie)
    try {
      await socket.waitFor(frame => frame.params?.type === 'gateway.ready')
      const resumed = await socket.call('session.resume', { session_id: 'sess-mock', profile: 'default', omit_messages: true })
      assert.equal(resumed.result.info.terminal_backend, 'local')
      await socket.call('prompt.submit', { session_id: 'sess-mock', text: 'files please' })
      const info = await socket.waitFor(frame =>
        frame.params?.type === 'session.info' && frame.params.payload.running === true)
      assert.equal(info.params.payload.terminal_backend, 'local')
    } finally {
      socket.ws.close()
    }
  } finally {
    await harness.gateway.close()
    await harness.facade.close()
  }
})

test('the in-chat Git menu reads status, changes, diffs and branches (read-only)', async () => {
  const repo = mkdtempSync(join(tmpdir(), 'hermes-git-'))
  const chatFolder = join(repo, 'project')
  mkdirSync(chatFolder)
  const identity = ['-c', 'user.email=test@example.invalid', '-c', 'user.name=Test', '-c', 'commit.gpgsign=false']
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: repo })
  writeFileSync(join(chatFolder, 'app.txt'), 'one\n')
  execFileSync('git', ['add', '.'], { cwd: repo })
  execFileSync('git', [...identity, 'commit', '-qm', 'initial'], { cwd: repo })
  writeFileSync(join(chatFolder, 'app.txt'), 'one\ntwo\n')
  writeFileSync(join(chatFolder, 'new.txt'), 'fresh\n')
  writeFileSync(join(chatFolder, '.env'), 'SECRET=1\n')
  const notARepo = mkdtempSync(join(tmpdir(), 'hermes-norepo-'))
  const harness = await boot({ hostCwd: chatFolder })
  try {
    const cookie = await signIn(harness.base, harness.password)
    const socket = await openSocket(harness.base, cookie)
    try {
      await socket.waitFor(frame => frame.params?.type === 'gateway.ready')
      const enc = value => encodeURIComponent(value)
      // A chat folder inside a repository resolves the root above it.
      const created = await socket.call('session.create', { profile: 'default', cwd: chatFolder })
      assert.equal(created.result.info.terminal_backend, 'local')
      const rootReply = await api(harness.base, '/api/fs/git-root?path=' + enc(chatFolder), { cookie })
      assert.equal(rootReply.status, 200)
      const repoRoot = rootReply.json.root
      assert.equal(repoRoot, realpathSync(repo))

      const status = await api(harness.base, '/api/git/status?path=' + enc(repoRoot), { cookie })
      assert.equal(status.status, 200)
      assert.equal(status.json.branch, 'main')
      assert.equal(status.json.detached, false)
      assert.equal(status.json.untracked, 1)
      assert.deepEqual(status.json.files.map(file => file.path).sort(), ['project/app.txt', 'project/new.txt'])
      assert.equal(status.json.files.some(file => file.path.includes('.env')), false)
      assert.equal(status.json.files.find(file => file.path === 'project/new.txt').untracked, true)
      assert.equal(status.json.files.find(file => file.path === 'project/app.txt').staged, false)

      const changes = await api(harness.base, '/api/git/review/list?path=' + enc(repoRoot) + '&scope=uncommitted', { cookie })
      assert.equal(changes.status, 200)
      assert.equal(changes.json.base, null)
      assert.deepEqual(changes.json.files.map(row => row.path), ['project/app.txt', 'project/new.txt'])
      assert.equal(changes.json.files.find(row => row.path === 'project/new.txt').status, '?')
      assert.equal(changes.json.files.some(row => row.path.includes('.env')), false)

      const diff = await api(harness.base, '/api/git/review/diff?path=' + enc(repoRoot) + '&file=' + enc('project/app.txt') + '&scope=uncommitted&staged=false', { cookie })
      assert.equal(diff.status, 200)
      assert.match(diff.json.diff, /\+two/)
      const newFile = await api(harness.base, '/api/git/file-diff?path=' + enc(repoRoot) + '&file=' + enc('project/new.txt'), { cookie })
      assert.equal(newFile.status, 200)
      assert.match(newFile.json.diff, /\+fresh/)

      const branches = await api(harness.base, '/api/git/branches?path=' + enc(repoRoot), { cookie })
      assert.equal(branches.status, 200)
      const main = branches.json.branches.find(row => row.name === 'main')
      assert.equal(main.checkedOut, true)
      assert.equal(main.isDefault, true)
      assert.equal(main.isRemote, false)

      const head = await api(harness.base, '/api/git/review/rev-parse?path=' + enc(repoRoot), { cookie })
      assert.equal(head.status, 200)
      assert.match(head.json.sha, /^[0-9a-f]{40}$/)

      // A credential file is refused by the diff routes, as the Files guard does.
      const secret = await api(harness.base, '/api/git/review/diff?path=' + enc(repoRoot) + '&file=' + enc('project/.env') + '&scope=uncommitted', { cookie })
      assert.equal(secret.status, 403)
      assert.equal(secret.json.detail, 'Access to sensitive files is not allowed')

      // A path that is neither a chat folder nor the root of one is fenced.
      const outside = await api(harness.base, '/api/git/status?path=' + enc(notARepo), { cookie })
      assert.equal(outside.status, 403)
      assert.match(outside.json.detail, /outside the session workspace/)

      // A chat folder outside a repository answers the host's empty shapes.
      await socket.call('session.create', { profile: 'default', cwd: notARepo })
      const noRoot = await api(harness.base, '/api/fs/git-root?path=' + enc(notARepo), { cookie })
      assert.equal(noRoot.status, 200)
      assert.equal(noRoot.json.root, null)
      const noStatus = await api(harness.base, '/api/git/status?path=' + enc(notARepo), { cookie })
      assert.equal(noStatus.status, 200)
      assert.equal(noStatus.json, null)
      const noChanges = await api(harness.base, '/api/git/review/list?path=' + enc(notARepo) + '&scope=uncommitted', { cookie })
      assert.deepEqual(noChanges.json, { files: [], base: null })

      // A write now goes through; the dedicated Git-write test covers commit
      // and the idle guard.
      const stage = await api(harness.base, '/api/git/review/stage', {
        cookie, method: 'POST', body: { path: repoRoot, file: ':(literal)project/app.txt' },
      })
    } finally {
      socket.ws.close()
    }
  } finally {
    rmSync(repo, { recursive: true, force: true })
    rmSync(notARepo, { recursive: true, force: true })
    await harness.gateway.close()
    await harness.facade.close()
  }
})

test('a tool-only newest page widens to the closest visible row', () => {
  const messages = Array.from({ length: 120 }, (_, index) => ({
    role: 'assistant',
    content: index === 10 ? 'the only text' : (index === 115 ? [{ type: 'image' }] : ''),
    tool_calls: [{ id: 'call-' + index, type: 'function', function: { name: 'bash', arguments: '{}' } }],
  }))
  // The requested newest page is [70,120) and holds only tool/reasoning rows.
  const window = latestTranscriptWindow(messages, 50, 0)
  assert.deepEqual(window, { start: 10, end: 120 })
  assert.equal(messages[window.start].content, 'the only text')
  // An image-only array is not a text anchor.
  assert.deepEqual(latestTranscriptWindow(messages, 50, 110), { start: 0, end: 10 })
  // An older page is unchanged, even when it has no text.
  assert.deepEqual(latestTranscriptWindow(messages, 50, 70), { start: 0, end: 50 })
})

test('the Git surface refuses ref injection, symlink escapes and deny trees', async () => {
  const repo = mkdtempSync(join(tmpdir(), 'hermes-git-guard-'))
  const chatFolder = join(repo, 'project')
  mkdirSync(chatFolder)
  const identity = ['-c', 'user.email=test@example.invalid', '-c', 'user.name=Test', '-c', 'commit.gpgsign=false']
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: repo })
  writeFileSync(join(repo, 'README.md'), 'unchanged\n')
  writeFileSync(join(repo, 'gone.txt'), 'deleted soon\n')
  execFileSync('git', ['add', '.'], { cwd: repo })
  execFileSync('git', [...identity, 'commit', '-qm', 'initial'], { cwd: repo })
  rmSync(join(repo, 'gone.txt'))
  // Credential trees inside a repository (the home-dotfiles case) and a link out.
  mkdirSync(join(repo, '.ssh'))
  writeFileSync(join(repo, '.ssh', 'id_ed25519'), 'PRIVATE KEY\n')
  mkdirSync(join(repo, '.dsh', 'hermes-facade'), { recursive: true })
  writeFileSync(join(repo, '.dsh', 'hermes-facade', 'internal.token'), 'TOKEN\n')
  const outside = mkdtempSync(join(tmpdir(), 'hermes-git-outside-'))
  writeFileSync(join(outside, 'id_rsa'), 'OUTSIDE KEY\n')
  symlinkSync(outside, join(repo, 'harvest'))
  const harness = await boot({ hostCwd: chatFolder })
  try {
    const cookie = await signIn(harness.base, harness.password)
    const socket = await openSocket(harness.base, cookie)
    try {
      await socket.waitFor(frame => frame.params?.type === 'gateway.ready')
      const enc = value => encodeURIComponent(value)
      await socket.call('session.create', { profile: 'default', cwd: chatFolder })
      const rootReply = await api(harness.base, '/api/fs/git-root?path=' + enc(chatFolder), { cookie })
      const repoRoot = rootReply.json.root
      assert.equal(rootReply.status, 200)

      const status = await api(harness.base, '/api/git/status?path=' + enc(repoRoot), { cookie })
      assert.equal(status.status, 200)
      const statusPaths = status.json.files.map(file => file.path)
      assert.equal(statusPaths.some(file => file.startsWith('.ssh/')), false)
      assert.equal(statusPaths.some(file => file.startsWith('.dsh/')), false)
      assert.ok(statusPaths.includes('gone.txt'))

      const changes = await api(harness.base, '/api/git/review/list?path=' + enc(repoRoot) + '&scope=uncommitted', { cookie })
      assert.equal(changes.status, 200)
      const changePaths = changes.json.files.map(row => row.path)
      assert.equal(changePaths.some(file => file.startsWith('.ssh/')), false)
      assert.equal(changePaths.some(file => file.startsWith('.dsh/')), false)

      // Credential trees and a symlinked directory are refused for a diff.
      for (const file of ['.ssh/id_ed25519', '.dsh/hermes-facade/internal.token', 'harvest/id_rsa']) {
        const denied = await api(harness.base, '/api/git/review/diff?path=' + enc(repoRoot) + '&file=' + enc(file) + '&scope=uncommitted', { cookie })
        assert.equal(denied.status, 403, file)
        assert.equal(JSON.stringify(denied.json).includes('KEY'), false)
      }

      // An unchanged tracked file is not served as a whole-file diff.
      const unchanged = await api(harness.base, '/api/git/review/diff?path=' + enc(repoRoot) + '&file=' + enc('README.md') + '&scope=uncommitted', { cookie })
      assert.equal(unchanged.status, 200)
      assert.equal(unchanged.json.diff, '')

      // A deleted (uncommitted) row is a normal diff, not a 400.
      const deleted = await api(harness.base, '/api/git/file-diff?path=' + enc(repoRoot) + '&file=' + enc('gone.txt'), { cookie })
      assert.equal(deleted.status, 200)
      assert.match(deleted.json.diff, /gone\.txt/)

      // `base` cannot smuggle a git option (--output would write a file).
      const pwned = join(outside, 'pwned')
      const hostile = await api(harness.base, '/api/git/review/list?path=' + enc(repoRoot) + '&scope=lastTurn&base=' + enc('--output=' + pwned), { cookie })
      assert.equal(hostile.status, 400)
      assert.equal(existsSync(pwned), false)
      const hostileRef = await api(harness.base, '/api/git/review/rev-parse?path=' + enc(repoRoot) + '&ref=' + enc('--output=' + pwned), { cookie })
      assert.equal(hostileRef.status, 400)
      assert.equal(existsSync(pwned), false)
    } finally {
      socket.ws.close()
    }
  } finally {
    rmSync(repo, { recursive: true, force: true })
    rmSync(outside, { recursive: true, force: true })
    await harness.gateway.close()
    await harness.facade.close()
  }
})

test('Git writes stage and commit through the listener, and refuse while a turn runs', async () => {
  const repo = mkdtempSync(join(tmpdir(), 'hermes-git-write-route-'))
  const chatFolder = join(repo, 'project')
  mkdirSync(chatFolder)
  const identity = ['-c', 'user.email=test@example.invalid', '-c', 'user.name=Test', '-c', 'commit.gpgsign=false']
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: repo })
  execFileSync('git', ['config', 'user.email', 'test@example.invalid'], { cwd: repo })
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repo })
  execFileSync('git', ['config', 'commit.gpgsign', 'false'], { cwd: repo })
  writeFileSync(join(repo, 'README.md'), 'one\n')
  execFileSync('git', ['add', '.'], { cwd: repo })
  execFileSync('git', [...identity, 'commit', '-qm', 'initial'], { cwd: repo })
  const harness = await boot({ hostCwd: chatFolder })
  try {
    const cookie = await signIn(harness.base, harness.password)
    const socket = await openSocket(harness.base, cookie)
    try {
      await socket.waitFor(frame => frame.params?.type === 'gateway.ready')
      await socket.call('session.create', { profile: 'default', cwd: chatFolder })
      const rootReply = await api(harness.base, '/api/fs/git-root?path=' + encodeURIComponent(chatFolder), { cookie })
      const repoRoot = rootReply.json.root
      writeFileSync(join(repo, 'README.md'), 'two\n')

      // A running turn refuses the write before it can race the agent.
      harness.host.setTurnDelay(400)
      await socket.call('prompt.submit', { session_id: 'sess-mock', text: 'hold' })
      await socket.waitFor(frame => frame.params?.type === 'message.start')
      const busy = await api(harness.base, '/api/git/review/stage', {
        method: 'POST', cookie,
        body: { path: repoRoot, file: ':(literal)README.md' },
      })
      assert.equal(busy.status, 409)
      await socket.waitFor(frame => frame.params?.type === 'message.complete')

      const staged = await api(harness.base, '/api/git/review/stage', {
        method: 'POST', cookie,
        body: { path: repoRoot, file: ':(literal)README.md' },
      })
      assert.equal(staged.status, 200)
      assert.equal(staged.json.ok, true)
      assert.equal(staged.json.git.staged, 1)

      const committed = await api(harness.base, '/api/git/review/commit', {
        method: 'POST', cookie,
        body: { path: repoRoot, message: 'change readme', push: false },
      })
      assert.equal(committed.status, 200)
      assert.match(committed.json.commit, /^[0-9a-f]{7}$/)
      assert.equal(committed.json.status.staged, 0)
    } finally {
      socket.ws.close()
    }
  } finally {
    await harness.gateway.close()
    await harness.facade.close()
    rmSync(repo, { recursive: true, force: true })
  }
})

test('Create Pull Request: ship-info, gh-auth and create-pr through the listener, refused while a turn runs', async () => {
  const repo = mkdtempSync(join(tmpdir(), 'hermes-git-pr-route-'))
  const bare = mkdtempSync(join(tmpdir(), 'hermes-git-pr-route-bare-'))
  const chatFolder = join(repo, 'project')
  mkdirSync(chatFolder)
  const identity = ['-c', 'user.email=test@example.invalid', '-c', 'user.name=Test', '-c', 'commit.gpgsign=false']
  execFileSync('git', ['init', '-q', '--bare'], { cwd: bare })
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: repo })
  writeFileSync(join(repo, 'README.md'), 'one\n')
  execFileSync('git', ['add', '.'], { cwd: repo })
  execFileSync('git', [...identity, 'commit', '-qm', 'initial'], { cwd: repo })
  // origin names github.com for gh, but pushes go to a local bare repository.
  execFileSync('git', ['remote', 'add', 'origin', 'https://github.com/o/r.git'], { cwd: repo })
  execFileSync('git', ['config', 'remote.origin.pushurl', bare], { cwd: repo })
  execFileSync('git', ['push', '-q', 'origin', 'main:main'], { cwd: repo })
  execFileSync('git', ['switch', '-q', '-c', 'feature'], { cwd: repo })
  writeFileSync(join(repo, 'README.md'), 'two\n')
  execFileSync('git', [...identity, 'commit', '-qam', 'change readme'], { cwd: repo })
  const gh = installFakeGh()
  const harness = await boot({ hostCwd: chatFolder })
  try {
    const cookie = await signIn(harness.base, harness.password)
    const socket = await openSocket(harness.base, cookie)
    try {
      await socket.waitFor(frame => frame.params?.type === 'gateway.ready')
      await socket.call('session.create', { profile: 'default', cwd: chatFolder })
      const repoRoot = (await api(harness.base, '/api/fs/git-root?path=' + encodeURIComponent(chatFolder), { cookie })).json.root
      const enc = encodeURIComponent

      const auth = await api(harness.base, '/api/git/gh-auth?path=' + enc(repoRoot), { cookie })
      assert.deepEqual(auth.json, { available: true, authenticated: true, host: 'github.com' })
      const before = await api(harness.base, '/api/git/review/ship-info?path=' + enc(repoRoot), { cookie })
      assert.equal(before.status, 200)
      assert.deepEqual(before.json, { ghReady: true, pr: null })
      const branchRows = (await api(harness.base, '/api/git/branches?path=' + enc(repoRoot), { cookie })).json.branches
      assert.equal(branchRows.find(row => row.name === 'feature').isDefault, false)
      // Outside the fence is refused like every Git read.
      const outside = await api(harness.base, '/api/git/review/ship-info?path=' + enc(bare), { cookie })
      assert.equal(outside.status, 403)

      harness.host.setTurnDelay(400)
      await socket.call('prompt.submit', { session_id: 'sess-mock', text: 'hold' })
      await socket.waitFor(frame => frame.params?.type === 'message.start')
      const busy = await api(harness.base, '/api/git/review/create-pr', { method: 'POST', cookie, body: { path: repoRoot } })
      assert.equal(busy.status, 409)
      assert.equal(gh.calls().filter(call => call.startsWith('pr create')).length, 0)
      await socket.waitFor(frame => frame.params?.type === 'message.complete')

      const created = await api(harness.base, '/api/git/review/create-pr', { method: 'POST', cookie, body: { path: repoRoot } })
      assert.equal(created.status, 200)
      assert.deepEqual(created.json, { ok: true, url: 'https://github.com/o/r/pull/12' })
      assert.equal(
        execFileSync('git', ['rev-parse', 'feature'], { cwd: bare, encoding: 'utf8' }).trim(),
        execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8' }).trim(),
      )

      writeFileSync(join(gh.dir, 'pr.json'), JSON.stringify({ number: 12, url: 'https://github.com/o/r/pull/12', state: 'OPEN' }))
      const after = await api(harness.base, '/api/git/review/ship-info?path=' + enc(repoRoot), { cookie })
      assert.equal(after.json.ghReady, true)
      assert.equal(after.json.pr.number, 12)
      assert.equal(after.json.pr.state, 'OPEN')
    } finally {
      socket.ws.close()
    }
  } finally {
    await harness.gateway.close()
    await harness.facade.close()
    gh.restore()
    rmSync(repo, { recursive: true, force: true })
    rmSync(bare, { recursive: true, force: true })
  }
})

test('session search returns id, content and title matches on both listeners', async () => {
  const harness = await boot()
  try {
    harness.host.seed('sess-mock', [
      { type: 'user/message', seq: 1, time: Date.now(), data: { content: [{ type: 'text', text: 'please deploy alpha today' }] } },
    ])
    harness.host.seed('sess-second', [
      { type: 'user/message', seq: 1, time: Date.now(), data: { content: [{ type: 'text', text: 'alpha again' }] } },
    ])
    const cookie = await signIn(harness.base, harness.password)
    const socket = await openSocket(harness.base, cookie)
    try {
      await socket.waitFor(frame => frame.params?.type === 'gateway.ready')

      const found = await api(harness.base, '/api/sessions/search?q=alpha', { cookie })
      assert.equal(found.status, 200)
      assert.equal(found.json.results.length, 2)
      const hit = found.json.results.find(result => result.session_id === 'sess-mock')
      assert.equal(hit.title, 'Mock session')
      // DSH's search API exposes no author, and Hermex drops a snippet without a
      // role, so the host shape is honest: a row with no excerpt.
      assert.equal(hit.snippet, null)
      assert.equal(hit.role, null)
      assert.equal(hit.match_type, 'content')
      assert.equal(hit.lineage_root, 'sess-mock')
      assert.ok(hit.last_active > 0)

      // The Legacy listener carries the same matches as the webui session rows.
      const login = await api(harness.facadeBase, '/api/auth/login', { method: 'POST', body: { password: harness.password } })
      assert.equal(login.status, 200)
      const facadeCookie = login.headers.getSetCookie().map(cookie => cookie.split(';')[0]).join('; ')
      const legacy = await api(harness.facadeBase, '/api/sessions/search?q=alpha', { cookie: facadeCookie })
      assert.equal(legacy.status, 200)
      assert.equal(legacy.json.sessions.length, 2)
      assert.match(legacy.json.sessions[0].match_preview, /alpha/)
      assert.equal(legacy.json.count, 2)
      assert.equal(legacy.json.query, 'alpha')

      const empty = await api(harness.base, '/api/sessions/search?q=%20', { cookie })
      assert.equal(empty.status, 200)
      assert.deepEqual(empty.json, { results: [] })

      const one = await api(harness.base, '/api/sessions/search?q=alpha&limit=1', { cookie })
      assert.equal(one.json.results.length, 1)

      const byId = await api(harness.base, '/api/sessions/search?q=sess-sec', { cookie })
      assert.ok(byId.json.results.some(result => result.session_id === 'sess-second' && result.match_type === 'id'))

      const byTitle = await api(harness.base, '/api/sessions/search?q=session', { cookie })
      assert.ok(byTitle.json.results.some(result => result.match_type === 'title'))

      const noContent = await api(harness.base, '/api/sessions/search?q=alpha&content=false', { cookie })
      assert.equal(noContent.json.results.length, 0)

      // DSH has no session provenance: a source we cannot satisfy matches nothing.
      const cron = await api(harness.base, '/api/sessions/search?q=alpha&sources=cron', { cookie })
      assert.equal(cron.json.results.length, 0)
      const exclude = await api(harness.base, '/api/sessions/search?q=alpha&exclude_sources=cron', { cookie })
      assert.equal(exclude.json.results.length, 2)

      // The unimplemented collection endpoint still answers a plain 404.
      const stats = await api(harness.base, '/api/sessions/stats', { cookie })
      assert.equal(stats.status, 404)
    } finally {
      socket.ws.close()
    }
  } finally {
    await harness.gateway.close()
    await harness.facade.close()
  }
})

test('a turn publishes context-window and token usage', async () => {
  const harness = await boot()
  try {
    const cookie = await signIn(harness.base, harness.password)
    const socket = await openSocket(harness.base, cookie)
    try {
      await socket.waitFor(frame => frame.params?.type === 'gateway.ready')
      const submitted = await socket.call('prompt.submit', { session_id: 'sess-mock', text: 'telemetry please' })
      assert.equal(submitted.result.status, 'streaming')

      // The live frame arrives with the assistant message, before the turn ends.
      const live = await socket.waitFor(frame => frame.params?.type === 'session.usage')
      assert.deepEqual(live.params.payload.usage, {
        input: 1234, output: 56, context_used: 4321, context_max: 200000,
      })

      // The authoritative one rides on message.complete.
      const complete = await socket.waitFor(frame => frame.params?.type === 'message.complete')
      assert.equal(complete.params.payload.status, 'complete')
      assert.deepEqual(complete.params.payload.usage, {
        input: 1234, output: 56, context_used: 4321, context_max: 200000,
      })
    } finally {
      socket.ws.close()
    }
  } finally {
    await harness.gateway.close()
    await harness.facade.close()
  }
})

test('a turn without a usage measurement carries no usage field', async () => {
  const harness = await boot()
  try {
    harness.host.setSessionUsage({})
    const cookie = await signIn(harness.base, harness.password)
    const socket = await openSocket(harness.base, cookie)
    try {
      await socket.waitFor(frame => frame.params?.type === 'gateway.ready')
      await socket.call('prompt.submit', { session_id: 'sess-mock', text: 'no usage' })
      const complete = await socket.waitFor(frame => frame.params?.type === 'message.complete')
      assert.equal('usage' in complete.params.payload, false)
    } finally {
      socket.ws.close()
    }
  } finally {
    await harness.gateway.close()
    await harness.facade.close()
  }
})
test('Stop ends a running Task run through its session and keeps the schedule', async () => {
  const harness = await boot()
  try {
    const cookie = await signIn(harness.base, harness.password)
    const created = await api(harness.base, '/api/cron/jobs', { cookie, method: 'POST', body: { prompt: 'report', schedule: 'every 5m' } })
    const id = created.json.job_id

    // Idle: the list carries live_execution: null, and Stop is refused honestly.
    const idle = await api(harness.base, '/api/cron/jobs', { cookie })
    assert.equal(idle.json[0].live_execution, null)
    const nothing = await api(harness.base, '/api/cron/jobs/' + id + '/cancel?profile=default', { cookie, method: 'POST' })
    assert.equal(nothing.status, 200)
    assert.deepEqual(nothing.json, { cancelled: false, detail: 'This Task has no run in progress.' })

    // A run: the delivery's session is running.
    await api(harness.base, '/api/cron/jobs/' + id + '/trigger', { cookie, method: 'POST', body: {} })
    const session = (await harness.host.listSessions()).find(row => row.sessionId === 'sess-mock')
    session.running = true
    const live = await api(harness.base, '/api/cron/jobs', { cookie })
    assert.equal(live.json[0].live_execution.session_id, 'sess-mock')
    assert.equal(typeof live.json[0].fire_claim.at, 'string')

    const cancelled = []
    const cancel = harness.host.cancel.bind(harness.host)
    harness.host.cancel = async sessionId => {
      cancelled.push(sessionId)
      await cancel(sessionId)
      harness.host.seed(sessionId, [{ type: 'turn/end', seq: 9001, time: Date.now(), data: { turn: 1, reason: { kind: 'aborted', reason: { kind: 'user' } } } }])
    }
    const stopped = await api(harness.base, '/api/cron/jobs/' + id + '/cancel?profile=default', { cookie, method: 'POST' })
    assert.equal(stopped.status, 200)
    assert.deepEqual(stopped.json, { cancelled: true })
    assert.deepEqual(cancelled, ['sess-mock'])

    // The schedule stays; the run reads as stopped, with DSH's cause as the reason.
    const after = await api(harness.base, '/api/cron/jobs', { cookie })
    assert.equal(after.json.length, 1)
    assert.equal(after.json[0].enabled, true)
    assert.equal(after.json[0].live_execution, null)
    assert.equal(after.json[0].last_status, 'cancelled')
    assert.deepEqual(after.json[0].latest_execution, { status: 'cancelled', error: 'cancelled by the user' })
    const runs = await api(harness.base, '/api/cron/jobs/' + id + '/runs?limit=100', { cookie })
    assert.equal(runs.json.runs[0].title, 'CANCELLED · cancelled by the user')

    const missing = await api(harness.base, '/api/cron/jobs/nope/cancel', { cookie, method: 'POST' })
    assert.equal(missing.status, 404)
  } finally {
    await harness.gateway.close()
    await harness.facade.close()
  }
})

test('a Stop that lands after the run finished does not claim a stop', async () => {
  const harness = await boot()
  try {
    const cookie = await signIn(harness.base, harness.password)
    const created = await api(harness.base, '/api/cron/jobs', { cookie, method: 'POST', body: { prompt: 'report', schedule: 'every 5m' } })
    const id = created.json.job_id
    await api(harness.base, '/api/cron/jobs/' + id + '/trigger', { cookie, method: 'POST', body: {} })
    const session = (await harness.host.listSessions()).find(row => row.sessionId === 'sess-mock')
    session.running = true
    const cancel = harness.host.cancel.bind(harness.host)
    harness.host.cancel = async sessionId => {
      await cancel(sessionId)
      harness.host.seed(sessionId, [{ type: 'turn/end', seq: 9002, time: Date.now(), data: { turn: 1, reason: { kind: 'completed' } } }])
    }
    const stopped = await api(harness.base, '/api/cron/jobs/' + id + '/cancel', { cookie, method: 'POST' })
    assert.equal(stopped.json.cancelled, true)
    const after = await api(harness.base, '/api/cron/jobs', { cookie })
    assert.equal(after.json[0].last_status, undefined)
    assert.equal(after.json[0].latest_execution, undefined)
  } finally {
    await harness.gateway.close()
    await harness.facade.close()
  }
})

test('Missed runs: catch_up true/null is what DSH does, false is refused by key', async () => {
  const harness = await boot()
  try {
    const cookie = await signIn(harness.base, harness.password)
    const refused = await api(harness.base, '/api/cron/jobs', { cookie, method: 'POST', body: { prompt: 'p', schedule: 'every 5m', catch_up: false } })
    assert.equal(refused.status, 400)
    assert.match(refused.json.detail, /^catch_up: /)
    const created = await api(harness.base, '/api/cron/jobs', { cookie, method: 'POST', body: { prompt: 'p', schedule: 'every 5m', catch_up: true } })
    assert.equal(created.status, 200)
    const id = created.json.job_id
    // An edit of Missed runs alone answers the job unchanged.
    const same = await api(harness.base, '/api/cron/jobs/' + id, { cookie, method: 'PUT', body: { updates: { catch_up: null } } })
    assert.equal(same.status, 200)
    assert.equal(same.json.job_id, id)
    const skip = await api(harness.base, '/api/cron/jobs/' + id, { cookie, method: 'PUT', body: { updates: { name: 'X', catch_up: false } } })
    assert.equal(skip.status, 400)
    assert.match(skip.json.detail, /^catch_up: /)
    const listed = await api(harness.base, '/api/cron/jobs', { cookie })
    assert.notEqual(listed.json[0].name, 'X')
  } finally {
    await harness.gateway.close()
    await harness.facade.close()
  }
})

test('the Tasks screen lists, edits, runs and deletes schedules', async () => {
  const harness = await boot()
  try {
    const cookie = await signIn(harness.base, harness.password)
    const jobs = '/api/cron/jobs'
    const empty = await api(harness.base, jobs, { cookie })
    assert.equal(empty.status, 200)
    assert.deepEqual(empty.json, [])

    const created = await api(harness.base, jobs, { cookie, method: 'POST', body: {
      prompt: 'write the daily report', schedule: 'every 5m', name: 'Report',
      deliver: 'local', skills: [], model: '', provider: '',
    } })
    assert.equal(created.status, 200)
    const id = created.json.job_id
    assert.match(id, /^sched-/)
    assert.equal(created.json.name, 'Report')
    assert.equal(created.json.schedule_display, 'Every 5m')
    assert.equal(created.json.enabled, true)
    assert.equal(typeof created.json.next_run_at, 'string')

    const listed = await api(harness.base, jobs, { cookie })
    assert.equal(listed.json.length, 1)

    const updated = await api(harness.base, '/api/cron/jobs/' + id, { cookie, method: 'PUT', body: {
      updates: { prompt: 'new prompt', name: 'Renamed' },
    } })
    assert.equal(updated.status, 200)
    assert.equal(updated.json.prompt, 'new prompt')
    assert.equal(updated.json.name, 'Renamed')

    const paused = await api(harness.base, '/api/cron/jobs/' + id + '/pause', { cookie, method: 'POST', body: {} })
    assert.equal(paused.json.enabled, false)
    assert.equal(paused.json.state, 'paused')
    const resumed = await api(harness.base, '/api/cron/jobs/' + id + '/resume', { cookie, method: 'POST', body: {} })
    assert.equal(resumed.json.enabled, true)

    const triggered = await api(harness.base, '/api/cron/jobs/' + id + '/trigger', { cookie, method: 'POST', body: {} })
    assert.equal(triggered.status, 200)
    assert.equal(typeof triggered.json.last_run_at, 'string')

    const runs = await api(harness.base, '/api/cron/jobs/' + id + '/runs?limit=100', { cookie })
    assert.equal(runs.status, 200)
    assert.equal(runs.json.runs.length, 1)
    assert.equal(runs.json.runs[0].id, 'sess-mock')

    const targets = await api(harness.base, '/api/cron/delivery-targets', { cookie })
    assert.equal(targets.status, 200)
    assert.equal(targets.json.targets[0].id, 'local')

    const badSchedule = await api(harness.base, jobs, { cookie, method: 'POST', body: { prompt: 'x', schedule: 'whenever' } })
    assert.equal(badSchedule.status, 400)
    assert.match(badSchedule.json.detail, /schedule must be/)
    const badModel = await api(harness.base, jobs, { cookie, method: 'POST', body: { prompt: 'x', schedule: 'every 5m', model: 'deepseek-v4-pro' } })
    assert.equal(badModel.status, 400)
    assert.match(badModel.json.detail, /Model and provider/)
    // A DSH schedule/input-invalid refusal reaches the editor as a 400 detail.
    const refused = await api(harness.base, jobs, { cookie, method: 'POST', body: { prompt: 'reject me', schedule: 'every 5m' } })
    assert.equal(refused.status, 400)
    assert.match(refused.json.detail, /title must be/)

    const deleted = await api(harness.base, '/api/cron/jobs/' + id, { cookie, method: 'DELETE' })
    assert.equal(deleted.status, 200)
    assert.equal(deleted.json.ok, true)
    const after = await api(harness.base, jobs, { cookie })
    assert.deepEqual(after.json, [])

    const missing = await api(harness.base, '/api/cron/jobs/nope/trigger', { cookie, method: 'POST', body: {} })
    assert.equal(missing.status, 404)
  } finally {
    await harness.gateway.close()
    await harness.facade.close()
  }
})

test('Memory shows the global AGENTS.md and saves MEMORY.md', async () => {
  const harness = await boot()
  try {
    writeFileSync(join(harness.dir, 'AGENTS.md'), '# Memory\n\nBe nice.\n')
    const cookie = await signIn(harness.base, harness.password)

    const socket = await openSocket(harness.base, cookie)
    try {
      await socket.waitFor(frame => frame.params?.type === 'gateway.ready')
      const listed = await socket.call('profiles.list', { include_sessions: false })
      assert.ok(listed.result.profiles[0].path.startsWith('/'), 'the Profile path is absolute')
    } finally {
      socket.ws.close()
    }

    const config = await api(harness.base, '/api/config?profile=default', { cookie })
    assert.equal(config.status, 200)
    assert.equal(config.json.memory.memory_enabled, true)
    assert.equal(config.json.memory.user_profile_enabled, false)

    const soul = await api(harness.base, '/api/profiles/default/soul', { cookie })
    assert.deepEqual(soul.json, { content: '', exists: false })

    const memoryPath = encodeURIComponent('dsh://memory/memories/MEMORY.md')
    const read = await api(harness.base, '/api/files/read?path=' + memoryPath, { cookie })
    assert.equal(read.status, 200)
    assert.equal(memoryText(read.json.data_url), '# Memory\n\nBe nice.\n')

    // The Memory screen saves MEMORY.md through the managed file route; it is
    // the global AGENTS.md, written atomically and readable back through the
    // same route.
    const write = await api(harness.base, '/api/files/upload', { cookie, method: 'POST', body: {
      path: 'dsh://memory/memories/MEMORY.md', overwrite: true, data_url: textDataUrl('# Memory\n\nBe kind.\n'),
    } })
    assert.equal(write.status, 200)
    assert.deepEqual(write.json, { ok: true })
    const saved = await api(harness.base, '/api/files/read?path=' + memoryPath, { cookie })
    assert.equal(saved.status, 200)
    assert.equal(memoryText(saved.json.data_url), '# Memory\n\nBe kind.\n')
    assert.equal(readFileSync(join(harness.dir, 'AGENTS.md'), 'utf8'), '# Memory\n\nBe kind.\n')
    assert.equal(statSync(join(harness.dir, 'AGENTS.md')).mode & 0o777, 0o600, 'the memory file is private')
    assert.deepEqual(readdirSync(harness.dir).filter(name => name.startsWith('.AGENTS.md.')), [], 'no temp file is left behind')

    // An emptied editor is a real save: it clears the file.
    const clear = await api(harness.base, '/api/files/upload', { cookie, method: 'POST', body: {
      path: 'dsh://memory/memories/MEMORY.md', overwrite: true, data_url: 'data:text/plain;base64,',
    } })
    assert.equal(clear.status, 200)
    assert.deepEqual(clear.json, { ok: true })
    const cleared = await api(harness.base, '/api/files/read?path=' + memoryPath, { cookie })
    assert.equal(cleared.status, 200)
    assert.equal(memoryText(cleared.json.data_url), '')

    const soulWrite = await api(harness.base, '/api/profiles/default/soul', { cookie, method: 'PUT', body: { content: 'x' } })
    assert.equal(soulWrite.status, 400)

    rmSync(join(harness.dir, 'AGENTS.md'))
    const missing = await api(harness.base, '/api/files/read?path=' + memoryPath, { cookie })
    assert.equal(missing.status, 404)
  } finally {
    await harness.gateway.close()
    await harness.facade.close()
  }
})

test('Memory saves stay on MEMORY.md and refuse bad bodies', async () => {
  const harness = await boot()
  try {
    const cookie = await signIn(harness.base, harness.password)
    const upload = body => api(harness.base, '/api/files/upload', { cookie, method: 'POST', body })

    // USER.md is hidden on this host and every other path is not a file the app
    // may write, so only MEMORY.md's managed path reaches the disk.
    const user = await upload({ path: 'dsh://memory/memories/USER.md', overwrite: true, data_url: textDataUrl('hi') })
    assert.equal(user.status, 404)
    const otherMemory = await upload({ path: 'dsh://memory/memories/OTHER.md', overwrite: true, data_url: textDataUrl('hi') })
    assert.equal(otherMemory.status, 404)
    const arbitrary = await upload({ path: '/tmp/not-memory.txt', overwrite: true, data_url: textDataUrl('hi') })
    assert.equal(arbitrary.status, 404)

    // A body with no usable path is malformed rather than a request for another
    // file; a non-string path is malformed too.
    const noPath = await upload({ overwrite: true, data_url: textDataUrl('hi') })
    assert.equal(noPath.status, 400)
    const badPath = await upload({ path: 7, overwrite: true, data_url: textDataUrl('hi') })
    assert.equal(badPath.status, 400)

    // Malformed bodies are refused, and the file they would have replaced stays.
    writeFileSync(join(harness.dir, 'AGENTS.md'), 'keep me\n')
    for (const dataUrl of [undefined, 'not a data url', 'data:text/plain,hi', 'data:text/markdown;base64,aGk=', 'data:text/plain;base64,!!!', 'data:text/plain;base64,//79']) {
      const refused = await upload({ path: 'dsh://memory/memories/MEMORY.md', overwrite: true, data_url: dataUrl })
      assert.equal(refused.status, 400, String(dataUrl))
    }
    // The cap is 2 MiB; one byte more is refused and does not touch the file.
    const oversized = 'data:text/plain;base64,' + Buffer.alloc(2 * 1024 * 1024 + 1, 0x61).toString('base64')
    const tooBig = await upload({ path: 'dsh://memory/memories/MEMORY.md', overwrite: true, data_url: oversized })
    assert.equal(tooBig.status, 400)
    assert.equal(readFileSync(join(harness.dir, 'AGENTS.md'), 'utf8'), 'keep me\n')
  } finally {
    await harness.gateway.close()
    await harness.facade.close()
  }
})

test('Memory saves honour overwrite:false', async () => {
  const harness = await boot()
  try {
    const cookie = await signIn(harness.base, harness.password)
    const memoryPath = 'dsh://memory/memories/MEMORY.md'
    const upload = body => api(harness.base, '/api/files/upload', {
      cookie,
      method: 'POST',
      body: { path: memoryPath, ...body },
    })

    // A create-only save over an existing file is a conflict and changes nothing.
    writeFileSync(join(harness.dir, 'AGENTS.md'), 'old memory\n')
    const refused = await upload({ overwrite: false, data_url: textDataUrl('new memory\n') })
    assert.equal(refused.status, 409)
    assert.match(refused.json.detail, /already exists/)
    assert.equal(readFileSync(join(harness.dir, 'AGENTS.md'), 'utf8'), 'old memory\n')

    // overwrite:true replaces it, and so does an omitted flag (the older
    // contract, which always replaced).
    const replaced = await upload({ overwrite: true, data_url: textDataUrl('new memory\n') })
    assert.equal(replaced.status, 200)
    assert.deepEqual(replaced.json, { ok: true })
    assert.equal(readFileSync(join(harness.dir, 'AGENTS.md'), 'utf8'), 'new memory\n')
    const bare = await upload({ data_url: textDataUrl('no flag\n') })
    assert.equal(bare.status, 200)
    assert.equal(readFileSync(join(harness.dir, 'AGENTS.md'), 'utf8'), 'no flag\n')

    // A create-only save with no file writes it, privately.
    rmSync(join(harness.dir, 'AGENTS.md'))
    const created = await upload({ overwrite: false, data_url: textDataUrl('first memory\n') })
    assert.equal(created.status, 200)
    assert.deepEqual(created.json, { ok: true })
    assert.equal(readFileSync(join(harness.dir, 'AGENTS.md'), 'utf8'), 'first memory\n')
    assert.equal(statSync(join(harness.dir, 'AGENTS.md')).mode & 0o777, 0o600)
  } finally {
    await harness.gateway.close()
    await harness.facade.close()
  }
})

test('the 24-hour Usage window passes days=1 to every read', async () => {
  const harness = await boot()
  try {
    const cookie = await signIn(harness.base, harness.password)
    const seen = []
    const usageReport = harness.host.usageReport.bind(harness.host)
    harness.host.usageReport = async days => { seen.push(days); return usageReport(days) }
    const usage = await api(harness.base, '/api/analytics/usage?days=1&profile=default', { cookie })
    assert.equal(usage.status, 200)
    assert.equal(usage.json.period_days, 1)
    const models = await api(harness.base, '/api/analytics/models?days=1&profile=default', { cookie })
    assert.equal(models.json.period_days, 1)
    assert.deepEqual(seen, [1, 1])
    const socket = await openSocket(harness.base, cookie)
    try {
      await socket.waitFor(frame => frame.params?.type === 'gateway.ready')
      const counts = await socket.call('insights.get', { days: 1, profile: 'default' })
      assert.deepEqual(counts.result, { messages: 0 })
    } finally {
      socket.ws.close()
    }
  } finally {
    await harness.gateway.close()
    await harness.facade.close()
  }
})

test('the Usage screen reads token analytics and the message count', async () => {
  const harness = await boot()
  try {
    const cookie = await signIn(harness.base, harness.password)
    const usage = await api(harness.base, '/api/analytics/usage?days=30&profile=default', { cookie })
    assert.equal(usage.status, 200)
    assert.deepEqual(usage.json.totals, { total_input: 1200, total_output: 300, total_cache_read: 100, total_sessions: 2, total_estimated_cost: 0.42 })
    assert.equal(usage.json.period_days, 30)
    assert.equal(usage.json.daily[0].day, '2026-11-07')
    assert.equal(usage.json.daily[0].estimated_cost, 0.42)

    const models = await api(harness.base, '/api/analytics/models?days=30&profile=default', { cookie })
    assert.equal(models.status, 200)
    assert.equal(models.json.models[0].model, 'deepseek-v4-pro')
    assert.equal(models.json.models[0].estimated_cost, 0.42)

    const socket = await openSocket(harness.base, cookie)
    try {
      await socket.waitFor(frame => frame.params?.type === 'gateway.ready')
      const counts = await socket.call('insights.get', { days: 30, profile: 'default' })
      assert.deepEqual(counts.result, { messages: 0 })
    } finally {
      socket.ws.close()
    }
  } finally {
    await harness.gateway.close()
    await harness.facade.close()
  }
})

test('the Skills screen lists skills and opens SKILL.md read-only', async () => {
  const harness = await boot()
  try {
    const cookie = await signIn(harness.base, harness.password)
    const list = await api(harness.base, '/api/skills', { cookie })
    assert.equal(list.status, 200)
    assert.ok(Array.isArray(list.json))
    assert.equal(list.json[0].name, 'demo-skill')
    assert.equal(list.json[0].enabled, true)

    const detail = await api(harness.base, '/api/skills/content?name=demo-skill', { cookie })
    assert.equal(detail.status, 200)
    assert.equal(detail.json.content, '# Demo skill\n')
    assert.equal(detail.json.path, '/virtual/demo-skill/SKILL.md')

    const missing = await api(harness.base, '/api/skills/content?name=nope', { cookie })
    assert.equal(missing.status, 404)
    assert.match(missing.json.detail, /not found/)

    const toggle = await api(harness.base, '/api/skills/toggle', { cookie, method: 'PUT', body: { name: 'demo-skill', enabled: false } })
    assert.equal(toggle.status, 400)
    assert.match(toggle.json.detail, /cannot be disabled/)
  } finally {
    await harness.gateway.close()
    await harness.facade.close()
  }
})

test('session.active_list reports a working turn and an open request, live', async () => {
  const harness = await boot()
  harness.host.setTurnDelay(3000)
  try {
    const cookie = await signIn(harness.base, harness.password)
    const socket = await openSocket(harness.base, cookie)
    try {
      await socket.waitFor(frame => frame.params?.type === 'gateway.ready')
      /** How many list-refresh frames the socket has seen. */
      const changes = () => socket.frames.filter(frame => frame.params?.type === 'sessions.changed').length

      // An idle session is left out of the live list, not listed as idle.
      const idle = await socket.call('session.active_list', {})
      assert.deepEqual(idle.result, { sessions: [] })
      assert.equal(changes(), 0, 'an idle list has nothing to announce')

      const submitted = await socket.call('prompt.submit', { session_id: 'sess-mock', text: 'stay busy' })
      assert.equal(submitted.result.status, 'streaming')
      await socket.waitFor(frame => frame.params?.type === 'message.start')
      // Starting a turn announces the change, so the list re-reads at once.
      await socket.waitFor(frame => frame.params?.type === 'sessions.changed')
      assert.equal(changes(), 1)

      const streaming = await socket.call('session.active_list', {})
      assert.deepEqual(streaming.result.sessions, [{ session_key: 'sess-mock', status: 'streaming' }])

      // An approval is the "needs you" state the list draws as Input.
      const approval = harness.host.simulateApproval('sess-mock', { command: 'bash', description: 'Run npm test' })
      await socket.waitFor(frame => frame.method === 'approval')
      assert.equal(changes(), 2, 'opening a request announces it')
      const waiting = await socket.call('session.active_list', {})
      assert.deepEqual(waiting.result.sessions, [{ session_key: 'sess-mock', status: 'waiting' }])

      // Answering it settles the request: the turn is Working again.
      const answered = await socket.call('approval.respond', {
        session_id: 'sess-mock', request_id: approval.approval_id, choice: 'once',
      })
      assert.equal(answered.result.resolved, 1)
      assert.equal(changes(), 3, 'settling a request announces it')
      const resumed = await socket.call('session.active_list', {})
      assert.deepEqual(resumed.result.sessions, [{ session_key: 'sess-mock', status: 'streaming' }])

      // A clarification is the same card family and the same Input state.
      harness.host.simulateClarification('sess-mock', { question: 'Which database?' })
      const card = await socket.waitFor(frame => frame.method === 'clarify')
      assert.equal(changes(), 4, 'opening a question announces it')
      const asked = await socket.call('session.active_list', {})
      assert.deepEqual(asked.result.sessions, [{ session_key: 'sess-mock', status: 'waiting' }])

      const requestAnswer = await socket.call('request.answer', { id: card.id, result: { answer: 'SQLite' } })
      assert.equal(requestAnswer.result.status, 'ok')
      assert.equal(changes(), 5, 'answering a question announces it')

      // The turn ends: one more announcement, and the session leaves the list.
      await socket.waitFor(frame => frame.params?.type === 'message.complete', 8000)
      const before = changes()
      const deadline = Date.now() + 2000
      while (changes() === before && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 10))
      assert.equal(changes(), 6, 'ending a turn announces it')
      const finished = await socket.call('session.active_list', {})
      assert.deepEqual(finished.result, { sessions: [] })

      // The refresh is a live notice, not session history: it takes no
      // sequence number and is not part of session.events.since.
      const replay = await socket.call('session.events.since', { session_id: 'sess-mock', last_seen: 0 })
      assert.equal(replay.result.events.some(event => event.type === 'sessions.changed'), false)
    } finally {
      socket.ws.close()
    }
  } finally {
    await harness.gateway.close()
    await harness.facade.close()
  }
})

test('session.active_list names a promoted draft by its chat id and stored session id', async () => {
  const harness = await boot()
  harness.host.setTurnDelay(2000)
  try {
    const cookie = await signIn(harness.base, harness.password)
    const socket = await openSocket(harness.base, cookie)
    try {
      await socket.waitFor(frame => frame.params?.type === 'gateway.ready')
      const created = await socket.call('session.create', { profile: 'default' })
      const chatId = created.result.session_id
      assert.match(chatId, /^dsh-draft-/)

      await socket.call('prompt.submit', { session_id: chatId, text: 'from a draft' })
      await socket.waitFor(frame => frame.params?.type === 'message.start')

      // The draft's first prompt creates the DSH session. Its row is listed by
      // that stored id, and the list matches a live state by exactly that key,
      // while the open chat keeps speaking the draft id it already holds.
      const list = await socket.call('session.list', { profile: 'default' })
      const storedId = list.result.sessions.map(row => row.id).find(id => id !== 'sess-mock')
      assert.ok(typeof storedId === 'string' && storedId.length > 0, 'the draft must have created a session')

      const active = await socket.call('session.active_list', {})
      assert.deepEqual(active.result.sessions, [
        { session_key: chatId, status: 'streaming' },
        { session_key: storedId, status: 'streaming' },
      ])
    } finally {
      socket.ws.close()
    }
  } finally {
    await harness.gateway.close()
    await harness.facade.close()
  }
})

test('session.active_list shows starting between prompt.submit accepting and the live turn', async () => {
  const harness = await boot()
  harness.host.setTurnDelay(1200)
  try {
    const cookie = await signIn(harness.base, harness.password)
    const socket = await openSocket(harness.base, cookie)
    try {
      await socket.waitFor(frame => frame.params?.type === 'gateway.ready')
      // Widen the runner's start window deterministically: infoPayload reads the
      // session list between the facade accepting the turn and active.set.
      const listSessions = harness.host.listSessions.bind(harness.host)
      harness.host.listSessions = async () => {
        await new Promise(resolve => setTimeout(resolve, 250))
        return listSessions()
      }

      const submitted = socket.call('prompt.submit', { session_id: 'sess-mock', text: 'start me' })
      // A status read during the gap must say starting, not nothing.
      let row
      const deadline = Date.now() + 3000
      while (row === undefined && Date.now() < deadline) {
        const reply = await socket.call('session.active_list', {})
        row = reply.result.sessions.find(item => item.session_key === 'sess-mock')
        if (row === undefined) await new Promise(resolve => setTimeout(resolve, 5))
      }
      assert.deepEqual(row, { session_key: 'sess-mock', status: 'starting' })

      const accepted = await submitted
      assert.equal(accepted.result.status, 'streaming')
      // The live turn replaces the start window; it must not read as starting.
      const live = await socket.call('session.active_list', {})
      assert.deepEqual(live.result.sessions, [{ session_key: 'sess-mock', status: 'streaming' }])

      // Completion removes the row entirely.
      await socket.waitFor(frame => frame.params?.type === 'message.complete')
      const finished = await socket.call('session.active_list', {})
      assert.deepEqual(finished.result, { sessions: [] })
    } finally {
      socket.ws.close()
    }
  } finally {
    await harness.gateway.close()
    await harness.facade.close()
  }
})

test('a rejected submit leaves no starting row and never wedges the runner', async () => {
  const harness = await boot()
  harness.host.setTurnDelay(30)
  try {
    const cookie = await signIn(harness.base, harness.password)
    const socket = await openSocket(harness.base, cookie)
    try {
      await socket.waitFor(frame => frame.params?.type === 'gateway.ready')

      // Refused before the runner is touched.
      const blank = await socket.call('prompt.submit', { session_id: 'sess-mock', text: '   ' })
      assert.equal(blank.error.code, -32602)
      assert.equal(harness.gateway.runner.isStarting('sess-mock'), false)
      assert.deepEqual((await socket.call('session.active_list', {})).result, { sessions: [] })

      // Refused by the host after the runner entered the start window: the
      // starting state is dropped on the failure path instead of leaking.
      const call = harness.gateway.backend.call.bind(harness.gateway.backend)
      harness.gateway.backend.call = async (method, path, options) => {
        if (method === 'POST' && path === '/api/chat/start') {
          return { status: 500, json: { detail: 'provider refused' } }
        }
        return call(method, path, options)
      }
      const failed = await socket.call('prompt.submit', { session_id: 'sess-mock', text: 'refuse me' })
      assert.equal(failed.error.code, -32000)
      assert.match(String(failed.error.message), /provider refused/i)
      assert.equal(harness.gateway.runner.isStarting('sess-mock'), false)
      assert.equal(harness.gateway.runner.starting.size, 0)
      assert.deepEqual((await socket.call('session.active_list', {})).result, { sessions: [] })
      harness.gateway.backend.call = call

      // A leaked marker would queue this submit behind a phantom start instead.
      const accepted = await socket.call('prompt.submit', { session_id: 'sess-mock', text: 'try again' })
      assert.equal(accepted.result.status, 'streaming')
      await socket.waitFor(frame => frame.params?.type === 'message.complete')
      assert.deepEqual((await socket.call('session.active_list', {})).result, { sessions: [] })
    } finally {
      socket.ws.close()
    }
  } finally {
    await harness.gateway.close()
    await harness.facade.close()
  }
})








test('dictation transcribes one recording to the recognized text', async () => {
  const harness = await boot()
  try {
    const cookie = await signIn(harness.base, harness.password)
    // The mock host stands in for the recognizer. DSH's WAV intake rule lives
    // in the real speech controller, so this route only carries bytes and text.
    const audio = Buffer.from('RIFF....WAVEfmt ')
    for (const body of [
      { data_url: 'data:audio/wav;base64,' + audio.toString('base64'), mime_type: 'audio/wav' },
      { data_url: 'data:audio/wav;base64,' + audio.toString('base64') },
    ]) {
      const reply = await api(harness.base, '/api/audio/transcribe?profile=default', { method: 'POST', cookie, body })
      assert.equal(reply.status, 200)
      assert.deepEqual(reply.json, { ok: true, transcript: 'Mock transcript', provider: 'mock' })
    }
  } finally {
    await harness.gateway.close()
    await harness.facade.close()
  }
})

test('dictation refuses malformed audio without calling the recognizer', async () => {
  const harness = await boot()
  try {
    const cookie = await signIn(harness.base, harness.password)
    let spoken = 0
    harness.host.transcribe = async () => { spoken += 1; return { text: 'unused' } }
    const cases = [
      ['absent data_url', { mime_type: 'audio/wav' }],
      ['not a data URL', { data_url: 'not-a-data-url', mime_type: 'audio/wav' }],
      ['not audio', { data_url: 'data:text/plain;base64,aGk=', mime_type: 'text/plain' }],
      ['mime_type mismatch', { data_url: 'data:audio/wav;base64,eA==', mime_type: 'audio/m4a' }],
      ['empty payload', { data_url: 'data:audio/wav;base64,', mime_type: 'audio/wav' }],
    ]
    for (const [name, body] of cases) {
      const reply = await api(harness.base, '/api/audio/transcribe', { method: 'POST', cookie, body })
      assert.equal(reply.status, 400, name + ' must be refused')
      assert.equal(typeof reply.json.detail, 'string', name + ' carries a detail')
      assert.ok(reply.json.detail.length > 0)
      assert.equal('transcript' in reply.json, false, name + ' must not carry a transcript')
    }
    assert.equal(spoken, 0, 'a malformed data_url never reaches the recognizer')
  } finally {
    await harness.gateway.close()
    await harness.facade.close()
  }
})

test('dictation reports an unknown profile as 404', async () => {
  const harness = await boot()
  try {
    const cookie = await signIn(harness.base, harness.password)
    const reply = await api(harness.base, '/api/audio/transcribe?profile=ghost', {
      method: 'POST',
      cookie,
      body: { data_url: 'data:audio/wav;base64,eA==', mime_type: 'audio/wav' },
    })
    assert.equal(reply.status, 404)
    assert.equal(typeof reply.json.detail, 'string')
  } finally {
    await harness.gateway.close()
    await harness.facade.close()
  }
})

test('dictation refuses when the host has no speech service', async () => {
  const harness = await boot()
  try {
    const cookie = await signIn(harness.base, harness.password)
    const recording = { data_url: 'data:audio/wav;base64,eA==', mime_type: 'audio/wav' }
    // A composition without the speech Remote, then the gateway's own
    // dispatch failure for one that is mounted elsewhere.
    for (const failure of [
      undefined,
      Object.assign(new Error('no active Remote method exports this endpoint'), { code: 'gateway/invocation-unavailable' }),
    ]) {
      if (failure === undefined) harness.host.transcribe = undefined
      else harness.host.transcribe = async () => { throw failure }
      const reply = await api(harness.base, '/api/audio/transcribe', { method: 'POST', cookie, body: recording })
      assert.equal(reply.status, 400)
      assert.equal(reply.json.detail, 'Speech-to-text is not available on this host')
      assert.equal('transcript' in reply.json, false)
    }
  } finally {
    await harness.gateway.close()
    await harness.facade.close()
  }
})

test('dictation refuses when no recognizer is configured', async () => {
  const harness = await boot()
  try {
    const cookie = await signIn(harness.base, harness.password)
    harness.host.transcribe = async () => {
      throw Object.assign(new Error('Speech provider is unavailable: default'), {
        code: 'speech/transcription-failed',
        details: { reason: 'Speech provider is unavailable: default' },
      })
    }
    const reply = await api(harness.base, '/api/audio/transcribe', {
      method: 'POST',
      cookie,
      body: { data_url: 'data:audio/wav;base64,eA==', mime_type: 'audio/wav' },
    })
    assert.equal(reply.status, 400)
    assert.equal(reply.json.detail, 'Speech provider is unavailable: default')
    assert.equal('transcript' in reply.json, false)
  } finally {
    await harness.gateway.close()
    await harness.facade.close()
  }
})

test('dictation forwards the speech controller refusal for unsupported audio', async () => {
  const harness = await boot()
  try {
    const cookie = await signIn(harness.base, harness.password)
    harness.host.transcribe = async () => {
      throw Object.assign(new Error('Audio must be a canonical 16 kHz mono PCM16 WAV recording'), {
        code: 'speech/invalid-audio',
        details: { reason: 'encoding-or-size' },
      })
    }
    // A WAV that still fails DSH's canonical-shape check (wrong rate, depth or
    // length): the refusal must reach the composer verbatim.
    const reply = await api(harness.base, '/api/audio/transcribe', {
      method: 'POST',
      cookie,
      body: { data_url: 'data:audio/wav;base64,eA==', mime_type: 'audio/wav' },
    })
    assert.equal(reply.status, 400)
    assert.match(reply.json.detail, /canonical 16 kHz mono PCM16 WAV/)
    assert.equal('transcript' in reply.json, false)
  } finally {
    await harness.gateway.close()
    await harness.facade.close()
  }
})

test('dictation answers an unexpected failure as a 500 with no transcript', async () => {
  const harness = await boot()
  try {
    const cookie = await signIn(harness.base, harness.password)
    harness.host.transcribe = async () => { throw new Error('unexpected host explosion') }
    const reply = await api(harness.base, '/api/audio/transcribe', {
      method: 'POST',
      cookie,
      body: { data_url: 'data:audio/wav;base64,eA==', mime_type: 'audio/wav' },
    })
    assert.equal(reply.status, 500)
    assert.deepEqual(reply.json, { detail: 'Transcription failed' })
  } finally {
    await harness.gateway.close()
    await harness.facade.close()
  }
})

test('dictation passes a WAV recording through without converting it', async () => {
  let conversions = 0
  const harness = await boot({ convertAudio: async () => { conversions += 1; return Buffer.from('unused') } })
  try {
    const cookie = await signIn(harness.base, harness.password)
    const reply = await api(harness.base, '/api/audio/transcribe?profile=default', {
      method: 'POST',
      cookie,
      body: { data_url: 'data:audio/wav;base64,' + Buffer.from('RIFF....WAVEfmt ').toString('base64'), mime_type: 'audio/wav' },
    })
    assert.equal(reply.status, 200)
    assert.deepEqual(reply.json, { ok: true, transcript: 'Mock transcript', provider: 'mock' })
    assert.equal(conversions, 0, 'a WAV recording is already in the intake shape')
  } finally {
    await harness.gateway.close()
    await harness.facade.close()
  }
})

test('dictation converts a compressed recording to WAV before the speech call', async () => {
  const calls = []
  const wav = Buffer.from('RIFF converted 16 kHz mono PCM16 WAV')
  const harness = await boot({
    convertAudio: async (bytes, options) => {
      calls.push({ bytes, options })
      return wav
    },
  })
  let received
  harness.host.transcribe = async request => {
    received = Buffer.from(request.audioBase64, 'base64')
    return { text: 'converted dictation', provider: 'mock' }
  }
  try {
    const cookie = await signIn(harness.base, harness.password)
    for (const mime of ['audio/m4a', 'audio/mp4', 'audio/aac']) {
      calls.length = 0
      received = undefined
      const recording = Buffer.from('fake ' + mime + ' bytes')
      const reply = await api(harness.base, '/api/audio/transcribe?profile=default', {
        method: 'POST',
        cookie,
        body: { data_url: 'data:' + mime + ';base64,' + recording.toString('base64'), mime_type: mime },
      })
      assert.equal(reply.status, 200, mime + ' must transcribe')
      assert.deepEqual(reply.json, { ok: true, transcript: 'converted dictation', provider: 'mock' })
      assert.equal(calls.length, 1, mime + ' is converted exactly once')
      assert.deepEqual(calls[0].bytes, recording, 'the converter receives the recorded bytes')
      assert.equal(calls[0].options.mime, mime)
      assert.deepEqual(received, wav, 'the speech Remote only ever sees WAV bytes')
    }
  } finally {
    await harness.gateway.close()
    await harness.facade.close()
  }
})

test('dictation refuses compressed audio when the host has no converter', async () => {
  let spoken = 0
  const harness = await boot({
    convertAudio: async () => {
      throw Object.assign(new Error('no audio converter is installed (afconvert or ffmpeg is required)'), { code: 'dictation/no-converter' })
    },
  })
  harness.host.transcribe = async () => { spoken += 1; return { text: 'unused' } }
  try {
    const cookie = await signIn(harness.base, harness.password)
    const reply = await api(harness.base, '/api/audio/transcribe', {
      method: 'POST',
      cookie,
      body: { data_url: 'data:audio/m4a;base64,eA==', mime_type: 'audio/m4a' },
    })
    assert.equal(reply.status, 400)
    assert.match(reply.json.detail, /no audio converter/)
    assert.equal('transcript' in reply.json, false)
    assert.equal(spoken, 0, 'compressed bytes never reach the speech Remote')
  } finally {
    await harness.gateway.close()
    await harness.facade.close()
  }
})

test('dictation refuses when the conversion itself fails', async () => {
  let spoken = 0
  const harness = await boot({ convertAudio: async () => { throw new Error('afconvert exited 1') } })
  harness.host.transcribe = async () => { spoken += 1; return { text: 'unused' } }
  try {
    const cookie = await signIn(harness.base, harness.password)
    const reply = await api(harness.base, '/api/audio/transcribe', {
      method: 'POST',
      cookie,
      body: { data_url: 'data:audio/m4a;base64,eA==', mime_type: 'audio/m4a' },
    })
    assert.equal(reply.status, 400)
    assert.match(reply.json.detail, /could not be converted/)
    assert.equal('transcript' in reply.json, false)
    assert.equal(spoken, 0)
  } finally {
    await harness.gateway.close()
    await harness.facade.close()
  }
})

test('command.dispatch runs the host goal command and answers exec', async () => {
  const harness = await boot()
  try {
    const cookie = await signIn(harness.base, harness.password)
    const forwarded = []
    harness.host.executeCommand = async input => {
      forwarded.push(input)
      return { commandId: 'cmd-1', result: { kind: 'success', text: 'Goal created\nStatus: active' } }
    }
    const socket = await openSocket(harness.base, cookie)
    try {
      const reply = await socket.call('command.dispatch', { name: 'goal', arg: 'ship the facade', session_id: 'sess-mock' })
      assert.equal(reply.error, undefined)
      assert.deepEqual(reply.result, { type: 'exec', output: 'Goal created\nStatus: active' })
      const bare = await socket.call('command.dispatch', { name: 'goal', arg: '', session_id: 'sess-mock' })
      assert.equal(bare.error, undefined)
      assert.deepEqual(forwarded, [
        { sessionId: 'sess-mock', line: '/goal ship the facade' },
        { sessionId: 'sess-mock', line: '/goal' },
      ])
    } finally {
      socket.ws.close()
    }
  } finally {
    await harness.gateway.close()
    await harness.facade.close()
  }
})

test('command.dispatch reports a refused goal command with the host wording', async () => {
  const harness = await boot()
  try {
    const cookie = await signIn(harness.base, harness.password)
    harness.host.executeCommand = async () => ({
      commandId: 'cmd-1',
      result: { kind: 'error', text: 'A goal is already active. Use /goal clear before replacing it.' },
    })
    const socket = await openSocket(harness.base, cookie)
    try {
      const reply = await socket.call('command.dispatch', { name: 'goal', arg: 'new objective', session_id: 'sess-mock' })
      assert.equal(reply.error.code, -32000)
      assert.equal(reply.error.message, 'A goal is already active. Use /goal clear before replacing it.')
      assert.equal(reply.result, undefined)
    } finally {
      socket.ws.close()
    }
  } finally {
    await harness.gateway.close()
    await harness.facade.close()
  }
})

test('command.dispatch refuses an unknown command and a host without the service', async () => {
  const harness = await boot()
  try {
    const cookie = await signIn(harness.base, harness.password)
    const socket = await openSocket(harness.base, cookie)
    try {
      harness.host.executeCommand = async () => undefined
      const unknown = await socket.call('command.dispatch', { name: 'goal', arg: 'x', session_id: 'sess-mock' })
      assert.equal(unknown.error.code, -32000)
      assert.match(unknown.error.message, /Unknown command: \/goal/)
      harness.host.executeCommand = undefined
      const missing = await socket.call('command.dispatch', { name: 'goal', arg: 'x', session_id: 'sess-mock' })
      assert.equal(missing.error.code, -32000)
      assert.match(missing.error.message, /not available on this host/)
    } finally {
      socket.ws.close()
    }
  } finally {
    await harness.gateway.close()
    await harness.facade.close()
  }
})

test('session.control.read reports the goal and no loop or heartbeat', async () => {
  const harness = await boot()
  try {
    const cookie = await signIn(harness.base, harness.password)
    harness.host.sessionGoal = async sessionId => {
      assert.equal(sessionId, 'sess-mock')
      return {
        goal: { id: 'g1', revision: 3, objective: 'Ship the facade', phase: 'active', maxGoalRounds: 8 },
        roundsStarted: 2,
        createdAt: 1,
        updatedAt: 3,
      }
    }
    const socket = await openSocket(harness.base, cookie)
    try {
      const reply = await socket.call('session.control.read', { session_id: 'sess-mock', profile: 'default' })
      assert.equal(reply.error, undefined)
      assert.deepEqual(reply.result, { control: { goal: { title: 'Ship the facade', status: 'active', turns_used: 2, max_turns: 8 }, revision: '', updated_at: 0 } })
      // DSH has no loop or heartbeat domain: the keys stay absent, so the phone
      // draws no rows and offers no Pause or Resume for them.
      assert.equal('loop' in reply.result.control, false)
      assert.equal('heartbeat' in reply.result.control, false)
      harness.host.sessionGoal = async () => ({ goal: { objective: 'Ship', phase: 'complete', maxGoalRounds: 4 }, roundsStarted: 4 })
      const done = await socket.call('session.control.read', { session_id: 'sess-mock' })
      assert.deepEqual(done.result.control.goal, { title: 'Ship', status: 'done', turns_used: 4, max_turns: 4 })
    } finally {
      socket.ws.close()
    }
  } finally {
    await harness.gateway.close()
    await harness.facade.close()
  }
})

test('session.control.read reports an empty control when no goal is current', async () => {
  const harness = await boot()
  try {
    const cookie = await signIn(harness.base, harness.password)
    harness.host.sessionGoal = async () => undefined
    const socket = await openSocket(harness.base, cookie)
    try {
      const reply = await socket.call('session.control.read', { session_id: 'sess-mock' })
      assert.equal(reply.error, undefined)
      assert.deepEqual(reply.result, { control: { revision: '', updated_at: 0 } })
    } finally {
      socket.ws.close()
    }
  } finally {
    await harness.gateway.close()
    await harness.facade.close()
  }
})

test('session.control stays unavailable so Pause and Resume hide', async () => {
  const harness = await boot()
  try {
    const cookie = await signIn(harness.base, harness.password)
    const socket = await openSocket(harness.base, cookie)
    try {
      const reply = await socket.call('session.control', { session_id: 'sess-mock', profile: 'default', action: 'goal.pause' })
      assert.equal(reply.error.code, -32601)
    } finally {
      socket.ws.close()
    }
  } finally {
    await harness.gateway.close()
    await harness.facade.close()
  }
})

test('command.dispatch translates the Hermes goal verbs onto the host grammar', async () => {
  const harness = await boot()
  try {
    const cookie = await signIn(harness.base, harness.password)
    const forwarded = []
    harness.host.executeCommand = async input => {
      forwarded.push(input)
      return { commandId: 'cmd-1', result: { kind: 'success', text: 'ok' } }
    }
    const socket = await openSocket(harness.base, cookie)
    try {
      await socket.call('command.dispatch', { name: 'goal', arg: 'status', session_id: 'sess-mock' })
      await socket.call('command.dispatch', { name: 'goal', arg: 'pause', session_id: 'sess-mock' })
      // Anything that is not exactly a control verb is an objective, so a goal
      // whose text starts with one still reaches the host as its own objective.
      await socket.call('command.dispatch', { name: 'goal', arg: 'clear the backlog', session_id: 'sess-mock' })
      // Hermex ends a goal with done or stop; DSH's own clear is that same end.
      await socket.call('command.dispatch', { name: 'goal', arg: 'done', session_id: 'sess-mock' })
      await socket.call('command.dispatch', { name: 'goal', arg: 'stop', session_id: 'sess-mock' })
      assert.deepEqual(forwarded.map(entry => entry.line), [
        '/goal',
        '/goal pause',
        '/goal clear the backlog',
        '/goal clear',
        '/goal clear',
      ])
      // Reserved subcommands DSH has no equivalent for are refused both bare and
      // with arguments, never executed as an objective named after the verb.
      for (const arg of ['wait', 'wait 123', 'gate add all', 'draft the objective', 'unwait']) {
        const refused = await socket.call('command.dispatch', { name: 'goal', arg, session_id: 'sess-mock' })
        assert.equal(refused.error.code, -32000, arg + ' must be refused')
        assert.match(refused.error.message, /no \/goal (wait|gate|draft|unwait) subcommand/, arg + ' carries the reason')
      }
      assert.equal(forwarded.length, 5, 'a refused subcommand never reaches the host command')
    } finally {
      socket.ws.close()
    }
  } finally {
    await harness.gateway.close()
    await harness.facade.close()
  }
})


/**
 * One row of a session.active_list reply, by session key.
 * @param {Array<{session_key: string, status: string}>} rows list rows.
 * @param {string} key session key.
 * @returns {object|undefined} row.
 */
function activeRow(rows, key) {
  return (Array.isArray(rows) ? rows : []).find(row => row.session_key === key)
}

test('commands.catalog advertises the host goal command', async () => {
  const harness = await boot()
  try {
    const cookie = await signIn(harness.base, harness.password)
    const socket = await openSocket(harness.base, cookie)
    try {
      const reply = await socket.call('commands.catalog', { session_id: 'sess-mock' })
      assert.equal(reply.error, undefined)
      // A row is [name, description, argument hint]; the phone ignores the third
      // cell today, but the wire describes how the command takes input.
      assert.deepEqual(reply.result.pairs, [[
        '/goal',
        'Set or view the goal for a long-running task',
        '[<objective>|clear|edit <objective>|pause|resume]',
      ], [
        '/voice',
        'Show or change the voice that reads replies',
        '[<voice>|voices [filter]|models [filter]|model <id> [voice]|provider [<id>]|reset]',
      ]])
      assert.deepEqual(reply.result.canon, { '/goal': '/goal', '/voice': '/voice' })
      assert.deepEqual(reply.result.skills, [])
    } finally {
      socket.ws.close()
    }
  } finally {
    await harness.gateway.close()
    await harness.facade.close()
  }
})

test('a goal dispatch publishes one session.control.update with the mapped goal', async () => {
  const harness = await boot()
  try {
    const cookie = await signIn(harness.base, harness.password)
    harness.host.executeCommand = async () => ({ commandId: 'cmd-1', result: { kind: 'success', text: 'Goal paused' } })
    harness.host.sessionGoal = async sessionId => {
      assert.equal(sessionId, 'sess-mock')
      return {
        goal: { id: 'g1', revision: 4, objective: 'Ship the goal polish', phase: 'paused', maxGoalRounds: 6 },
        roundsStarted: 1,
        createdAt: 1,
        updatedAt: 4,
      }
    }
    const socket = await openSocket(harness.base, cookie)
    try {
      const reply = await socket.call('command.dispatch', { name: 'goal', arg: 'pause', session_id: 'sess-mock' })
      assert.equal(reply.error, undefined)
      const frame = await socket.waitFor(entry => entry.params?.type === 'session.control.update')
      assert.equal(frame.params.session_id, 'sess-mock')
      // The snapshot is the read method's shape, applied by the phone's goal
      // menu; loop and heartbeat have no DSH domain and stay absent.
      assert.deepEqual(frame.params.payload.control, {
        goal: { title: 'Ship the goal polish', status: 'paused', turns_used: 1, max_turns: 6 },
        revision: '',
        updated_at: 0,
      })
      assert.equal('loop' in frame.params.payload.control, false)
      assert.equal('heartbeat' in frame.params.payload.control, false)
      const updates = socket.frames.filter(entry => entry.params?.type === 'session.control.update')
      assert.equal(updates.length, 1, 'one command publishes exactly one snapshot')
    } finally {
      socket.ws.close()
    }
  } finally {
    await harness.gateway.close()
    await harness.facade.close()
  }
})

test('a no-goal read and a clear report an empty control', async () => {
  const harness = await boot()
  try {
    const cookie = await signIn(harness.base, harness.password)
    harness.host.sessionGoal = async () => undefined
    harness.host.executeCommand = async () => ({ commandId: 'cmd-1', result: { kind: 'success', text: 'Goal cleared.' } })
    const socket = await openSocket(harness.base, cookie)
    try {
      const read = await socket.call('session.control.read', { session_id: 'sess-mock' })
      assert.equal(read.error, undefined)
      assert.deepEqual(read.result, { control: { revision: '', updated_at: 0 } })
      await socket.call('command.dispatch', { name: 'goal', arg: 'clear', session_id: 'sess-mock' })
      const frame = await socket.waitFor(entry => entry.params?.type === 'session.control.update')
      assert.deepEqual(frame.params.payload, { control: { revision: '', updated_at: 0 } })
      assert.equal('loop' in frame.params.payload.control, false)
      assert.equal('heartbeat' in frame.params.payload.control, false)
    } finally {
      socket.ws.close()
    }
  } finally {
    await harness.gateway.close()
    await harness.facade.close()
  }
})

test('a cold open during a turn includes the live tool row', async () => {
  const harness = await boot({ replayRetain: 40, turnRetain: 400 })
  harness.host.setTurnDelay(5000)
  try {
    const cookie = await signIn(harness.base, harness.password)
    const socket = await openSocket(harness.base, cookie)
    try {
      await socket.waitFor(frame => frame.params?.type === 'gateway.ready')
      const draft = (await socket.call('session.create', { profile: 'default' })).result.session_id
      await socket.call('prompt.submit', { session_id: draft, text: 'run a tool' })
      await socket.waitFor(frame => frame.params?.type === 'session.info' && frame.params.payload?.running === true)
      const active = await socket.call('session.active_list', {})
      const stored = active.result.sessions.map(row => row.session_key).find(key => key !== draft)
      assert.ok(stored, 'the promoted draft has a stored session key')
      const queue = harness.host.follow(stored)
      for (let attempt = 0; attempt < 80; attempt += 1) {
        queue.push({ type: 'event', event: { type: 'session/title', seq: 1, time: Date.now(), data: { title: 'Cold probe' } } })
        if (socket.frames.some(frame => frame.params?.type === 'session.title')) break
        await new Promise(resolve => setTimeout(resolve, 25))
      }
      assert.ok(socket.frames.some(frame => frame.params?.type === 'session.title'), 'the turn stream is attached')
      queue.push({ type: 'event', event: { type: 'tool/call', seq: 1, time: Date.now(), data: { turn: 1, step: 1, callId: 'cold-tool-1', name: 'bash', arguments: '{"command":"echo hi"}' } } })
      queue.push({ type: 'event', event: { type: 'tool/result', seq: 2, time: Date.now(), data: { turn: 1, step: 1, message: { role: 'tool', toolCallId: 'cold-tool-1', content: [{ type: 'text', text: 'hi' }] } } } })
      await socket.waitFor(frame => frame.params?.type === 'tool.complete' && frame.params.payload?.tool_id === 'cold-tool-1')
      // A fresh client has no replay cursor; its first transcript read is this
      // page, and the current step's tool row is only in the event ring.
      // A cold launch opens the stored DSH id from the list, not the draft id
      // the turn is still running under; the alias must find the same ring.
      const messages = await api(harness.base, '/api/sessions/' + stored + '/messages?order=latest&limit=50&offset=0', { cookie })
      assert.equal(messages.status, 200)
      const tool = messages.json.messages.find(row => row.role === 'tool' && row.tool_call_id === 'cold-tool-1')
      assert.ok(tool, 'the cold transcript carries the live tool row')
      assert.equal(tool.tool_name, 'bash')
      assert.equal(tool.content, 'hi')
    } finally {
      socket.ws.close()
    }
  } finally {
    await harness.gateway.close()
    await harness.facade.close()
  }
})


test('a screen reattaching mid-turn replays the active turn instead of a hole', async () => {
  // A small quiet ring makes the reported oversubscription reproducible without
  // streaming thousands of frames; the turn itself is the long part.
  const harness = await boot({ replayRetain: 40, turnRetain: 400 })
  // Keep the turn open until the assertions are done: the canned reply and its
  // turn/end arrive 2.5 s after the prompt.
  harness.host.setTurnDelay(2500)
  try {
    const cookie = await signIn(harness.base, harness.password)
    const socket = await openSocket(harness.base, cookie)
    try {
      await socket.waitFor(frame => frame.params?.type === 'gateway.ready')
      await socket.call('session.create', { profile: 'default' })
      const submitted = await socket.call('prompt.submit', { session_id: 'sess-mock', text: 'run the tests' })
      assert.equal(submitted.result.status, 'streaming')
      const opened = await socket.waitFor(frame => frame.params?.type === 'session.info' && frame.params.payload?.running === true)
      const turnStart = opened.params.seq

      // The gateway's stream connection opens just after chat/start, and a frame
      // published before it has no channel to reach. Pulse an idempotent title
      // event until one arrives, which proves the stream is attached, then push
      // the turn's real frames.
      const queue = harness.host.follow('sess-mock')
      for (let attempt = 0; attempt < 80; attempt += 1) {
        queue.push({ type: 'event', event: { type: 'session/title', seq: 1, time: Date.now(), data: { title: 'Reattach probe' } } })
        if (socket.frames.some(frame => frame.params?.type === 'session.title')) break
        await new Promise(resolve => setTimeout(resolve, 25))
      }
      assert.ok(socket.frames.some(frame => frame.params?.type === 'session.title'), 'the chat stream is attached before the turn frames are pushed')

      // One turn far wider than the quiet ring: exactly the shape a code/search
      // turn publishes (a running tool row, its result, a long reasoning tail).
      queue.push({ type: 'event', event: { type: 'tool/call', seq: 1, time: Date.now(), data: { turn: 1, step: 1, callId: 'call-bash-1', name: 'bash', arguments: '{"command":"npm test"}' } } })
      for (let index = 0; index < 128; index += 1) {
        queue.push({ type: 'assistant-stream', frame: { type: 'chunk', chunk: { type: 'reasoning-delta', text: 'step ' + index + ' ' } } })
      }
      queue.push({ type: 'event', event: { type: 'tool/result', seq: 2, time: Date.now(), data: { turn: 1, step: 1, message: { role: 'tool', toolCallId: 'call-bash-1', content: [{ type: 'text', text: 'all tests pass' }] } } } })
      await socket.waitFor(frame => frame.params?.type === 'tool.complete' && frame.params.payload?.tool_id === 'call-bash-1', 10000)
      // The turn is still the live one when the screen comes back.
      const live = await socket.call('session.active_list', {})
      assert.deepEqual(activeRow(live.result.sessions, 'sess-mock'), { session_key: 'sess-mock', status: 'streaming' })

      // Reattach exactly as Hermex does: session.events.since from the cursor it
      // held inside the turn. A hole here is what makes the app throw its screen
      // away and rebuild from a transcript without the in-flight rows.
      const replay = (await socket.call('session.events.since', { session_id: 'sess-mock', last_seen: turnStart - 1 })).result
      assert.equal(replay.truncated, false, 'the active turn must not report a hole')
      assert.equal(replay.events[0].seq, turnStart)
      assert.equal(replay.latest_seq, replay.events.at(-1).seq)
      // More than the quiet ring: the pin, not the ordinary retention, is what
      // carried the turn's start to this cursor. The settle assertion below
      // makes the pair conclusive — the same cursor is truncated once the pin is
      // released, so the pre-settle answer can only have come from the pin.
      assert.ok(replay.events.length > 40, 'the replay covers more than the quiet retention')
      replay.events.forEach((event, index) => assert.equal(event.seq, turnStart + index, 'the replay is contiguous from the cursor'))
      const types = replay.events.map(event => event.type)
      assert.ok(types.includes('tool.start'), 'the running tool row replays')
      assert.ok(types.includes('tool.complete'), 'the tool result replays')
      assert.equal(types.filter(type => type === 'reasoning.delta').length, 128, 'every reasoning row replays')
      const toolStart = replay.events.find(event => event.type === 'tool.start')
      assert.equal(toolStart.payload.name, 'bash')
      assert.equal(toolStart.payload.args.command, 'npm test')

      // Settling releases the pin: the transcript now carries the turn, so the
      // ring returns to its quiet window and a cursor inside it is honestly
      // truncated again rather than held forever.
      await socket.waitFor(frame => frame.params?.type === 'message.complete', 10000)
      const settled = (await socket.call('session.events.since', { session_id: 'sess-mock', last_seen: turnStart - 1 })).result
      assert.equal(settled.truncated, true)
      assert.ok(settled.events.length <= 40, 'the ring is back to the quiet retention')
    } finally {
      socket.ws.close()
    }
  } finally {
    await harness.gateway.close()
    await harness.facade.close()
  }
})

test('Tasks, projects and skills changes reach the socket as empty, coalesced events', async () => {
  const harness = await boot()
  try {
    const cookie = await signIn(harness.base, harness.password)
    const socket = await openSocket(harness.base, cookie)
    try {
      await socket.waitFor(frame => frame.params?.type === 'gateway.ready')
      const of = type => socket.frames.filter(frame => frame.params?.type === type)
      /**
       * Wait until a type has been seen `count` times.
       * @param {string} type event type.
       * @param {number} count wanted count.
       * @returns {Promise<void>} resolves once seen.
       */
      const seen = async (type, count) => {
        const deadline = Date.now() + 3000
        while (of(type).length < count && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 10))
        assert.equal(of(type).length, count, type + ' should have arrived ' + count + ' time(s)')
      }

      // Each Tasks mutation the phone makes announces cron.changed.
      const created = await api(harness.base, '/api/cron/jobs', { cookie, method: 'POST', body: { prompt: 'Summarise', schedule: 'every 5m' } })
      assert.equal(created.status, 200)
      const id = created.json.id
      await seen('cron.changed', 1)
      // The frame is the process-wide shape the client matches on params.type
      // alone (HermesChangeFeed.swift:32): no session id, seq 0, empty payload.
      assert.deepEqual(of('cron.changed')[0], {
        jsonrpc: '2.0', method: 'event', params: { type: 'cron.changed', seq: 0, payload: {} },
      })
      const steps = [
        ['PUT', '/api/cron/jobs/' + id, { updates: { name: 'Renamed' } }],
        ['POST', '/api/cron/jobs/' + id + '/pause', {}],
        ['POST', '/api/cron/jobs/' + id + '/resume', {}],
        ['POST', '/api/cron/jobs/' + id + '/trigger', {}],
        ['DELETE', '/api/cron/jobs/' + id, undefined],
      ]
      let expected = 1
      for (const [method, path, body] of steps) {
        const reply = await api(harness.base, path, { cookie, method, ...(body === undefined ? {} : { body }) })
        assert.equal(reply.status, 200, method + ' ' + path)
        expected += 1
        await seen('cron.changed', expected)
      }

      // Reads change nothing and announce nothing.
      await api(harness.base, '/api/cron/jobs', { cookie })
      await new Promise(resolve => setTimeout(resolve, 400))
      assert.equal(of('cron.changed').length, expected)

      // A burst from the host (a run persisting its delivery, then reaching
      // idle) is folded into one frame.
      for (let index = 0; index < 5; index += 1) harness.host.simulateChange('cron')
      await seen('cron.changed', expected + 1)
      await new Promise(resolve => setTimeout(resolve, 400))
      assert.equal(of('cron.changed').length, expected + 1, 'a burst sends one frame')

      // Project and skill changes made outside the phone are announced too.
      harness.host.simulateChange('projects')
      harness.host.simulateChange('skills')
      await seen('projects.changed', 1)
      await seen('skills.changed', 1)
      assert.deepEqual(of('skills.changed')[0].params, { type: 'skills.changed', seq: 0, payload: {} })

      // An unknown kind is not invented into an event.
      harness.host.simulateChange('memory')
      await new Promise(resolve => setTimeout(resolve, 400))
      assert.equal(socket.frames.some(frame => frame.params?.type === 'memory.changed'), false)

      // Live notices, not session history: nothing to replay.
      const replay = await socket.call('session.events.since', { session_id: 'sess-mock', last_seen: 0 })
      assert.equal(replay.result.events.some(event => /\.changed$/.test(event.type)), false)
    } finally {
      socket.ws.close()
    }
  } finally {
    await harness.gateway.close()
    await harness.facade.close()
  }
})

test('closing the gateway stops following host changes', async () => {
  const harness = await boot()
  assert.equal(harness.host.changeListenerCount, 1, 'the gateway follows the host while it runs')
  await harness.gateway.close()
  await harness.facade.close()
  assert.equal(harness.host.changeListenerCount, 0, 'no listener is left behind after close')
})

/**
 * Start a long turn and wait until its chat stream is attached, so frames
 * pushed into the mock host's follow queue reach the socket.
 * @param {object} harness gateway harness.
 * @param {object} socket open socket.
 * @returns {Promise<object>} the session's follow queue.
 */
async function attachedTurn(harness, socket) {
  await socket.waitFor(frame => frame.params?.type === 'gateway.ready')
  await socket.call('session.create', { profile: 'default' })
  const submitted = await socket.call('prompt.submit', { session_id: 'sess-mock', text: 'a long chat' })
  assert.equal(submitted.result.status, 'streaming')
  await socket.waitFor(frame => frame.params?.type === 'session.info' && frame.params.payload?.running === true)
  const queue = harness.host.follow('sess-mock')
  for (let attempt = 0; attempt < 80; attempt += 1) {
    queue.push({ type: 'event', event: { type: 'session/title', seq: 1, time: Date.now(), data: { title: 'Compaction probe' } } })
    if (socket.frames.some(frame => frame.params?.type === 'session.title')) break
    await new Promise(resolve => setTimeout(resolve, 25))
  }
  assert.ok(socket.frames.some(frame => frame.params?.type === 'session.title'), 'the chat stream is attached')
  return queue
}

test('a DSH compaction bracket shows and ends "Compacting context"', async () => {
  const harness = await boot()
  harness.host.setTurnDelay(4000)
  try {
    const cookie = await signIn(harness.base, harness.password)
    const socket = await openSocket(harness.base, cookie)
    try {
      const queue = await attachedTurn(harness, socket)
      queue.push({ type: 'event', event: { type: 'compaction/start', seq: 2, time: Date.now(), data: { compactionId: 'c-1', turn: 1 } } })
      const started = await socket.waitFor(frame => frame.params?.type === 'status.update' && frame.params.payload?.kind === 'compacting')
      assert.equal(started.params.session_id, 'sess-mock')
      assert.equal(started.params.payload.text, 'Compacting context')
      queue.push({ type: 'event', event: { type: 'compaction/end', seq: 3, time: Date.now(), data: { compactionId: 'c-1', turn: 1 } } })
      const ended = await socket.waitFor(frame => frame.params?.type === 'status.update' && frame.params.payload?.kind === 'compacted')
      assert.ok(ended.params.seq > started.params.seq)
      // A committed compaction with no earlier failure has nothing to withdraw.
      assert.equal(socket.frames.some(frame => frame.params?.type === 'notification.clear'), false)
      assert.equal(socket.frames.some(frame => frame.params?.type === 'notification.show'), false)
      // Both frames are in the replay ring, so a reattaching screen sees the pair.
      const replay = (await socket.call('session.events.since', { session_id: 'sess-mock', last_seen: started.params.seq - 1 })).result
      assert.deepEqual(replay.events.filter(event => event.type === 'status.update').map(event => event.payload.kind), ['compacting', 'compacted'])
    } finally {
      socket.ws.close()
    }
  } finally {
    await harness.gateway.close()
    await harness.facade.close()
  }
})

test('a failed compaction ends the label, shows a warning notice, and the next one clears it', async () => {
  const harness = await boot()
  harness.host.setTurnDelay(4000)
  try {
    const cookie = await signIn(harness.base, harness.password)
    const socket = await openSocket(harness.base, cookie)
    try {
      const queue = await attachedTurn(harness, socket)
      queue.push({ type: 'event', event: { type: 'compaction/start', seq: 2, time: Date.now(), data: { compactionId: 'c-1', turn: 1 } } })
      queue.push({ type: 'event', event: { type: 'compaction/end', seq: 3, time: Date.now(), data: { compactionId: 'c-1', turn: 1, error: 'summary refused\ncaused by: provider timeout' } } })
      const shown = await socket.waitFor(frame => frame.params?.type === 'notification.show')
      // HermesHostNotices.show reads key/text/level/detail; no `kind:"ttl"`, so
      // the notice stands until cleared and survives a replay.
      assert.deepEqual(shown.params.payload, {
        key: 'compaction.failed',
        text: 'Context compaction failed: summary refused',
        level: 'warn',
        detail: 'summary refused\ncaused by: provider timeout',
      })
      const kinds = socket.frames.filter(frame => frame.params?.type === 'status.update').map(frame => frame.params.payload.kind)
      assert.deepEqual(kinds, ['compacting', 'compacted'])
      queue.push({ type: 'event', event: { type: 'compaction/start', seq: 4, time: Date.now(), data: { compactionId: 'c-2', turn: 1 } } })
      queue.push({ type: 'event', event: { type: 'compaction/end', seq: 5, time: Date.now(), data: { compactionId: 'c-2', turn: 1 } } })
      const cleared = await socket.waitFor(frame => frame.params?.type === 'notification.clear')
      assert.deepEqual(cleared.params.payload, { key: 'compaction.failed' })
      assert.equal(cleared.params.session_id, 'sess-mock')
    } finally {
      socket.ws.close()
    }
  } finally {
    await harness.gateway.close()
    await harness.facade.close()
  }
})

test('setup.status reports the provider DSH can route', async () => {
  const harness = await boot()
  try {
    const cookie = await signIn(harness.base, harness.password)
    const socket = await openSocket(harness.base, cookie)
    try {
      const configured = await socket.call('setup.status', { profile: 'default' })
      assert.equal(configured.error, undefined)
      assert.deepEqual(configured.result, { provider_configured: true })

      // A fresh host: every provider lists no models until its key resolves.
      harness.host.models = async () => ({ default: { provider: 'deepseek-account', model: '' }, routableProviders: [], groups: [], failures: [] })
      const missing = await socket.call('setup.status', { profile: 'default' })
      assert.deepEqual(missing.result, { provider_configured: false })

      // A provider whose listing failed may still have a key: unknown, no field.
      harness.host.models = async () => ({ routableProviders: [], groups: [], failures: [{ id: 'openai', name: 'OpenAI', message: 'timeout' }] })
      assert.deepEqual((await socket.call('setup.status', { profile: 'default' })).result, {})

      // An unreadable catalog is unknown too.
      harness.host.models = async () => ({})
      assert.deepEqual((await socket.call('setup.status', { profile: 'default' })).result, {})

      const other = await socket.call('setup.status', { profile: 'work' })
      assert.equal(other.error.code, 4001)
    } finally {
      socket.ws.close()
    }
  } finally {
    await harness.gateway.close()
    await harness.facade.close()
  }
})

test('display.status says there is no Agent\'s Screen instead of "method not found"', async () => {
  const harness = await boot()
  try {
    const cookie = await signIn(harness.base, harness.password)
    const socket = await openSocket(harness.base, cookie)
    try {
      // Redde reads -32601 as "needs Hermes 0.22"; a status is the true answer.
      const status = await socket.call('display.status', { profile: 'default' })
      assert.equal(status.error, undefined)
      assert.deepEqual(status.result, displayStatusOf('default'))
      assert.equal(status.result.supported, false)
      assert.equal(status.result.running, false)
      assert.equal(status.result.lease.holder, 'agent')

      // No profile named means the main one, as Redde sends it.
      assert.equal((await socket.call('display.status', {})).result.profile, 'default')

      const other = await socket.call('display.status', { profile: 'work' })
      assert.equal(other.error.code, 4001)

      // Nothing else of the screen exists here.
      assert.equal((await socket.call('display.start', { profile: 'default' })).error.code, -32601)
    } finally {
      socket.ws.close()
    }
  } finally {
    await harness.gateway.close()
    await harness.facade.close()
  }
})

test('setupStatusOf prefers routableProviders and falls back to non-empty groups', () => {
  assert.deepEqual(setupStatusOf({ routableProviders: ['deepseek-account'], groups: [] }), { provider_configured: true })
  assert.deepEqual(setupStatusOf({ groups: [{ id: 'a', models: [] }], failures: [] }), { provider_configured: false })
  assert.deepEqual(setupStatusOf({ groups: [{ id: 'a', models: [{ id: 'm' }] }] }), { provider_configured: true })
  assert.deepEqual(setupStatusOf(undefined), {})
  assert.deepEqual(setupStatusOf(null), {})
})

test('session.compress runs DSH /compact, brackets it with compacting/compacted, and maps the result', async () => {
  const harness = await boot()
  try {
    const cookie = await signIn(harness.base, harness.password)
    const forwarded = []
    let answer = { commandId: 'cmd-1', result: { kind: 'success', text: 'Compacted 12 history items (~4800 tokens).' } }
    harness.host.executeCommand = async input => { forwarded.push(input); return answer }
    const socket = await openSocket(harness.base, cookie)
    try {
      await socket.waitFor(frame => frame.params?.type === 'gateway.ready')
      const reply = await socket.call('session.compress', { session_id: 'sess-mock', profile: 'default' })
      assert.equal(reply.error, undefined)
      assert.deepEqual(reply.result, {
        status: 'compressed',
        removed: 12,
        summary: { headline: 'Compacted 12 history items', token_line: '~4800 tokens condensed' },
      })
      assert.deepEqual(forwarded, [{ sessionId: 'sess-mock', line: '/compact' }])
      const kinds = socket.frames
        .filter(frame => frame.params?.type === 'status.update' && frame.params.session_id === 'sess-mock')
        .map(frame => frame.params.payload.kind)
      assert.deepEqual(kinds, ['compacting', 'compacted'])

      // DSH's busy refusal (a turn or another compaction running) is shown as is.
      answer = { commandId: 'cmd-2', result: { kind: 'error', text: 'Compaction is unavailable because this process has an active compaction, or the agent is not idle.' } }
      const busy = await socket.call('session.compress', { session_id: 'sess-mock', profile: 'default' })
      assert.equal(busy.result.status, 'aborted')
      assert.match(busy.result.message, /not idle/)

      // A focus topic is refused, and nothing is run for it.
      const focused = await socket.call('session.compress', { session_id: 'sess-mock', profile: 'default', focus_topic: 'the API' })
      assert.equal(focused.result.status, 'aborted')
      assert.equal(forwarded.length, 2)

      const other = await socket.call('session.compress', { session_id: 'sess-mock', profile: 'work' })
      assert.equal(other.error.code, 4001)
    } finally {
      socket.ws.close()
    }
  } finally {
    await harness.gateway.close()
    await harness.facade.close()
  }
})

test('compressReplyOf maps every DSH /compact outcome', () => {
  assert.deepEqual(compressReplyOf({ result: { kind: 'success', text: 'Compacted 1 history items (~90 tokens).' } }), {
    status: 'compressed', removed: 1, summary: { headline: 'Compacted 1 history item', token_line: '~90 tokens condensed' },
  })
  assert.deepEqual(compressReplyOf({ result: { kind: 'success', text: 'No compactable history yet.' } }), {
    status: 'compressed', removed: 0, message: 'No compactable history yet.',
  })
  // A success line in an unknown wording still compacted: reload, no removed count.
  assert.deepEqual(compressReplyOf({ result: { kind: 'success', text: 'Condensed the history.' } }), {
    status: 'compressed', summary: { headline: 'Condensed the history.' },
  })
  assert.deepEqual(compressReplyOf({ result: { kind: 'error', text: '' } }), { status: 'aborted', message: 'Compaction was refused.' })
})

test('session.compress and command.dispatch reach DSH under a promoted draft id', async () => {
  const harness = await boot()
  harness.host.setTurnDelay(5)
  try {
    const cookie = await signIn(harness.base, harness.password)
    const forwarded = []
    harness.host.executeCommand = async input => {
      forwarded.push(input)
      return { commandId: 'cmd-1', result: { kind: 'success', text: 'Compacted 3 history items (~200 tokens).' } }
    }
    const socket = await openSocket(harness.base, cookie)
    try {
      await socket.waitFor(frame => frame.params?.type === 'gateway.ready')
      const draftId = (await socket.call('session.create', { profile: 'default' })).result.session_id
      // Before its first prompt the draft has no DSH session and no history.
      const empty = await socket.call('session.compress', { session_id: draftId, profile: 'default' })
      assert.deepEqual(empty.result, { status: 'compressed', removed: 0, message: 'No compactable history yet.' })
      assert.equal(forwarded.length, 0)

      await socket.call('prompt.submit', { session_id: draftId, text: 'promote me' })
      await socket.waitFor(frame => frame.params?.type === 'message.complete')
      const compressed = await socket.call('session.compress', { session_id: draftId, profile: 'default' })
      assert.equal(compressed.result.removed, 3)
      await socket.call('command.dispatch', { name: 'goal', arg: '', session_id: draftId })
      assert.equal(forwarded.length, 2)
      for (const call of forwarded) {
        assert.notEqual(call.sessionId, draftId, 'DSH is addressed by the promoted id')
        assert.doesNotMatch(call.sessionId, /^dsh-draft-/)
      }
      // The phone still hears about it under the id it holds.
      assert.ok(socket.frames.some(frame => frame.params?.type === 'status.update' && frame.params.session_id === draftId && frame.params.payload.kind === 'compacted'))
    } finally {
      socket.ws.close()
    }
  } finally {
    await harness.gateway.close()
    await harness.facade.close()
  }
})

// ---- turns another client starts (Hermex #1881) ----------------------------

/**
 * Wait until a condition holds.
 * @param {() => boolean} condition test.
 * @param {string} message failure message.
 * @param {number} [timeoutMs] deadline.
 * @returns {Promise<void>} resolves once it holds.
 */
async function waitUntil(condition, message, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs
  while (!condition()) {
    if (Date.now() > deadline) throw new Error('timed out: ' + message)
    await new Promise(resolve => setTimeout(resolve, 10))
  }
}

/**
 * Drive one turn on a DSH session the way DSH does when another client (its
 * web UI, the CLI, another phone) prompts it: the prompt is appended to the
 * log before its event reaches followers.
 * @param {object} host mock host.
 * @param {string} sessionId DSH session id.
 * @param {object} [options] options.
 * @param {number} [options.turn] DSH turn number.
 * @param {string|null} [options.prompt] user prompt, or null for a turn without one.
 * @returns {object} steps.
 */
function otherClientTurn(host, sessionId, { turn = 7, prompt = 'from the web UI' } = {}) {
  const push = item => host.pushFrame(sessionId, item)
  const event = (type, data) => push({ type: 'event', event: { type, seq: host.nextSeq(), time: Date.now(), data } })
  return {
    start() {
      event('turn/start', { turn })
      if (prompt !== null) {
        const userMessage = { type: 'user/message', seq: host.nextSeq(), time: Date.now(), data: { content: [{ type: 'text', text: prompt }] } }
        host.seed(sessionId, [userMessage])
        push({ type: 'event', event: userMessage })
      }
    },
    text(text) { push({ type: 'assistant-stream', frame: { type: 'chunk', chunk: { type: 'text-delta', text } } }) },
    reasoning(text) { push({ type: 'assistant-stream', frame: { type: 'chunk', chunk: { type: 'reasoning-delta', text } } }) },
    tool(callId) {
      event('tool/call', { turn, step: 1, callId, name: 'bash', arguments: '{"command":"ls"}' })
      event('tool/result', { turn, step: 1, message: { role: 'tool', toolCallId: callId, content: [{ type: 'text', text: 'README.md' }] } })
    },
    end(reason = { kind: 'completed' }) { event('turn/end', { turn, reason }) },
  }
}

/** The event frames of one type a socket saw for a session. */
function eventsOf(socket, type, sessionId) {
  return socket.frames.filter(frame => frame.method === 'event' && frame.params?.type === type
    && (sessionId === undefined || frame.params.session_id === sessionId))
}

test('an open chat shows a turn another client started and ends it when DSH does', async () => {
  const harness = await boot()
  try {
    const cookie = await signIn(harness.base, harness.password)
    const socket = await openSocket(harness.base, cookie)
    try {
      await socket.waitFor(frame => frame.params?.type === 'gateway.ready')
      const resumed = await socket.call('session.resume', { session_id: 'sess-mock' })
      assert.equal(resumed.result.running, false)
      await waitUntil(() => harness.host.followers('sess-mock') === 1, 'the open chat is followed')

      const turn = otherClientTurn(harness.host, 'sess-mock')
      turn.start()
      const started = await socket.waitFor(frame => frame.params?.type === 'message.start')
      assert.equal(started.params.session_id, 'sess-mock')
      // A turn_id makes the client wait for session.info {running:false} too
      // (HermesChatTurnCoordinator.swift:995).
      assert.equal(started.params.payload.turn_id, 'sess-mock:7')
      assert.equal(started.params.payload.role, 'assistant')
      const running = eventsOf(socket, 'session.info', 'sess-mock').find(frame => frame.params.payload.running === true)
      assert.ok(running && running.params.seq < started.params.seq, 'running info comes before message.start')
      assert.ok(Number.isFinite(running.params.payload.turn_started_at))
      // The client reads the newest rows once at message.start to find the
      // prompt (showSavedPrompt); DSH has appended it by then.
      const page = await api(harness.base, '/api/sessions/sess-mock/messages?order=latest&limit=50&offset=0', { cookie })
      assert.ok(page.json.messages.some(row => row.role === 'user' && JSON.stringify(row.content).includes('from the web UI')),
        'the prompt row is in the transcript when message.start arrives')
      // The prompt itself is never put in a frame.
      assert.equal(JSON.stringify(socket.frames).includes('from the web UI'), false)

      const live = await socket.call('session.active_list', {})
      assert.deepEqual(live.result.sessions, [{ session_key: 'sess-mock', status: 'streaming' }])

      turn.reasoning('thinking ')
      turn.text('Hello ')
      turn.tool('foreign-tool-1')
      turn.text('world')
      turn.end()
      const complete = await socket.waitFor(frame => frame.params?.type === 'message.complete')
      assert.equal(complete.params.payload.status, 'complete')
      assert.equal(complete.params.payload.text, 'Hello world')
      const stopped = await socket.waitFor(frame => frame.params?.type === 'session.info' && frame.params.payload?.running === false)
      assert.ok(stopped.params.seq > complete.params.seq)
      assert.deepEqual(eventsOf(socket, 'message.delta', 'sess-mock').map(frame => frame.params.payload.text), ['Hello ', 'world'])
      assert.deepEqual(eventsOf(socket, 'reasoning.delta', 'sess-mock').map(frame => frame.params.payload.text), ['thinking '])
      const toolStart = eventsOf(socket, 'tool.start', 'sess-mock')[0]
      assert.deepEqual(toolStart.params.payload, { name: 'bash', args: { command: 'ls' }, tool_id: 'foreign-tool-1' })
      const toolDone = eventsOf(socket, 'tool.complete', 'sess-mock')[0]
      assert.equal(toolDone.params.payload.name, 'bash')
      assert.equal(toolDone.params.payload.result, 'README.md')
      assert.equal(eventsOf(socket, 'message.start').length, 1)
      const idle = await socket.call('session.active_list', {})
      assert.deepEqual(idle.result.sessions, [])

      // The whole turn is in the replay ring for a screen that reattaches.
      const replay = (await socket.call('session.events.since', { session_id: 'sess-mock', last_seen: running.params.seq - 1 })).result
      assert.equal(replay.truncated, false)
      assert.deepEqual(replay.events.map(event => event.type).filter(type => type !== 'session.usage'), [
        'session.info', 'message.start', 'reasoning.delta', 'message.delta', 'tool.start', 'tool.complete',
        'message.delta', 'message.complete', 'session.info',
      ])
    } finally {
      socket.ws.close()
    }
    await waitUntil(() => harness.host.followers('sess-mock') === 0, 'a closed socket stops following')
  } finally {
    await harness.gateway.close()
    await harness.facade.close()
  }
})

test('a tool row shows the image its call looked at, live and after reopening', async () => {
  const folder = mkdtempSync(join(tmpdir(), 'hermes-tool-image-'))
  const outside = mkdtempSync(join(tmpdir(), 'hermes-tool-outside-'))
  const shot = join(folder, 'shot.png')
  const fenced = join(outside, 'shot.png')
  const bytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01])
  writeFileSync(shot, bytes)
  writeFileSync(fenced, bytes)
  const envelope = path => '<path>' + path + '</path>\n<type>image</type>'
  const image = { type: 'image', attachment: { attachmentId: 'sha256:' + 'a'.repeat(64), mediaType: 'image/png', bytes: 6, width: 1, height: 1 } }
  const calls = [
    { callId: 'img-ok', path: shot, content: [{ type: 'text', text: envelope(shot) }, image] },
    { callId: 'img-failed', path: shot, isError: true, content: [{ type: 'text', text: envelope(shot) }, image] },
    { callId: 'img-none', content: [{ type: 'text', text: 'plain text' }] },
    { callId: 'img-fenced', path: fenced, content: [{ type: 'text', text: envelope(fenced) }, image] },
    { callId: 'img-screenshot', content: [{ type: 'text', text: '{"windowId":"1"}' }, image] },
  ]
  const text = Object.fromEntries(calls.map(call => [call.callId, call.content[0].text]))
  /** The events of every call, plus a program whose nested read_image looked at the file. */
  const eventsFor = turn => [
    ...calls.flatMap(({ callId, path, content, isError = false }) => [
      { type: 'tool/call', data: { turn, step: 1, callId, name: 'read_image', arguments: '{}' } },
      { type: 'tool/result', data: { turn, step: 1, message: { role: 'tool', toolCallId: callId, isError, content }, ...(path === undefined ? {} : { meta: { path } }) } },
    ]),
    { type: 'tool/call', data: { turn, step: 1, callId: 'img-program', name: 'run_code', arguments: '{}' } },
    { type: 'tool/ptc-dispatch', data: { rootCallId: 'img-program', parentCallId: 'img-program', subCallId: 'img-program:ptc:1', name: 'read_image', arguments: {}, isError: false, content: calls[0].content, meta: { path: shot } } },
    { type: 'tool/result', data: { turn, step: 1, message: { role: 'tool', toolCallId: 'img-program', isError: false, content: [{ type: 'text', text: 'looked' }] } } },
  ]
  const harness = await boot({ hostCwd: folder })
  /** Assert the six tool.complete payloads one socket saw. */
  const assertLive = socket => {
    const done = eventsOf(socket, 'tool.complete', 'sess-mock').map(frame => frame.params.payload)
    assert.deepEqual(done, [
      { name: 'read_image', tool_id: 'img-ok', result: text['img-ok'], image_path: shot },
      { name: 'read_image', tool_id: 'img-failed', result: text['img-failed'], is_error: true },
      { name: 'read_image', tool_id: 'img-none', result: 'plain text' },
      { name: 'read_image', tool_id: 'img-fenced', result: text['img-fenced'] },
      { name: 'read_image', tool_id: 'img-screenshot', result: text['img-screenshot'] },
      { name: 'run_code', tool_id: 'img-program', result: 'looked', image_path: shot },
    ])
  }
  const programDone = frame => frame.params?.type === 'tool.complete' && frame.params.payload?.tool_id === 'img-program'
  try {
    const cookie = await signIn(harness.base, harness.password)
    const push = event => harness.host.pushFrame('sess-mock', { type: 'event', event: { seq: harness.host.nextSeq(), time: Date.now(), ...event } })

    // A turn another client started.
    const watcher = await openSocket(harness.base, cookie)
    try {
      await watcher.waitFor(frame => frame.params?.type === 'gateway.ready')
      await watcher.call('session.resume', { session_id: 'sess-mock' })
      await waitUntil(() => harness.host.followers('sess-mock') === 1, 'the open chat is followed')
      push({ type: 'turn/start', data: { turn: 7 } })
      for (const event of eventsFor(7)) push(event)
      push({ type: 'turn/end', data: { turn: 7, reason: { kind: 'completed' } } })
      await watcher.waitFor(programDone)
      await watcher.waitFor(frame => frame.params?.type === 'message.complete')
      assertLive(watcher)
    } finally {
      watcher.ws.close()
    }
    await waitUntil(() => harness.host.followers('sess-mock') === 0, 'a closed socket stops following')

    // A turn the phone started.
    harness.host.setTurnDelay(3000)
    const socket = await openSocket(harness.base, cookie)
    try {
      await socket.waitFor(frame => frame.params?.type === 'gateway.ready')
      await socket.call('prompt.submit', { session_id: 'sess-mock', text: 'look at it' })
      const queue = harness.host.follow('sess-mock')
      for (let attempt = 0; attempt < 80; attempt += 1) {
        queue.push({ type: 'event', event: { type: 'session/title', seq: 1, time: Date.now(), data: { title: 'Image probe' } } })
        if (socket.frames.some(frame => frame.params?.type === 'session.title')) break
        await new Promise(resolve => setTimeout(resolve, 25))
      }
      eventsFor(1).forEach((event, index) => queue.push({ type: 'event', event: { seq: index + 2, time: Date.now(), ...event } }))
      await socket.waitFor(programDone)
      assertLive(socket)
      assert.equal(JSON.stringify(socket.frames).includes('base64'), false)

      // A cold open mid-turn finds the row in the event ring, with its image.
      const cold = await api(harness.base, '/api/sessions/sess-mock/messages?order=latest&limit=50&offset=0', { cookie })
      const row = cold.json.messages.find(entry => entry.tool_call_id === 'img-ok')
      assert.deepEqual(JSON.parse(row.content), { result: text['img-ok'], image_path: shot })
      await socket.waitFor(frame => frame.params?.type === 'message.complete', 10000)
    } finally {
      socket.ws.close()
    }

    // The reopened chat: the client reads `image_path` from a JSON result.
    harness.host.seed('sess-mock', eventsFor(1).map(event => ({ seq: harness.host.nextSeq(), time: Date.now(), ...event })))
    const page = await api(harness.base, '/api/sessions/sess-mock/messages?order=latest&limit=50&offset=0', { cookie })
    const rows = Object.fromEntries(page.json.messages.filter(entry => entry.role === 'tool').map(entry => [entry.tool_call_id, entry]))
    assert.deepEqual(JSON.parse(rows['img-ok'].content), { result: text['img-ok'], image_path: shot })
    assert.deepEqual(JSON.parse(rows['img-program'].content), { result: 'looked', image_path: shot })
    for (const callId of ['img-failed', 'img-none', 'img-fenced', 'img-screenshot']) assert.equal(rows[callId].content, text[callId])
    assert.equal(rows['img-failed'].is_error, true)

    // A program that printed nothing: the client would show the envelope's keys.
    harness.host.seed('sess-mock', [
      { type: 'tool/call', data: { callId: 'silent', name: 'run_code', arguments: '{}' } },
      { type: 'tool/ptc-dispatch', data: { rootCallId: 'silent', name: 'read_image', isError: false, content: [image], meta: { path: shot } } },
      { type: 'tool/result', data: { message: { toolCallId: 'silent', isError: false, content: [image] } } },
    ].map(event => ({ seq: harness.host.nextSeq(), time: Date.now(), ...event })))
    const silent = await api(harness.base, '/api/sessions/sess-mock/messages?order=latest&limit=50&offset=0', { cookie })
    assert.deepEqual(JSON.parse(silent.json.messages.find(entry => entry.tool_call_id === 'silent').content), { result: 'shot.png', image_path: shot })

    // The reference loads through the route the client uses, and the fenced one would not.
    const download = await fetch(harness.base + '/api/fs/download?path=' + encodeURIComponent(shot) + '&session_id=sess-mock', { headers: { cookie } })
    assert.equal(download.status, 200)
    assert.deepEqual(Buffer.from(await download.arrayBuffer()), bytes)
    assert.equal((await api(harness.base, '/api/fs/download?path=' + encodeURIComponent(fenced), { cookie })).status, 403)
  } finally {
    await harness.gateway.close()
    await harness.facade.close()
    rmSync(folder, { recursive: true, force: true })
    rmSync(outside, { recursive: true, force: true })
  }
})

test('a session no socket has open is not followed', async () => {
  const harness = await boot()
  try {
    const cookie = await signIn(harness.base, harness.password)
    const socket = await openSocket(harness.base, cookie)
    try {
      await socket.waitFor(frame => frame.params?.type === 'gateway.ready')
      await socket.call('session.list', {})
      const turn = otherClientTurn(harness.host, 'sess-mock')
      turn.start()
      turn.text('unseen')
      turn.end()
      await new Promise(resolve => setTimeout(resolve, 100))
      assert.equal(harness.host.followers('sess-mock'), 0)
      assert.equal(eventsOf(socket, 'message.start').length, 0)
      assert.equal(eventsOf(socket, 'message.delta').length, 0)
    } finally {
      socket.ws.close()
    }
  } finally {
    await harness.gateway.close()
    await harness.facade.close()
  }
})

test("the phone's own turn on a followed chat is streamed once", async () => {
  const harness = await boot()
  try {
    const cookie = await signIn(harness.base, harness.password)
    const socket = await openSocket(harness.base, cookie)
    try {
      await socket.waitFor(frame => frame.params?.type === 'gateway.ready')
      await socket.call('session.resume', { session_id: 'sess-mock' })
      await waitUntil(() => harness.host.followers('sess-mock') === 1, 'the open chat is followed')
      for (const text of ['first', 'second']) {
        const submitted = await socket.call('prompt.submit', { session_id: 'sess-mock', text })
        assert.equal(submitted.result.status, 'streaming')
        await socket.waitFor(frame => frame.params?.type === 'message.complete'
          && frame.params.payload?.text?.includes('Echo: ' + text))
        await waitUntil(() => !harness.gateway.runner.isRunning('sess-mock'), 'the turn settles')
      }
      await new Promise(resolve => setTimeout(resolve, 50))
      assert.equal(eventsOf(socket, 'message.start').length, 2, 'one message.start per own turn')
      assert.equal(eventsOf(socket, 'message.complete').length, 2)
      assert.deepEqual(eventsOf(socket, 'message.delta').map(frame => frame.params.payload.text),
        ['Echo: ', 'first ', 'Echo: ', 'second '])
      assert.equal(eventsOf(socket, 'message.start').some(frame => frame.params.payload.turn_id !== undefined), false)

      // A turn another client starts right after is still shown.
      const turn = otherClientTurn(harness.host, 'sess-mock', { turn: 3 })
      turn.start()
      turn.text('third')
      turn.end()
      const foreignStart = await socket.waitFor(frame => frame.params?.type === 'message.start' && frame.params.payload?.turn_id === 'sess-mock:3')
      assert.ok(foreignStart)
      await socket.waitFor(frame => frame.params?.type === 'message.complete' && frame.params.payload?.text === 'third')
    } finally {
      socket.ws.close()
    }
  } finally {
    await harness.gateway.close()
    await harness.facade.close()
  }
})

test("a promoted draft chat shows another client's turn under the draft id", async () => {
  const harness = await boot()
  harness.host.setTurnDelay(300)
  try {
    const cookie = await signIn(harness.base, harness.password)
    const socket = await openSocket(harness.base, cookie)
    try {
      await socket.waitFor(frame => frame.params?.type === 'gateway.ready')
      const draft = (await socket.call('session.create', { profile: 'default' })).result.session_id
      assert.match(draft, /^dsh-draft-/)
      await socket.call('prompt.submit', { session_id: draft, text: 'hello' })
      const active = await socket.call('session.active_list', {})
      const stored = active.result.sessions.map(row => row.session_key).find(key => key !== draft)
      assert.ok(stored, 'the draft was promoted')
      await socket.waitFor(frame => frame.params?.type === 'message.complete')
      await waitUntil(() => !harness.gateway.runner.isRunning(draft), 'the own turn settles')
      await waitUntil(() => harness.host.followers(stored) === 1, 'the promoted chat is followed')
      assert.equal(eventsOf(socket, 'message.start').length, 1, 'the own turn was not shown twice')

      const turn = otherClientTurn(harness.host, stored, { turn: 2, prompt: 'from the CLI' })
      turn.start()
      turn.text('cli reply')
      turn.end()
      const complete = await socket.waitFor(frame => frame.params?.type === 'message.complete' && frame.params.payload?.text === 'cli reply')
      assert.equal(complete.params.session_id, draft, 'frames speak the id the phone holds')
      assert.equal(eventsOf(socket, 'message.start', stored).length, 0)
      assert.equal(eventsOf(socket, 'message.start', draft).length, 2)
    } finally {
      socket.ws.close()
    }
  } finally {
    await harness.gateway.close()
    await harness.facade.close()
  }
})

test('a foreign turn ends with the outcome DSH gives it', async () => {
  const harness = await boot()
  try {
    const cookie = await signIn(harness.base, harness.password)
    const socket = await openSocket(harness.base, cookie)
    try {
      await socket.waitFor(frame => frame.params?.type === 'gateway.ready')
      await socket.call('session.resume', { session_id: 'sess-mock' })
      await waitUntil(() => harness.host.followers('sess-mock') === 1, 'the open chat is followed')
      const stoppedTurn = otherClientTurn(harness.host, 'sess-mock', { turn: 1 })
      stoppedTurn.start()
      stoppedTurn.text('partial')
      stoppedTurn.end({ kind: 'aborted', reason: { kind: 'user' } })
      const cancelled = await socket.waitFor(frame => frame.params?.type === 'message.complete')
      assert.deepEqual(cancelled.params.payload, { status: 'interrupted', text: 'partial' })

      const failedTurn = otherClientTurn(harness.host, 'sess-mock', { turn: 2 })
      failedTurn.start()
      failedTurn.end({ kind: 'error', error: { message: 'provider down', code: 'UNKNOWN' } })
      // Announced on its prompt, so it is shown and ended even with no output.
      const failed = await socket.waitFor(frame => frame.params?.type === 'message.complete' && frame.params.payload?.status === 'error')
      assert.match(failed.params.payload.text, /provider down/)
      assert.equal(eventsOf(socket, 'session.info').filter(frame => frame.params.payload.running === false).length, 2)

      // A turn with no prompt (a subagent reporting back) shows as running, but
      // without message.start: on that frame the client would show the last
      // message again as this turn's prompt.
      const unprompted = otherClientTurn(harness.host, 'sess-mock', { turn: 3, prompt: null })
      unprompted.start()
      harness.host.pushFrame('sess-mock', { type: 'event', event: { type: 'user/message', seq: harness.host.nextSeq(), time: Date.now(), data: { content: [{ type: 'text', text: 'agent-1 finished' }], source: { kind: 'subagent-settled' } } } })
      await new Promise(resolve => setTimeout(resolve, 50))
      assert.equal(eventsOf(socket, 'message.start').length, 2, 'no prompt is announced')
      assert.ok((await socket.call('session.active_list', {})).result.sessions.some(row => JSON.stringify(row).includes('sess-mock')), 'it can be stopped')
      assert.equal(eventsOf(socket, 'session.info').filter(frame => frame.params.payload.running === true).length, 3, 'it shows as running at once')
      unprompted.text('round two')
      unprompted.end()
      await socket.waitFor(frame => frame.params?.type === 'message.complete' && frame.params.payload?.text === 'round two')
      assert.equal(eventsOf(socket, 'message.start').length, 2)

      // It fails before any output: still told. A prompt after the injected
      // message is a prompt; one after the first output steers that turn.
      const injected = () => harness.host.pushFrame('sess-mock', { type: 'event', event: { type: 'user/message', seq: harness.host.nextSeq(), time: Date.now(), data: { content: [{ type: 'text', text: 'now' }], source: { kind: 'subagent-settled' } } } })
      const prompt = () => harness.host.pushFrame('sess-mock', { type: 'event', event: { type: 'user/message', seq: harness.host.nextSeq(), time: Date.now(), data: { content: [{ type: 'text', text: 'hi' }], source: { kind: 'user' } } } })
      const silent = otherClientTurn(harness.host, 'sess-mock', { turn: 4, prompt: null })
      silent.start(); injected()
      silent.end({ kind: 'error', error: { message: 'no quota', code: 'UNKNOWN' } })
      await socket.waitFor(frame => frame.params?.type === 'message.complete' && /no quota/.test(frame.params.payload?.text ?? ''))
      assert.equal(eventsOf(socket, 'message.start').length, 2)
      const both = otherClientTurn(harness.host, 'sess-mock', { turn: 5, prompt: null })
      both.start(); injected(); prompt(); both.text('five'); prompt(); both.end()
      await socket.waitFor(frame => frame.params?.type === 'message.complete' && frame.params.payload?.text === 'five')
      assert.equal(eventsOf(socket, 'message.start').length, 3)
    } finally {
      socket.ws.close()
    }
  } finally {
    await harness.gateway.close()
    await harness.facade.close()
  }
})

test('a foreign turn that is already running when the chat opens is adopted and ended', async () => {
  const harness = await boot()
  try {
    const turn = otherClientTurn(harness.host, 'sess-mock', { turn: 4 })
    turn.start()
    const cookie = await signIn(harness.base, harness.password)
    const socket = await openSocket(harness.base, cookie)
    try {
      await socket.waitFor(frame => frame.params?.type === 'gateway.ready')
      await socket.call('session.resume', { session_id: 'sess-mock' })
      // The resume snapshot began the turn on the client, so only the running
      // info is repeated: a message.start would end that turn and begin another.
      const running = await socket.waitFor(frame => frame.params?.type === 'session.info' && frame.params.payload?.running === true)
      assert.equal(running.params.session_id, 'sess-mock')
      turn.text('rest of the reply')
      turn.end()
      const complete = await socket.waitFor(frame => frame.params?.type === 'message.complete')
      assert.equal(complete.params.payload.text, 'rest of the reply')
      await socket.waitFor(frame => frame.params?.type === 'session.info' && frame.params.payload?.running === false)
      assert.equal(eventsOf(socket, 'message.start').length, 0)
    } finally {
      socket.ws.close()
    }
  } finally {
    await harness.gateway.close()
    await harness.facade.close()
  }
})

test('a reconnect mid-way through a foreign turn replays it to its end', async () => {
  const harness = await boot()
  try {
    const cookie = await signIn(harness.base, harness.password)
    const first = await openSocket(harness.base, cookie)
    await first.waitFor(frame => frame.params?.type === 'gateway.ready')
    await first.call('session.resume', { session_id: 'sess-mock' })
    await waitUntil(() => harness.host.followers('sess-mock') === 1, 'the open chat is followed')
    const turn = otherClientTurn(harness.host, 'sess-mock', { turn: 5 })
    turn.start()
    turn.text('before ')
    const delta = await first.waitFor(frame => frame.params?.type === 'message.delta')
    const cursor = delta.params.seq
    first.ws.close()
    await new Promise(resolve => setTimeout(resolve, 50))
    // Nobody holds the chat now, but the follower stays until DSH ends the turn
    // so its end still reaches the ring.
    assert.equal(harness.host.followers('sess-mock'), 1)
    turn.text('after')
    turn.end()
    await waitUntil(() => harness.host.followers('sess-mock') === 0, 'the follower stops once the turn ends')

    const second = await openSocket(harness.base, cookie)
    try {
      await second.waitFor(frame => frame.params?.type === 'gateway.ready')
      const replay = (await second.call('session.events.since', { session_id: 'sess-mock', last_seen: cursor })).result
      assert.equal(replay.truncated, false)
      assert.deepEqual(replay.events.map(event => event.type).filter(type => type !== 'session.usage'),
        ['message.delta', 'message.complete', 'session.info'])
      assert.equal(replay.events.find(event => event.type === 'message.complete').payload.text, 'before after')
      assert.equal(replay.events.at(-1).payload.running, false)
    } finally {
      second.ws.close()
    }
  } finally {
    await harness.gateway.close()
    await harness.facade.close()
  }
})

test('a prompt sent during a foreign turn waits for it, and Stop cancels it in DSH', async () => {
  const harness = await boot()
  const cancelled = []
  const cancel = harness.host.cancel.bind(harness.host)
  harness.host.cancel = async sessionId => { cancelled.push(sessionId); return cancel(sessionId) }
  try {
    const cookie = await signIn(harness.base, harness.password)
    const socket = await openSocket(harness.base, cookie)
    try {
      await socket.waitFor(frame => frame.params?.type === 'gateway.ready')
      await socket.call('session.resume', { session_id: 'sess-mock' })
      await waitUntil(() => harness.host.followers('sess-mock') === 1, 'the open chat is followed')
      const turn = otherClientTurn(harness.host, 'sess-mock', { turn: 6 })
      turn.start()
      await socket.waitFor(frame => frame.params?.type === 'message.start')
      const before = harness.host.lastPrompt()
      const queued = await socket.call('prompt.submit', { session_id: 'sess-mock', text: 'after the web turn' })
      assert.equal(queued.result.status, 'queued')
      assert.equal(harness.host.lastPrompt(), before, 'the prompt is not sent into the running turn')

      // DSH ends the other turn; the queued prompt runs after it, as its own turn.
      turn.end()
      await socket.waitFor(frame => frame.params?.type === 'message.complete' && frame.params.payload?.status === 'complete'
        && frame.params.payload?.text === '')
      await socket.waitFor(frame => frame.params?.type === 'message.complete' && frame.params.payload?.text?.includes('Echo: after the web turn'))
      assert.equal(eventsOf(socket, 'message.start').length, 2)
      await waitUntil(() => !harness.gateway.runner.isRunning('sess-mock'), 'the queued turn settles')

      const stopped = otherClientTurn(harness.host, 'sess-mock', { turn: 8 })
      stopped.start()
      await socket.waitFor(frame => frame.params?.type === 'message.start' && frame.params.payload?.turn_id === 'sess-mock:8')
      const stop = await socket.call('session.interrupt', { session_id: 'sess-mock' })
      assert.deepEqual(stop.result, { status: 'interrupted', interrupted: true })
      assert.deepEqual(cancelled, ['sess-mock'])
      // DSH ends the stopped turn; that end is what ends it on the phone.
      stopped.end({ kind: 'aborted', reason: { kind: 'user' } })
      await socket.waitFor(frame => frame.params?.type === 'message.complete' && frame.params.payload?.status === 'interrupted')
      assert.equal(harness.host.lastPrompt().text, 'after the web turn')
    } finally {
      socket.ws.close()
    }
  } finally {
    await harness.gateway.close()
    await harness.facade.close()
  }
})

test('a socket follows only the chats it opened most recently', async () => {
  const harness = await boot()
  try {
    const ids = ['sess-a', 'sess-b', 'sess-c', 'sess-d', 'sess-e']
    for (const id of ids) harness.host.seed(id, [])
    const cookie = await signIn(harness.base, harness.password)
    const socket = await openSocket(harness.base, cookie)
    try {
      await socket.waitFor(frame => frame.params?.type === 'gateway.ready')
      for (const id of ids) {
        const reply = await socket.call('session.resume', { session_id: id })
        assert.equal(reply.error, undefined)
      }
      await waitUntil(() => harness.host.followers('sess-a') === 0, 'the oldest chat is released')
      for (const id of ids.slice(1)) assert.equal(harness.host.followers(id), 1, id + ' stays followed')
      // Reopening a chat makes it recent again.
      await socket.call('session.resume', { session_id: 'sess-a' })
      await waitUntil(() => harness.host.followers('sess-a') === 1 && harness.host.followers('sess-b') === 0, 'the LRU moves')
    } finally {
      socket.ws.close()
    }
    await waitUntil(() => ids.every(id => harness.host.followers(id) === 0), 'all followers stop with the socket')
  } finally {
    await harness.gateway.close()
    await harness.facade.close()
  }
})

test('a foreign turn that ends while the DSH follow is down is ended when it reopens', async () => {
  const harness = await boot()
  try {
    const cookie = await signIn(harness.base, harness.password)
    const socket = await openSocket(harness.base, cookie)
    try {
      await socket.waitFor(frame => frame.params?.type === 'gateway.ready')
      await socket.call('session.resume', { session_id: 'sess-mock' })
      await waitUntil(() => harness.host.followers('sess-mock') === 1, 'the open chat is followed')
      const turn = otherClientTurn(harness.host, 'sess-mock', { turn: 9 })
      turn.start()
      turn.text('half')
      await socket.waitFor(frame => frame.params?.type === 'message.delta')
      harness.host.dropFollowers('sess-mock')
      // DSH ends the turn while nobody follows; the log records it.
      const ended = { type: 'turn/end', seq: harness.host.nextSeq(), time: Date.now(), data: { turn: 9, reason: { kind: 'aborted', reason: { kind: 'user' } } } }
      harness.host.seed('sess-mock', [ended])
      harness.host.pushFrame('sess-mock', { type: 'event', event: ended })
      const complete = await socket.waitFor(frame => frame.params?.type === 'message.complete')
      assert.deepEqual(complete.params.payload, { status: 'interrupted', text: 'half' })
      await socket.waitFor(frame => frame.params?.type === 'session.info' && frame.params.payload?.running === false)
      await waitUntil(() => harness.host.followers('sess-mock') === 1, 'the follow reopened')
    } finally {
      socket.ws.close()
    }
  } finally {
    await harness.gateway.close()
    await harness.facade.close()
  }
})

test('output outside a DSH turn never starts a turn on the phone', async () => {
  const harness = await boot()
  try {
    const cookie = await signIn(harness.base, harness.password)
    const socket = await openSocket(harness.base, cookie)
    try {
      await socket.waitFor(frame => frame.params?.type === 'gateway.ready')
      await socket.call('session.resume', { session_id: 'sess-mock' })
      await waitUntil(() => harness.host.followers('sess-mock') === 1, 'the open chat is followed')
      harness.host.pushFrame('sess-mock', { type: 'event', event: { type: 'user/message', seq: harness.host.nextSeq(), time: Date.now(), data: { content: [{ type: 'text', text: 'injected' }] } } })
      harness.host.pushFrame('sess-mock', { type: 'assistant-stream', frame: { type: 'chunk', chunk: { type: 'text-delta', text: 'stray' } } })
      harness.host.pushFrame('sess-mock', { type: 'event', event: { type: 'turn/end', seq: harness.host.nextSeq(), time: Date.now(), data: { turn: 1, reason: { kind: 'completed' } } } })
      await new Promise(resolve => setTimeout(resolve, 100))
      for (const type of ['message.start', 'message.delta', 'message.complete', 'session.info']) {
        assert.equal(eventsOf(socket, type).length, 0, type)
      }
    } finally {
      socket.ws.close()
    }
  } finally {
    await harness.gateway.close()
    await harness.facade.close()
  }
})

test('openTurnOf reads the turnBoundary projection, then the records, then the active attempt', () => {
  assert.equal(openTurnOf({ projections: { values: { turnBoundary: { openTurnStartSeq: null, lastTurn: 3 } } } }), null)
  assert.deepEqual(openTurnOf({
    records: [{ type: 'event', event: { type: 'turn/start', seq: 40, time: 1_700_000_000_000, data: { turn: 4 } } }],
    projections: { values: { turnBoundary: { openTurnStartSeq: 40, lastTurn: 4 } } },
  }), { turn: 4, time: 1_700_000_000_000 })
  assert.deepEqual(openTurnOf({ records: [{ type: 'event', event: { type: 'turn/start', seq: 5, time: 9, data: { turn: 2 } } }] }), { turn: 2, time: 9 })
  assert.equal(openTurnOf({
    records: [
      { type: 'event', event: { type: 'turn/start', seq: 5, time: 9, data: { turn: 2 } } },
      { type: 'event', event: { type: 'turn/end', seq: 6, time: 10, data: { turn: 2 } } },
    ],
  }), null)
  assert.deepEqual(openTurnOf({ records: [], assistantStream: { revision: 1, activeAttempt: { turn: 6 } } }), { turn: 6, time: undefined })
  assert.equal(openTurnOf({ records: [] }), null)
})

test('profiles.describe carries the default model Hermex Settings shows', async () => {
  const harness = await boot()
  try {
    const cookie = await signIn(harness.base, harness.password)
    const socket = await openSocket(harness.base, cookie)
    try {
      const described = await socket.call('profiles.describe', { name: 'default' })
      assert.equal(described.error, undefined)
      const catalog = await harness.host.models()
      assert.deepEqual(described.result.model, { default: catalog.default.model, provider: catalog.default.provider })
      assert.equal((await socket.call('profiles.describe', { name: 'work' })).error.code, 4001)
    } finally {
      socket.ws.close()
    }
  } finally {
    await harness.gateway.close()
    await harness.facade.close()
  }
})

/**
 * Run a body against a booted gateway with one open socket.
 * @param {(context: object) => Promise<void>} body test body.
 * @returns {Promise<void>} resolves once closed.
 */
async function withChat(body) {
  const harness = await boot()
  try {
    const cookie = await signIn(harness.base, harness.password)
    const socket = await openSocket(harness.base, cookie)
    const { host } = harness
    const set = (session_id, key, value) => socket.call('config.set', { session_id, profile: 'default', key, value })
    const shown = async session_id => {
      const { info } = (await socket.call('session.resume', { session_id, omit_messages: true })).result
      return { yolo: info.yolo, mode: info.approval_mode }
    }
    const newChat = async () => (await socket.call('session.create', {})).result.session_id
    /** Send a prompt, wait for its turn to end, and return the preset it started under. */
    const prompt = async session_id => {
      const original = host.prompt
      let under
      host.prompt = async function (input) { under = await host.actual(input.sessionId); return original.call(this, input) }
      const ended = () => eventsOf(socket, 'message.complete', session_id).length
      const before = ended()
      const reply = await socket.call('prompt.submit', { session_id, text: 'hello' })
      if (reply.error === undefined) await waitUntil(() => ended() > before, 'the turn did not end', 8000)
      host.prompt = original
      return { reply, under }
    }
    // Reads the mock's state even while a test makes the projection fail.
    host.actual = host.sessionPermission
    try {
      await body({ harness, host, socket, cookie, set, shown, newChat, prompt })
    } finally {
      socket.ws.close()
    }
  } finally {
    await harness.gateway.close()
    await harness.facade.close()
  }
}

test('a live chat switches its own permission and shows the host state', async () => {
  await withChat(async ({ host, socket, set, shown }) => {
    assert.deepEqual(await shown('sess-mock'), { yolo: false, mode: 'manual' })

    const on = await set('sess-mock', 'yolo', 'on')
    assert.deepEqual(on.result, { ok: true, key: 'yolo', scope: 'session', value: '1' })
    assert.equal(await host.actual('sess-mock'), 'danger-full-access')
    // Not "off": Hermex locks its YOLO switch on when the mode is off.
    assert.deepEqual(await shown('sess-mock'), { yolo: true, mode: 'yolo' })

    // The client changes only the control it wrote, so the frame that arrives
    // before the reply has to turn YOLO off when Manual is picked.
    const manual = await set('sess-mock', 'approvals.mode', 'manual')
    assert.equal(manual.result.value, 'manual')
    assert.equal(manual.result.scope, 'session')
    const pushed = eventsOf(socket, 'session.info', 'sess-mock').at(-1)
    assert.equal(pushed.params.payload.yolo, false)
    assert.equal(pushed.params.payload.approval_mode, 'manual')
    assert.equal('running' in pushed.params.payload, false)
    assert.ok(socket.frames.indexOf(pushed) < socket.frames.indexOf(manual))

    const off = await set('sess-mock', 'approvals.mode', 'off')
    assert.equal(off.result.value, 'off')
    assert.equal(await host.actual('sess-mock'), 'danger-full-access')
    assert.equal((await set('sess-mock', 'yolo', 'off')).result.value, '0')
    assert.equal(await host.actual('sess-mock'), 'workspace-write')

    assert.equal((await set('', 'approvals.mode', 'manual')).error.code, -32602)
    assert.equal((await set('sess-mock', 'approvals.mode', 'sometimes')).error.code, -32602)
  })
})

test('a preset Hermex has no mode for shows as custom, and YOLO off leaves Smart alone', async () => {
  await withChat(async ({ host, set, shown }) => {
    host.permissionPresets.push('read-only', 'auto')
    await host.setSessionPermission('sess-mock', 'read-only')
    assert.deepEqual(await shown('sess-mock'), { yolo: false, mode: 'custom' })
    assert.equal((await set('sess-mock', 'approvals.mode', 'smart')).result.value, 'smart')
    assert.deepEqual(await shown('sess-mock'), { yolo: false, mode: 'smart' })
    assert.equal((await set('sess-mock', 'yolo', 'off')).result.value, '0')
    assert.equal(await host.actual('sess-mock'), 'auto')
  })
})

test('YOLO off returns to the host default unless that is Full access', async () => {
  await withChat(async ({ host, set }) => {
    const catalog = defaultPreset => async () => ({ presets: ['workspace-write', 'danger-full-access', 'read-only'], defaultPreset })
    for (const [preset, expected] of [['read-only', 'read-only'], ['danger-full-access', 'workspace-write'], [undefined, 'workspace-write']]) {
      host.permissionPresets.push('read-only')
      host.permissionCatalog = catalog(preset)
      await set('sess-mock', 'yolo', 'on')
      assert.equal((await set('sess-mock', 'yolo', 'off')).result.value, '0')
      assert.equal(await host.actual('sess-mock'), expected)
    }
  })
})

test('a chat that turned YOLO off stays off on its next prompt', async () => {
  await withChat(async ({ host, set, shown, newChat, prompt }) => {
    const id = await newChat()
    assert.deepEqual(await shown(id), { yolo: false, mode: 'manual' })
    assert.equal((await set(id, 'yolo', 'on')).result.value, '1')
    assert.deepEqual(await shown(id), { yolo: true, mode: 'yolo' })
    assert.equal((await prompt(id)).under, 'danger-full-access')
    assert.equal((await set(id, 'yolo', 'off')).result.value, '0')
    assert.equal((await prompt(id)).under, 'workspace-write')
    assert.deepEqual(await shown(id), { yolo: false, mode: 'manual' })
  })
})

test('a new chat applies its choice once, so a later desktop change stands', async () => {
  await withChat(async ({ harness, host, set, newChat, prompt }) => {
    const id = await newChat()
    await set(id, 'yolo', 'on')
    assert.equal((await prompt(id)).under, 'danger-full-access')
    const { drafts } = JSON.parse(readFileSync(join(harness.dir, 'hermes-drafts.json'), 'utf8'))
    await host.setSessionPermission(drafts.find(draft => draft.id === id).backendId, 'workspace-write')
    assert.equal((await prompt(id)).under, 'workspace-write')
  })
})

test('a later choice on a new chat replaces the earlier one', async () => {
  await withChat(async ({ set, newChat, prompt }) => {
    const id = await newChat()
    await set(id, 'yolo', 'on')
    await set(id, 'approvals.mode', 'manual')
    assert.equal((await prompt(id)).under, 'workspace-write')
  })
})

test('Smart is refused without Auto review and leaves the chat usable', async () => {
  await withChat(async ({ host, set, shown, newChat, prompt }) => {
    const id = await newChat()
    for (const chat of [id, 'sess-mock']) {
      const refused = await set(chat, 'approvals.mode', 'smart')
      assert.equal(refused.error.code, -32000)
      assert.match(refused.error.message, /Auto review/)
      assert.deepEqual(await shown(chat), { yolo: false, mode: 'manual' })
    }
    assert.equal((await prompt(id)).under, 'workspace-write')
    host.permissionPresets.push('auto')
    const other = await newChat()
    assert.equal((await set(other, 'approvals.mode', 'smart')).result.value, 'smart')
    assert.equal((await prompt(other)).under, 'auto')
  })
})

test('a new chat sends nothing until its chosen mode applies, and another mode recovers it', async () => {
  await withChat(async ({ host, socket, set, shown, newChat, prompt }) => {
    host.permissionPresets.push('auto')
    const id = await newChat()
    await set(id, 'approvals.mode', 'smart')
    // Auto review is unloaded between the choice and the first prompt.
    host.permissionPresets.pop()
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const failed = await prompt(id)
      assert.equal(failed.reply.error.code, -32000)
      assert.equal(failed.under, undefined)
      assert.deepEqual(await shown(id), { yolo: false, mode: 'smart' })
    }
    // /goal starts work too, so it waits for the same choice.
    const goal = await socket.call('command.dispatch', { session_id: id, name: 'goal', arg: 'ship it' })
    assert.equal(goal.error.code, -32000)

    assert.equal((await set(id, 'approvals.mode', 'manual')).result.value, 'manual')
    assert.equal((await prompt(id)).under, 'workspace-write')
  })
})

test('an unreadable permission is shown as unknown, never as Manual', async () => {
  await withChat(async ({ host, socket, set, shown, newChat, prompt }) => {
    await set('sess-mock', 'yolo', 'on')
    host.sessionPermission = async () => { throw new Error('projection unavailable') }
    assert.deepEqual(await shown('sess-mock'), { yolo: undefined, mode: 'unknown' })
    await prompt('sess-mock')
    const started = eventsOf(socket, 'session.info', 'sess-mock').find(frame => frame.params.payload.running === true)
    assert.equal(started.params.payload.approval_mode, 'unknown')
    assert.equal('yolo' in started.params.payload, false)
    // A switch the host cannot confirm is an error, not an echo.
    host.setSessionPermission = async () => { throw new Error('the switch could not be confirmed') }
    assert.match((await set('sess-mock', 'approvals.mode', 'manual')).error.message, /could not be confirmed/)

    host.permissionCatalog = async () => { throw new Error('catalog unavailable') }
    await new Promise(resolve => setTimeout(resolve, 5100))
    const draft = await newChat()
    assert.deepEqual(await shown(draft), { yolo: undefined, mode: 'unknown' })
    assert.equal((await set(draft, 'yolo', 'on')).error.code, -32000)
  })
})

test('session.delete removes a chat for good, under either of its ids', async () => {
  await withChat(async ({ harness, host, socket, newChat, prompt }) => {
    for (const byStoredId of [false, true]) {
      const before = new Set((await host.listSessions()).map(row => row.sessionId))
      const draft = await newChat()
      await prompt(draft)
      const stored = (await host.listSessions()).map(row => row.sessionId).find(id => !before.has(id))
      assert.equal(typeof stored, 'string')
      const id = byStoredId ? stored : draft
      const reply = await socket.call('session.delete', { session_id: id, profile: 'default' })
      assert.deepEqual(reply.result, { deleted: id })
      assert.equal((await host.listSessions()).some(row => row.sessionId === stored), false)
      const { sessions } = (await socket.call('session.list', {})).result
      assert.equal(sessions.some(row => [draft, stored].includes(row.id)), false)
      assert.notEqual((await socket.call('session.delete', { session_id: id })).error, undefined)
    }
    // A chat nothing was sent in has no DSH session to delete.
    const empty = await newChat()
    host.deleteSession = async () => { throw new Error('DSH must not be asked') }
    assert.deepEqual((await socket.call('session.delete', { session_id: empty })).result, { deleted: empty })
    assert.equal(harness.host, host)
  })
})

test('session.delete refuses a busy chat with the code Hermex reads as "nothing was deleted"', async () => {
  await withChat(async ({ harness, host, socket }) => {
    host.seed('sess-busy', [])
    let asked = 0
    host.deleteSession = async () => {
      asked += 1
      throw Object.assign(new Error('This chat is still working. Stop it first, then delete it.'), { code: 'busy' })
    }
    assert.equal((await socket.call('session.delete', { session_id: 'sess-busy' })).error.code, 4023)
    assert.equal(asked, 1)
    host.deleteSession = async () => { throw Object.assign(new Error('Restart DSH'), { code: 'loaded' }) }
    assert.equal((await socket.call('session.delete', { session_id: 'sess-busy' })).error.code, 4023)
    host.deleteSession = async () => { asked += 1; throw Object.assign(new Error('needs DSH 0.4'), { code: 'unsupported' }) }
    const refused = await socket.call('session.delete', { session_id: 'sess-busy' })
    assert.equal(refused.error.code, -32000)
    assert.match(refused.error.message, /needs DSH 0\.4/)

    // Another client's turn on an open chat is refused before DSH is asked.
    await socket.call('session.resume', { session_id: 'sess-mock' })
    const turn = otherClientTurn(harness.host, 'sess-mock', { turn: 31 })
    await new Promise(resolve => setTimeout(resolve, 100))
    turn.start()
    await waitUntil(() => eventsOf(socket, 'message.start', 'sess-mock').length > 0, 'the other turn was not shown')
    asked = 0
    assert.equal((await socket.call('session.delete', { session_id: 'sess-mock' })).error.code, 4023)
    assert.equal(asked, 0)
    turn.end()
  })
})

test('a chat whose first prompt is starting is not deleted, only to come back', async () => {
  await withChat(async ({ host, socket, newChat }) => {
    const { ensureSession } = host
    let entered = false
    host.ensureSession = async function (...args) {
      entered = true
      await new Promise(resolve => setTimeout(resolve, 300))
      return ensureSession.apply(this, args)
    }
    const draft = await newChat()
    const submitted = socket.call('prompt.submit', { session_id: draft, text: 'hello' })
    await waitUntil(() => entered, 'the chat was not being created')
    assert.equal((await socket.call('session.delete', { session_id: draft })).error?.code, 4023)
    assert.equal((await submitted).error, undefined)
    await waitUntil(() => eventsOf(socket, 'message.complete', draft).length > 0, 'the turn did not end', 8000)
  })
})

test('a deleted chat is not followed again', async () => {
  await withChat(async ({ host, socket }) => {
    const { follow } = host
    let follows = 0
    host.follow = function (id, options) { if (id === 'sess-mock') follows += 1; return follow.call(this, id, options) }
    await socket.call('session.resume', { session_id: 'sess-mock' })
    await waitUntil(() => follows === 1, 'the open chat was not followed')
    assert.equal((await socket.call('session.delete', { session_id: 'sess-mock' })).error, undefined)
    await new Promise(resolve => setTimeout(resolve, 1500))
    assert.equal(follows, 1)
  })
})

test('a side question answers beside the chat, and a failure is its answer', async () => {
  await withChat(async ({ host, socket, newChat }) => {
    const answerTo = async task => {
      await waitUntil(() => eventsOf(socket, 'btw.complete', 'sess-mock').some(frame => frame.params.payload.task_id === task), 'no answer came')
      return eventsOf(socket, 'btw.complete', 'sess-mock').find(frame => frame.params.payload.task_id === task).params.payload.text
    }
    await socket.call('session.resume', { session_id: 'sess-mock' })
    const asked = (await socket.call('prompt.btw', { session_id: 'sess-mock', text: ' why? ' })).result
    assert.equal(await answerTo(asked.task_id), 'Mock answer to: why?')
    host.askAside = async () => { throw new Error('The side question took too long.') }
    const slow = (await socket.call('prompt.btw', { session_id: 'sess-mock', text: 'why?' })).result
    assert.equal(await answerTo(slow.task_id), 'The side question took too long.')
    assert.equal(eventsOf(socket, 'message.start', 'sess-mock').length, 0, 'the chat itself ran nothing')

    host.openAside = async () => { throw new Error('Side questions need DSH 0.4 or newer.') }
    assert.match((await socket.call('prompt.btw', { session_id: 'sess-mock', text: 'why?' })).error.message, /DSH 0\.4/)
    assert.match((await socket.call('prompt.btw', { session_id: await newChat(), text: 'why?' })).error.message, /Send this chat a message/)
    assert.equal((await socket.call('prompt.btw', { session_id: 'sess-mock', text: ' ' })).error.code, -32602)
  })
})

test('subagents are listed, read, stopped and steered, and only from their own chat', async () => {
  await withChat(async ({ host, socket }) => {
    const sent = []
    host.interruptSubagent = async id => { sent.push(['stop', id]) }
    host.steerSubagent = async (id, text) => {
      if (id === 'once') throw new Error('one-shot')
      sent.push(['steer', id, text])
    }
    host.workers.set('sess-mock', [
      { id: 'w1', parentId: 'sess-mock', depth: 1, label: 'Count', mode: 'continuable', createdAt: 1_800_000_000_500 },
      { id: 'once', parentId: 'w1', depth: 2, label: 'Look', mode: 'one-shot', createdAt: 1_800_000_001_000 },
    ])
    host.workers.set('sess-other', [{ id: 'theirs', parentId: 'sess-other', depth: 1, label: 'x', mode: 'continuable', createdAt: 1 }])
    const call = async (method, params) => (await socket.call(method, { session_id: 'sess-mock', ...params })).result
    assert.deepEqual((await call('subagent.list')).subagents, [
      { subagent_id: 'w1', parent_id: null, depth: 0, goal: 'Count', started_at: 1_800_000_000.5, status: 'running' },
      { subagent_id: 'once', parent_id: 'w1', depth: 1, goal: 'Look', started_at: 1_800_000_001, status: 'running' },
    ])
    assert.deepEqual(await call('subagent.tail', { subagent_id: 'w1' }), { subagent_id: 'w1', available: true, text: 'counting', truncated: false })
    host.subagentTail = async () => 'a'.repeat(20_000) + 'z'
    const long = await call('subagent.tail', { subagent_id: 'w1' })
    assert.deepEqual([long.text.length, long.text.at(-1), long.truncated], [16_000, 'z', true])
    assert.deepEqual(await call('subagent.interrupt', { subagent_id: 'w1' }), { subagent_id: 'w1', found: true })
    assert.deepEqual(await call('subagent.steer', { subagent_id: 'w1', text: 'left' }), { subagent_id: 'w1', status: 'queued' })
    assert.equal((await call('subagent.steer', { subagent_id: 'once', text: 'left' })).status, 'rejected')
    assert.deepEqual(await call('subagent.interrupt', { subagent_id: 'theirs' }), { subagent_id: 'theirs', found: false })
    assert.equal((await call('subagent.steer', { subagent_id: 'theirs', text: 'left' })).status, 'rejected')
    assert.equal((await call('subagent.tail', { subagent_id: 'theirs' })).available, false)
    assert.deepEqual(sent, [['stop', 'w1'], ['steer', 'w1', 'left']])
    assert.deepEqual((await socket.call('subagent.roster', { profile: 'default' })).result.sessions, [
      { session_id: 'sess-mock', subagents: 2, background: 0 }, { session_id: 'sess-other', subagents: 1, background: 0 },
    ])
  })
})

test('a subagent starting or stopping is announced on the chat above it', async () => {
  await withChat(async ({ host, socket }) => {
    await socket.call('session.resume', { session_id: 'sess-mock' })
    const { listSessions } = host
    host.listSessions = async options => [...await listSessions.call(host, options), { sessionId: 'w1', origin: 'subagent', parentSessionId: 'sess-mock' }]
    host.subagentListener(true, 'sess-mock')
    host.subagentListener(false, 'w1')
    await waitUntil(() => eventsOf(socket, 'subagent.complete', 'sess-mock').length === 1, 'the stop was not announced')
    assert.equal(eventsOf(socket, 'subagent.start', 'sess-mock').length, 1)
  })
})

test('session.context_breakdown answers what the context ring draws', async () => {
  await withChat(async ({ host, socket, newChat }) => {
    const { result } = await socket.call('session.context_breakdown', { session_id: 'sess-mock', profile: 'default' })
    assert.deepEqual(result.categories.map(row => [row.id, row.tokens]), [['system_prompt', 3000], ['tool_definitions', 7000], ['conversation', 500]])
    assert.equal(result.estimated_total, 10500)
    assert.deepEqual([result.context_used, result.context_max, result.context_percent, result.context_estimated], [11000, 200000, 6, false])
    assert.deepEqual(result.context_files, [])
    host.contextBreakdown = async () => ({ system: 1, tools: 2, messages: 3 })
    const estimate = (await socket.call('session.context_breakdown', { session_id: 'sess-mock' })).result
    assert.deepEqual([estimate.context_used, estimate.context_estimated, 'context_max' in estimate], [6, true, false])
    assert.equal((await socket.call('session.context_breakdown', { session_id: await newChat() })).error.code, -32000)
  })
})

test('a branch from a message cuts there, counting as the Hermes app does', async () => {
  await withChat(async ({ harness, socket }) => {
    const forks = []
    const { forkSession } = harness.host
    harness.host.forkSession = input => { forks.push(input); return forkSession.call(harness.host, input) }
    const content = text => [{ type: 'text', text }]
    harness.host.seed('sess-branch', [
      { type: 'user/message', seq: 0, time: 1, data: { content: content('hi') } },
      { type: 'assistant/message', seq: 1, time: 2, data: { message: { content: [{ type: 'tool-call', id: 'c', name: 'read', arguments: '{}' }] } } },
      { type: 'assistant/message', seq: 2, time: 3, data: { message: { content: content('hello') } } },
      { type: 'user/message', seq: 3, time: 4, data: { content: content('more') } },
    ])
    const branch = await socket.call('session.branch', { session_id: 'sess-branch', count: 2 })
    assert.equal(typeof branch.result.stored_session_id, 'string')
    assert.deepEqual(forks, [{ sessionId: 'sess-branch', atSeq: 2, messageSeq: 2 }])
    const gone = await socket.call('session.branch', { session_id: 'sess-branch', count: 9 })
    assert.match(gone.error.message, /no longer in this chat/)
    assert.equal(forks.length, 1)
  })
})

test('a branch in a chat longer than one page cuts at the message the app counted to', async () => {
  await withChat(async ({ harness, socket, cookie }) => {
    const forks = []
    const { forkSession } = harness.host
    harness.host.forkSession = input => { forks.push(input); return forkSession.call(harness.host, input) }
    const content = text => [{ type: 'text', text }]
    harness.host.seed('sess-long', Array.from({ length: 600 }, (_, seq) => (seq % 2 === 0
      ? { type: 'user/message', seq, time: seq + 1, data: { content: content('q' + seq) } }
      : { type: 'assistant/message', seq, time: seq + 1, data: { message: { content: content('a' + seq) } } })))
    // The app loads every older page, then counts from the first message it has.
    const rows = []
    for (;;) {
      const page = (await api(harness.base, '/api/sessions/sess-long/messages?order=latest&limit=500&offset=' + rows.length, { cookie })).json
      rows.unshift(...page.messages)
      if (page.messages.length < 500) break
    }
    const wanted = rows.findIndex(row => row.content === 'a401')
    await socket.call('session.branch', { session_id: 'sess-long', count: wanted + 1 })
    assert.equal(forks[0].atSeq, 401)
    assert.equal(rows[0].content, 'q0')
  })
})

test('a branch of a Full access chat reports Full access', async () => {
  await withChat(async ({ socket, set }) => {
    await set('sess-mock', 'yolo', 'on')
    const branch = await socket.call('session.branch', { session_id: 'sess-mock' })
    assert.equal(branch.result.info.yolo, true)
    assert.equal(branch.result.info.approval_mode, 'yolo')
  })
})

test('a switch made during a turn is not undone by the frame that ends it', async () => {
  await withChat(async ({ harness, socket, set }) => {
    await socket.call('session.resume', { session_id: 'sess-mock' })
    const turn = otherClientTurn(harness.host, 'sess-mock', { turn: 21 })
    await new Promise(resolve => setTimeout(resolve, 100))
    turn.start()
    const infos = () => eventsOf(socket, 'session.info', 'sess-mock').map(frame => frame.params.payload)
    await waitUntil(() => infos().some(info => info.running === true), 'the other turn was not shown')
    assert.equal(infos().find(info => info.running === true).approval_mode, 'manual')
    await set('sess-mock', 'yolo', 'on')
    turn.end()
    await waitUntil(() => infos().some(info => info.running === false), 'the other turn did not end')
    const last = infos().at(-1)
    assert.equal(last.running, false)
    assert.equal('yolo' in last, false)
    assert.equal('approval_mode' in last, false)
  })
})

test('the Hermes mobile app\'s startup reads: every field it requires, as Hermes sends them', async () => {
  const harness = await boot()
  try {
    const cookie = await signIn(harness.base, harness.password)
    const socket = await openSocket(harness.base, cookie, { advertise: false })
    try {
      await socket.waitFor(frame => frame.params?.type === 'gateway.ready')
      // The app closes the socket on `server_requests: true`; Hermes lists them.
      const capabilities = await socket.call('client.capabilities', { server_requests: true })
      assert.deepEqual(capabilities.result.server_requests, ['approval', 'clarify'])
      assert.equal(capabilities.result.ok, true)
      assert.equal(capabilities.result.device_bridge, false)

      // A bot row carries `path` (its folder) and the rest of ProfileRow.
      await socket.call('profiles.create', { name: 'pelly', description: 'a pelican' })
      const listed = await socket.call('profiles.list', { profile: 'default' })
      const pelly = listed.result.profiles.find(row => row.name === 'pelly')
      assert.equal(pelly.path, join(harness.botsDir, 'pelly'))
      assert.equal(pelly.skill_count, 0)
      assert.equal(pelly.last_session, null)
      assert.equal(listed.result.bot_mode_protocol, true)

      // Features DSH lacks read as empty, not as -32601.
      assert.deepEqual((await socket.call('delegation.status', { profile: 'pelly' })).result,
        { active: [], paused: false, max_spawn_depth: 0, max_concurrent_children: 0 })
      assert.deepEqual((await socket.call('process.list', { session_id: 'sess-mock' })).result, { processes: [] })
      assert.deepEqual((await socket.call('rollback.list', { session_id: 'sess-mock' })).result, { enabled: false, checkpoints: [] })
      assert.equal((await socket.call('gateway.capabilities', {})).result.resumed_handshake, false)
    } finally {
      socket.ws.close()
    }

    // Every transcript row has the wire row's fields; the page names the
    // profile asked for, and says whether older rows exist.
    const page = await api(harness.base, '/api/sessions/sess-mock/messages?order=latest&limit=2&offset=0&profile=default', { cookie })
    assert.equal(page.status, 200)
    assert.equal(page.json.profile, 'default')
    for (const row of page.json.messages) {
      for (const key of ['session_id', 'api_content', 'active', 'compacted', 'observed', 'display_kind', 'message_uid']) {
        assert.equal(Object.hasOwn(row, key), true, 'message row lacks ' + key)
      }
      assert.equal(row.session_id, 'sess-mock')
      assert.equal(row.active, 1)
    }
    assert.equal(typeof page.json.pagination.has_more, 'boolean')
    assert.equal(page.json.pagination.next_cursor, null)

    // A bot's list is its own chats, never the main profile's.
    const main = await api(harness.base, '/api/sessions?archived=include&limit=100&offset=0&order=recent&profile=default', { cookie })
    assert.ok(main.json.sessions.some(row => row.id === 'sess-mock'))
    for (const key of ['ended_at', 'git_branch', 'project_id', '_lineage_root_id', 'continuation_kind']) {
      assert.equal(Object.hasOwn(main.json.sessions[0], key), true, 'session row lacks ' + key)
    }
    // Counts DSH does not report are not made up: Redde shows them and hides a
    // chat counted 0 on the Watch.
    for (const key of ['tool_call_count', 'input_tokens', 'output_tokens', 'is_active']) {
      assert.equal(Object.hasOwn(main.json.sessions[0], key), false, key + ' must not be invented')
    }
    const bot = await api(harness.base, '/api/sessions?archived=include&limit=100&offset=0&order=recent&profile=pelly', { cookie })
    assert.equal(bot.json.sessions.some(row => row.id === 'sess-mock'), false)
    const unknown = await api(harness.base, '/api/sessions?profile=nobody', { cookie })
    assert.deepEqual(unknown.json.sessions, [])
  } finally {
    await harness.gateway.close()
    await harness.facade.close()
  }
})
