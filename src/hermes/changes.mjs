/**
 * Catalogue change events for the gateway socket: `cron.changed`,
 * `projects.changed` and `skills.changed`.
 *
 * Hermex 2.5 (#1885) keeps three screens current without a pull to refresh.
 * The session list reads its project lanes again (`projects.tree`) on
 * `projects.changed` (SessionListViewModel.swift:1671), and Tasks and Skills
 * each hold a `HermesChangeFeed` on the shared gateway socket that listens
 * for `cron.changed` (TasksView.swift:32) or `skills.changed`
 * (SkillsView.swift:21). There is no subscribe call: the feed joins the
 * socket the app already holds and matches `params.type` alone
 * (HermesChangeFeed.swift:32), so the frame is the same process-wide shape as
 * `sessions.changed` -- `{"method":"event","params":{"type":...,"seq":0,
 * "payload":{}}}`, no session id, no replay. A host that never sends them
 * leaves the screens as they were, so a missed frame degrades to a manual
 * refresh, never to wrong data.
 *
 * The client waits one second of quiet and keeps one read in flight
 * (HermesChangeFeed.swift:18,57-77). The host still coalesces: DSH's signals
 * arrive in bursts (a run persists its delivery and then reaches idle; the
 * skill registry invalidates once per provider at startup), and one frame per
 * short window keeps every socket from waking for each of them. Coalescing
 * delays a frame, never drops the last one, so the read it triggers always
 * sees the final state.
 *
 * @module dsh-hermes-facade/src/hermes/changes
 */

/** Tasks changed (create, edit, pause/resume, delete, run start/finish). */
export const CRON_CHANGED = 'cron.changed'

/** A project (DSH workspace) was added, removed, renamed, reordered or refiled. */
export const PROJECTS_CHANGED = 'projects.changed'

/** The skill catalogue changed. */
export const SKILLS_CHANGED = 'skills.changed'

/** Host change kind (src/host.mjs onChange) -> client event type. */
const EVENT_OF = new Map([
  ['cron', CRON_CHANGED],
  ['projects', PROJECTS_CHANGED],
  ['skills', SKILLS_CHANGED],
])

/** Default coalescing window per event type. */
const DEFAULT_WINDOW_MS = 250

/**
 * Turn host change notices into coalesced socket broadcasts.
 *
 * The first notice of a kind opens a window; more notices of that kind inside
 * it are folded in, and one frame goes out when it closes. Kinds coalesce
 * independently. Frames go through the event hub, which writes only to
 * sockets that redeemed a ticket at the upgrade (ws.mjs acceptUpgrade), and
 * this host serves exactly one profile, so every attached socket is the
 * right audience.
 *
 * @param {object} options options.
 * @param {object} options.hub event hub (publish without a session id broadcasts).
 * @param {object} [options.host] host adapter; nothing is followed without `onChange`.
 * @param {number} [options.windowMs] coalescing window.
 * @param {object} [options.logger] logger.
 * @returns {{note: (kind: string) => void, dispose: () => void}} broadcaster.
 */
export function createChangeBroadcaster({ hub, host, windowMs = DEFAULT_WINDOW_MS, logger = console }) {
  /** event type -> open window timer. */
  const timers = new Map()
  let disposed = false

  /**
   * Note one host change; the frame follows when the window closes.
   * @param {string} kind cron|projects|skills.
   * @returns {void}
   */
  function note(kind) {
    const type = EVENT_OF.get(kind)
    if (disposed || type === undefined || timers.has(type)) return
    const timer = setTimeout(() => {
      timers.delete(type)
      if (disposed) return
      try { hub.publish(type, {}) } catch (error) {
        logger.warn?.('hermes-gateway: ' + type + ' broadcast failed: ' + String(error?.message ?? error))
      }
    }, windowMs)
    timer.unref?.()
    timers.set(type, timer)
  }

  const unsubscribe = typeof host?.onChange === 'function' ? host.onChange(note) : undefined

  return {
    note,
    /**
     * Stop following the host and drop any frame still waiting.
     * @returns {void}
     */
    dispose() {
      disposed = true
      for (const timer of timers.values()) clearTimeout(timer)
      timers.clear()
      try { unsubscribe?.() } catch { /* already gone */ }
    },
  }
}
