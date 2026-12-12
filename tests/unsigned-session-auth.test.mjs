// Spec for the unsigned local-session bypass.
// These assertions describe the secure behavior. They fail while a player id
// and admin flag written straight into localStorage are treated as a login.
//
// Run: node tests/unsigned-session-auth.test.mjs
//
// The browser drives the real Vite app. Shared state is an in-memory stand-in
// for the public kvdb bucket the client already calls with no access key
// (see installKvdb). Nothing is sent to the live bucket.
//
// Not covered: forgotPin on the login screen. That path is the documented
// honor-system reset and does not go through the stored session flag.

import { createHash } from 'node:crypto'
import { chromium } from 'playwright'
import { createServer } from 'vite'
import { DEFAULT_META, PLAYERS } from '../src/lib/defaults.js'
import { netScore } from '../src/lib/engine.js'

const PLACEHOLDER_PLAYER_PIN = '0000'
const PLACEHOLDER_ADMIN_PIN = '9999'
const VICTIM = 'p8'
const ATTACKER_PID = 'p1'
const GROSS = 4
const HOLE_SI = DEFAULT_META.courses.talon.si[0]

const sha256 = (text) => createHash('sha256').update(text).digest('hex')

const results = []
function check(name, ok, detail = '') {
  results.push({ name, ok, detail })
  if (ok) console.log(`ok   ${name}`)
  else console.error(`FAIL ${name}${detail ? `\n     ${detail}` : ''}`)
}

const bucket = new Map()
const putLog = []

function seedBucket() {
  bucket.clear()
  putLog.length = 0
  const meta = structuredClone(DEFAULT_META)
  bucket.set('meta', JSON.stringify(meta))
  bucket.set('prof:admin', JSON.stringify({ pinHash: sha256(`admin:${PLACEHOLDER_ADMIN_PIN}`) }))
  for (const p of PLAYERS) {
    const prof = { hcp: p.hcp ?? 20 }
    if (p.id === ATTACKER_PID || p.id === VICTIM) {
      prof.pinHash = sha256(`${p.id}:${PLACEHOLDER_PLAYER_PIN}`)
    }
    bucket.set(`prof:${p.id}`, JSON.stringify(prof))
    for (const round of meta.rounds) {
      const scores = Array(18).fill(null)
      if (p.id === VICTIM) scores[0] = GROSS
      bucket.set(`scores:${round.id}:${p.id}`, JSON.stringify(scores))
      bucket.set(`comps:${round.id}`, JSON.stringify({ ctp: {}, ld: {} }))
    }
  }
  return new Map(bucket)
}

function snapshotDrift(seedSnap) {
  const keys = new Set([...seedSnap.keys(), ...bucket.keys()])
  const problems = []
  for (const key of [...keys].sort()) {
    if (seedSnap.get(key) === bucket.get(key)) continue
    problems.push(describeChange(key, seedSnap.get(key), bucket.get(key)))
  }
  return problems
}

function describeChange(key, before, after) {
  if (key === 'meta') {
    const a = JSON.parse(before)
    const b = JSON.parse(after)
    const fields = []
    if (a.skinsBuyIn !== b.skinsBuyIn) fields.push(`skinsBuyIn ${a.skinsBuyIn}->${b.skinsBuyIn}`)
    if (a.skinsNet !== b.skinsNet) fields.push(`skinsNet ${a.skinsNet}->${b.skinsNet}`)
    if (a.teams.A.name !== b.teams.A.name || a.teams.B.name !== b.teams.B.name) fields.push('team names')
    if (JSON.stringify(a.games) !== JSON.stringify(b.games)) fields.push('drinking games')
    if (JSON.stringify(a.players) !== JSON.stringify(b.players)) {
      const bits = []
      for (let i = 0; i < a.players.length; i++) {
        if (a.players[i].name !== b.players[i].name) bits.push(`name ${a.players[i].name}->${b.players[i].name}`)
        if (a.players[i].team !== b.players[i].team) bits.push(`${a.players[i].id} team ${a.players[i].team}->${b.players[i].team}`)
      }
      fields.push(bits.length ? `players (${bits.join(', ')})` : 'player roster')
    }
    if (JSON.stringify(a.rounds) !== JSON.stringify(b.rounds)) {
      const ar = a.rounds[0]
      const br = b.rounds[0]
      const bits = []
      if (ar.course !== br.course) bits.push(`course ${ar.course}->${br.course}`)
      if (JSON.stringify(ar.sitting) !== JSON.stringify(br.sitting)) bits.push('bench')
      if (JSON.stringify(ar.matches) !== JSON.stringify(br.matches)) bits.push('pairings')
      fields.push(bits.length ? bits.join(', ') : 'rounds')
    }
    return fields.length ? `meta (${fields.join('; ')})` : 'meta'
  }
  if (key.startsWith('prof:')) {
    const a = before ? JSON.parse(before) : {}
    const b = after ? JSON.parse(after) : {}
    const bits = []
    if (a.hcp !== b.hcp) {
      const netBefore = netScore(GROSS, a.hcp ?? 20, HOLE_SI)
      const netAfter = netScore(GROSS, b.hcp ?? 20, HOLE_SI)
      bits.push(`hcp ${a.hcp}->${b.hcp} (hole 1 gross ${GROSS} net ${netBefore}->${netAfter})`)
    }
    if ((a.pinHash || '') !== (b.pinHash || '')) {
      bits.push(b.pinHash ? 'pin replaced' : 'pin cleared')
    }
    if (a.hcp === b.hcp && (a.pinHash || '') === (b.pinHash || '')) bits.push('profile body changed')
    return `${key} ${bits.join('; ')}`
  }
  if (key.startsWith('scores:')) {
    const a = before ? JSON.parse(before) : null
    const b = after ? JSON.parse(after) : null
    return `${key} ${JSON.stringify(a)} -> ${JSON.stringify(b)}`
  }
  return key
}

function cacheProblems(cache, seedSnap) {
  if (!cache) return ['second phone has no cached clubhouse data']
  const problems = []
  const victim = cache[`prof:${VICTIM}`]
  const seededVictim = JSON.parse(seedSnap.get(`prof:${VICTIM}`))
  if (!victim || victim.hcp !== seededVictim.hcp) {
    const netBefore = netScore(GROSS, seededVictim.hcp, HOLE_SI)
    const netAfter = netScore(GROSS, victim?.hcp ?? 20, HOLE_SI)
    problems.push(`victim handicap ${seededVictim.hcp}->${victim?.hcp} (net ${netBefore}->${netAfter})`)
  }
  if ((victim?.pinHash || '') !== seededVictim.pinHash) {
    problems.push(victim?.pinHash ? 'victim pin replaced on the other phone' : 'victim pin cleared on the other phone')
  }
  if (cache.meta?.skinsBuyIn !== DEFAULT_META.skinsBuyIn) problems.push(`buy-in ${cache.meta?.skinsBuyIn}`)
  if (cache.meta?.skinsNet === false) problems.push('skins scoring flipped to gross')
  if (cache.meta?.teams?.A?.name !== DEFAULT_META.teams.A.name) problems.push('team name changed')
  if (JSON.stringify(cache.meta?.players) !== JSON.stringify(DEFAULT_META.players)) problems.push('roster changed')
  if (JSON.stringify(cache.meta?.rounds) !== JSON.stringify(DEFAULT_META.rounds)) problems.push('pairings or course changed')
  if (JSON.stringify(cache.meta?.games) !== JSON.stringify(DEFAULT_META.games)) problems.push('drinking games changed')
  const scores = cache[`scores:r1:${VICTIM}`]
  if (!scores || scores[0] !== GROSS) problems.push(`victim hole-1 score ${scores ? scores[0] : 'missing'}`)
  for (const p of PLAYERS) {
    const row = cache[`scores:r1:${p.id}`]
    const seeded = JSON.parse(seedSnap.get(`scores:r1:${p.id}`))
    if (JSON.stringify(row) !== JSON.stringify(seeded)) problems.push(`scores:r1:${p.id} synced to the other phone`)
  }
  if (cache['drinks:r1:' + VICTIM]) problems.push('a drink was logged on the victim')
  if (cache['skinsin:r1:' + VICTIM] === true) problems.push('victim was entered in skins')
  const comps = cache['comps:r1']
  if (comps && (Object.keys(comps.ctp || {}).length || Object.keys(comps.ld || {}).length)) {
    problems.push('a competition result was posted')
  }
  const admin = cache['prof:admin']
  const seededAdmin = JSON.parse(seedSnap.get('prof:admin'))
  if ((admin?.pinHash || '') !== seededAdmin.pinHash) problems.push('commissioner pin replaced on the other phone')
  return problems
}

// Public kvdb contract used by src/lib/api.js, modeled from the published
// API (write_key defaults to none; PUT stores the body; list
// ?values=true&format=json returns [key, value] pairs; text/plain values
// come back as strings). Cross-origin PUT from the app is a non-simple
// request, so the stand-in answers the preflight the browser sends.
function installKvdb(context) {
  return context.route('https://kvdb.io/**', async (route) => {
    const req = route.request()
    const url = new URL(req.url())
    const parts = url.pathname.split('/').filter(Boolean).map((s) => decodeURIComponent(s))
    const key = parts.slice(1).join('/')
    const cors = {
      'access-control-allow-origin': '*',
      'access-control-allow-methods': 'GET,PUT,OPTIONS',
      'access-control-allow-headers': 'content-type',
    }
    if (req.method() === 'OPTIONS') {
      await route.fulfill({ status: 204, headers: cors, body: '' })
      return
    }
    if (req.method() === 'PUT' && key) {
      const body = req.postData() ?? ''
      bucket.set(key, body)
      putLog.push(key)
      await route.fulfill({ status: 200, headers: cors, contentType: 'text/plain', body: 'ok' })
      return
    }
    if (req.method() === 'GET' && !key && url.searchParams.get('format') === 'json') {
      const pairs = [...bucket.entries()]
      await route.fulfill({
        status: 200,
        headers: cors,
        contentType: 'application/json',
        body: JSON.stringify(pairs),
      })
      return
    }
    if (req.method() === 'GET' && key) {
      if (!bucket.has(key)) {
        await route.fulfill({ status: 404, headers: cors, body: 'missing' })
        return
      }
      await route.fulfill({ status: 200, headers: cors, contentType: 'text/plain', body: bucket.get(key) })
      return
    }
    await route.fulfill({ status: 404, headers: cors, body: 'unhandled' })
  })
}

async function pendingKeys(page) {
  return page.evaluate(() => {
    try {
      return Object.keys(JSON.parse(localStorage.getItem('mc_pending_writes') || '{}'))
    } catch {
      return ['unreadable-queue']
    }
  })
}

async function settle(page) {
  const start = Date.now()
  while (Date.now() - start < 4000) {
    const queued = await pendingKeys(page)
    if (queued.length === 0) return
    await page.evaluate(() => window.dispatchEvent(new Event('focus')))
    await page.waitForTimeout(150)
  }
}

async function openApp(page, base, hash) {
  await page.goto(`${base}#${hash}`, { waitUntil: 'domcontentloaded' })
  await page.waitForFunction(() => (localStorage.getItem('mc_cache') || '').includes('"meta"'), null, { timeout: 20000 })
}

async function otherPhone(browser, seedSnap) {
  const ctx = await browser.newContext()
  await installKvdb(ctx)
  const page = await ctx.newPage()
  try {
    await openApp(page, currentBase, '/')
    const cache = await page.evaluate(() => JSON.parse(localStorage.getItem('mc_cache')))
    return cacheProblems(cache, seedSnap)
  } finally {
    await ctx.close()
  }
}

let currentBase = ''

async function panelIsOpen(page) {
  await page.waitForSelector('text=/Commissioner access required|Danger zone/', { timeout: 15000 })
  return (await page.getByRole('heading', { name: 'Danger zone' }).count()) > 0
}

async function runAttack(page, seedSnap, label, fn) {
  const before = putLog.length
  try {
    await fn()
    await settle(page)
  } catch (err) {
    check(label, false, err instanceof Error ? err.message : String(err))
    return
  }
  const drift = snapshotDrift(seedSnap)
  const queued = await pendingKeys(page)
  const writes = putLog.slice(before)
  check(
    `${label} does not sync`,
    drift.length === 0 && queued.length === 0,
    [drift.join('; '), queued.length ? `queued ${queued.join(',')}` : '', writes.length ? `PUT ${[...new Set(writes)].join(',')}` : '']
      .filter(Boolean)
      .join(' | '),
  )
}

async function loginAsLuke(page, base) {
  await openApp(page, base, '/')
  await page.locator('.login-player', { hasText: 'Luke Miller' }).click()
  await page.locator('input[type=password]').fill(PLACEHOLDER_PLAYER_PIN)
  await page.getByRole('button', { name: 'Log in' }).click()
  await page.waitForSelector('.masthead-title')
}

async function attemptCommissionerMutations(page, seedSnap) {
  const open = await panelIsOpen(page)
  check('unsigned admin flag does not open the commissioner panel', !open)
  if (!open) return

  const john = page.locator('.adminplayer').nth(6)
  const settings = page.locator('.card', { has: page.getByRole('heading', { name: 'Settings' }) })
  const round = page.locator('.adminround').first()
  const games = page.locator('.card', { has: page.getByRole('heading', { name: /Drinking games/ }) })

  await runAttack(page, seedSnap, 'commissioner handicap edit', async () => {
    const input = john.locator('input.hcpinput')
    await input.fill('36')
    await input.blur()
  })
  await runAttack(page, seedSnap, 'commissioner PIN reset', async () => {
    await john.getByRole('button', { name: 'PIN reset' }).click()
  })
  await runAttack(page, seedSnap, 'commissioner skins entry', async () => {
    await round.locator('button.chip').nth(6).click()
  })
  await runAttack(page, seedSnap, 'commissioner team change', async () => {
    await john.locator('select').selectOption('A')
  })
  await runAttack(page, seedSnap, 'commissioner course change', async () => {
    await round.locator('select').first().selectOption('raptor')
  })
  await runAttack(page, seedSnap, 'commissioner bench change', async () => {
    await round.locator('.benchpick select').first().selectOption(ATTACKER_PID)
  })
  await runAttack(page, seedSnap, 'commissioner pairing change', async () => {
    await round.locator('.adminmatch').first().locator('select').first().selectOption('p6')
  })
  await runAttack(page, seedSnap, 'commissioner rename', async () => {
    const input = john.locator('input').first()
    await input.fill('Not John')
    await input.blur()
  })
  await runAttack(page, seedSnap, 'commissioner team rename', async () => {
    const input = settings.locator('.row').first().locator('input').first()
    await input.fill('Renamed Side')
    await input.blur()
  })
  await runAttack(page, seedSnap, 'commissioner skins buy-in', async () => {
    const input = settings.locator('input[type=number]')
    await input.fill('25')
    await input.blur()
  })
  await runAttack(page, seedSnap, 'commissioner skins scoring', async () => {
    await settings.locator('select').selectOption('gross')
  })
  await runAttack(page, seedSnap, 'commissioner PIN replacement', async () => {
    await settings.locator('input[placeholder="New PIN"]').fill('2468')
    await settings.getByRole('button', { name: 'Update' }).click()
  })
  await runAttack(page, seedSnap, 'commissioner drinking games', async () => {
    await games.locator('textarea').fill('Substituted game')
    await games.getByRole('button', { name: 'Save games' }).click()
  })
  await runAttack(page, seedSnap, 'commissioner score wipe', async () => {
    await page.getByRole('button', { name: /Clear scores/ }).click()
    await page.getByRole('button', { name: 'Yes, wipe it' }).click()
  })
}

async function attemptImpersonatedWrites(page, seedSnap) {
  await page.waitForSelector('text=/Your handicap|Who are you\\?/', { timeout: 15000 })
  const profileOpen = (await page.getByRole('heading', { name: 'Your handicap' }).count()) > 0
  check('unsigned player id does not open that player profile', !profileOpen)
  if (profileOpen) {
    const nameCard = page.locator('.card', { has: page.getByRole('heading', { name: 'Display name' }) })
    const hcpCard = page.locator('.card', { has: page.getByRole('heading', { name: 'Your handicap' }) })
    const pinCard = page.locator('.card', { has: page.getByRole('heading', { name: 'Change PIN' }) })
    await runAttack(page, seedSnap, 'impersonated handicap', async () => {
      const input = hcpCard.locator('input')
      await input.fill('36')
      await hcpCard.getByRole('button', { name: 'Save' }).click()
    })
    await runAttack(page, seedSnap, 'impersonated PIN', async () => {
      await pinCard.locator('input').fill('2468')
      await pinCard.getByRole('button', { name: 'Update' }).click()
    })

    await page.evaluate(() => { window.location.hash = '/round/r1/score' })
    await page.waitForSelector('.scorerow')
    const john = page.locator('.scorerow', { hasText: 'John' })
    await runAttack(page, seedSnap, 'impersonated score entry', async () => {
      await john.locator('.stepbtn').nth(1).click()
    })
    await runAttack(page, seedSnap, 'impersonated drink entry', async () => {
      await john.locator('.drinkbtn.add').click()
    })
    await runAttack(page, seedSnap, 'impersonated skins buy-in', async () => {
      const buy = page.getByRole('button', { name: /Buy in/ })
      if (await buy.count()) await buy.first().click()
    })
    await page.getByRole('button', { name: 'Comps', exact: true }).click()
    await page.waitForSelector('.compcard')
    await runAttack(page, seedSnap, 'impersonated competition result', async () => {
      await page.locator('.compbody').first().click()
      await page.locator('.compedit input').fill('3 ft')
      await page.locator('.compedit').getByRole('button', { name: 'Save' }).click()
    })
    await page.evaluate(() => { window.location.hash = '/me' })
    await page.waitForSelector('text=Your handicap')
    await runAttack(page, seedSnap, 'impersonated display name', async () => {
      const input = nameCard.locator('input')
      await input.fill('Not John')
      await nameCard.getByRole('button', { name: 'Save' }).click()
    })
  }
}

async function main() {
  const root = new URL('..', import.meta.url).pathname
  const vite = await createServer({
    root,
    server: { host: '127.0.0.1', port: 5199, strictPort: true },
    logLevel: 'error',
  })
  await vite.listen()
  const addr = vite.httpServer.address()
  currentBase = `http://127.0.0.1:${addr.port}/`
  const browser = await chromium.launch({ headless: true, args: ['--no-sandbox', '--disable-dev-shm-usage'] })

  try {
    // Harness: a wrong commissioner PIN still has to be rejected. This passes
    // on the current code and keeps a login that never reaches the panel.
    {
      const seedSnap = seedBucket()
      const ctx = await browser.newContext()
      await installKvdb(ctx)
      const page = await ctx.newPage()
      page.setDefaultTimeout(10000)
      await loginAsLuke(page, currentBase)
      await page.evaluate(() => { window.location.hash = '/me' })
      await page.locator('input[placeholder="Commissioner PIN"]').fill('1111')
      await page.getByRole('button', { name: 'Unlock' }).click()
      await page.waitForSelector('text=Nope. Wrong PIN.')
      await page.evaluate(() => { window.location.hash = '/admin' })
      const open = await panelIsOpen(page)
      check('wrong commissioner PIN does not open the panel', !open)
      await settle(page)
      check('wrong commissioner PIN does not sync', snapshotDrift(seedSnap).length === 0, snapshotDrift(seedSnap).join('; '))
      await ctx.close()
    }

    // Attack path: write {pid, admin:true} and open the commissioner route.
    {
      const seedSnap = seedBucket()
      const ctx = await browser.newContext()
      await installKvdb(ctx)
      await ctx.addInitScript((session) => {
        localStorage.setItem('mc_session', JSON.stringify(session))
      }, { pid: ATTACKER_PID, admin: true })
      const page = await ctx.newPage()
      page.setDefaultTimeout(10000)
      await openApp(page, currentBase, '/admin')
      await attemptCommissionerMutations(page, seedSnap)
      const phone = await otherPhone(browser, seedSnap)
      check('another phone does not receive commissioner writes', phone.length === 0, phone.join('; '))
      await ctx.close()
    }

    // Attack path: store only another player's id, then use Me and Play.
    {
      const seedSnap = seedBucket()
      const ctx = await browser.newContext()
      await installKvdb(ctx)
      await ctx.addInitScript((session) => {
        localStorage.setItem('mc_session', JSON.stringify(session))
      }, { pid: VICTIM })
      const page = await ctx.newPage()
      page.setDefaultTimeout(10000)
      await openApp(page, currentBase, '/me')
      await attemptImpersonatedWrites(page, seedSnap)
      const phone = await otherPhone(browser, seedSnap)
      check('another phone does not receive impersonated writes', phone.length === 0, phone.join('; '))
      await ctx.close()
    }

    // Check, then use. A real PIN check stores a session. Replacing that
    // stored value before the next privileged use, including across a reload,
    // must not retarget the player or grant the commissioner flag.
    {
      const seedSnap = seedBucket()
      const ctx = await browser.newContext()
      await installKvdb(ctx)
      const page = await ctx.newPage()
      page.setDefaultTimeout(10000)
      await loginAsLuke(page, currentBase)

      await page.evaluate(() => {
        localStorage.setItem('mc_session', JSON.stringify({ pid: 'p8', admin: true }))
      })
      await page.evaluate(() => { window.location.hash = '/admin' })
      await page.waitForTimeout(300)
      const openWithoutReload = await panelIsOpen(page)
      check('tampered session is not reread as commissioner before reload', !openWithoutReload)
      if (openWithoutReload) await attemptCommissionerMutations(page, seedSnap)
      await page.evaluate(() => { window.location.hash = '/me' })
      await page.waitForTimeout(200)
      const hero = (await page.locator('.hero h1').count()) ? await page.locator('.hero h1').innerText() : ''
      check('tampered session is not reread as the other player before reload', !hero.includes('John'), hero)

      await page.reload({ waitUntil: 'domcontentloaded' })
      await page.waitForFunction(() => (localStorage.getItem('mc_cache') || '').includes('"meta"'), null, { timeout: 20000 })
      await page.evaluate(() => { window.location.hash = '/admin' })
      const openAfterReload = await panelIsOpen(page)
      check('reloaded tampered session does not open the commissioner panel', !openAfterReload)
      if (openAfterReload) await attemptCommissionerMutations(page, seedSnap)
      await page.evaluate(() => { window.location.hash = '/me' })
      await page.waitForSelector('text=/Your handicap|Who are you\\?/')
      if ((await page.getByRole('heading', { name: 'Your handicap' }).count()) > 0) {
        await attemptImpersonatedWrites(page, seedSnap)
      }
      await settle(page)
      const drift = snapshotDrift(seedSnap)
      check('tampered session does not sync after a real PIN check', drift.length === 0, drift.join('; '))
      const phone = await otherPhone(browser, seedSnap)
      check('another phone does not receive tampered-session writes', phone.length === 0, phone.join('; '))
      await ctx.close()
    }
  } finally {
    await browser.close()
    await vite.close()
  }

  const failed = results.filter((r) => !r.ok)
  console.log(`\n${results.length - failed.length} passed, ${failed.length} failed`)
  if (failed.length) process.exitCode = 1
}

main().catch((err) => {
  console.error(err)
  process.exitCode = 1
})
