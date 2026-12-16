/**
 * config.set fast takes Hermes's own words, the ones Hermex's picker sends.
 */

import assert from 'node:assert/strict'
import test from 'node:test'

import { createMethods } from '../src/hermes/methods.mjs'

/**
 * Methods over one promoted chat on an OpenRouter provider, with a fake Fast.
 * @returns {{dispatch: Function, sets: Array, published: Array, state: {on: boolean}}} the harness.
 */
function harness() {
  const state = { on: false }
  const sets = []
  const published = []
  const fast = {
    async check() { return 8791 },
    async read() { return state.on },
    async set(sessionId, provider, enabled) {
      sets.push([sessionId, provider, enabled])
      state.on = enabled
      return enabled
    },
  }
  const sessions = { isDraft: () => false, resolve: id => id, ownerOf: () => undefined }
  const host = { modelSelection: async () => ({ provider: 'openrouter' }) }
  const backend = { async call() { return { status: 200, json: {} } } }
  const hub = { publish: (name, payload) => published.push([name, payload]) }
  const { dispatch } = createMethods({ host, sessions, runner: {}, hub, requests: {}, backend, fast })
  return { dispatch: params => dispatch('config.set', { session_id: 'sess-1', key: 'fast', ...params }), sets, published, state }
}

test('fast and normal, the words the picker sends, switch Fast and are echoed back', async () => {
  const { dispatch, sets, published } = harness()
  const on = await dispatch({ value: 'fast' })
  assert.equal(on.value, 'fast')
  assert.deepEqual(sets.at(-1), ['sess-1', 'openrouter', true])
  const info = published.findLast(([name]) => name === 'session.info')?.[1]
  assert.equal(info.fast, true)
  assert.equal(info.service_tier, 'priority')
  const off = await dispatch({ value: 'normal' })
  assert.equal(off.value, 'normal')
  assert.deepEqual(sets.at(-1), ['sess-1', 'openrouter', false])
})

test('on, off, toggle, an empty value and status behave as in Hermes', async () => {
  const { dispatch, sets, state } = harness()
  assert.equal((await dispatch({ value: 'on' })).value, 'fast')
  assert.equal((await dispatch({ value: 'OFF' })).value, 'normal')
  assert.equal((await dispatch({ value: 'toggle' })).value, 'fast')
  assert.equal(state.on, true)
  assert.equal((await dispatch({ value: '' })).value, 'normal')
  const before = sets.length
  assert.equal((await dispatch({ value: 'status' })).value, 'normal')
  assert.equal(sets.length, before)
})

test('modes the plugin has no preset for are refused at the key, unknown words as bad params', async () => {
  const { dispatch, sets } = harness()
  for (const value of ['ultrafast', 'auto', 'cold']) {
    await assert.rejects(dispatch({ value }), error => error.rpcCode === -32000)
  }
  await assert.rejects(dispatch({ value: 'constructor' }), error => error.rpcCode === -32602 && /unknown fast mode/.test(error.message))
  assert.equal(sets.length, 0)
})
