/**
 * Host half of dsh-workspace-recency.
 *
 * Workspace groups are displayed in the Host-persisted registry order. The
 * sidebar's own "Last updated" option sorts Sessions inside each group, not
 * the groups themselves. This plugin keeps the shared Workspace order sorted
 * by the latest human activity in each Workspace, using the same activity
 * source as the built-in Session sort:
 *
 *   - `api-session/activity` fires for a user-authored durable message
 *     (a prompt or steer) with the event time; `api-session/added` carries the
 *     current summary for creation, forks, and restored Sessions.
 *   - A Workspace's recency is the newest `updatedAt` among its visible,
 *     non-blank, non-archived Sessions (subagent and side Sessions stay
 *     hidden, as they are in the sidebar).
 *   - A Workspace with no such Session falls back to its creation time.
 *
 * The order is written through the public Workspace registry service, so the
 * shipped sidebar, Workspace tree, and picker all observe it without replacing
 * any Client UI. Manual drag order is left alone until the next activity or
 * structural change (Workspace added/removed, archive state changed).
 */

export const inject = ['sessionController', 'workspaceRegistry']

/** Session origins the sidebar does not display as ordinary rows. */
const HIDDEN_ORIGINS = new Set(['subagent', 'side'])

/**
 * Compute the Workspace display order implied by recent human activity.
 *
 * Active Workspaces lead, newest activity first. A Workspace without an
 * eligible Session is ranked by its creation time. Equal recencies keep their
 * relative order from `workspaces`, which makes the sort stable and avoids
 * needless writes for ties.
 *
 * @param {readonly { id: string, createdAt?: string, sessionIds: readonly string[] }[]} workspaces
 *   Current registry rows in their current display order.
 * @param {ReadonlyMap<string, number>} activityBySession
 *   Latest human-activity time (epoch ms) by Session id.
 * @param {Iterable<string>} [archivedSessionIds]
 *   Sessions hidden by the archive set; they do not contribute recency.
 * @returns {string[]} The desired Workspace-id order.
 */
export function desiredWorkspaceOrder(workspaces, activityBySession, archivedSessionIds = []) {
  const archived = archivedSessionIds instanceof Set
    ? archivedSessionIds
    : new Set(archivedSessionIds)
  const ranked = workspaces.map((workspace, index) => {
    let latestActivity = -Infinity
    for (const sessionId of workspace.sessionIds) {
      if (archived.has(sessionId)) continue
      const activity = activityBySession.get(sessionId)
      if (typeof activity === 'number' && Number.isFinite(activity) && activity > latestActivity) {
        latestActivity = activity
      }
    }
    const createdAt = Date.parse(workspace.createdAt ?? '')
    return {
      id: workspace.id,
      recency: Number.isFinite(latestActivity)
        ? latestActivity
        : (Number.isFinite(createdAt) ? createdAt : 0),
      index,
    }
  })
  ranked.sort((left, right) => right.recency - left.recency || left.index - right.index)
  return ranked.map(entry => entry.id)
}

/**
 * Find the next one-item move that takes `currentIds` toward `desiredIds`.
 * The move is applied as `registry.insertBefore(id, beforeId)`. Recomputing
 * the plan after every write lets concurrent registry changes be observed.
 *
 * @param {readonly string[]} currentIds
 * @param {readonly string[]} desiredIds
 * @returns {{ id: string, beforeId: string } | undefined} The next move, or undefined when ordered.
 */
export function nextWorkspaceMove(currentIds, desiredIds) {
  for (let at = 0; at < desiredIds.length; at++) {
    const wanted = desiredIds[at]
    if (currentIds[at] === wanted) continue
    if (!currentIds.includes(wanted)) continue
    const beforeId = currentIds[at]
    if (beforeId !== undefined) return { id: wanted, beforeId }
  }
  return undefined
}

/**
 * Install the recency ordering for this Host lifetime.
 *
 * @param {object} ctx - Host Cordis context carrying the injected services.
 * @returns {void}
 */
export function apply(ctx) {
  const registry = ctx.workspaceRegistry
  const sessionController = ctx.sessionController

  /** @type {Map<string, number>} */
  const activityBySession = new Map()
  /** @type {Set<string>} */
  const hiddenSessions = new Set()
  const lifetime = new AbortController()

  let started = false
  let bootstrapping = false
  let disposed = false
  let reconciling = false
  let reconcileAgain = false

  // Only Workspace-set and archive-set changes schedule a reorder. Changes to
  // the order sequence alone are manual drags (or our own writes) and must
  // not be fought immediately.
  let knownWorkspaceIds = new Set(registry.list().map(workspace => workspace.id))
  let knownArchivedIds = new Set(registry.archivedSessionIds)

  ctx.effect(() => () => {
    disposed = true
    lifetime.abort()
  }, 'workspace-recency: stop')

  /**
   * Remember the latest human activity for one Session.
   * @param {string} sessionId
   * @param {unknown} updatedAt
   * @returns {boolean} Whether the activity map changed.
   */
  function rememberActivity(sessionId, updatedAt) {
    if (typeof sessionId !== 'string' || hiddenSessions.has(sessionId)) return false
    const time = Number(updatedAt)
    if (!Number.isFinite(time)) return false
    const previous = activityBySession.get(sessionId)
    if (previous !== undefined && previous >= time) return false
    activityBySession.set(sessionId, time)
    return true
  }

  /**
   * Merge one Session summary into the activity map.
   * @param {{ sessionId?: string, updatedAt?: number, blank?: boolean, origin?: string }} summary
   * @returns {boolean} Whether the activity map changed.
   */
  function rememberSummary(summary) {
    const sessionId = summary?.sessionId
    if (typeof sessionId !== 'string') return false
    if (HIDDEN_ORIGINS.has(summary.origin)) {
      hiddenSessions.add(sessionId)
      return activityBySession.delete(sessionId)
    }
    hiddenSessions.delete(sessionId)
    // A blank New Session is not an update by itself; its first prompt emits
    // api-session/activity, which records the Session as active.
    if (summary.blank === true) return false
    return rememberActivity(sessionId, summary.updatedAt)
  }

  /**
   * Bring the durable Workspace order in line with current activity.
   * Coalesces event bursts; each pass re-reads the registry and recomputes
   * the target because another writer may have changed it while we awaited.
   *
   * @returns {Promise<void>}
   */
  async function reconcile() {
    if (!started || disposed) return
    if (reconciling) {
      reconcileAgain = true
      return
    }
    reconciling = true
    let moves = 0
    try {
      do {
        reconcileAgain = false
        for (let guard = 0; guard < 512 && !disposed; guard++) {
          const workspaces = registry.list()
          if (workspaces.length < 2) break
          const currentIds = workspaces.map(workspace => workspace.id)
          const desiredIds = desiredWorkspaceOrder(
            workspaces,
            activityBySession,
            registry.archivedSessionIds,
          )
          const move = nextWorkspaceMove(currentIds, desiredIds)
          if (move === undefined) break
          await registry.insertBefore(move.id, move.beforeId)
          moves++
        }
      } while (reconcileAgain && !disposed)
      if (moves > 0 && !disposed) {
        ctx.logger.info(`workspace-recency: applied ${moves} workspace order change(s)`)
      }
    } catch (error) {
      if (!disposed) {
        const message = error instanceof Error ? error.message : String(error)
        ctx.logger.warn(`workspace-recency: could not update workspace order: ${message}`)
      }
    } finally {
      reconciling = false
    }
  }

  /** Ask for a reconcile pass, or retry the baseline when it has not loaded yet. */
  function scheduleReconcile() {
    if (disposed) return
    if (!started) {
      requestBootstrap()
      return
    }
    if (reconciling) {
      reconcileAgain = true
      return
    }
    void reconcile()
  }

  /**
   * Try to load the Session baseline. A failed read leaves the current
   * Workspace order untouched; the next Session/Workspace event retries.
   * @returns {void}
   */
  function requestBootstrap() {
    if (disposed || started || bootstrapping) return
    void bootstrap()
  }

  /**
   * React to a remembered Session change, or retry a failed baseline read.
   * @param {boolean} changed Whether the activity map changed.
   * @returns {void}
   */
  function afterActivityChange(changed) {
    if (changed) scheduleReconcile()
    else if (!started) requestBootstrap()
  }

  // Event listeners are attached before the initial list so nothing emitted
  // while that read is in flight is lost. `started` gates reorder writes until
  // a complete baseline has been merged.
  ctx.on('api-session/added', (summary) => {
    afterActivityChange(rememberSummary(summary))
  })
  ctx.on('api-session/activity', (sessionId, updatedAt) => {
    afterActivityChange(rememberActivity(sessionId, updatedAt))
  })
  ctx.on('domain/changed', (change) => {
    if (disposed || change.table !== '' || change.operation !== 'put') return
    const value = change.value
    if (value === null || typeof value !== 'object'
      || !Array.isArray(value.workspaceIds) || !Array.isArray(value.archivedSessionIds)) return
    const sameSet = (ids, known) => ids.length === known.size && ids.every(id => known.has(id))
    const workspacesChanged = !sameSet(value.workspaceIds, knownWorkspaceIds)
    const archivedChanged = !sameSet(value.archivedSessionIds, knownArchivedIds)
    knownWorkspaceIds = new Set(value.workspaceIds)
    knownArchivedIds = new Set(value.archivedSessionIds)
    // The durable domain announces a write before the Workspace registry's
    // `await setState(...)` continuation refreshes its in-memory snapshot.
    // Defer one turn so `registry.list()`/`archivedSessionIds` read the new state.
    if (workspacesChanged || archivedChanged) setTimeout(scheduleReconcile, 0)
  })

  /**
   * Read the cold-safe Session list to seed recency and ordering for Sessions
   * that did not emit an event after this plugin loaded. Until one such read
   * succeeds, no reorder is attempted, so a persistence error cannot replace
   * the current (possibly manually chosen) order with creation-time order.
   * @returns {Promise<void>}
   */
  async function bootstrap() {
    if (disposed || started || bootstrapping) return
    bootstrapping = true
    let seeded = false
    try {
      const value = await sessionController.list({}, lifetime.signal)
      if (disposed) return
      if (!Array.isArray(value?.items)) throw new Error('session list did not include items')
      for (const summary of value.items) rememberSummary(summary)
      seeded = true
      started = true
    } catch (error) {
      if (!disposed) {
        const message = error instanceof Error ? error.message : String(error)
        ctx.logger.warn(`workspace-recency: could not read sessions for initial ordering; keeping the current workspace order: ${message}`)
      }
    } finally {
      bootstrapping = false
    }
    if (seeded) await reconcile()
  }

  requestBootstrap()
}
