// Spike 0.6 (throwaway): two-context Playwright demo of the LiveStore slice.
//   pnpm install                      # standalone root (own pnpm-workspace.yaml + lockfile)
//   pnpm build                        # vite build -> dist/ (served by wrangler as assets)
//   pnpm exec wrangler dev --port 8799 --ip 127.0.0.1
//   node demo.mjs sync                # create / edit / offline catch-up across two contexts
//   node demo.mjs reject              # (b) onPush throws for user=viewer
//   node demo.mjs assign              # (d) onPush rewrites IssueCreated args to add a key
//   VITE_CREATE_ON_CONFLICT=ignore pnpm build   # (d) variant, see src/schema.ts
import { chromium } from 'playwright'

const BASE = process.env.BASE ?? 'http://127.0.0.1:8799'
const scenario = process.argv[2] ?? 'sync'
const storeId = `${scenario}-${Date.now()}`
const t0 = Date.now()
const log = (...a) => console.log(`[${String(Date.now() - t0).padStart(5)}ms]`, ...a)

const browser = await chromium.launch({ channel: 'chromium' }) // full Chromium (headless shell not installed)
const open = async (name, user = 'member') => {
  const context = await browser.newContext()
  const page = await context.newPage()
  page.on('worker', (w) => {
    log(`${name} worker started: ${w.url().split('/').pop()}`)
    w.on('console', (m) => {
      const text = m.text()
      if (process.env.VERBOSE && new RegExp(process.env.VERBOSE, 'i').test(text)) log(`${name} worker console:`, text.slice(0, 1200))
    })
  })
  page.on('console', (m) => {
    const text = m.text()
    if (process.env.VERBOSE && new RegExp(process.env.VERBOSE, 'i').test(text)) log(`${name} console:`, text.slice(0, 300))
  })
  page.on('pageerror', (e) => log(`${name} pageerror:`, e.message.slice(0, 2000)))
  await page.goto(`${BASE}/?store=${storeId}&user=${user}`)
  await page.waitForSelector('body[data-ready=true]', { timeout: 30_000 })
  return { name, context, page }
}
const list = (c) => c.page.evaluate(() => globalThis.app.list())
const status = (c) => c.page.evaluate(() => globalThis.app.syncStatus())
const waitFor = async (c, pred, what, timeout = 10_000) => {
  const start = Date.now()
  for (;;) {
    const rows = await list(c)
    if (pred(rows)) {
      log(`${c.name}: ${what} after ${Date.now() - start}ms ->`, JSON.stringify(rows))
      return rows
    }
    if (Date.now() - start > timeout) throw new Error(`${c.name}: timed out waiting for ${what}; rows=${JSON.stringify(rows)}`)
    await new Promise((r) => setTimeout(r, 50))
  }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

try {
  if (scenario === 'sync') {
    const A = await open('A')
    const B = await open('B')
    log(`store ${storeId}: both contexts booted`)

    // 1. create in A, see in B
    const id = await A.page.evaluate(() => globalThis.app.create('First issue'))
    log(`A: created ${id}`)
    await waitFor(B, (r) => r.some((x) => x.id === id && x.title === 'First issue'), 'sees created issue')

    // 2. edit in A, see edit in B
    await A.page.evaluate((id) => globalThis.app.edit(id, 'First issue (edited in A)'), id)
    log('A: edited title')
    await waitFor(B, (r) => r.some((x) => x.id === id && x.title === 'First issue (edited in A)'), 'sees edit')

    // 3. take A offline, edit in B, bring A back, A catches up
    await A.context.setOffline(true)
    log('A: offline')
    await B.page.evaluate((id) => globalThis.app.edit(id, 'Edited in B while A offline'), id)
    const id2 = await B.page.evaluate(() => globalThis.app.create('Created in B while A offline'))
    log(`B: edited ${id} and created ${id2}`)
    await sleep(3000)
    const whileOffline = await list(A)
    log('A while offline (should be stale):', JSON.stringify(whileOffline))
    if (whileOffline.some((x) => x.title === 'Edited in B while A offline')) throw new Error('A was not really offline')
    log('A status while offline:', JSON.stringify(await status(A)))
    await A.context.setOffline(false)
    log('A: back online')
    await waitFor(
      A,
      (r) => r.some((x) => x.id === id && x.title === 'Edited in B while A offline') && r.some((x) => x.id === id2),
      'caught up',
      60_000,
    )
    log('A status:', JSON.stringify(await status(A)))

    // 4. Hard disconnect: setOffline above only pauses the existing socket (no new /sync
    //    upgrade appears in the wrangler log). Here A's page is closed, so its WebSocket is
    //    really gone; A also edits while offline. On reopen (same context = same OPFS data)
    //    a new socket pulls from A's persisted cursor and pushes A's pending event.
    await A.context.setOffline(true)
    await A.page.evaluate((id) => globalThis.app.edit(id, 'Edited in A while offline'), id2)
    log('A (offline) edited', id2, 'status:', JSON.stringify(await status(A)))
    // Give the leader worker time to persist the pending event to OPFS before closing.
    // (Closing ~6 ms after commit lost the event in an earlier run.)
    await sleep(Number(process.env.CLOSE_DELAY ?? 1000))
    await A.page.close()
    log('A: page closed (socket gone)')
    const id3 = await B.page.evaluate(() => globalThis.app.create('Created in B while A closed'))
    log('B: created', id3)
    await A.context.setOffline(false)
    A.page = await A.context.newPage()
    await A.page.goto(`${BASE}/?store=${storeId}`)
    await A.page.waitForSelector('body[data-ready=true]', { timeout: 30_000 })
    log('A: reopened')
    await waitFor(A, (r) => r.some((x) => x.id === id3) && r.some((x) => x.id === id2 && x.title === 'Edited in A while offline'), 'caught up after reopen', 60_000)
    await waitFor(B, (r) => r.some((x) => x.id === id2 && x.title === 'Edited in A while offline'), 'sees A offline edit', 60_000)
    log('A status:', JSON.stringify(await status(A)))
    log('B status:', JSON.stringify(await status(B)))
    log('PASS sync scenario')
  }

  if (scenario === 'reject') {
    const V = await open('Viewer', 'viewer')
    const M = await open('Member', 'member')
    const id = await V.page.evaluate(() => globalThis.app.create('Viewer should not be able to create this'))
    log(`Viewer: committed IssueCreated ${id} (server onPush throws for viewer)`)
    log('Viewer local rows right after commit:', JSON.stringify(await list(V)))
    for (const s of [2, 10, 20]) {
      await sleep(s * 1000 - (s === 2 ? 0 : s === 10 ? 2000 : 10000))
      log(`t+${s}s Viewer rows:`, JSON.stringify(await list(V)))
      log(`t+${s}s Viewer syncStatus:`, JSON.stringify(await status(V)))
      log(`t+${s}s Member rows:`, JSON.stringify(await list(M)))
    }
    // A later, allowed-looking edit from the viewer is queued behind the rejected event.
    await V.page.evaluate((id) => globalThis.app.edit(id, 'second edit'), id)
    await sleep(3000)
    log('after 2nd commit, Viewer syncStatus:', JSON.stringify(await status(V)))
    // Reload: does the rejected event survive (persisted in OPFS eventlog)?
    await V.page.reload()
    await V.page.waitForSelector('body[data-ready=true]')
    log('Viewer rows after reload:', JSON.stringify(await list(V)))
    log('Viewer syncStatus after reload:', JSON.stringify(await status(V)))
    log('Member rows (never receives it):', JSON.stringify(await list(M)))
  }

  if (scenario === 'assign') {
    await fetch(`${BASE}/__spike/assign-keys?on=1`)
    const A = await open('A')
    const B = await open('B')
    const id = await A.page.evaluate(() => globalThis.app.create('Needs a server key'))
    log(`A: committed IssueCreated ${id} without key; server onPush mutates args.key`)
    await sleep(4000)
    log('A rows:', JSON.stringify(await list(A)))
    log('A syncStatus:', JSON.stringify(await status(A)))
    log('B rows:', JSON.stringify(await list(B)))
    log('B syncStatus:', JSON.stringify(await status(B)))
    await fetch(`${BASE}/__spike/assign-keys?on=0`)
    await sleep(20000)
    log('t+24s A rows:', JSON.stringify(await list(A)), 'status:', JSON.stringify(await status(A)))
    await A.page.reload()
    await A.page.waitForSelector('body[data-ready=true]', { timeout: 30_000 }).catch((e) => log('A reload failed:', e.message))
    await sleep(3000)
    log('A rows after reload:', JSON.stringify(await list(A)), 'status:', JSON.stringify(await status(A)))
    // A second create from B now that key assignment is off, to see if A still follows the log.
    const id2 = await B.page.evaluate(() => globalThis.app.create('Later issue from B'))
    await sleep(3000)
    log('after B creates', id2, 'A rows:', JSON.stringify(await list(A)), 'status:', JSON.stringify(await status(A)))
  }
} catch (e) {
  log('FAIL', e.message)
  process.exitCode = 1
} finally {
  await browser.close()
}
