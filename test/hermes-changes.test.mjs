import assert from 'node:assert/strict'
import test from 'node:test'

import { CRON_CHANGED, PROJECTS_CHANGED, SKILLS_CHANGED, createChangeBroadcaster } from '../src/hermes/changes.mjs'

/**
 * A hub that records what it was asked to broadcast.
 * @returns {object} hub.
 */
function recordingHub() {
  const published = []
  return { published, publish(type, payload, sessionId) { published.push({ type, payload, sessionId }) } }
}

/**
 * A host with an onChange the test fires.
 * @returns {object} host.
 */
function changingHost() {
  const listeners = new Set()
  return {
    listeners,
    onChange(listener) { listeners.add(listener); return () => listeners.delete(listener) },
    fire(kind) { for (const listener of listeners) listener(kind) },
  }
}

const wait = ms => new Promise(resolve => setTimeout(resolve, ms))

test('the event names are the ones Hermex 2.5 listens for', () => {
  assert.equal(CRON_CHANGED, 'cron.changed')
  assert.equal(PROJECTS_CHANGED, 'projects.changed')
  assert.equal(SKILLS_CHANGED, 'skills.changed')
})

test('a burst of one kind becomes one process-wide frame; kinds coalesce apart', async () => {
  const hub = recordingHub()
  const host = changingHost()
  const changes = createChangeBroadcaster({ hub, host, windowMs: 30 })
  for (let index = 0; index < 10; index += 1) host.fire('cron')
  host.fire('projects')
  host.fire('skills')
  host.fire('skills')
  assert.deepEqual(hub.published, [], 'nothing goes out before the window closes')
  await wait(80)
  assert.deepEqual(hub.published.map(entry => entry.type).sort(), ['cron.changed', 'projects.changed', 'skills.changed'])
  // No session id: the hub broadcasts it with seq 0 and keeps no replay.
  for (const entry of hub.published) {
    assert.deepEqual(entry.payload, {})
    assert.equal(entry.sessionId, undefined)
  }
  // A change after the window opens a new one: the last change is never lost.
  host.fire('cron')
  await wait(80)
  assert.equal(hub.published.filter(entry => entry.type === 'cron.changed').length, 2)
  changes.dispose()
})

test('an unknown kind is ignored and dispose drops a waiting frame and unsubscribes', async () => {
  const hub = recordingHub()
  const host = changingHost()
  const changes = createChangeBroadcaster({ hub, host, windowMs: 30 })
  host.fire('memory')
  host.fire('cron')
  changes.dispose()
  assert.equal(host.listeners.size, 0)
  await wait(80)
  assert.deepEqual(hub.published, [])
})

test('a host without onChange sends nothing and does not throw', () => {
  const hub = recordingHub()
  const changes = createChangeBroadcaster({ hub, host: {} })
  changes.dispose()
  assert.deepEqual(hub.published, [])
})
