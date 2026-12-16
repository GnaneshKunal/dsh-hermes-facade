/**
 * Fast over dsh-openrouter-plus: the relay is found from the chat's provider
 * row, Fast on sets the configured throughput preset, and off hands the chat
 * back without disturbing a preset Fast did not set.
 */
import assert from 'node:assert/strict'
import test from 'node:test'

import { createFastMode, fastPresetOf, FastUnavailable, loopbackOriginOf } from '../src/hermes/fast.mjs'

const PLUGIN = { name: 'dsh-openrouter-plus', enabled: true, availability: 'profile' }

/**
 * A fake relay on one origin, answering the plugin's control API.
 * @param {object} [options] options.
 * @param {string} [options.origin] the relay's origin.
 * @param {object[]} [options.sources] provider rows `/targets` lists.
 * @param {string} [options.defaultPreset] the profile default.
 * @returns {{fetchImpl: Function, chosen: Map<string, string>, writes: object[]}} relay.
 */
function relayOf({ origin = 'http://127.0.0.1:8791', sources, defaultPreset = 'none' } = {}) {
  const chosen = new Map()
  const writes = []
  const rows = sources ?? [{ key: 'openrouter', baseURL: origin + '/t/abc/v1' }, { key: 'deepseek', baseURL: 'https://api.deepseek.com/v1' }]
  const tierOf = session => ({ ok: true, session, preset: chosen.get(session) ?? defaultPreset, chosen: chosen.get(session) ?? null })
  const json = (status, body) => ({ status, json: async () => body })
  async function fetchImpl(url, init = {}) {
    const parsed = new URL(url)
    if (parsed.origin !== origin) throw new Error('ECONNREFUSED')
    assert.equal(init.headers['x-oorp-client'], 'tui')
    const path = parsed.pathname.replace('/__openrouter-plus', '')
    if (path === '/health') return json(200, { ok: true })
    if (path === '/targets') return json(200, { available: true, sources: rows, created: [] })
    if (path === '/tier' && init.method === 'GET') return json(200, tierOf(parsed.searchParams.get('session')))
    if (path === '/tier' && init.method === 'POST') {
      const body = JSON.parse(init.body)
      writes.push(body)
      if (body.preset === null) chosen.delete(body.session)
      else chosen.set(body.session, body.preset)
      return json(200, tierOf(body.session))
    }
    return json(404, {})
  }
  return { fetchImpl, chosen, writes }
}

const hostWith = bundles => ({ plugins: { listBundles: async () => bundles } })

test('the preset Fast sets defaults to standard price', () => {
  assert.equal(fastPresetOf(undefined), 'fastest-standard')
  assert.equal(fastPresetOf('fastest'), 'fastest')
  assert.equal(fastPresetOf('priority'), 'fastest-standard')
})

test('only a loopback http base URL names a relay', () => {
  assert.equal(loopbackOriginOf('http://127.0.0.1:8792/t/x/v1'), 'http://127.0.0.1:8792')
  assert.equal(loopbackOriginOf('https://openrouter.ai/api/v1'), null)
  assert.equal(loopbackOriginOf('nonsense'), null)
})

test('without the plugin Fast is refused with the plugin named, and read says nothing', async () => {
  const fast = createFastMode({ host: hostWith([]), fetchImpl: relayOf().fetchImpl })
  await assert.rejects(fast.set('s1', 'openrouter', true), error =>
    error instanceof FastUnavailable && /dsh-openrouter-plus/.test(error.message) && /Discover/.test(error.message))
  assert.equal(await fast.read('s1', 'openrouter'), undefined)
  // Disabled is the same as absent.
  const disabled = createFastMode({ host: hostWith([{ ...PLUGIN, enabled: false }]), fetchImpl: relayOf().fetchImpl })
  await assert.rejects(disabled.set('s1', 'openrouter', true), /dsh-openrouter-plus/)
})

test('Fast on sets the configured preset on the relay that carries the provider', async () => {
  // The provider row points at 8793: that relay is written, whichever one answered first.
  const relay = relayOf({ origin: 'http://127.0.0.1:8793', sources: [{ key: 'openrouter', baseURL: 'http://127.0.0.1:8793/t/abc/v1' }] })
  const fast = createFastMode({ host: hostWith([PLUGIN]), fetchImpl: relay.fetchImpl, ports: [8791, 8793] })
  assert.equal(await fast.set('s1', 'openrouter', true), true)
  assert.deepEqual(relay.writes, [{ session: 's1', preset: 'fastest-standard' }])
  assert.equal(await fast.read('s1', 'openrouter'), true)

  const any = relayOf()
  const anyPrice = createFastMode({ host: hostWith([PLUGIN]), preset: 'fastest', fetchImpl: any.fetchImpl, ports: [8791] })
  await anyPrice.set('s1', 'openrouter', true)
  assert.deepEqual(any.writes, [{ session: 's1', preset: 'fastest' }])
})

test('a chat whose provider is not routed through the relay is refused', async () => {
  const fast = createFastMode({ host: hostWith([PLUGIN]), fetchImpl: relayOf().fetchImpl, ports: [8791] })
  await assert.rejects(fast.set('s1', 'deepseek', true), /\(deepseek\) is not routed through it/)
  await assert.rejects(fast.set('s1', undefined, true), /is not routed through it/)
})

test('Fast off clears only a Fast preset, and pins none when the default is fast', async () => {
  const relay = relayOf()
  const fast = createFastMode({ host: hostWith([PLUGIN]), fetchImpl: relay.fetchImpl, ports: [8791] })
  await fast.set('s1', 'openrouter', true)
  assert.equal(await fast.set('s1', 'openrouter', false), false)
  assert.equal(relay.chosen.has('s1'), false)

  // Priority picked on the desktop survives a redundant off.
  relay.chosen.set('s2', 'priority')
  relay.writes.length = 0
  assert.equal(await fast.set('s2', 'openrouter', false), false)
  assert.deepEqual(relay.writes, [])

  const fastDefault = relayOf({ defaultPreset: 'fastest' })
  const onDefault = createFastMode({ host: hostWith([PLUGIN]), fetchImpl: fastDefault.fetchImpl, ports: [8791] })
  assert.equal(await onDefault.read('s3', 'openrouter'), true)
  assert.equal(await onDefault.set('s3', 'openrouter', false), false)
  assert.equal(fastDefault.chosen.get('s3'), 'none')
})

test('an installed plugin with no relay answering is refused, not guessed', async () => {
  const fast = createFastMode({ host: hostWith([PLUGIN]), fetchImpl: async () => { throw new Error('ECONNREFUSED') }, ports: [8791] })
  await assert.rejects(fast.set('s1', 'openrouter', true), /relay is not answering/)
})

test('a plugin installed after a refusal is seen at once', async () => {
  const bundles = []
  const relay = relayOf()
  const fast = createFastMode({ host: hostWith(bundles), fetchImpl: relay.fetchImpl, ports: [8791] })
  await assert.rejects(fast.set('s1', 'openrouter', true), /dsh-openrouter-plus/)
  bundles.push(PLUGIN)
  assert.equal(await fast.set('s1', 'openrouter', true), true)
})
