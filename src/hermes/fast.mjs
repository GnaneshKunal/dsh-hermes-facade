/**
 * Hermex's Fast switch over dsh-openrouter-plus.
 *
 * DeepSeek Harness has no fast mode of its own. dsh-openrouter-plus does have
 * one in effect: a per-session routing preset that its loopback relay writes
 * into each OpenRouter request. `fastest-standard` sorts the standard pool by
 * throughput, so the priority premium cannot be charged; `fastest` sorts the
 * whole pool, premium endpoints included. Fast on picks the configured one of
 * the two for the chat, and Fast off hands the chat back to the plugin's
 * profile default.
 *
 * The preset only steers a chat whose provider row points at the relay. So
 * the relay is found from that row, not guessed: any relay's `/targets` lists
 * the profile's provider rows with their base URLs, and the row of the chat's
 * provider names the relay that carries its traffic. A chat on another
 * provider is refused instead of showing a switch that changes nothing.
 *
 * @module dsh-hermes-facade/src/hermes/fast
 */

/** The plugin's package name. */
export const OPENROUTER_PLUS = 'dsh-openrouter-plus'

/** What a person installs it from. Discover's repository field accepts it. */
export const OPENROUTER_PLUS_REPO = 'GnaneshKunal/dsh-openrouter-plus'

/** The presets Fast can turn on, in the plugin's ids. The first is the default. */
export const FAST_PRESETS = Object.freeze(['fastest-standard', 'fastest'])

/** The words the refusal ends with when the plugin is not there. */
export const OPENROUTER_PLUS_HINT = 'Install the ' + OPENROUTER_PLUS + ' plugin (Discover, or ' + OPENROUTER_PLUS_REPO +
  ') and route the chat\'s OpenRouter provider through it to turn Fast on.'

/** The plugin's control API mount. */
const CONTROL_PREFIX = '/__openrouter-plus'

/**
 * The plugin refuses a write that names no front door it knows. The facade is
 * a non-browser caller, which is what `tui` stands for there.
 */
const CONTROL_HEADERS = Object.freeze({ accept: 'application/json', 'x-oorp-client': 'tui' })

/** The plugin's default relay port and how far its port fallback reaches. */
const DEFAULT_PORT = 8791
const PORT_SCAN = 10

/** How long one control call may take. */
const TIMEOUT_MS = 2_000

/** How long a bundle-list answer and a found relay are reused. */
const CACHE_MS = 30_000

/** Hostnames that name this machine. */
const LOOPBACK = new Set(['127.0.0.1', 'localhost', '[::1]', '::1'])

/**
 * A Fast refusal: the message reaches the phone as written.
 */
export class FastUnavailable extends Error {
  /**
   * @param {string} message a sentence for the phone.
   */
  constructor(message) {
    super(message)
    this.name = 'FastUnavailable'
  }
}

/**
 * The preset Fast on uses, from the facade config.
 * @param {unknown} value `fastPreset` as configured.
 * @returns {string} a member of FAST_PRESETS.
 */
export function fastPresetOf(value) {
  return FAST_PRESETS.includes(value) ? value : FAST_PRESETS[0]
}

/**
 * The loopback origin of a relay base URL, or null for any other URL.
 * @param {unknown} baseURL provider row base URL.
 * @returns {string|null} origin.
 */
export function loopbackOriginOf(baseURL) {
  if (typeof baseURL !== 'string' || baseURL.length === 0) return null
  let url
  try { url = new URL(baseURL) } catch { return null }
  if (url.protocol !== 'http:' || !LOOPBACK.has(url.hostname)) return null
  return url.origin
}

/**
 * Create the Fast switch.
 * @param {object} options options.
 * @param {object} [options.host] host adapter; `plugins.listBundles` says whether the plugin is enabled.
 * @param {unknown} [options.preset] the preset Fast on sets (`fastPreset`).
 * @param {typeof globalThis.fetch} [options.fetchImpl] fetch.
 * @param {number[]} [options.ports] relay ports to look for `/targets` on.
 * @param {() => number} [options.now] clock.
 * @returns {{
 *   preset: string,
 *   installed: () => Promise<boolean>,
 *   check: (provider?: string) => Promise<string>,
 *   read: (sessionId: string, provider?: string) => Promise<boolean|undefined>,
 *   set: (sessionId: string, provider: string|undefined, enabled: boolean) => Promise<boolean>,
 * }} switch.
 */
export function createFastMode({ host, preset, fetchImpl = globalThis.fetch, ports, now = Date.now } = {}) {
  const onPreset = fastPresetOf(preset)
  const scan = Array.isArray(ports) && ports.length > 0
    ? ports
    : Array.from({ length: PORT_SCAN + 1 }, (_, index) => DEFAULT_PORT + index)
  let installedAt = -Infinity
  let installedValue = false
  let anyRelay
  let anyRelayAt = -Infinity

  /**
   * One control call.
   * @param {string} origin relay origin.
   * @param {string} method HTTP method.
   * @param {string} path path under the control prefix, with its query.
   * @param {object} [body] JSON body.
   * @returns {Promise<{status: number, json: any}>} reply.
   */
  async function call(origin, method, path, body) {
    const response = await fetchImpl(origin + CONTROL_PREFIX + path, {
      method,
      headers: body === undefined ? CONTROL_HEADERS : { ...CONTROL_HEADERS, 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    })
    const json = await response.json().catch(() => null)
    return { status: response.status, json }
  }

  /**
   * Whether a relay answers on an origin.
   * @param {string} origin origin.
   * @returns {Promise<boolean>} answered as the plugin.
   */
  async function isRelay(origin) {
    try {
      const reply = await call(origin, 'GET', '/health')
      return reply.status === 200 && reply.json?.ok === true
    } catch {
      return false
    }
  }

  /**
   * Whether the plugin is installed and enabled on this host.
   * @returns {Promise<boolean>} enabled.
   */
  async function installed() {
    // Only a yes is reused: right after Discover installs the plugin, Fast
    // must not stay refused for the rest of the cache window.
    if (installedValue && now() - installedAt < CACHE_MS) return true
    let bundles = []
    try {
      bundles = await host?.plugins?.listBundles?.() ?? []
    } catch { /* an unreadable list reads as absent */ }
    installedValue = Array.isArray(bundles) && bundles.some(bundle =>
      bundle?.name === OPENROUTER_PLUS && bundle.enabled === true && bundle.availability !== 'missing')
    installedAt = now()
    return installedValue
  }

  /**
   * Some relay of this machine, to read the profile's provider rows from.
   * @returns {Promise<string|undefined>} origin.
   */
  async function someRelay() {
    if (anyRelay !== undefined && now() - anyRelayAt < CACHE_MS) return anyRelay
    anyRelay = undefined
    for (const port of scan) {
      const origin = 'http://127.0.0.1:' + port
      if (await isRelay(origin)) {
        anyRelay = origin
        anyRelayAt = now()
        break
      }
    }
    return anyRelay
  }

  /**
   * The relay that carries a provider's traffic.
   * @param {string|undefined} provider the chat's provider route.
   * @returns {Promise<string>} its origin.
   * @throws {FastUnavailable} when Fast cannot steer this chat.
   */
  async function relayFor(provider) {
    if (!await installed()) {
      throw new FastUnavailable('DeepSeek Harness has no fast mode of its own. ' + OPENROUTER_PLUS_HINT)
    }
    const origin = await someRelay()
    if (origin === undefined) {
      throw new FastUnavailable(OPENROUTER_PLUS + ' is installed, but its relay is not answering on this machine.')
    }
    let targets
    try {
      targets = await call(origin, 'GET', '/targets')
    } catch (error) {
      anyRelay = undefined
      throw new FastUnavailable(OPENROUTER_PLUS + ' did not answer: ' + String(error?.message ?? error))
    }
    const rows = [...(targets.json?.sources ?? []), ...(targets.json?.created ?? [])]
    const row = typeof provider === 'string' && provider.length > 0
      ? rows.find(entry => (entry?.key ?? entry?.name) === provider)
      : undefined
    const relay = loopbackOriginOf(row?.baseURL)
    if (relay === null || !await isRelay(relay)) {
      throw new FastUnavailable('Fast works through ' + OPENROUTER_PLUS + ', and this chat\'s provider' +
        (typeof provider === 'string' && provider.length > 0 ? ' (' + provider + ')' : '') +
        ' is not routed through it. Point an OpenRouter provider at the relay in Settings → OpenRouter Plus and pick one of its models.')
    }
    return relay
  }

  /**
   * Whether a chat is on a Fast preset now. Undefined when that cannot be told.
   * @param {string} sessionId DSH session id.
   * @param {string} [provider] the chat's provider route.
   * @returns {Promise<boolean|undefined>} on.
   */
  async function read(sessionId, provider) {
    if (!await installed()) return undefined
    try {
      const relay = await relayFor(provider)
      const reply = await call(relay, 'GET', '/tier?session=' + encodeURIComponent(sessionId))
      return reply.status === 200 ? FAST_PRESETS.includes(reply.json?.preset) : undefined
    } catch {
      return undefined
    }
  }

  /**
   * Turn Fast on or off for one chat.
   *
   * Off clears the chat's own choice only when it is a Fast preset, so a
   * Priority or Flex picked on the desktop survives a redundant off. When the
   * profile default is itself a Fast preset, off pins `none` instead, because
   * clearing would leave the chat fast.
   * @param {string} sessionId DSH session id.
   * @param {string|undefined} provider the chat's provider route.
   * @param {boolean} enabled wanted state.
   * @returns {Promise<boolean>} the state the relay now reports.
   * @throws {FastUnavailable} when Fast cannot steer this chat.
   */
  async function set(sessionId, provider, enabled) {
    const relay = await relayFor(provider)
    const write = async chosen => {
      let reply
      try {
        reply = await call(relay, 'POST', '/tier', { session: sessionId, preset: chosen })
      } catch (error) {
        throw new FastUnavailable(OPENROUTER_PLUS + ' did not answer: ' + String(error?.message ?? error))
      }
      if (reply.status !== 200 || reply.json?.ok !== true) {
        throw new FastUnavailable(OPENROUTER_PLUS + ' refused the preset: ' +
          String(reply.json?.error?.message ?? 'HTTP ' + reply.status))
      }
      return reply.json
    }
    if (enabled) return FAST_PRESETS.includes((await write(onPreset)).preset)
    let current
    try {
      current = (await call(relay, 'GET', '/tier?session=' + encodeURIComponent(sessionId))).json
    } catch { /* write blind below */ }
    if (current !== undefined && current !== null && !FAST_PRESETS.includes(current.preset)) return false
    let after = current?.chosen === null ? current : await write(null)
    if (FAST_PRESETS.includes(after?.preset)) after = await write('none')
    return FAST_PRESETS.includes(after?.preset)
  }

  return { preset: onPreset, installed, check: relayFor, read, set }
}
