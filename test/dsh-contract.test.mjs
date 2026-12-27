/**
 * The facade's DSH calls, checked against the DSH installed on this machine.
 *
 * Every other test runs on a mock host, so a Remote method DSH removes or an
 * argument it ignores goes unseen: DSH 0.4 dropped `session/search`, and
 * `session/fork` never read `keepCount`, with the suite green both times. DSH
 * packages ship a generated manifest (`lib/typert.host.js`) with each endpoint,
 * its mode and its argument schema; these tests read it.
 *
 * Skipped where no DSH is installed. `DSH_PACKAGES` names another
 * `node_modules/@deepseek-ai` folder to check.
 */

import assert from 'node:assert/strict'
import { existsSync, readdirSync, readFileSync, realpathSync } from 'node:fs'
import { delimiter, dirname, join } from 'node:path'
import test from 'node:test'
import { pathToFileURL } from 'node:url'
import { createDshHost } from '../src/host.mjs'

/** Fallbacks for older DSH versions: each has a current endpoint tried first. */
const OLD_HOSTS_ONLY = new Set(['session/modelCatalog', 'session/search'])
/** Remotes of separate plugins, which DSH itself does not ship. */
const OTHER_PLUGINS = new Set(['costMeter'])

/**
 * The `@deepseek-ai` folder of the installed DSH.
 * @returns {string|undefined} folder, or undefined when DSH is not installed.
 */
function dshPackages() {
  if (process.env.DSH_PACKAGES) return process.env.DSH_PACKAGES
  for (const dir of (process.env.PATH ?? '').split(delimiter)) {
    const bin = join(dir, 'dsh')
    if (dir.length === 0 || !existsSync(bin)) continue
    // .../node_modules/@deepseek-ai/dsh/lib/bin.js
    const packages = dirname(dirname(dirname(realpathSync(bin))))
    if (existsSync(join(packages, 'dsh-api-session-controller'))) return packages
  }
  return undefined
}

/**
 * Every Remote endpoint the installed DSH declares.
 * @param {string} packages `@deepseek-ai` folder.
 * @returns {Promise<Map<string, object>>} "namespace/method" -> descriptor.
 */
async function endpointsOf(packages) {
  const endpoints = new Map()
  for (const name of readdirSync(packages)) {
    const manifest = join(packages, name, 'lib', 'typert.host.js')
    if (!existsSync(manifest)) continue
    const { TYPERT } = await import(pathToFileURL(manifest).href)
    for (const entry of TYPERT?.invocations ?? []) endpoints.set(entry.namespace + '/' + entry.method, entry)
  }
  return endpoints
}

/**
 * Every Remote endpoint src/host.mjs names.
 * @returns {Array<{endpoint: string, stream: boolean}>} calls.
 */
function facadeCalls() {
  const source = readFileSync(new URL('../src/host.mjs', import.meta.url), 'utf8')
  const calls = new Map()
  const add = (namespace, method, stream) => calls.set(namespace + '/' + method, { endpoint: namespace + '/' + method, stream })
  for (const [, namespace, expression] of source.matchAll(/\binvoke\('(\w+)', ([^,]+),/g)) {
    for (const [, method] of expression.matchAll(/'(\w+)'/g)) add(namespace, method, false)
  }
  for (const [, namespace, method] of source.matchAll(/namespace: '(\w+)',\s*method: '(\w+)'/g)) add(namespace, method, true)
  return [...calls.values()]
}

const packages = dshPackages()
const skip = packages === undefined ? 'no DSH installed' : false

test('every DSH endpoint the facade calls exists, in the mode it is called', { skip }, async () => {
  const endpoints = await endpointsOf(packages)
  const calls = facadeCalls()
  assert.ok(calls.length > 30, 'the source scan found only ' + calls.length + ' calls')
  const wrong = []
  for (const { endpoint, stream } of calls) {
    if (OLD_HOSTS_ONLY.has(endpoint) || OTHER_PLUGINS.has(endpoint.split('/')[0])) continue
    const found = endpoints.get(endpoint)
    if (found === undefined) wrong.push(endpoint + ' does not exist')
    else if ((found.mode === 'stream') !== stream) wrong.push(endpoint + (stream ? ' is not a stream' : ' is a stream'))
  }
  assert.deepEqual(wrong, [])
})

test('DSH keeps every argument the facade sends for search, branch, prompt and stop', { skip }, async () => {
  const endpoints = await endpointsOf(packages)
  const seen = []
  const check = ({ namespace, method, args }) => {
    const endpoint = namespace + '/' + method
    const descriptor = endpoints.get(endpoint)
    assert.ok(descriptor, endpoint + ' does not exist')
    // The gateway drops undeclared fields, so a changed value is a lost argument.
    const parsed = Object.fromEntries(descriptor.parameters
      .filter(parameter => parameter.wire in args)
      .map(parameter => [parameter.wire, parameter.codec.create().parse(args[parameter.wire])]))
    assert.deepEqual(JSON.parse(JSON.stringify(parsed)), args, endpoint)
    seen.push(endpoint)
  }
  const host = createDshHost({
    ctx: {
      typertGateway: {
        async invoke(request) { check(request); return {} },
        async stream(request) {
          check(request)
          return (async function* frames() { yield { type: 'done', hasMore: false, available: true, complete: true } })()
        },
      },
      connection: { createPeer: () => ({}) },
      on: () => () => {},
    },
    logger: { info() {}, warn() {} },
  })
  await host.searchSessions('needle')
  await host.forkSession({ sessionId: 'session-1', atSeq: 4, messageSeq: 3 })
  await host.prompt({ sessionId: 'session-1', text: 'hi' })
  await host.cancel('session-1')
  assert.deepEqual(seen, ['session/searchStream', 'session/fork', 'session/prompt', 'session/cancel'])
})
