// A bad shared record (meta or per-player keys) must not blank the scoring
// site: the round page keeps score entry and every tab from the built-in event.
// The stand-in serves the kvdb.io list call used by src/lib/api.js fetchAll.
//
// Run: node tests/event-record-guard.mjs

import { chromium } from 'playwright'
import { build, preview } from 'vite'
import { BUCKET, DEFAULT_META } from '../src/lib/defaults.js'

const PID = DEFAULT_META.players[0].id

function vary(mutator) {
  const m = structuredClone(DEFAULT_META)
  mutator(m)
  return m
}

const cases = [
  { name: 'empty meta', store: { meta: {} } },
  { name: 'player name is an object', store: { meta: vary(m => { m.players[0].name = { x: 1 } }) } },
  { name: 'rules hold objects', store: { meta: vary(m => { m.rules = [{ x: 1 }] }) } },
  { name: 'round course points at __proto__', store: { meta: vary(m => { m.rounds[0].course = '__proto__' }) } },
  { name: 'round sitting is a string', store: { meta: vary(m => { m.rounds[0].sitting = 'p1' }) } },
  { name: 'teams.A missing', store: { meta: vary(m => { delete m.teams.A }) } },
  { name: 'scores hold objects', store: { meta: DEFAULT_META, [`scores:r1:${PID}`]: [{ x: 1 }] } },
  { name: 'comps entry with numeric dist', store: { meta: DEFAULT_META, 'comps:r1': { ld: { 0: { pid: PID, dist: 5 } }, ctp: 'x' } } },
]

async function arm(page, store) {
  await page.route(`https://kvdb.io/${BUCKET}/**`, async route => {
    const req = route.request()
    const headers = { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*', 'access-control-allow-methods': 'GET, PUT, OPTIONS' }
    if (req.method() === 'GET' && req.url().includes('values=true')) {
      const pairs = Object.entries(store).map(([k, v]) => [k, JSON.stringify(v)])
      await route.fulfill({ status: 200, headers: { ...headers, 'content-type': 'application/json' }, body: JSON.stringify(pairs) })
      return
    }
    await route.fulfill({ status: 200, headers, body: 'ok' })
  })
}

async function checkRound(page) {
  const visible = sel => page.locator(sel).first().waitFor({ state: 'visible', timeout: 3000 })
  await visible('.scorerow')
  for (const [tab, sel] of [['Matches', '.matchpts'], ['Skins', '.pool-pot'], ['Games', '.gamelist'], ['Comps', '.compcard']]) {
    await page.getByRole('button', { name: tab, exact: true }).click()
    await visible(sel)
  }
}

async function main() {
  await build({ logLevel: 'error' })
  const server = await preview({ preview: { port: 8766, strictPort: true }, logLevel: 'error' })
  const base = server.resolvedUrls.local[0]
  const browser = await chromium.launch()
  let failed = 0
  try {
    for (const test of cases) {
      const page = await browser.newPage()
      const errors = []
      page.on('pageerror', err => errors.push(String(err)))
      await page.addInitScript(pid => localStorage.setItem('mc_session', JSON.stringify({ pid })), PID)
      await arm(page, test.store)
      try {
        const loaded = page.waitForResponse(res => res.url().includes('values=true'), { timeout: 15000 })
        await page.goto(`${base}#/round/r1`)
        await loaded
        await page.waitForTimeout(300)
        await checkRound(page)
        if (errors.length) throw new Error(errors[0])
        console.log(`ok   ${test.name} keeps the round page`)
      } catch (err) {
        failed++
        console.error(`FAIL ${test.name}: ${String(err.message).split('\n')[0]}`)
      } finally {
        await page.close()
      }
    }
  } finally {
    await browser.close()
    await server.close()
  }
  if (failed) {
    console.error(`${failed} test(s) failed`)
    process.exit(1)
  }
  console.log('all tests passed')
}

main().catch(err => { console.error(err); process.exit(1) })
