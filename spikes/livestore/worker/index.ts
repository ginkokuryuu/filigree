import { makeDurableObject, makeWorker } from '@livestore/sync-cf/cf-worker'

// Spike knobs, read from the sync payload the client sends on connect.
//   user=viewer      -> onPush throws (Criterion b: permission reject)
//   ASSIGN_KEYS=1    -> onPush rewrites IssueCreated args to add a key (Criterion d)
type Payload = { user?: string } | undefined

let counter = 0

export class SyncBackendDO extends makeDurableObject({
  onPush: async (message, { storeId, payload }) => {
    const user = (payload as Payload)?.user ?? 'anonymous'
    console.log(`[spike] onPush store=${storeId} user=${user} events=${message.batch.map((e) => e.name).join(',')}`)

    if (user === 'viewer') {
      console.log('[spike] rejecting push: viewer may not write')
      throw new Error('forbidden: viewer may not write')
    }

    if ((globalThis as { ASSIGN_KEYS?: boolean }).ASSIGN_KEYS === true) {
      for (const event of message.batch) {
        if (event.name === 'v1.IssueCreated') {
          const args = event.args as Record<string, unknown>
          counter += 1
          args.key = `WEB-${counter}`
          console.log(`[spike] assigned ${String(args.key)} to ${String(args.id)}`)
        }
      }
    }
  },
}) {}

const sync = makeWorker({ syncBackendBinding: 'SYNC_BACKEND_DO' })

export default {
  fetch: async (request: Request, env: Record<string, unknown>, ctx: ExecutionContext) => {
    const url = new URL(request.url)
    if (url.pathname === '/__spike/assign-keys') {
      // Toggle for the (d) experiment. Module global = per isolate; fine for wrangler dev.
      ;(globalThis as { ASSIGN_KEYS?: boolean }).ASSIGN_KEYS = url.searchParams.get('on') === '1'
      return new Response('ok')
    }
    // biome-ignore lint: spike
    return sync.fetch(request as never, env as never, ctx as never) as unknown as Response
  },
}
