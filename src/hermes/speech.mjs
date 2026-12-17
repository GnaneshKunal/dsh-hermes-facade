/**
 * Spoken replies: text in, speech out, through OpenRouter's speech models or
 * DSH's own synthesis.
 *
 * OpenRouter is called at `POST /audio/speech` with the key DSH already holds.
 * DSH 0.3's read-aloud bundle adds `ctx.textToSpeech` (DeepSeek's voices); its
 * provider is offered as the model `dsh/<provider>`. Every OpenRouter model is asked for PCM, the one format all of them can send (Gemini's have
 * no MP3), and a caller that wants a file gets that PCM in a WAV container.
 *
 * The phone has no model picker for this voice, so the choice is made with
 * `/voice` in a chat or on the facade's page in DSH's Settings, and kept in `speech.json` in the state directory.
 *
 * @module dsh-hermes-facade/src/hermes/speech
 */

import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

/** OpenRouter's API root. */
const API = 'https://openrouter.ai/api/v1'

/** Longest text one request may speak. */
export const MAX_SPEECH_CHARS = 10_000

/** Largest clip held in memory for a whole-file answer (11 minutes at 24 kHz). */
const MAX_CLIP_BYTES = 32 * 1024 * 1024

/**
 * Longest silence from the provider. Redde gives up on a sentence after 15 s
 * without a frame; failing first lets its built-in voice take over sooner.
 */
const STALL_MS = 12_000

/** How long the model catalogue is reused. */
const CATALOG_TTL_MS = 10 * 60 * 1000

/** Most names one `/voice` list prints. */
const LIST_LIMIT = 60

/** PCM rate when the provider does not state one. */
const DEFAULT_RATE = 24_000

/** Model id prefix of DSH's own synthesis provider. */
const DSH_PREFIX = 'dsh/'

/** The command as the phone's slash panel lists it. */
export const VOICE_COMMAND = {
  name: 'voice',
  description: 'Show or change the voice that reads replies',
  hint: '[<voice>|voices [filter]|models [filter]|model <id> [voice]|reset]',
}

/** A refusal whose message is written for the person holding the phone. */
export class SpeechError extends Error {
  /**
   * @param {string} message what to show.
   * @param {number} [status] HTTP status for the whole-file route.
   */
  constructor(message, status = 400) {
    super(message)
    this.name = 'SpeechError'
    this.statusCode = status
  }
}

/**
 * Put 16-bit PCM in a WAV container.
 * @param {Buffer} pcm samples.
 * @param {number} rate sample rate.
 * @param {number} channels channel count.
 * @returns {Buffer} WAV file.
 */
export function wavOf(pcm, rate, channels) {
  const header = Buffer.alloc(44)
  header.write('RIFF', 0)
  header.writeUInt32LE(36 + pcm.length, 4)
  header.write('WAVEfmt ', 8)
  header.writeUInt32LE(16, 16)
  header.writeUInt16LE(1, 20)
  header.writeUInt16LE(channels, 22)
  header.writeUInt32LE(rate, 24)
  header.writeUInt32LE(rate * channels * 2, 28)
  header.writeUInt16LE(channels * 2, 32)
  header.writeUInt16LE(16, 34)
  header.write('data', 36)
  header.writeUInt32LE(pcm.length, 40)
  return Buffer.concat([header, pcm])
}

/**
 * Split off the sentences that are complete, leaving the unfinished rest.
 * @param {string} text buffered text.
 * @returns {{sentences: string[], rest: string}} sentences and remainder.
 */
export function cutSentences(text) {
  const sentences = []
  let from = 0
  for (const match of text.matchAll(/[.!?…]+["'”’)\]]*\s+|[。！？]+|\n+/g)) {
    const end = match.index + match[0].length
    const sentence = text.slice(from, end).trim()
    if (sentence.length > 0) sentences.push(sentence)
    from = end
  }
  return { sentences, rest: text.slice(from) }
}

/**
 * What to tell the person about a refused request.
 * @param {number} status HTTP status.
 * @param {any} body parsed error body.
 * @param {string} model model asked for.
 * @returns {string} message.
 */
function refusalOf(status, body, model) {
  const reasons = body?.error?.metadata?.ineligibility_reasons
  if (Array.isArray(reasons) && reasons.some(entry => String(entry?.reason ?? '').includes('guardrail'))) {
    return 'Your OpenRouter workspace\'s guardrails do not allow ' + model + '. Pick another with /voice models, or change the guardrail.'
  }
  if (status === 401) return 'OpenRouter refused the API key.'
  if (status === 402) return 'The OpenRouter account is out of credits.'
  if (status === 429) return 'OpenRouter is rate limiting ' + model + '. Try again shortly.'
  const said = typeof body?.error?.message === 'string' ? body.error.message.slice(0, 300) : 'HTTP ' + status
  return 'OpenRouter could not speak with ' + model + ': ' + said
}

/**
 * Create the speech service.
 * @param {object} options options.
 * @param {string} options.dir state directory.
 * @param {string} options.model configured model.
 * @param {string} options.voice configured voice ('' for none).
 * @param {string} options.keyEnv credential reference of the OpenRouter key.
 * @param {(ref: string) => Promise<string|undefined>} options.resolveKey reads a credential.
 * @param {() => object|undefined} [options.hostSpeech] reads DSH's `textToSpeech` service.
 * @param {typeof fetch} [options.fetch] HTTP client.
 * @param {number} [options.stallMs] longest provider silence.
 * @param {object} [options.logger] logger.
 * @returns {object} service.
 */
export function createSpeech({ dir, model, voice, keyEnv, resolveKey, hostSpeech = () => undefined, fetch: request = fetch, stallMs = STALL_MS, logger = console }) {
  const file = join(dir, 'speech.json')
  const configured = { model, voice }
  let current = readChoice() ?? configured
  let catalog
  let catalogAt = 0

  /** @returns {{model: string, voice: string}|undefined} the choice kept by /voice. */
  function readChoice() {
    try {
      const kept = JSON.parse(readFileSync(file, 'utf8'))
      if (typeof kept?.model !== 'string' || kept.model.length === 0) return undefined
      return { model: kept.model, voice: typeof kept.voice === 'string' ? kept.voice : '' }
    } catch {
      return undefined
    }
  }

  /**
   * Keep a choice across restarts.
   * @param {{model: string, voice: string}} choice choice.
   * @returns {void}
   */
  function keep(choice) {
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    const temporary = file + '.' + process.pid + '.tmp'
    writeFileSync(temporary, JSON.stringify(choice) + '\n', { mode: 0o600 })
    renameSync(temporary, file)
    current = choice
  }

  /**
   * Speak one text, yielding PCM as it arrives.
   * @param {string} text text.
   * @param {object} [options] options.
   * @param {AbortSignal} [options.signal] stops the request.
   * @param {{model: string, voice: string}} [options.choice] voice to use instead of the current one.
   * @returns {AsyncGenerator<{rate: number, channels: number, pcm: Buffer}>} audio.
   */
  async function * stream(text, { signal, choice = current } = {}) {
    if (choice.model.startsWith(DSH_PREFIX)) {
      yield * hostStream(text, choice, signal)
      return
    }
    const key = await resolveKey(keyEnv)
    if (typeof key !== 'string' || key.length === 0) {
      throw new SpeechError('No OpenRouter key: set ' + keyEnv + ' in DSH (Settings, Models) to read replies aloud.')
    }
    const stall = new AbortController()
    let timer
    const alive = () => {
      clearTimeout(timer)
      timer = setTimeout(() => stall.abort(), stallMs)
    }
    alive()
    try {
      const response = await request(API + '/audio/speech', {
        method: 'POST',
        headers: { authorization: 'Bearer ' + key, 'content-type': 'application/json' },
        body: JSON.stringify({
          model: choice.model,
          input: text,
          ...(choice.voice.length > 0 ? { voice: choice.voice } : {}),
          response_format: 'pcm',
        }),
        signal: signal === undefined ? stall.signal : AbortSignal.any([signal, stall.signal]),
      })
      const type = response.headers.get('content-type') ?? ''
      if (!response.ok || !type.startsWith('audio/')) {
        const body = await response.json().catch(() => undefined)
        throw new SpeechError(refusalOf(response.status, body, choice.model))
      }
      const rate = Number(/rate=(\d+)/.exec(type)?.[1]) || DEFAULT_RATE
      const channels = Number(/channels=(\d+)/.exec(type)?.[1]) || 1
      for await (const chunk of response.body) {
        alive()
        if (chunk.length > 0) yield { rate, channels, pcm: Buffer.from(chunk) }
      }
    } catch (error) {
      if (stall.signal.aborted && signal?.aborted !== true) {
        throw new SpeechError(choice.model + ' stopped answering.', 504)
      }
      throw error
    } finally {
      clearTimeout(timer)
    }
  }

  /**
   * Speak one text through DSH's own provider.
   * @param {string} text text.
   * @param {{model: string, voice: string}} choice voice.
   * @param {AbortSignal} [signal] stops the synthesis.
   * @returns {AsyncGenerator<{rate: number, channels: number, pcm: Buffer}>} audio.
   */
  async function * hostStream(text, choice, signal) {
    const service = hostSpeech()
    const provider = hostProvider()
    if (provider === undefined || DSH_PREFIX + provider.id !== choice.model) {
      throw new SpeechError('DSH\'s own voice is not available. Turn on its read-aloud plugin, or pick another model.')
    }
    if (provider.availability?.phase === 'unavailable') {
      throw new SpeechError(provider.name + ' needs a DeepSeek sign-in or API key in DSH.')
    }
    try {
      const spec = service.resolve({ text, ...(choice.voice.length > 0 ? { voice: choice.voice } : {}) })
      for await (const chunk of service.synthesize(spec, signal ?? new AbortController().signal)) {
        if (chunk.length > 0) yield { rate: provider.audio.sampleRate, channels: 1, pcm: Buffer.from(chunk) }
      }
    } catch (error) {
      if (signal?.aborted === true) throw error
      throw new SpeechError(provider.name + ' could not speak: ' + String(error?.message ?? error).slice(0, 300))
    }
  }

  /** @returns {object|undefined} the synthesis provider DSH is set up with. */
  function hostProvider() {
    const seen = hostSpeech()?.snapshot()
    return seen?.providers.find(entry => entry.id === seen.selected)
  }

  /**
   * Speak one text whole.
   * @param {string} text text.
   * @param {object} [options] as for stream.
   * @returns {Promise<{wav: Buffer, provider: string}>} WAV file and who spoke it.
   */
  async function speak(text, options = {}) {
    const choice = options.choice ?? current
    const chunks = []
    let size = 0
    let rate = DEFAULT_RATE
    let channels = 1
    for await (const part of stream(text, { ...options, choice })) {
      rate = part.rate
      channels = part.channels
      size += part.pcm.length
      if (size > MAX_CLIP_BYTES) throw new SpeechError('That text is too long to speak in one clip.')
      chunks.push(part.pcm)
    }
    if (size === 0) throw new SpeechError(choice.model + ' sent no audio.', 502)
    return { wav: wavOf(Buffer.concat(chunks), rate, channels), provider: labelOf(choice) }
  }

  /**
   * Every model on offer, DSH's own first. Without OpenRouter's list, DSH's
   * provider is still offered.
   * @returns {Promise<Array<{id: string, name: string, voices: string[]}>>} models.
   */
  async function models() {
    const own = hostProvider()
    const rows = own === undefined ? [] : [{ id: DSH_PREFIX + own.id, name: own.name + ' (built into DSH)', voices: [...own.voices] }]
    try {
      return [...rows, ...await openRouterModels()]
    } catch (error) {
      if (rows.length === 0) throw error
      return rows
    }
  }

  /**
   * The speech models OpenRouter serves.
   * @returns {Promise<Array<{id: string, name: string, voices: string[]}>>} models.
   */
  async function openRouterModels() {
    if (catalog !== undefined && Date.now() - catalogAt < CATALOG_TTL_MS) return catalog
    let rows
    try {
      const response = await request(API + '/audio/speech/models', { signal: AbortSignal.timeout(stallMs) })
      rows = response.ok ? (await response.json())?.data : undefined
    } catch { /* reported below */ }
    if (!Array.isArray(rows)) throw new SpeechError('OpenRouter\'s list of speech models could not be read.', 502)
    catalog = rows.filter(row => typeof row?.id === 'string').map(row => {
      const speech = (Array.isArray(row.output_modalities) ? row.output_modalities : []).find(entry => entry?.type === 'speech')
      const voices = speech?.supported_parameters?.voice?.values
      return {
        id: row.id,
        name: typeof row.name === 'string' ? row.name : row.id,
        voices: Array.isArray(voices) ? voices.filter(entry => typeof entry === 'string') : [],
      }
    })
    catalogAt = Date.now()
    return catalog
  }

  /**
   * Try a choice aloud, and keep it only if it speaks.
   * @param {{model: string, voice: string}} choice choice.
   * @returns {Promise<string>} what to tell the person.
   */
  async function change(choice) {
    try {
      await speak('Hello.', { choice })
    } catch (error) {
      if (!(error instanceof SpeechError)) logger.warn?.('hermes-gateway: voice check failed: ' + String(error?.message ?? error))
      const why = error instanceof SpeechError ? error.message : 'The speech service could not be reached.'
      throw new SpeechError(why + ' Still using ' + labelOf(current) + '.')
    }
    keep(choice)
    return 'Replies are now read by ' + labelOf(choice) + '.'
  }

  /**
   * What the Settings page draws.
   * @returns {Promise<object>} current and configured choice, and the models.
   */
  async function describe() {
    return { current, configured, models: await models() }
  }

  /**
   * Check a choice the Settings page sent against what is on offer.
   * @param {{model?: unknown, voice?: unknown}} wanted choice.
   * @returns {Promise<{model: string, voice: string}>} choice.
   */
  async function choiceOf({ model: id, voice: name = '' }) {
    const row = (await models()).find(entry => entry.id === id)
    if (row === undefined) throw new SpeechError('That model is not on offer.')
    if (row.voices.length === 0 ? name !== '' : !row.voices.includes(name)) throw new SpeechError(row.id + ' has no such voice.')
    return { model: row.id, voice: name }
  }

  /**
   * Run `/voice`.
   * @param {string} argument text after the command.
   * @returns {Promise<string>} reply, in Markdown.
   */
  async function command(argument) {
    const [word = '', ...others] = argument.trim().split(/\s+/)
    const rest = others.join(' ')
    if (word === '' || word === 'status') {
      return [
        'Replies are read by ' + labelOf(current) + '.',
        '',
        '- `/voice voices` lists its voices, `/voice <name>` picks one',
        '- `/voice models` lists the models, `/voice model <id>` picks one',
        '- `/voice reset` goes back to the configured voice',
        '- or use Settings → Hermes Facade in DSH',
        '',
        'In Redde, choose Settings → Voice → Hermes to hear it.',
      ].join('\n')
    }
    if (word === 'reset') return change(configured)
    if (word === 'models') {
      const rows = (await models()).filter(row => matches(row.id + ' ' + row.name, rest))
      return listOf('Speech models', rows.map(row => row.id), current.model, rest)
    }
    if (word === 'model') {
      if (others.length === 0) return command('models')
      const all = await models()
      const picked = all.find(row => row.id === pick(all.map(entry => entry.id), others[0], 'model'))
      const wanted = others[1]
      // A model with no voice list takes no voice at all.
      const named = wanted === undefined ? defaultVoiceOf(picked) : pick(picked.voices, wanted, 'voice')
      return change({ model: picked.id, voice: named })
    }
    const voices = (await models()).find(row => row.id === current.model)?.voices ?? []
    if (word === 'voices') {
      return listOf('Voices of ' + current.model, voices.filter(name => matches(name, rest)), current.voice, rest)
    }
    return change({ model: current.model, voice: pick(voices, word, 'voice') })
  }

  /**
   * The voice a newly picked model starts with: the configured or current one
   * where it has it, else its first English one, else its first.
   * @param {{voices: string[]}} row model.
   * @returns {string} voice, or '' for a model that takes none.
   */
  function defaultVoiceOf(row) {
    return [configured.voice, current.voice].find(name => row.voices.includes(name)) ??
      row.voices.find(name => /^en[-_]|[-_]en$|^a[fm]_/i.test(name)) ?? row.voices[0] ?? ''
  }

  return { stream, speak, command, describe, change, choiceOf, configured, get current() { return current } }
}

/**
 * How a choice is named to the person.
 * @param {{model: string, voice: string}} choice choice.
 * @returns {string} label.
 */
function labelOf(choice) {
  return choice.model + (choice.voice.length > 0 ? ' (' + choice.voice + ')' : '')
}

/**
 * Whether a name contains a filter, ignoring case.
 * @param {string} name name.
 * @param {string} filter filter.
 * @returns {boolean} match.
 */
function matches(name, filter) {
  return name.toLowerCase().includes(filter.toLowerCase())
}

/**
 * The one name a typed word means.
 * @param {string[]} names names on offer.
 * @param {string} typed typed word.
 * @param {string} kind 'model' or 'voice'.
 * @returns {string} name.
 */
function pick(names, typed, kind) {
  const exact = names.find(name => name.toLowerCase() === typed.toLowerCase())
  if (exact !== undefined) return exact
  const close = names.filter(name => matches(name, typed))
  if (close.length === 1) return close[0]
  // "ava" means Ava_v3.1, not a longer name with "ava" somewhere inside.
  const leading = names.filter(name => name.toLowerCase().startsWith(typed.toLowerCase()))
  if (leading.length === 1) return leading[0]
  if (close.length === 0) throw new SpeechError('No ' + kind + ' named ' + typed + '. See /voice ' + kind + 's.')
  throw new SpeechError('Several ' + kind + 's match ' + typed + ': ' + close.slice(0, 8).join(', ') + (close.length > 8 ? '…' : ''))
}

/**
 * A Markdown list of names, the chosen one marked.
 * @param {string} title title.
 * @param {string[]} names names.
 * @param {string} chosen chosen name.
 * @param {string} filter filter that was applied.
 * @returns {string} Markdown.
 */
function listOf(title, names, chosen, filter) {
  if (names.length === 0) return title + ': none' + (filter.length > 0 ? ' matching ' + filter : '') + '.'
  const lines = names.slice(0, LIST_LIMIT).map(name => '- `' + name + '`' + (name === chosen ? ' ← now' : ''))
  if (names.length > LIST_LIMIT) lines.push('', (names.length - LIST_LIMIT) + ' more: add a word to filter.')
  return title + ':\n\n' + lines.join('\n')
}

/** How long a half sentence waits for more text before it is spoken anyway. */
const IDLE_FLUSH_MS = 1000

/**
 * Serve one `/api/audio/speak-stream` socket.
 *
 * In: `{text}` frames, `{done: true}` at the end of the text, `{stop: true}` or
 * a disconnect to stop. Out: `{type: 'start', sample_rate, channels}`, binary
 * 16-bit PCM, `{type: 'end'}`. A failure closes the socket instead of sending
 * Hermes's `fallback`: that word makes Redde ask again for the whole clip,
 * which would fail the same way, and skip streaming for ten minutes.
 *
 * @param {object} connection websocket connection.
 * @param {object} speech speech service.
 * @param {object} [logger] logger.
 * @returns {void}
 */
export function serveSpeechSocket(connection, speech, logger = console) {
  const abort = new AbortController()
  const queue = []
  let buffer = ''
  let size = 0
  let done = false
  let running = false
  let started = false
  let idle

  const speakQueued = async () => {
    if (running) return
    running = true
    try {
      while (queue.length > 0) {
        for await (const { rate, channels, pcm } of speech.stream(queue.shift(), { signal: abort.signal })) {
          if (!started) {
            started = true
            connection.sendJson({ type: 'start', sample_rate: rate, channels })
          }
          connection.sendBinary(pcm)
        }
      }
      if (done && !abort.signal.aborted) {
        connection.sendJson({ type: 'end' })
        connection.close()
      }
    } catch (error) {
      if (abort.signal.aborted) return
      logger.warn?.('hermes-gateway: speech failed: ' + String(error?.message ?? error))
      abort.abort()
      connection.close(1011, 'speech failed')
    } finally {
      running = false
    }
  }
  const flush = () => {
    if (buffer.trim().length > 0) queue.push(buffer.trim())
    buffer = ''
    void speakQueued()
  }

  connection.on('close', () => { clearTimeout(idle); abort.abort() })
  connection.on('message', text => {
    let frame
    try { frame = JSON.parse(text) } catch { frame = { stop: true } }
    if (abort.signal.aborted || done) return
    clearTimeout(idle)
    if (typeof frame?.text === 'string') {
      size += frame.text.length
      buffer += frame.text
    }
    if (frame?.stop === true || size > MAX_SPEECH_CHARS) {
      abort.abort()
      connection.close(frame?.stop === true ? 1000 : 1009)
      return
    }
    if (frame?.done === true) {
      done = true
      flush()
      return
    }
    const { sentences, rest } = cutSentences(buffer)
    buffer = rest
    queue.push(...sentences)
    if (queue.length > 0) void speakQueued()
    if (buffer.trim().length > 0) idle = setTimeout(flush, IDLE_FLUSH_MS)
  })
}
