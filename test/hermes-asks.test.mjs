/**
 * The life of an approval or question card on the Hermes listener: it leaves
 * the phone as soon as the host's ask is over, it never blocks the turn it
 * belongs to, and it follows the chat whichever of its two ids is used.
 */
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { createMockHost } from '../scripts/standalone.mjs'
import { createGatewayServer } from '../src/hermes/server.mjs'
import { createFacadeServer } from '../src/server.mjs'

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

/** Poll until a condition holds. */
async function until(check, what, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs
  while (!check()) {
    if (Date.now() > deadline) throw new Error('timed out: ' + what)
    await sleep(10)
  }
}

/** Run one test against a facade and gateway whose cards never expire. */
async function withGateway(turnDelay, body, { interactionTimeoutMs = 0 } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'hermes-asks-'))
  const host = createMockHost()
  host.setTurnDelay(turnDelay)
  const config = {
    port: 0, bindHost: '127.0.0.1', dir, tokenTtlSeconds: 3600, gatewayPort: 0, gatewayBindHost: '127.0.0.1',
    internalToken: 'test-internal-token-0123456789abcdef', historyWindow: 800, historyPage: 200, interactionTimeoutMs,
  }
  const facade = createFacadeServer({ config, host })
  const address = await facade.listen()
  const gateway = createGatewayServer({
    config, facadeUrl: 'http://127.0.0.1:' + address.port, facadeAuth: facade.auth, host, memoryHome: dir, uploadsDir: join(dir, 'uploads'),
  })
  const base = 'http://127.0.0.1:' + (await gateway.listen()).port
  const login = await fetch(base + '/auth/password-login', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ provider: 'basic', username: 'dsh', password: facade.auth.generatedPassword }),
  })
  const cookie = login.headers.getSetCookie().map(value => value.split(';')[0]).join('; ')
  const sockets = []
  const connect = async () => {
    const reply = await fetch(base + '/api/auth/ws-ticket', { method: 'POST', headers: { cookie, 'content-type': 'application/json' }, body: '{}' })
    const { ticket } = await reply.json()
    const ws = new WebSocket(base.replace('http', 'ws') + '/api/ws', ['hermes-gateway-v1', 'hermes-gateway-ticket.' + ticket])
    sockets.push(ws)
    const frames = []
    ws.addEventListener('message', event => frames.push(JSON.parse(event.data)))
    await new Promise((resolve, reject) => { ws.addEventListener('open', resolve); ws.addEventListener('error', reject) })
    let counter = 0
    const socket = {
      ws,
      frames,
      async waitFor(predicate, what) {
        await until(() => frames.some(predicate), what)
        return frames.find(predicate)
      },
      async call(method, params = {}) {
        const id = 'c' + (++counter)
        ws.send(JSON.stringify({ jsonrpc: '2.0', id, method, params }))
        return (await socket.waitFor(frame => frame.id === id && frame.method === undefined, method)).result
      },
      events: (type, sessionId) => frames.filter(frame => frame.params?.type === type
        && (sessionId === undefined || frame.params.session_id === sessionId)).map(frame => frame.params),
      cards: method => frames.filter(frame => frame.method === method),
    }
    await socket.call('client.capabilities', { server_requests: true })
    return socket
  }
  try {
    await body({ host, facade, gateway, connect })
  } finally {
    for (const ws of sockets) ws.close()
    await gateway.close()
    await facade.close()
    rmSync(dir, { recursive: true, force: true })
  }
}

const openOf = async (socket, sessionId) =>
  (await socket.call('session.resume', { session_id: sessionId, omit_messages: true })).open_requests

for (const [kind, simulate] of [['approval', 'simulateApproval'], ['clarify', 'simulateClarification']]) {
  test(kind + ' resolved elsewhere leaves the phone and the turn goes on', async () => {
    await withGateway(400, async ({ host, connect }) => {
      const socket = await connect()
      await socket.call('prompt.submit', { session_id: 'sess-mock', text: 'go' })
      host[simulate]('sess-mock')
      const card = await socket.waitFor(frame => frame.method === kind, 'card')
      host.simulatePromptResolved('sess-mock', kind)
      const cancel = await socket.waitFor(frame => frame.params?.type === 'request.cancel', 'cancel')
      assert.equal(cancel.params.payload.id, card.id)
      assert.deepEqual(await openOf(socket, 'sess-mock'), [])
      await socket.waitFor(frame => frame.params?.type === 'message.complete', 'the turn to end')
    })
  })
}

test('a turn that ends with its card unanswered ends on the phone too', async () => {
  await withGateway(150, async ({ host, gateway, connect }) => {
    const socket = await connect()
    await socket.call('prompt.submit', { session_id: 'sess-mock', text: 'go' })
    host.simulateApproval('sess-mock')
    await socket.waitFor(frame => frame.method === 'approval', 'card')
    await socket.waitFor(frame => frame.params?.type === 'message.complete', 'the turn to end')
    await until(() => gateway.activeSessions === 0, 'the runner to settle')
    assert.deepEqual(await openOf(socket, 'sess-mock'), [])
    assert.equal((await socket.call('prompt.submit', { session_id: 'sess-mock', text: 'again' })).status, 'streaming')
  })
})

test('an approval settling leaves an open question alone, and a repeat raises no second card', async () => {
  await withGateway(1000, async ({ host, connect }) => {
    const socket = await connect()
    await socket.call('prompt.submit', { session_id: 'sess-mock', text: 'go' })
    const first = host.simulateApproval('sess-mock', { command: 'bash' })
    // The facade repeats the oldest ask while several are pending.
    const second = host.simulateApproval('sess-mock', { command: 'edit' })
    host.simulateClarification('sess-mock')
    await socket.waitFor(frame => frame.method === 'clarify', 'question')
    assert.deepEqual(socket.cards('approval').map(card => card.params.request_id), [first.approval_id])
    await socket.call('approval.respond', { request_id: first.approval_id, choice: 'once' })
    await socket.waitFor(frame => frame.method === 'approval' && frame.params.request_id === second.approval_id, 'second card')
    await socket.call('approval.respond', { request_id: second.approval_id, choice: 'once' })
    await until(() => host.pendingApproval('sess-mock') === undefined, 'both answers')
    await sleep(50)
    assert.deepEqual((await openOf(socket, 'sess-mock')).map(row => row.method), ['clarify'])
    assert.equal(socket.cards('approval').length, 2)
  })
})

test('a card the host did not accept an answer for is raised again', async () => {
  await withGateway(1000, async ({ host, connect }) => {
    const socket = await connect()
    await socket.call('prompt.submit', { session_id: 'sess-mock', text: 'go' })
    const ask = host.simulateApproval('sess-mock')
    await socket.waitFor(frame => frame.method === 'approval', 'card')
    await socket.call('approval.respond', { request_id: ask.approval_id, choice: 'sometimes' })
    await until(() => socket.cards('approval').length === 2, 'the card again')
    await socket.call('approval.respond', { request_id: ask.approval_id, choice: 'once' })
    await until(() => host.lastApprovalOutcome === 'allowed-once', 'the answer')
  })
})

test('a client that fails to show a card does not withdraw it', async () => {
  await withGateway(1000, async ({ host, connect }) => {
    const socket = await connect()
    await socket.call('prompt.submit', { session_id: 'sess-mock', text: 'go' })
    host.simulateApproval('sess-mock')
    const card = await socket.waitFor(frame => frame.method === 'approval', 'card')
    socket.ws.send(JSON.stringify({ jsonrpc: '2.0', id: card.id, error: { code: -32601, message: 'no' } }))
    assert.equal((await openOf(socket, 'sess-mock')).length, 1)
  })
})

test('a running chat reopened by its DSH id keeps its card, its reply and its controls', async () => {
  await withGateway(700, async ({ host, gateway, connect }) => {
    const first = await connect()
    const draftId = (await first.call('session.create', {})).session_id
    await first.call('prompt.submit', { session_id: draftId, text: 'go' })
    const backendId = (await host.listSessions()).map(row => row.sessionId ?? row.id).find(id => id !== 'sess-mock' && id !== undefined)
    assert.notEqual(backendId, undefined)
    host.simulateApproval(backendId)
    const card = await first.waitFor(frame => frame.method === 'approval', 'card')
    assert.equal(card.params.session_id, draftId)
    first.ws.close()

    const second = await connect()
    const open = await openOf(second, backendId)
    assert.deepEqual(open.map(row => [row.id, row.params.session_id]), [[card.id, backendId]])
    await second.call('approval.respond', { request_id: card.params.request_id, choice: 'once' })
    await until(() => second.events('request.cancel', backendId).length === 1, 'the withdrawal')

    // A live card is addressed to the id this screen holds.
    host.simulateApproval(backendId, { command: 'edit' })
    const next = await second.waitFor(frame => frame.method === 'approval', 'live card')
    assert.equal(next.params.session_id, backendId)
    host.simulatePromptResolved(backendId)

    // A prompt waits for the running turn instead of opening a second stream.
    const queued = await second.call('prompt.submit', { session_id: backendId, text: 'next' })
    assert.deepEqual([queued.status, queued.session_id], ['queued', backendId])
    assert.equal(gateway.activeSessions, 1)

    await until(() => second.events('message.complete', backendId).length === 1, 'the reply')
    assert.ok(second.events('message.delta', backendId).length > 0)
    const ended = second.events('session.info', backendId).find(event => event.payload.running === false)
    assert.equal(ended.payload.session_id, backendId)

    await until(() => second.events('message.start', backendId).length === 1, 'the queued prompt')
    assert.equal((await second.call('session.interrupt', { session_id: backendId })).interrupted, true)
    await until(() => gateway.activeSessions === 0, 'the stop')
  })
})

test('a card still expires when a timeout is set', async () => {
  await withGateway(1000, async ({ host, connect }) => {
    const socket = await connect()
    await socket.call('prompt.submit', { session_id: 'sess-mock', text: 'go' })
    host.simulateApproval('sess-mock')
    const cancel = await socket.waitFor(frame => frame.params?.type === 'request.cancel', 'expiry')
    assert.equal(cancel.params.payload.reason, 'timeout')
  }, { interactionTimeoutMs: 80 })
})

test('a client follows only the chats it uses, but is asked and told about every card', async () => {
  await withGateway(400, async ({ host, connect }) => {
    const [owner, viewer, idle] = [await connect(), await connect(), await connect()]
    await viewer.call('session.resume', { session_id: 'sess-mock', omit_messages: true })
    const draftId = (await idle.call('session.create', {})).session_id
    await owner.call('prompt.submit', { session_id: 'sess-mock', text: 'go' })
    host.simulateApproval('sess-mock')
    for (const socket of [owner, viewer, idle]) await socket.waitFor(frame => frame.method === 'approval', 'card')
    host.simulatePromptResolved('sess-mock')
    for (const socket of [owner, viewer]) {
      await socket.waitFor(frame => frame.params?.type === 'message.complete', 'the reply')
      assert.equal(socket.events('message.start', 'sess-mock').length, 1)
    }
    await until(() => idle.events('request.cancel').length > 0, 'the withdrawal')
    assert.deepEqual([...new Set(idle.frames.filter(frame => frame.params?.session_id === 'sess-mock' && frame.method === 'event')
      .map(frame => frame.params.type))], ['request.cancel'])

    // The id in the reply is enough: nothing else has named the new chat.
    await owner.call('config.set', { session_id: draftId, key: 'yolo', value: 'on' })
    await idle.waitFor(frame => frame.params?.type === 'session.info' && frame.params.session_id === draftId, 'the new chat')
  })
})
