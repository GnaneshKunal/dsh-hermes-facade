/**
 * The API behind the facade's page in DSH's Settings (client.js).
 *
 * It is mounted on DSH's own web server, so the page calls its own origin and
 * DSH admits the request. The phone's listeners never serve it.
 *
 * @module dsh-hermes-facade/src/settings-api
 */

import { SpeechError } from './hermes/speech.mjs'

/** Where the page finds the API. */
export const SETTINGS_PREFIX = '/__hermes-facade'

/** Largest request body; a choice is three short names. */
const MAX_BODY = 4096

/** What "Play" says: a reply like the ones the voice will read. */
const SAMPLE_TEXT = 'The build passed and I pushed the fix. Do you want me to open a pull request?'

/**
 * Create the request handler.
 * @param {object} options options.
 * @param {object} options.speech speech service.
 * @param {object} [options.logger] logger.
 * @returns {(req: object, res: object, peer?: object) => Promise<void>} handler.
 */
export function createSettingsHandler({ speech, logger = console }) {
  return async (req, res, peer) => {
    const reply = (status, body) => {
      res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
      res.end(JSON.stringify(body))
    }
    // DSH passes the signed-in peer. An older web server admits everyone and
    // passes none, and speech is billed, so no peer means no answer.
    if (peer === undefined) { reply(401, { error: 'Sign in to DeepSeek Harness first.' }); return }
    const route = req.method + ' ' + String(req.url).split('?')[0].slice(SETTINGS_PREFIX.length)
    try {
      if (route === 'GET /voice') { reply(200, await speech.describe(new URL(req.url, 'http://dsh').searchParams.get('provider') ?? undefined)); return }
      if (route === 'POST /voice/reset') {
        const message = await speech.change(speech.configured)
        reply(200, { message, current: speech.current })
        return
      }
      if (route === 'POST /voice' || route === 'POST /voice/sample') {
        // A form on another site cannot send JSON without a preflight.
        if (!String(req.headers['content-type']).startsWith('application/json')) { reply(415, { error: 'Send JSON.' }); return }
        const choice = await speech.choiceOf(await readBody(req))
        if (route === 'POST /voice') {
          const message = await speech.change(choice)
          reply(200, { message, current: speech.current })
          return
        }
        const gone = new AbortController()
        res.on('close', () => gone.abort())
        const { wav } = await speech.speak(SAMPLE_TEXT, { choice, signal: gone.signal })
        reply(200, { audio: 'data:audio/wav;base64,' + wav.toString('base64') })
        return
      }
      reply(404, { error: 'Not found' })
    } catch (error) {
      if (res.destroyed) return
      if (error instanceof SpeechError) { reply(error.statusCode, { error: error.message }); return }
      logger.warn?.('hermes-facade: settings request failed: ' + String(error?.stack ?? error))
      reply(502, { error: 'The speech service could not be reached.' })
    }
  }
}

/**
 * Read a small JSON object.
 * @param {AsyncIterable<Buffer>} req request.
 * @returns {Promise<object>} body.
 */
async function readBody(req) {
  let text = ''
  for await (const chunk of req) {
    text += chunk
    if (text.length > MAX_BODY) throw new SpeechError('The request is too large.', 413)
  }
  try {
    const value = JSON.parse(text)
    if (value !== null && typeof value === 'object') return value
  } catch { /* refused below */ }
  throw new SpeechError('The request is not a JSON object.')
}
