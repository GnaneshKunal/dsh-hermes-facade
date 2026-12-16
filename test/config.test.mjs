import assert from 'node:assert/strict'
import test from 'node:test'
import { resolveConfig } from '../src/config.mjs'

test('lanHost defaults to off (loopback only)', () => {
  const config = resolveConfig({})
  assert.equal(config.lanHost, undefined)
  assert.equal(config.bindHost, '127.0.0.1')
})

test('lanHost auto is preserved for interface discovery', () => {
  assert.equal(resolveConfig({ lanHost: 'auto' }).lanHost, 'auto')
})

test('an explicit lanHost is kept verbatim', () => {
  assert.equal(resolveConfig({ lanHost: '192.168.1.3' }).lanHost, '192.168.1.3')
})

test('an empty lanHost is treated as unset', () => {
  assert.equal(resolveConfig({ lanHost: '' }).lanHost, undefined)
})

test('streamRetainMs is preserved when non-negative and unset otherwise', () => {
  assert.equal(resolveConfig({ streamRetainMs: 60_000 }).streamRetainMs, 60_000)
  assert.equal(resolveConfig({ streamRetainMs: 0 }).streamRetainMs, 0)
  assert.equal(resolveConfig({}).streamRetainMs, undefined)
  assert.equal(resolveConfig({ streamRetainMs: -1 }).streamRetainMs, undefined)
  assert.equal(resolveConfig({ streamRetainMs: 'soon' }).streamRetainMs, undefined)
})

test('eventScope is open unless it is all', () => {
  assert.equal(resolveConfig({}).eventScope, 'open')
  assert.equal(resolveConfig({ eventScope: 'all' }).eventScope, 'all')
  assert.equal(resolveConfig({ eventScope: 'everything' }).eventScope, 'open')
})

test('interactionTimeoutMs defaults to ten minutes, keeps 0 and stays within a timer', () => {
  assert.equal(resolveConfig({}).interactionTimeoutMs, 600_000)
  assert.equal(resolveConfig({ interactionTimeoutMs: 0 }).interactionTimeoutMs, 0)
  assert.equal(resolveConfig({ interactionTimeoutMs: 3_600_000 }).interactionTimeoutMs, 3_600_000)
  assert.equal(resolveConfig({ interactionTimeoutMs: -1 }).interactionTimeoutMs, 600_000)
  // A longer delay overflows Node's timer and would expire the card at once.
  assert.equal(resolveConfig({ interactionTimeoutMs: 30 * 24 * 3600 * 1000 }).interactionTimeoutMs, 2 ** 31 - 1)
})

test('fastPreset is fastest-standard unless it is fastest', () => {
  assert.equal(resolveConfig({}).fastPreset, 'fastest-standard')
  assert.equal(resolveConfig({ fastPreset: 'fastest' }).fastPreset, 'fastest')
  assert.equal(resolveConfig({ fastPreset: 'priority' }).fastPreset, 'fastest-standard')
})
