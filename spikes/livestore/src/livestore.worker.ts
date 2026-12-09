import { makeWorker } from '@livestore/adapter-web/worker'
import { makeWsSync } from '@livestore/sync-cf/client'

import { schema } from './schema.ts'

// Same origin as the page: wrangler dev serves dist/ and the sync endpoint on one port.
makeWorker({
  schema,
  sync: { backend: makeWsSync({ url: `${globalThis.location.origin}/sync` }) },
})
