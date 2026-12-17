import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { resolveConfig } from '../src/config.mjs'
import { createSpeech, cutSentences, wavOf } from '../src/hermes/speech.mjs'
import { createGatewayServer } from '../src/hermes/server.mjs'
import { createFacadeServer } from '../src/server.mjs'
import { createSettingsHandler, SETTINGS_PREFIX } from '../src/settings-api.mjs'
import { createMockHost } from '../scripts/standalone.mjs'

const QWEN = 'qwen/qwen-audio-3.1-tts-flash'
const GEMINI = 'google/gemini-3.8-flash-lite-tts'
const BLOCKED = 'acme/blocked-tts'
const quiet = { info() {}, warn() {} }

/** A row of OpenRouter's speech catalogue. */
const row = (id, values) => ({
  id, name: id, output_modalities: [{ type: 'speech', supported_parameters: values === undefined ? {} : { voice: { type: 'enum', values } } }],
})

/**
 * A fake OpenRouter.
 * @returns {{fetch: Function, spoken: object[]}} client and the requests it took.
 */
function fakeOpenRouter() {
  const spoken = []
  return {
    spoken,
    async fetch(url, init = {}) {
      if (url === 'http://local.test/v1/audio/speech/models') return new Response('no', { status: 404 })
      if (url.endsWith('/models')) {
        return Response.json({ data: [
          row(QWEN, ['longke_v3.1', 'Emily_v3.1', 'Ava_v3.1', 'flash-ava_fa']),
          row(GEMINI, ['Zephyr', 'Kore']),
          row('qwen/qwen-audio-3.1-tts-next'),
          row(BLOCKED, ['x']),
        ] })
      }
      const body = JSON.parse(init.body)
      spoken.push({ url, ...body, authorization: init.headers.authorization })
      if (body.input.includes('hang')) {
        return new Promise((resolve, reject) => init.signal.addEventListener('abort', () => reject(init.signal.reason)))
      }
      if (body.model === BLOCKED) {
        return Response.json({ error: { message: 'long', metadata: { ineligibility_reasons: [{ reason: 'zdr-violation-by-guardrail' }] } } }, { status: 404 })
      }
      return new Response(Buffer.from([1, 0, 2, 0]), { headers: { 'content-type': 'audio/pcm;rate=22050;channels=1' } })
    },
  }
}

/** Build a service over a fake OpenRouter. */
function service(options = {}) {
  const router = fakeOpenRouter()
  const dir = options.dir ?? mkdtempSync(join(tmpdir(), 'speech-'))
  const speech = createSpeech({
    dir, model: QWEN, voice: 'Emily_v3.1', resolveKey: async () => 'test-key', fetch: router.fetch, logger: quiet, ...options,
  })
  return { speech, dir, spoken: router.spoken }
}

/** Boot the gateway with a fake OpenRouter and sign in. */
async function boot(options) {
  const { speech, dir, spoken } = service(options)
  const config = { ...resolveConfig({ dir }), port: 0, gatewayPort: 0, internalToken: 'test-internal-token-0123456789abcdef' }
  const host = createMockHost()
  const facade = createFacadeServer({ config, host, logger: quiet })
  const { port } = await facade.listen()
  const gateway = createGatewayServer({
    config, facadeUrl: 'http://127.0.0.1:' + port, facadeAuth: facade.auth, host, speech, logger: quiet,
    memoryHome: dir, uploadsDir: dir + '-uploads', botsDir: dir + '-bots',
  })
  const base = 'http://127.0.0.1:' + (await gateway.listen()).port
  const post = (path, body, cookie) => fetch(base + path, {
    method: 'POST', headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}) }, body: JSON.stringify(body),
  })
  const login = await post('/auth/password-login', { provider: 'basic', username: 'dsh', password: facade.auth.generatedPassword })
  const cookie = login.headers.getSetCookie().map(value => value.split(';')[0]).join('; ')
  /** Open a socket and gather what it says until it closes. */
  const socket = async path => {
    const { ticket } = await (await post('/api/auth/ws-ticket', {}, cookie)).json()
    const ws = new WebSocket(base.replace('http', 'ws') + path + '?profile=default&ticket=' + ticket)
    ws.binaryType = 'arraybuffer'
    const heard = []
    ws.addEventListener('message', event => heard.push(typeof event.data === 'string' ? JSON.parse(event.data) : Buffer.from(event.data)))
    const closed = new Promise(resolve => ws.addEventListener('close', event => resolve(event.code)))
    await new Promise((resolve, reject) => { ws.addEventListener('open', resolve); ws.addEventListener('error', reject) })
    return { ws, heard, closed }
  }
  return { spoken, post: (path, body) => post(path, body, cookie), anonymous: post, socket, close: async () => { await gateway.close(); await facade.close() } }
}

test('a WAV header describes its samples', () => {
  const wav = wavOf(Buffer.alloc(100), 22050, 1)
  assert.equal(wav.length, 144)
  assert.equal(wav.toString('latin1', 0, 4) + wav.toString('latin1', 8, 16) + wav.toString('latin1', 36, 40), 'RIFFWAVEfmt data')
  assert.equal(wav.readUInt32LE(24), 22050)
  assert.equal(wav.readUInt32LE(28), 44100)
  assert.equal(wav.readUInt32LE(40), 100)
})

test('only finished sentences are cut', () => {
  assert.deepEqual(cutSentences('Done. It is 3.5 now! And th'), { sentences: ['Done.', 'It is 3.5 now!'], rest: 'And th' })
  assert.deepEqual(cutSentences('好的。接着'), { sentences: ['好的。'], rest: '接着' })
  assert.deepEqual(cutSentences('Wait.'), { sentences: [], rest: 'Wait.' })
})

test('config takes the model, voice and key name', () => {
  const plain = resolveConfig({})
  assert.deepEqual([plain.speechModel, plain.speechVoice, plain.speechProvider], [QWEN, 'Emily_v3.1', 'openrouter'])
  // Another model must not inherit a voice it does not have.
  assert.equal(resolveConfig({ speechModel: GEMINI }).speechVoice, '')
})

test('/voice changes the voice, keeps it, and refuses one that does not speak', async () => {
  const { speech, dir, spoken } = service()
  assert.match(await speech.command(''), /qwen-audio-3\.1-tts-flash \(Emily_v3\.1\)/)
  assert.match(await speech.command('voices'), /`Emily_v3\.1` ← now/)
  assert.match(await speech.command('models gemini'), /^Speech models:\n\n- `google\/gemini-3\.8-flash-lite-tts`$/)
  await speech.command('ava')
  assert.deepEqual(speech.current, { provider: 'openrouter', model: QWEN, voice: 'Ava_v3.1' })
  await speech.command('model gemini Kore')
  assert.deepEqual(spoken.at(-1), { url: 'https://openrouter.ai/api/v1/audio/speech', model: GEMINI, voice: 'Kore', input: 'Hello.', response_format: 'pcm', authorization: 'Bearer test-key' })
  // A restart reads the same choice.
  assert.deepEqual(service({ dir }).speech.current, { provider: 'openrouter', model: GEMINI, voice: 'Kore' })
  await assert.rejects(speech.command('model blocked'), /guardrails on .* do not allow acme\/blocked-tts.*Still using google/)
  await assert.rejects(speech.command('model qwen'), /Several models match/)
  await assert.rejects(speech.command('nobody'), /No voice named nobody/)
  assert.deepEqual(speech.current, { provider: 'openrouter', model: GEMINI, voice: 'Kore' })
  // A model without voices is asked for none.
  await speech.command('model tts-next')
  assert.equal('voice' in spoken.at(-1), false)
  await speech.command('reset')
  assert.deepEqual(speech.current, { provider: 'openrouter', model: QWEN, voice: 'Emily_v3.1' })
})

test('a missing key and a silent provider are named', async () => {
  await assert.rejects(service({ resolveKey: async () => undefined }).speech.speak('hi'), /OpenRouter has no API key: set OPENROUTER_API_KEY/)
  // A referenced timer keeps the loop alive: the stall timer is the only other one.
  await assert.rejects(service({ stallMs: 30 }).speech.speak('hang'), error => error.statusCode === 504)
})

test('POST /api/audio/speak answers a WAV data URL and names the voice', async () => {
  const app = await boot()
  try {
    assert.equal((await app.anonymous('/api/audio/speak', { text: 'hi' })).status, 401)
    assert.equal((await app.post('/api/audio/speak', { text: ' ' })).status, 400)
    assert.equal((await app.post('/api/audio/speak?profile=ghost', { text: 'hi' })).status, 404)
    const reply = await (await app.post('/api/audio/speak?profile=default', { text: 'Hi there.' })).json()
    assert.equal(reply.ok, true)
    assert.equal(reply.mime_type, 'audio/wav')
    assert.equal(reply.provider, QWEN + ' (Emily_v3.1)')
    const wav = Buffer.from(reply.data_url.split('base64,')[1], 'base64')
    assert.equal(wav.readUInt32LE(24), 22050)
    assert.deepEqual([...wav.subarray(44)], [1, 0, 2, 0])
  } finally { await app.close() }
})

test('speak-stream sends start, PCM and end, and no chat frames', async () => {
  const app = await boot()
  try {
    const { ws, heard, closed } = await app.socket('/api/audio/speak-stream')
    ws.send(JSON.stringify({ text: 'One. Two.', done: true }))
    assert.equal(await closed, 1000)
    assert.deepEqual(heard, [{ type: 'start', sample_rate: 22050, channels: 1 }, Buffer.from([1, 0, 2, 0]), { type: 'end' }])
    assert.deepEqual(app.spoken.map(entry => entry.input), ['One. Two.'])
  } finally { await app.close() }
})

test('speak-stream speaks sentences as the text arrives', async () => {
  const app = await boot()
  try {
    const { ws, heard, closed } = await app.socket('/api/audio/speak-stream')
    ws.send(JSON.stringify({ text: 'One. Tw' }))
    ws.send(JSON.stringify({ text: 'o.' }))
    ws.send(JSON.stringify({ done: true }))
    await closed
    assert.deepEqual(app.spoken.map(entry => entry.input), ['One.', 'Two.'])
    assert.equal(heard.filter(frame => frame.type === 'start').length, 1)
    assert.deepEqual(heard.at(-1), { type: 'end' })
  } finally { await app.close() }
})

test('speak-stream closes on a failure, so the phone uses its own voice at once', async () => {
  const app = await boot({ model: BLOCKED, voice: 'x' })
  try {
    const { ws, heard, closed } = await app.socket('/api/audio/speak-stream')
    ws.send(JSON.stringify({ text: 'Hi.', done: true }))
    assert.equal(await closed, 1011)
    assert.deepEqual(heard, [])
    const reply = await app.post('/api/audio/speak', { text: 'hi' })
    assert.equal(reply.status, 400)
    assert.match((await reply.json()).detail, /guardrails/)
  } finally { await app.close() }
})

test('the slash panel lists /voice and slash.exec runs it', async () => {
  const app = await boot()
  try {
    const { ws, heard, closed } = await app.socket('/api/ws')
    const call = async (id, method, params) => {
      ws.send(JSON.stringify({ jsonrpc: '2.0', id, method, params }))
      for (let tries = 0; tries < 200; tries += 1) {
        const frame = heard.find(entry => entry.id === id)
        if (frame !== undefined) return frame
        await new Promise(resolve => setTimeout(resolve, 10))
      }
      throw new Error('no answer to ' + method)
    }
    const catalog = await call('1', 'commands.catalog', {})
    assert.ok(catalog.result.pairs.some(pair => pair[0] === '/voice'))
    const changed = await call('2', 'slash.exec', { session_id: 'any', command: 'voice ava' })
    assert.deepEqual(changed.result, { type: 'exec', output: 'Replies are now read by ' + QWEN + ' (Ava_v3.1).' })
    const refused = await call('3', 'slash.exec', { session_id: 'any', command: 'voice nobody' })
    assert.match(refused.error.message, /No voice named nobody/)
    ws.close()
    await closed
  } finally { await app.close() }
})

/** DSH's textToSpeech service, as 0.3 exposes it. */
function fakeHostSpeech(phase = 'ready') {
  return {
    snapshot: () => ({ selected: 'deepseek-tts', providers: [{ id: 'deepseek-tts', name: 'DeepSeek', audio: { sampleRate: 16000 }, voices: ['stella', 'tide'], availability: { phase } }] }),
    resolve: request => request,
    async * synthesize(spec) { assert.equal(spec.voice, 'tide'); yield new Uint8Array([9, 0]) },
  }
}

test('DSH\'s own voice is offered and speaks without OpenRouter', async () => {
  const { speech, spoken } = service({ hostSpeech: () => fakeHostSpeech() })
  assert.deepEqual((await speech.describe()).providers.map(entry => entry.id), ['openrouter', 'dsh'])
  await speech.command('provider dsh deepseek-tts tide')
  const { wav, provider } = await speech.speak('Hi.')
  assert.equal(wav.readUInt32LE(24), 16000)
  assert.equal(provider, 'deepseek-tts (tide) on DSH')
  assert.equal(spoken.length, 0)
  const set = { provider: 'dsh', model: 'deepseek-tts', voice: 'tide' }
  await assert.rejects(service(set).speech.speak('Hi.'), /read-aloud plugin/)
  await assert.rejects(service({ ...set, hostSpeech: () => fakeHostSpeech('unavailable') }).speech.speak('Hi.'), /sign-in/)
})

test('a DSH provider is asked at its own address with its own key', async () => {
  const { speech, dir, spoken } = service({
    resolveKey: async ref => ({ OPENROUTER_API_KEY: 'one', OTHER_KEY: 'two' })[ref],
    listProviders: async () => [
      { id: 'openrouter', name: 'openrouter', baseUrl: 'http://relay.test/v1', keyEnv: 'OPENROUTER_API_KEY' },
      { id: 'second', name: 'Second', baseUrl: 'http://relay.test/v1', keyEnv: 'OTHER_KEY' },
      { id: 'local', name: 'Local', baseUrl: 'http://local.test/v1' },
      { id: 'keyless', name: 'Keyless', baseUrl: 'http://relay.test/v1', keyEnv: 'UNSET' },
    ],
  })
  // The same model on another key needs no model name.
  await speech.command('provider second')
  assert.deepEqual(speech.current, { provider: 'second', model: QWEN, voice: 'Emily_v3.1' })
  assert.equal(spoken.at(-1).url, 'http://relay.test/v1/audio/speech')
  assert.equal(spoken.at(-1).authorization, 'Bearer two')
  assert.equal(service({ dir }).speech.current.provider, 'second')
  // One that lists nothing takes typed names, and one with no key sends none.
  assert.equal((await speech.describe('local')).models, null)
  await assert.rejects(speech.command('provider local'), /Name a model too/)
  await speech.command('provider local my-tts bob')
  assert.deepEqual(speech.current, { provider: 'local', model: 'my-tts', voice: 'bob' })
  assert.equal(spoken.at(-1).authorization, undefined)
  // A provider that cannot be read still lets the page open.
  const page = await speech.describe('keyless')
  assert.match(page.problem, /Keyless has no API key/)
  assert.equal(page.providers.length, 4)
})

test('the Settings API answers only a signed-in peer, and changes the same choice /voice does', async t => {
  const { speech } = service()
  const handler = createSettingsHandler({ speech, logger: quiet })
  let peer = {}
  const server = createServer((req, res) => handler(req, res, peer))
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => server.close())
  const call = async (path, body, type = 'application/json') => {
    const response = await fetch('http://127.0.0.1:' + server.address().port + SETTINGS_PREFIX + path,
      body === undefined ? {} : { method: 'POST', headers: { 'content-type': type }, body: JSON.stringify(body) })
    return { status: response.status, json: await response.json() }
  }
  const page = await call('/voice')
  assert.deepEqual(page.json.current, { provider: 'openrouter', model: QWEN, voice: 'Emily_v3.1' })
  assert.equal(page.json.models.length, 4)
  assert.match((await call('/voice/sample', { provider: 'openrouter', model: GEMINI, voice: 'Kore' })).json.audio, /^data:audio\/wav;base64,UklGR/)
  assert.equal(speech.current.model, QWEN, 'playing a sample changes nothing')
  assert.equal((await call('/voice', { provider: 'openrouter', model: GEMINI, voice: 'Kore' })).status, 200)
  assert.deepEqual(speech.current, { provider: 'openrouter', model: GEMINI, voice: 'Kore' })
  const refused = await call('/voice', { provider: 'openrouter', model: BLOCKED, voice: 'x' })
  assert.equal(refused.status, 400)
  assert.match(refused.json.error, /guardrails/)
  assert.equal((await call('/voice', { provider: 'ghost', model: GEMINI, voice: 'Kore' })).status, 400)
  assert.equal((await call('/voice', { provider: 'openrouter', model: ' ' })).status, 400)
  assert.equal((await call('/voice', { provider: 'openrouter', model: GEMINI, voice: 'Kore' }, 'text/plain')).status, 415)
  assert.deepEqual((await call('/voice/reset', {})).json.current, { provider: 'openrouter', model: QWEN, voice: 'Emily_v3.1' })
  peer = undefined
  assert.equal((await call('/voice')).status, 401)
})

test('the mounted name is the package name, which DSH needs to find the page', () => {
  const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
  const patch = readFileSync(new URL('../cordis.patch.yml', import.meta.url), 'utf8')
  const client = readFileSync(new URL('../client.js', import.meta.url), 'utf8')
  assert.equal(/\n\s+name: '([^']+)'/.exec(patch)[1], manifest.name)
  assert.equal(/\n\s+id: '([^']+)'/.exec(client)[1], manifest.name)
  assert.ok(manifest.files.includes('client.js'))
})
