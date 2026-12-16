/**
 * `message_agent`: one bot (or the main profile) sends a message to another.
 *
 * Hermex resolves an @mention and tells the agent to "send it with your
 * message_agent tool"; the Hermes host owns that tool. DSH has no such tool, and
 * dsh-interconnect addresses DSH sessions, not bots, so an agent asked to reach
 * a bot had no honest way to do it.
 *
 * The facade registers the tool in DSH (see `host.agentTool`) and delivers here,
 * through the same draft + prompt path the phone uses, so the turn shows in
 * Hermex like any other:
 *
 * - each (sender profile, target) pair gets one chat on the target, created on
 *   first use and reused, titled after the sender;
 * - the delivered prompt names the sender and the exact call that answers it;
 * - an answer may go back to the sender's own chat only when that chat wrote to
 *   the answering one, so a bot cannot prompt arbitrary chats by id;
 * - a sending chat may deliver a bounded number of messages per window, so two
 *   bots cannot answer each other forever.
 *
 * @module dsh-hermes-facade/src/hermes/messaging
 */

/** Window for the per-chat send limit. */
export const MESSAGE_WINDOW_MS = 10 * 60 * 1000
/** Messages one chat may send per window. */
export const MESSAGES_PER_WINDOW = 6
/** Longest message delivered, in characters. */
export const MAX_MESSAGE_CHARS = 20_000

/** The main profile's handle on the wire, as Hermex shows it. */
const MAIN_HANDLE = 'hermes'

/**
 * Create the messenger.
 * @param {object} options options.
 * @param {object} options.sessions session registry.
 * @param {object} options.bots bot store.
 * @param {(method: string, params: object) => Promise<any>} options.dispatch gateway method dispatch.
 * @param {() => number} [options.now] clock, in milliseconds.
 * @returns {{send: (input: object) => Promise<object>, agents: () => string[]}} messenger.
 */
export function createAgentMessenger({ sessions, bots, dispatch, now = Date.now }) {
  /** sending DSH session -> send times, in ms */
  const sent = new Map()
  /** DSH session that received a message -> client ids of the chats that wrote to it */
  const repliable = new Map()

  /**
   * The profile a handle names, or undefined.
   * @param {unknown} value handle as the model wrote it.
   * @returns {string|undefined} profile name ("default" for the main one).
   */
  function profileOfHandle(value) {
    const handle = String(value ?? '').trim().replace(/^@/, '').toLowerCase()
    if (handle === MAIN_HANDLE || handle === 'default') return 'default'
    return bots.get(handle) !== undefined ? handle : undefined
  }

  /**
   * The handle to show for a profile.
   * @param {string} profile profile name.
   * @returns {string} handle.
   */
  function handleOf(profile) {
    return profile === 'default' ? MAIN_HANDLE : profile
  }

  /**
   * Handles an agent may write to.
   * @returns {string[]} handles.
   */
  function agents() {
    return [MAIN_HANDLE, ...bots.list().map(bot => bot.name)]
  }

  /**
   * Whether this chat may send another message now; records the send when so.
   * @param {string} backendId sending DSH session.
   * @returns {boolean} allowed.
   */
  function admit(backendId) {
    const cutoff = now() - MESSAGE_WINDOW_MS
    const times = (sent.get(backendId) ?? []).filter(time => time > cutoff)
    if (times.length >= MESSAGES_PER_WINDOW) {
      sent.set(backendId, times)
      return false
    }
    times.push(now())
    sent.set(backendId, times)
    return true
  }

  /**
   * The target's chat for messages from one sender profile, created on first use.
   * @param {string} target target profile.
   * @param {string} from sender profile.
   * @returns {Promise<string>} client id.
   */
  async function threadFor(target, from) {
    const existing = sessions.find(entry => (entry.profile ?? 'default') === target && entry.peer === from)
    if (existing !== undefined) return existing.id
    const created = await dispatch('session.create', {
      profile: target,
      title: 'Messages from @' + handleOf(from),
    })
    const id = String(created?.session_id ?? '')
    if (id.length === 0) throw new Error('could not open a chat for @' + handleOf(target))
    sessions.update(id, { peer: from })
    return id
  }

  /**
   * Deliver one message.
   * @param {object} input input.
   * @param {string} [input.fromSessionId] the calling agent's DSH session id.
   * @param {string} input.to target handle.
   * @param {string} input.text message.
   * @param {string} [input.sessionId] the sender's chat to answer, from a delivered message.
   * @returns {Promise<{delivered: boolean, to: string, session_id?: string, status?: string, reason?: string}>} outcome.
   */
  async function send({ fromSessionId, to, text, sessionId }) {
    const toHandle = String(to ?? '').trim().replace(/^@/, '')
    const refuse = reason => ({ delivered: false, to: toHandle, reason })
    if (typeof fromSessionId !== 'string' || fromSessionId.length === 0) {
      return refuse('message_agent runs only inside a chat.')
    }
    const target = profileOfHandle(toHandle)
    if (target === undefined) {
      return refuse('There is no agent @' + toHandle + '. Agents: ' + agents().map(name => '@' + name).join(', ') + '.')
    }
    const body = typeof text === 'string' ? text.trim() : ''
    if (body.length === 0) return refuse('The message is empty.')
    if (body.length > MAX_MESSAGE_CHARS) return refuse('The message is longer than ' + MAX_MESSAGE_CHARS + ' characters.')

    const fromBackend = sessions.resolve(fromSessionId)
    const fromProfile = sessions.profileOf(fromSessionId)
    const fromClient = sessions.ownerOf(fromSessionId)?.id ?? fromSessionId

    let targetId
    if (typeof sessionId === 'string' && sessionId.length > 0) {
      // An answer to a chat that wrote to this one; never an arbitrary chat.
      const allowed = repliable.get(fromBackend)
      if (allowed === undefined || !allowed.has(sessionId) || sessions.profileOf(sessionId) !== target) {
        return refuse('session_id ' + sessionId + ' is not a chat of @' + handleOf(target) + ' that wrote to this one. Leave session_id out to start or continue the chat with @' + handleOf(target) + '.')
      }
      targetId = sessionId
    }
    if (targetId === undefined && target === fromProfile && sessionId === undefined) {
      return refuse('This chat is @' + handleOf(target) + ' already.')
    }
    if (!admit(fromBackend)) {
      return refuse('This chat sent ' + MESSAGES_PER_WINDOW + ' messages in the last ' + (MESSAGE_WINDOW_MS / 60_000) + ' minutes; wait before sending more.')
    }
    try {
      targetId ??= await threadFor(target, fromProfile)
      if (sessions.resolve(targetId) === fromBackend) return refuse('That is this chat.')
      const prompt = '[Message from @' + handleOf(fromProfile) + ' via message_agent. To answer, call message_agent with to: "' +
        handleOf(fromProfile) + '" and session_id: "' + fromClient + '".]\n\n' + body
      const accepted = await dispatch('prompt.submit', { session_id: targetId, text: prompt })
      const targetBackend = sessions.resolve(targetId)
      const writers = repliable.get(targetBackend) ?? new Set()
      writers.add(fromClient)
      repliable.set(targetBackend, writers)
      return {
        delivered: true,
        to: handleOf(target),
        session_id: targetId,
        ...(typeof accepted?.status === 'string' ? { status: accepted.status } : {}),
      }
    } catch (error) {
      return refuse(String(error?.message ?? error))
    }
  }

  return { send, agents }
}
