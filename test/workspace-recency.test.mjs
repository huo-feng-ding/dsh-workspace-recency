import assert from 'node:assert/strict'
import test from 'node:test'
import {
  apply,
  desiredWorkspaceOrder,
  nextWorkspaceMove,
} from '../index.js'

const T = iso => Date.parse(iso)

/** A small in-memory stand-in for the Workspace registry's public surface. */
class FakeRegistry {
  constructor(rows, archivedSessionIds = []) {
    this.rows = rows.map(row => ({ ...row, sessionIds: [...row.sessionIds] }))
    this.archivedSessionIds = [...archivedSessionIds]
    this.moves = []
  }

  list() {
    return this.rows.map(row => ({
      ...row,
      get sessionIds() { return row.sessionIds },
    }))
  }

  async insertBefore(id, beforeId) {
    this.moves.push([id, beforeId])
    const moving = this.rows.find(row => row.id === id)
    assert.ok(moving, `unknown moving workspace ${id}`)
    if (beforeId === undefined) {
      this.rows = this.rows.filter(row => row.id !== id).concat(moving)
    } else {
      const anchor = this.rows.find(row => row.id === beforeId)
      assert.ok(anchor, `unknown anchor workspace ${beforeId}`)
      const without = this.rows.filter(row => row.id !== id)
      const at = without.findIndex(row => row.id === beforeId)
      without.splice(at, 0, moving)
      this.rows = without
    }
    return this.rows.map(row => row.id)
  }

  order() {
    return this.rows.map(row => row.id)
  }
}

/** A fake Host context: event bus, logger, effects, and the two injected services. */
function makeHost(registry, listResult) {
  const listeners = new Map()
  const logs = []
  const cleanups = []
  const ctx = {
    workspaceRegistry: registry,
    sessionController: {
      async list() {
        const value = await listResult()
        return typeof value === 'function' ? value() : value
      },
    },
    logger: {
      info: message => logs.push(['info', message]),
      warn: message => logs.push(['warn', message]),
    },
    effect(factory) {
      const cleanup = factory()
      if (typeof cleanup === 'function') cleanups.push(cleanup)
      return cleanup
    },
    on(name, listener) {
      const list = listeners.get(name) ?? []
      list.push(listener)
      listeners.set(name, list)
      return () => {
        const index = list.indexOf(listener)
        if (index !== -1) list.splice(index, 1)
      }
    },
  }
  return {
    ctx,
    logs,
    emit(name, ...args) {
      for (const listener of [...(listeners.get(name) ?? [])]) listener(...args)
    },
    async settle() {
      await new Promise(resolve => setTimeout(resolve, 0))
      await new Promise(resolve => setTimeout(resolve, 0))
    },
    dispose() {
      for (const cleanup of cleanups.reverse()) cleanup()
    },
  }
}

const ROWS = [
  {
    id: 'A', title: 'Alpha', createdAt: '2026-01-01T00:00:00.000Z',
    sessionIds: ['a1', 'a-archived'],
  },
  {
    id: 'B', title: 'Beta', createdAt: '2026-01-02T00:00:00.000Z',
    sessionIds: ['b1', 'b-subagent'],
  },
  {
    id: 'C', title: 'Gamma', createdAt: '2026-01-03T00:00:00.000Z',
    sessionIds: ['c1'],
  },
]

test('desiredWorkspaceOrder ranks newest eligible human activity first', () => {
  const activity = new Map([
    ['a1', T('2026-02-01T10:00:00.000Z')],
    ['a-archived', T('2026-02-09T10:00:00.000Z')],
    ['b1', T('2026-02-05T10:00:00.000Z')],
    ['b-subagent', T('2026-02-10T10:00:00.000Z')],
    ['c1', T('2026-02-03T10:00:00.000Z')],
  ])
  assert.deepEqual(
    desiredWorkspaceOrder(ROWS, activity, ['a-archived']),
    ['B', 'C', 'A'],
  )
  assert.deepEqual(desiredWorkspaceOrder(ROWS, new Map(), []), ['C', 'B', 'A'])
})

test('desiredWorkspaceOrder keeps earlier registry order for equal recency', () => {
  const tied = [
    { id: 'one', createdAt: '2026-01-01T00:00:00.000Z', sessionIds: ['x'] },
    { id: 'two', createdAt: '2026-01-01T00:00:00.000Z', sessionIds: ['y'] },
    { id: 'three', createdAt: '2026-01-01T00:00:00.000Z', sessionIds: [] },
  ]
  const activity = new Map([
    ['x', T('2026-02-01T00:00:00.000Z')],
    ['y', T('2026-02-01T00:00:00.000Z')],
  ])
  assert.deepEqual(desiredWorkspaceOrder(tied, activity), ['one', 'two', 'three'])
})

test('nextWorkspaceMove transforms an order through public insertBefore moves', async () => {
  const registry = new FakeRegistry(ROWS)
  const desired = ['C', 'A', 'B']
  let move
  while ((move = nextWorkspaceMove(registry.order(), desired)) !== undefined) {
    await registry.insertBefore(move.id, move.beforeId)
  }
  assert.deepEqual(registry.order(), desired)
  assert.equal(nextWorkspaceMove(desired, desired), undefined)
  assert.ok(registry.moves.length <= ROWS.length - 1)
})

test('apply sorts on bootstrap, follows activity, and preserves manual drags until the next event', async () => {
  const registry = new FakeRegistry(ROWS, ['a-archived'])
  const host = makeHost(registry, () => ({
    items: [
      { sessionId: 'a1', updatedAt: T('2026-02-01T10:00:00.000Z'), blank: false },
      { sessionId: 'a-archived', updatedAt: T('2026-02-09T10:00:00.000Z'), blank: false },
      { sessionId: 'b1', updatedAt: T('2026-02-05T10:00:00.000Z'), blank: false },
      { sessionId: 'b-subagent', updatedAt: T('2026-02-10T10:00:00.000Z'), blank: false, origin: 'subagent' },
      { sessionId: 'c1', updatedAt: T('2026-01-03T00:00:00.000Z'), blank: true },
    ],
  }))
  apply(host.ctx)
  await host.settle()
  assert.deepEqual(registry.order(), ['B', 'A', 'C'])

  // A user prompt in C makes C the newest Workspace.
  host.emit('api-session/activity', 'c1', T('2026-03-01T10:00:00.000Z'))
  await host.settle()
  assert.deepEqual(registry.order(), ['C', 'B', 'A'])

  // A manual drag is left alone when only the order sequence changes.
  await registry.insertBefore('A', 'C')
  assert.deepEqual(registry.order(), ['A', 'C', 'B'])
  const movesBefore = registry.moves.length
  const order = registry.order()
  host.emit('domain/changed', {
    domain: 'workspace', table: '', key: '', operation: 'put',
    value: { workspaceIds: order, archivedSessionIds: ['a-archived'] },
  })
  await host.settle()
  assert.deepEqual(registry.order(), ['A', 'C', 'B'])
  assert.equal(registry.moves.length, movesBefore)

  // The next real activity resorts by recency, including archived exclusion.
  host.emit('api-session/activity', 'b1', T('2026-04-01T10:00:00.000Z'))
  await host.settle()
  assert.deepEqual(registry.order(), ['B', 'C', 'A'])
  host.dispose()
})

test('activity emitted while the initial Session list is in flight wins over the stale snapshot', async () => {
  const registry = new FakeRegistry(ROWS)
  let release
  const gate = new Promise(resolve => { release = resolve })
  const host = makeHost(registry, async () => {
    await gate
    return {
      items: [
        { sessionId: 'a1', updatedAt: T('2026-02-01T10:00:00.000Z'), blank: false },
        { sessionId: 'b1', updatedAt: T('2026-02-05T10:00:00.000Z'), blank: false },
      ],
    }
  })
  apply(host.ctx)
  await host.settle()
  host.emit('api-session/activity', 'a1', T('2026-06-01T10:00:00.000Z'))
  release()
  await host.settle()
  assert.deepEqual(registry.order(), ['A', 'B', 'C'])
  host.dispose()
})

test('a failed baseline read keeps the current order and retries on the next activity', async () => {
  const rows = [
    { id: 'C', title: 'Gamma', createdAt: '2026-01-03T00:00:00.000Z', sessionIds: [] },
    { id: 'A', title: 'Alpha', createdAt: '2026-01-01T00:00:00.000Z', sessionIds: ['a1'] },
    { id: 'B', title: 'Beta', createdAt: '2026-01-02T00:00:00.000Z', sessionIds: ['b1'] },
  ]
  const registry = new FakeRegistry(rows)
  let attempts = 0
  const host = makeHost(registry, async () => {
    attempts++
    if (attempts === 1) throw new Error('simulated read failure')
    return {
      items: [
        { sessionId: 'a1', updatedAt: T('2026-06-01T00:00:00.000Z'), blank: false },
        { sessionId: 'b1', updatedAt: T('2026-03-01T00:00:00.000Z'), blank: false },
      ],
    }
  })
  apply(host.ctx)
  await host.settle()
  assert.equal(attempts, 1)
  // Failure must not fall back to creation-time order (which would be C, B, A).
  assert.deepEqual(registry.order(), ['C', 'A', 'B'])
  assert.equal(registry.moves.length, 0)
  assert.ok(host.logs.some(([level, message]) =>
    level === 'warn' && message.includes('keeping the current workspace order')))

  // The next human activity retries the baseline and then sorts normally.
  host.emit('api-session/activity', 'a1', T('2026-07-01T00:00:00.000Z'))
  await host.settle()
  assert.equal(attempts, 2)
  assert.deepEqual(registry.order(), ['A', 'B', 'C'])
  host.dispose()
})

test('archive/unarchive changes trigger a recency re-sort with the new archive set', async () => {
  const rows = [
    { id: 'A', title: 'Alpha', createdAt: '2026-01-01T00:00:00.000Z', sessionIds: ['a1'] },
    { id: 'B', title: 'Beta', createdAt: '2026-01-02T00:00:00.000Z', sessionIds: ['b1'] },
    { id: 'C', title: 'Gamma', createdAt: '2026-01-03T00:00:00.000Z', sessionIds: [] },
  ]
  const registry = new FakeRegistry(rows)
  const host = makeHost(registry, () => ({
    items: [
      { sessionId: 'a1', updatedAt: T('2026-02-01T00:00:00.000Z'), blank: false },
      { sessionId: 'b1', updatedAt: T('2026-02-10T00:00:00.000Z'), blank: false },
    ],
  }))
  apply(host.ctx)
  await host.settle()
  assert.deepEqual(registry.order(), ['B', 'A', 'C'])

  // Archive B's active Session; B now falls back to its older creation time.
  const archived = ['b1']
  registry.archivedSessionIds = archived
  host.emit('domain/changed', {
    domain: 'workspace', table: '', key: '', operation: 'put',
    value: { workspaceIds: ['B', 'A', 'C'], archivedSessionIds: archived },
  })
  await host.settle()
  assert.deepEqual(registry.order(), ['A', 'C', 'B'])
  host.dispose()
})
