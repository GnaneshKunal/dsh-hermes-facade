/**
 * Facade configuration: defaults and on-disk secrets.
 *
 * @module dsh-hermes-facade/src/config
 */

import { randomBytes } from 'node:crypto'
import { existsSync, readFileSync, rmSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

/** Default loopback port. */
export const DEFAULT_PORT = 9120

/** Default bind address; loopback only. */
export const DEFAULT_BIND = '127.0.0.1'

/** Default loopback port for the Hermes-protocol (gateway) listener. */
export const DEFAULT_GATEWAY_PORT = 9121

/** How long an unanswered approval or question waits before the GUI gets it. */
export const DEFAULT_INTERACTION_TIMEOUT_MS = 10 * 60 * 1000

/** The OpenRouter model that reads replies aloud, and its voice. */
export const DEFAULT_SPEECH_MODEL = 'qwen/qwen-audio-3.1-tts-flash'
export const DEFAULT_SPEECH_VOICE = 'Emily_v3.1'

/** The longest delay a Node timer holds; anything above it fires at once. */
const MAX_TIMER_MS = 2 ** 31 - 1

/**
 * Resolve the facade state directory.
 * @param {string} [override] explicit directory.
 * @returns {string} absolute path.
 */
export function stateDir(override) {
  if (typeof override === 'string' && override.length > 0) return override
  const home = process.env.DSH_HOME || join(homedir(), '.dsh')
  return join(home, 'hermes-facade')
}

/**
 * Normalise plugin config.
 * @param {object} [raw] patch-row config.
 * @returns {object} resolved config.
 */
export function resolveConfig(raw = {}) {
  const port = Number.isSafeInteger(raw.port) && raw.port > 0 && raw.port < 65536 ? raw.port : DEFAULT_PORT
  const bindHost = typeof raw.bindHost === 'string' && raw.bindHost.length > 0 ? raw.bindHost : DEFAULT_BIND
  const dir = stateDir(raw.dir)
  // Never inherit a widened bindHost here: setting bindHost to 0.0.0.0 (or a LAN
  // address) for the webui listener must not also publish the Hermes listener.
  // It takes an explicit gatewayBindHost to widen it.
  const gatewayBindHost = typeof raw.gatewayBindHost === 'string' && raw.gatewayBindHost.length > 0
    ? raw.gatewayBindHost
    : DEFAULT_BIND
  const lanHost = raw.lanHost === 'auto'
    ? 'auto'
    : (typeof raw.lanHost === 'string' && raw.lanHost.length > 0 ? raw.lanHost : undefined)
  // The Hermes listener follows the webui listener's LAN policy unless it says
  // otherwise: with lanHost: auto (or a host), it is widened the same way.
  // gatewayLanHost: 'off' forces loopback-only again.
  const gatewayLanHostRaw = raw.gatewayLanHost
  const gatewayLanHost = gatewayLanHostRaw === 'auto'
    ? 'auto'
    : (typeof gatewayLanHostRaw === 'string' && gatewayLanHostRaw.length > 0
      ? (gatewayLanHostRaw === 'off' ? undefined : gatewayLanHostRaw)
      : lanHost)
  return {
    enabled: raw.enabled !== false,
    port,
    bindHost,
    dir,
    // Hermes-protocol listener: a second, independent port for Hermex 2.x hosts.
    // Disabled with gatewayEnabled:false; the webui listener is unaffected either way.
    gatewayEnabled: raw.gatewayEnabled !== false,
    gatewayPort: Number.isSafeInteger(raw.gatewayPort) && raw.gatewayPort > 0 && raw.gatewayPort < 65536
      ? raw.gatewayPort
      : DEFAULT_GATEWAY_PORT,
    gatewayBindHost,
    // "auto" (or a host) also binds every non-loopback IPv4 for the Hermes
    // listener; it inherits lanHost unless set, and 'off' forces loopback-only.
    gatewayLanHost,
    // Shared secret the two listeners use to talk to each other over loopback.
    // Both run in this process, so it lives in memory only: a file an agent
    // could read was a full login. The gateway forwards to the facade with it
    // instead of replaying the phone's cookie.
    internalToken: processToken(join(dir, 'internal.token')),
    tokenTtlSeconds: Number.isSafeInteger(raw.tokenTtlSeconds) && raw.tokenTtlSeconds > 0
      ? raw.tokenTtlSeconds
      : 30 * 24 * 60 * 60,
    logRequests: raw.logRequests === true,
    // "auto" binds every non-loopback IPv4 (Wi-Fi LAN and Tailscale) in
    // addition to the configured bind host. A string binds exactly that one.
    defaultWorkspace: typeof raw.defaultWorkspace === 'string' && raw.defaultWorkspace.length > 0
      ? raw.defaultWorkspace
      : undefined,
    // Transcript window: how many recent display messages are read from the host
    // and how large the first page is. Hermex asks for 50 then pages backwards;
    // a bigger window makes old chats open complete and lets the facade answer
    // scroll-back requests without a second host read per page.
    historyWindow: Number.isSafeInteger(raw.historyWindow) && raw.historyWindow >= 50
      ? raw.historyWindow
      : 800,
    historyPage: Number.isSafeInteger(raw.historyPage) && raw.historyPage > 0
      ? raw.historyPage
      : 200,
    // How long a finished chat stream stays replayable. The journal is pruned
    // when the next stream finishes; leaving this unset keeps the 30-minute
    // default. 0 drops a finished journal as soon as its turn ends.
    streamRetainMs: Number.isSafeInteger(raw.streamRetainMs) && raw.streamRetainMs >= 0
      ? raw.streamRetainMs
      : undefined,
    // How long an approval or a question waits for the phone before it is handed
    // to the GUI. 0 never hands it over: the card stays until it is answered or
    // its turn ends.
    interactionTimeoutMs: Number.isSafeInteger(raw.interactionTimeoutMs) && raw.interactionTimeoutMs >= 0
      ? Math.min(raw.interactionTimeoutMs, MAX_TIMER_MS)
      : DEFAULT_INTERACTION_TIMEOUT_MS,
    // `open` sends a Hermes client the events of the chats it has used on that
    // connection; `all` sends every client every chat.
    eventScope: raw.eventScope === 'all' ? 'all' : 'open',
    // The dsh-openrouter-plus preset Fast turns on: `fastest-standard` sorts by
    // throughput without the priority premium, `fastest` lets a premium
    // endpoint win. Anything else reads as the first.
    fastPreset: raw.fastPreset === 'fastest' ? 'fastest' : 'fastest-standard',
    // Spoken replies (Redde's Hermes voice): an OpenRouter speech model, one of
    // its voices, and the DSH credential holding the key. `/voice` in a chat
    // overrides the first two. An empty voice suits a model that takes none.
    speechModel: typeof raw.speechModel === 'string' && raw.speechModel.length > 0
      ? raw.speechModel
      : DEFAULT_SPEECH_MODEL,
    speechVoice: typeof raw.speechVoice === 'string'
      ? raw.speechVoice
      : (typeof raw.speechModel === 'string' && raw.speechModel.length > 0 && raw.speechModel !== DEFAULT_SPEECH_MODEL
        ? ''
        : DEFAULT_SPEECH_VOICE),
    speechKeyEnv: typeof raw.speechKeyEnv === 'string' && /^[A-Za-z_][A-Za-z0-9_]*$/.test(raw.speechKeyEnv)
      ? raw.speechKeyEnv
      : 'OPENROUTER_API_KEY',
    lanHost,
  }
}

/**
 * Read a file if it exists.
 * @param {string} path path.
 * @returns {string|undefined} contents.
 */
export function readOptional(path) {
  try {
    return existsSync(path) ? readFileSync(path, 'utf8') : undefined
  } catch {
    return undefined
  }
}

/**
 * A random token for this process, never written; an old file is deleted.
 * @param {string} legacyPath where earlier versions kept it.
 * @returns {string} token.
 */
export function processToken(legacyPath) {
  try { rmSync(legacyPath, { force: true }) } catch { /* best effort */ }
  return randomBytes(32).toString('hex')
}
