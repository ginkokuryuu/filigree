import { makePersistedAdapter } from '@livestore/adapter-web'
import LiveStoreSharedWorker from '@livestore/adapter-web/shared-worker?sharedworker'
import { createStorePromise, nanoid, queryDb } from '@livestore/livestore'

import LiveStoreWorker from './livestore.worker.ts?worker'
import { events, schema, tables } from './schema.ts'

const params = new URLSearchParams(location.search)
const storeId = params.get('store') ?? 'spike-workspace'
// The sync payload travels to the sync Durable Object on connect; onPush sees it.
const user = params.get('user') ?? 'member'

const adapter = makePersistedAdapter({
  storage: { type: 'opfs' },
  worker: LiveStoreWorker,
  sharedWorker: LiveStoreSharedWorker,
})

const store = await createStorePromise({ schema, adapter, storeId, syncPayload: { user } })

const issues$ = queryDb(tables.issues.select().orderBy('id', 'asc'), { label: 'issues' })
const list = document.querySelector<HTMLUListElement>('#issues')!
store.subscribe(issues$, (rows) => {
  list.replaceChildren(
    ...rows.map((r) => {
      const li = document.createElement('li')
      li.dataset.id = r.id
      li.textContent = `${r.key ?? '?'} ${r.title}`
      return li
    }),
  )
})

const form = document.querySelector<HTMLFormElement>('#create')!
form.addEventListener('submit', (e) => {
  e.preventDefault()
  const input = form.querySelector('input')!
  api.create(input.value)
  input.value = ''
})

// Small API for the Playwright demo.
const api = {
  create(title: string, projectId = 'WEB') {
    const id = nanoid()
    store.commit(events.issueCreated({ id, projectId, title }))
    return id
  },
  edit(id: string, title: string) {
    store.commit(events.issueTitleChanged({ id, title }))
  },
  list() {
    return store.query(issues$)
  },
  // store.syncStatus() is the client session vs. its local leader worker. The leader's
  // state is what tracks the sync backend, so report both.
  async syncStatus() {
    const { session, leader } = await store._dev.syncStates()
    return {
      session: { pending: session.pending.length, upstreamHead: String(session.upstreamHead.global) },
      leader: { pending: leader.pending.length, upstreamHead: String(leader.upstreamHead.global) },
    }
  },
}
Object.assign(globalThis, { app: api, store })
document.body.dataset.ready = 'true'
