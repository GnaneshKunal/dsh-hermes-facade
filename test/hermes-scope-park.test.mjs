import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { createFacadeServer } from '../src/server.mjs'
import { resolveConfig } from '../src/config.mjs'
import { createGatewayServer } from '../src/hermes/server.mjs'
import { createMockHost } from '../scripts/standalone.mjs'

/**
 * Boot the facade and the gateway on ephemeral ports.
 * @param {object} [options] options.
 * @param {string} [options.eventScope] event scope to configure.
 * @param {number} [options.interactionTimeoutMs] ask lifetime; 0 parks the ask.
 * @param {number} [options.turnDelay] mock turn delay.
 * @returns {Promise<object>} harness.
 */
async function boot({ eventScope, interactionTimeoutMs, turnDelay, client } = {}) {
  // The mock refuses cards unless a phone is attached, as the real host does on
  // its own predicate. A gateway test always has one, so default to attached.
  const dir = mkdtempSync(join(tmpdir(), 'hermes-scope-'))
  const host = createMockHost(client === undefined ? {} : { client })
  if (turnDelay !== undefined) host.setTurnDelay(turnDelay)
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
    ...(eventScope === undefined ? {} : { eventScope }),
    ...(interactionTimeoutMs === undefined ? {} : { interactionTimeoutMs }),
  }
  const facade = createFacadeServer({ config, host })
  const address = await facade.listen()
  const gateway = createGatewayServer({
    config: resolvedForGateway(config),
    facadeUrl: 'http://127.0.0.1:' + address.port,
    facadeAuth: facade.auth,
    host,
    // Same as the gateway suite: the resolved scope only reaches the hub when
    // the harness's own config is resolved, and its token and port stay its own.
    memoryHome: dir,
    uploadsDir: dir + '-uploads',
  })
  const gatewayAddress = await gateway.listen()
  return {
    host,
    facade,
    gateway,
    base: 'http://127.0.0.1:' + gatewayAddress.port,
    facadeBase: 'http://127.0.0.1:' + address.port,
    password: facade.auth.generatedPassword,
  }
}

/**
 * Resolve a harness config for the gateway.
 *
 * The gateway reads eventScope and interactionTimeoutMs from the resolved
 * config, while this harness builds its own literal object; without resolving,
 * an `eventScope: 'subscribed'` boot ran as broadcast. The resolver also owns
 * the ephemeral-port and internal-token conventions this harness keeps.
 * @param {object} config harness config.
 * @returns {object} resolved config for the gateway.
 */
function resolvedForGateway(config) {
  return { ...resolveConfig(config), gatewayPort: config.gatewayPort, internalToken: config.internalToken }
}

/**
 * POST JSON to the facade with the internal token, as the gateway does.
 * @param {string} base facade base url.
 * @param {string} path path.
 * @param {object} body body.
 * @param {object} [headers] extra headers.
 * @returns {Promise<{status: number, json: object}>} reply.
 */
async function internalPost(base, path, body, headers = {}) {
  const reply = await fetch(base + path, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-facade-internal': 'test-internal-token-0123456789abcdef',
      ...headers,
    },
    body: JSON.stringify(body),
  })
  const text = await reply.text()
  return { status: reply.status, json: text.length === 0 ? {} : JSON.parse(text) }
}

/**
 * Sign in and return the cookie header.
 * @param {string} base base url.
 * @param {string} password password.
 * @returns {Promise<string>} cookie header.
 */
async function signIn(base, password) {
  const reply = await fetch(base + '/auth/password-login', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ provider: 'basic', username: 'dsh', password }),
  })
  assert.equal(reply.status, 200, 'login must succeed')
  return reply.headers.getSetCookie().map(cookie => cookie.split(';')[0]).join('; ')
}

/**
 * Open a gateway socket and collect frames.
 * @param {string} base gateway base url.
 * @param {string} cookie cookie header.
 * @returns {Promise<object>} socket.
 */
async function openSocket(base, cookie) {
  const ticketReply = await fetch(base + '/api/auth/ws-ticket', {
    method: 'POST',
    headers: { 'content-type': 'application/json', cookie },
    body: '{}',
  })
  assert.equal(ticketReply.status, 200)
  const { ticket } = await ticketReply.json()
  const ws = new WebSocket(base.replace('http://', 'ws://') + '/api/ws', ['hermes-gateway-v1', 'hermes-gateway-ticket.' + ticket])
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
   * Wait for the first matching frame.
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
  const identify = 'caps-' + Math.random().toString(36).slice(2, 8)
  ws.send(JSON.stringify({ jsonrpc: '2.0', id: identify, method: 'client.capabilities', params: { server_requests: true } }))
  await waitFor(frame => frame.id === identify)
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
  /**
   * Send a raw frame without waiting for an answer.
   * @param {object} frame frame.
   * @returns {void}
   */
  function send(frame) { ws.send(JSON.stringify(frame)) }
  return { ws, frames, waitFor, call, send }
}

test('a socket that only read a chat does not receive its frames', async () => {
  const harness = await boot({ eventScope: 'subscribed', turnDelay: 40 })
  try {
    const cookie = await signIn(harness.base, harness.password)
    const watcher = await openSocket(harness.base, cookie)
    const talker = await openSocket(harness.base, cookie)
    try {
      await watcher.waitFor(frame => frame.params?.type === 'gateway.ready')
      // Reading the list is not attaching to a chat; a reader that never
      // attached must not get another screen's reasoning or tool output.
      await watcher.call('session.list', {})
      await talker.call('prompt.submit', { session_id: 'sess-mock', text: 'hello' })
      await talker.waitFor(frame => frame.params?.type === 'message.complete')
      assert.deepEqual(watcher.frames.filter(frame => frame.params?.session_id === 'sess-mock'), [])
    } finally {
      watcher.ws.close()
      talker.ws.close()
    }
  } finally {
    await harness.gateway.close()
    await harness.facade.close()
  }
})

test('a free-text param that reads like a session id does not subscribe', async () => {
  const harness = await boot({ eventScope: 'subscribed', turnDelay: 40 })
  try {
    const cookie = await signIn(harness.base, harness.password)
    const watcher = await openSocket(harness.base, cookie)
    const talker = await openSocket(harness.base, cookie)
    try {
      await watcher.waitFor(frame => frame.params?.type === 'gateway.ready')
      // The watcher names sess-other on its own rename, so the leak must be
      // proven on a third socket that named no session at all: the rename is
      // somebody else's, and only its title text reads like a session id.
      // session.title with the title of that same chat: a request that names a
      // session, with free text in its params. The socket is subscribed by the
      // former, so a rule that reads values cannot be told apart here.
      await watcher.call('session.title', { session_id: 'sess-other', title: 'other notes' })
      await talker.call('prompt.submit', { session_id: 'sess-mock', text: 'hello' })
      await talker.waitFor(frame => frame.params?.type === 'message.complete')
      assert.deepEqual(
        watcher.frames.filter(frame => frame.params?.session_id === 'sess-mock'),
        [],
        'a title value must not subscribe the socket to a session',
      )
    } finally {
      watcher.ws.close()
      talker.ws.close()
    }
  } finally {
    await harness.gateway.close()
    await harness.facade.close()
  }
})

test('a turn end releases the cards of that stream through the facade surface once per entry', async () => {
  const released = []
  const hostSurface = {
    releaseAsks: ({ streamId, reason }) => { released.push({ streamId, reason }); return 1 },
    async invoke() { return {} },
    stream() { return Promise.resolve((async function* empty() {})()) },
    setClientPredicate() {},
    onInteraction() { return () => {} },
  }
  const dir = mkdtempSync(join(tmpdir(), 'hermes-runner-'))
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
    internalToken: 'runner-internal-token-0123456789abcdef',
    historyWindow: 800,
    historyPage: 200,
    interactionTimeoutMs: 0,
  }
  const facade = createFacadeServer({ config, host: hostSurface })
  const address = await facade.listen()
  const gateway = createGatewayServer({
    config: resolvedForGateway(config),
    facadeUrl: 'http://127.0.0.1:' + address.port,
    facadeAuth: facade.auth,
    host: hostSurface,
  })
  try {
    // No socket ever asks, as in a legacy chat: the request is registered and
    // the turn then ends, which must release exactly that stream's card.
    const answer = gateway.requests.call('approval', { session_id: 'sess-mock', request_id: 'ap-1' }, {
      sessionId: 'sess-mock', timeoutMs: 0, streamId: 'stream-1',
    })
    assert.equal(gateway.requests.openFor('sess-mock').length, 1)
    gateway.requests.endStream('stream-1', 'released')
    assert.deepEqual(released, [{ streamId: 'stream-1', reason: 'released' }])
    assert.deepEqual(gateway.requests.openFor('sess-mock'), [], 'a released card leaves open_requests')
    assert.equal(await answer, null)
  } finally {
    await gateway.close()
    await facade.close()
  }
})

test('a socket answering a server request with a session id does not subscribe to it', async () => {
  const harness = await boot({ eventScope: 'subscribed', turnDelay: 40 })
  try {
    const cookie = await signIn(harness.base, harness.password)
    const watcher = await openSocket(harness.base, cookie)
    const talker = await openSocket(harness.base, cookie)
    try {
      await watcher.waitFor(frame => frame.params?.type === 'gateway.ready')
      // A JSON-RPC answer to somebody else's request. It is not a request to
      // see anything, even though client.capabilities reports that this socket
      // accepts server requests.
      watcher.send({ jsonrpc: '2.0', id: 'srv-nobody', result: { session_id: 'sess-mock' } })
      await new Promise(resolve => setTimeout(resolve, 50))
      await talker.call('prompt.submit', { session_id: 'sess-mock', text: 'hello' })
      await talker.waitFor(frame => frame.params?.type === 'message.complete')
      assert.deepEqual(
        watcher.frames.filter(frame => frame.params?.session_id === 'sess-mock'),
        [],
        'an answer frame must not name a session',
      )
    } finally {
      watcher.ws.close()
      talker.ws.close()
    }
  } finally {
    await harness.gateway.close()
    await harness.facade.close()
  }
})
