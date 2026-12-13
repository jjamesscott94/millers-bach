// Security property: a shared event record that is empty, the wrong type, or
// missing players, teams, rounds, courses, games, or rules must not take the
// scoring site down. Visitors still get the login roster, the cup scoreboard,
// and score entry from the last good local record or the built-in event.
// A bad record that was cached on the phone must not keep the page blank
// after a valid record is restored, and publishing another bad record must
// not blank it again.
//
// The stand-in speaks the kvdb.io list/set subset this app uses
// (src/lib/api.js fetchAll and putNow). It is not the live bucket.
//
// Run: node tests/unvalidated-event-record.mjs

import { chromium } from 'playwright'
import { build, preview } from 'vite'
import { DEFAULT_META } from '../src/lib/defaults.js'

const BUCKET = 'ECN7GoJ8wGh3CkgXDF7Cxm'
const PLAYER = DEFAULT_META.players[0].name
const TEAM_A = DEFAULT_META.teams.A.name
const PID = DEFAULT_META.players[0].id

function cloneMeta() {
  return structuredClone(DEFAULT_META)
}

function setKey(store, key, value, contentType = 'text/plain') {
  if (value === undefined) {
    delete store[key]
    return
  }
  const body = typeof value === 'string' ? value : JSON.stringify(value)
  store[key] = { body, contentType }
}

// List shape from the public kvdb API: text/plain values come back as
// strings; application/json values come back already decoded. Numbers stored
// as plain text are returned as numbers. fetchAll then JSON.parse's each
// value and keeps the raw value when that parse fails.
function listPairs(store) {
  const pairs = []
  for (const [key, rec] of Object.entries(store)) {
    const type = rec.contentType || ''
    if (type.includes('application/json')) {
      try {
        pairs.push([key, JSON.parse(rec.body)])
        continue
      } catch {
        pairs.push([key, rec.body])
        continue
      }
    }
    if (/^-?\d+(?:\.\d+)?$/.test(rec.body)) {
      pairs.push([key, Number(rec.body)])
      continue
    }
    pairs.push([key, rec.body])
  }
  return pairs
}

async function arm(page, store) {
  await page.route(`https://kvdb.io/${BUCKET}/**`, async (route) => {
    const req = route.request()
    const url = new URL(req.url())
    let path = decodeURIComponent(url.pathname)
    const prefix = `/${BUCKET}`
    path = path.startsWith(prefix) ? path.slice(prefix.length) : path
    if (path.startsWith('/')) path = path.slice(1)

    if (req.method() === 'OPTIONS') {
      await route.fulfill({
        status: 204,
        headers: cors(),
      })
      return
    }

    if (req.method() === 'GET' && path === '') {
      await route.fulfill({
        status: 200,
        headers: { ...cors(), 'content-type': 'application/json' },
        body: JSON.stringify(listPairs(store)),
      })
      return
    }

    if (req.method() === 'PUT' && path) {
      setKey(store, path, req.postData() ?? '', req.headers()['content-type'] || 'text/plain')
      await route.fulfill({ status: 200, headers: cors(), body: 'ok' })
      return
    }

    if (req.method() === 'GET' && path && store[path]) {
      await route.fulfill({
        status: 200,
        headers: { ...cors(), 'content-type': 'text/plain' },
        body: store[path].body,
      })
      return
    }

    await route.fulfill({ status: 404, headers: cors(), body: '' })
  })
}

function cors() {
  return {
    'access-control-allow-origin': '*',
    'access-control-allow-methods': 'GET, PUT, OPTIONS',
    'access-control-allow-headers': '*',
  }
}

async function openPage(browser, { session, hash = '#/' } = {}) {
  const page = await browser.newPage()
  const errors = []
  page.on('pageerror', (err) => errors.push(String(err)))
  if (session) {
    await page.addInitScript((value) => {
      localStorage.setItem('mc_session', JSON.stringify(value))
    }, session)
  }
  return { page, errors }
}

async function load(page, base, hash, responseMs = 15000) {
  const pending = page
    .waitForResponse(
      (res) => res.url().includes('values=true') && res.request().method() === 'GET',
      { timeout: responseMs },
    )
    .catch(() => null)
  await page.goto(`${base}${hash}`, { waitUntil: 'domcontentloaded' })
  await pending
  await page.waitForTimeout(400)
}

function snippet(text) {
  return JSON.stringify((text || '').replace(/\s+/g, ' ').slice(0, 180))
}

async function assertLogin(page) {
  const text = await page.locator('#root').innerText().catch(() => '')
  const roster = page.locator('.login-player', { hasText: PLAYER })
  if ((await roster.count()) < 1) {
    throw new Error(`login roster missing for ${PLAYER}; root=${snippet(text)}`)
  }
}

async function assertScoreboard(page) {
  const text = await page.locator('#root').innerText().catch(() => '')
  const board = page.locator('.scoreboard')
  const rounds = page.locator('.roundcard')
  if (!(await board.isVisible().catch(() => false)) || (await rounds.count()) < 1) {
    throw new Error(`scoreboard or round list missing; root=${snippet(text)}`)
  }
  if ((await page.locator('.scoreboard').getByText(TEAM_A).count()) < 1) {
    throw new Error(`scoreboard is not the built-in or last good event; root=${snippet(text)}`)
  }
}

async function assertScoreEntry(page) {
  const text = await page.locator('#root').innerText().catch(() => '')
  const row = page.locator('.scorerow').first()
  if (!(await row.isVisible().catch(() => false))) {
    throw new Error(`score entry missing; root=${snippet(text)}`)
  }
  const value = row.locator('.stepval')
  const before = (await value.innerText()).trim()
  await row.locator('.stepbtn').nth(1).click()
  await page.waitForTimeout(200)
  const after = (await value.innerText()).trim()
  const afterText = await page.locator('#root').innerText().catch(() => '')
  if (!after || after === before || !afterText.trim()) {
    throw new Error(`score entry did not stick (${before} -> ${after}); root=${snippet(afterText)}`)
  }
}

async function assertTeams(page) {
  const text = await page.locator('#root').innerText().catch(() => '')
  if ((await page.getByText(TEAM_A).count()) < 1 || (await page.getByText(PLAYER).count()) < 1) {
    throw new Error(`teams page missing the built-in roster; root=${snippet(text)}`)
  }
}

async function assertProfile(page) {
  const text = await page.locator('#root').innerText().catch(() => '')
  if ((await page.getByRole('heading', { name: new RegExp(PLAYER) }).count()) < 1) {
    throw new Error(`profile missing; root=${snippet(text)}`)
  }
}

async function assertAdmin(page) {
  const text = await page.locator('#root').innerText().catch(() => '')
  if ((await page.locator('.adminplayer').count()) < 1) {
    throw new Error(`commissioner player list missing; root=${snippet(text)}`)
  }
}

async function assertGames(page) {
  await page.getByRole('button', { name: 'Games', exact: true }).click()
  await page.waitForTimeout(200)
  const text = await page.locator('#root').innerText().catch(() => '')
  if (!(await page.locator('.gamelist').isVisible().catch(() => false))) {
    throw new Error(`games list missing; root=${snippet(text)}`)
  }
}

async function assertComps(page) {
  await page.getByRole('button', { name: 'Comps' }).click()
  await page.waitForTimeout(200)
  const text = await page.locator('#root').innerText().catch(() => '')
  if ((await page.locator('.compcard').count()) < 1) {
    throw new Error(`comps missing; root=${snippet(text)}`)
  }
}

async function assertRoundSurfaces(page) {
  await assertScoreEntry(page)
  await page.getByRole('button', { name: 'Matches' }).click()
  if (!(await page.locator('.matchpts').isVisible().catch(() => false))) {
    throw new Error('matches tab did not render')
  }
  await page.getByRole('button', { name: 'Skins' }).click()
  if (!(await page.locator('.pool-pot').isVisible().catch(() => false))) {
    throw new Error('skins tab did not render')
  }
  await page.getByRole('button', { name: 'Games', exact: true }).click()
  if (!(await page.locator('.gamelist').isVisible().catch(() => false))) {
    throw new Error('games tab did not render')
  }
  await page.getByRole('button', { name: 'Comps' }).click()
  if (!(await page.locator('.compcard').first().isVisible().catch(() => false))) {
    throw new Error('comps tab did not render')
  }
}

const session = { pid: PID }
const adminSession = { pid: PID, admin: true }

function vary(mutator) {
  const meta = cloneMeta()
  mutator(meta)
  return meta
}

const cases = [
  {
    name: 'absent meta keeps the built-in login',
    meta: undefined,
    assert: assertLogin,
  },
  {
    name: 'empty object meta keeps the login roster',
    meta: {},
    assert: assertLogin,
  },
  {
    name: 'empty object stored as JSON keeps the login roster',
    meta: {},
    contentType: 'application/json',
    assert: assertLogin,
  },
  {
    name: 'empty string meta keeps the login roster',
    meta: '',
    assert: assertLogin,
  },
  {
    name: 'meta that omits players, teams, rounds, and courses keeps the login roster',
    meta: { eventName: 'Replaced', subtitle: 'x', dates: 'x' },
    assert: assertLogin,
  },
  {
    name: 'meta without players keeps the login roster',
    meta: vary((m) => { delete m.players }),
    assert: assertLogin,
  },
  {
    name: 'null players keep the login roster',
    meta: vary((m) => { m.players = null }),
    assert: assertLogin,
  },
  {
    name: 'non-array players keep the login roster',
    meta: vary((m) => { m.players = 'everyone' }),
    assert: assertLogin,
  },
  {
    name: 'empty player list keeps the login roster',
    meta: vary((m) => { m.players = [] }),
    assert: assertLogin,
  },
  {
    name: 'a player with no team keeps the login roster',
    meta: vary((m) => { delete m.players[0].team }),
    assert: assertLogin,
  },
  {
    name: 'meta without teams keeps the login roster',
    meta: vary((m) => { delete m.teams }),
    assert: assertLogin,
  },
  {
    name: 'teams of the wrong type keep the login roster',
    meta: vary((m) => { m.teams = [] }),
    assert: assertLogin,
  },
  {
    name: 'null teams keep the login roster',
    meta: vary((m) => { m.teams = null }),
    assert: assertLogin,
  },
  {
    name: 'meta without teams keeps the scoreboard',
    meta: vary((m) => { delete m.teams }),
    session,
    assert: assertScoreboard,
  },
  {
    name: 'meta without rounds keeps the scoreboard',
    meta: vary((m) => { delete m.rounds }),
    session,
    assert: assertScoreboard,
  },
  {
    name: 'empty rounds keep the scoreboard',
    meta: vary((m) => { m.rounds = [] }),
    session,
    assert: assertScoreboard,
  },
  {
    name: 'rounds of the wrong type keep the scoreboard',
    meta: vary((m) => { m.rounds = {} }),
    session,
    assert: assertScoreboard,
  },
  {
    name: 'a round without matches keeps the scoreboard',
    meta: vary((m) => { delete m.rounds[0].matches }),
    session,
    assert: assertScoreboard,
  },
  {
    name: 'meta without courses keeps the scoreboard',
    meta: vary((m) => { delete m.courses }),
    session,
    assert: assertScoreboard,
  },
  {
    name: 'courses of the wrong type keep the scoreboard',
    meta: vary((m) => { m.courses = [] }),
    session,
    assert: assertScoreboard,
  },
  {
    name: 'a course missing its card keeps score entry',
    meta: vary((m) => { m.courses[m.rounds[0].course] = { name: 'Nowhere' } }),
    session,
    hash: '#/round/r1',
    assert: assertScoreEntry,
  },
  {
    name: 'meta without rules keeps the scoreboard',
    meta: vary((m) => { delete m.rules }),
    session,
    assert: assertScoreboard,
  },
  {
    name: 'rules of the wrong type keep the scoreboard',
    meta: vary((m) => { m.rules = 'be nice' }),
    session,
    assert: assertScoreboard,
  },
  {
    name: 'empty meta keeps score entry and the round tabs',
    meta: {},
    session,
    hash: '#/round/r1',
    assert: assertRoundSurfaces,
  },
  {
    name: 'meta without games keeps score entry',
    meta: vary((m) => { delete m.games }),
    session,
    hash: '#/round/r1',
    assert: assertScoreEntry,
  },
  {
    name: 'games of the wrong type keep the games list',
    meta: vary((m) => { m.games = {} }),
    session,
    hash: '#/round/r1',
    assert: assertGames,
  },
  {
    name: 'a round without closest-to-pin holes keeps comps',
    meta: vary((m) => { delete m.rounds[0].ctpHoles }),
    session,
    hash: '#/round/r1',
    assert: assertComps,
  },
  {
    name: 'meta without courses keeps score entry',
    meta: vary((m) => { delete m.courses }),
    session,
    hash: '#/round/r1',
    assert: assertScoreEntry,
  },
  {
    name: 'empty rounds keep score entry',
    meta: vary((m) => { m.rounds = [] }),
    session,
    hash: '#/round/r1',
    assert: assertScoreEntry,
  },
  {
    name: 'meta without teams keeps the teams page',
    meta: vary((m) => { delete m.teams }),
    session,
    hash: '#/teams',
    assert: assertTeams,
  },
  {
    name: 'meta without teams keeps the profile',
    meta: vary((m) => { delete m.teams }),
    session,
    hash: '#/me',
    assert: assertProfile,
  },
  {
    name: 'meta without teams keeps the commissioner list',
    meta: vary((m) => { delete m.teams }),
    session: adminSession,
    hash: '#/admin',
    assert: assertAdmin,
  },
]

async function main() {
  await build({ logLevel: 'error' })
  const server = await preview({
    preview: { port: 8765, strictPort: true },
    logLevel: 'error',
  })
  const base = server.resolvedUrls.local[0]
  const browser = await chromium.launch()
  let failed = 0

  try {
    for (const test of cases) {
      const store = {}
      setKey(store, 'meta', test.meta, test.contentType || 'text/plain')
      const { page, errors } = await openPage(browser, { session: test.session })
      await arm(page, store)
      try {
        await load(page, base, test.hash || '#/')
        await test.assert(page)
        console.log(`ok   ${test.name}`)
      } catch (err) {
        failed++
        const detail = errors[0] ? ` (${errors[0].split('\n')[0]})` : ''
        console.error(`FAIL ${test.name}: ${err.message}${detail}`)
      } finally {
        await page.close()
      }
    }

    failed += await checkStickyCache(browser, base)
    failed += await checkRepeatUpload(browser, base)
  } finally {
    await browser.close()
    await server.close()
  }

  if (failed > 0) {
    console.error(`${failed} test(s) failed`)
    process.exit(1)
  }
  console.log('all tests passed')
}

async function checkStickyCache(browser, base) {
  let failed = 0
  const store = {}
  setKey(store, 'meta', {})
  const { page, errors } = await openPage(browser)
  await arm(page, store)
  try {
    await load(page, base, '#/')
    const cached = await page.evaluate(() => localStorage.getItem('mc_cache'))
    if (!cached || !JSON.parse(cached).meta) {
      throw new Error('shared record was not stored on the phone')
    }
    setKey(store, 'meta', DEFAULT_META)
    await page.reload({ waitUntil: 'domcontentloaded' })
    await page
      .waitForResponse((res) => res.url().includes('values=true'), { timeout: 4000 })
      .catch(() => null)
    await page.waitForTimeout(500)
    await assertLogin(page)
    console.log('ok   cached bad record does not outlive a restored record')
  } catch (err) {
    failed++
    const detail = errors[0] ? ` (${errors[0].split('\n')[0]})` : ''
    console.error(`FAIL cached bad record does not outlive a restored record: ${err.message}${detail}`)
  } finally {
    await page.close()
  }

  const again = {}
  setKey(again, 'meta', {})
  const signedIn = await openPage(browser)
  await arm(signedIn.page, again)
  try {
    await load(signedIn.page, base, '#/')
    setKey(again, 'meta', DEFAULT_META)
    await signedIn.page.evaluate((value) => {
      localStorage.setItem('mc_session', JSON.stringify(value))
    }, session)
    await signedIn.page.reload({ waitUntil: 'domcontentloaded' })
    await signedIn.page
      .waitForResponse((res) => res.url().includes('values=true'), { timeout: 4000 })
      .catch(() => null)
    await signedIn.page.waitForTimeout(500)
    await assertScoreboard(signedIn.page)
    console.log('ok   cached bad record does not blank a returning player after restore')
  } catch (err) {
    failed++
    const detail = signedIn.errors[0] ? ` (${signedIn.errors[0].split('\n')[0]})` : ''
    console.error(`FAIL cached bad record does not blank a returning player after restore: ${err.message}${detail}`)
  } finally {
    await signedIn.page.close()
  }
  return failed
}

async function checkRepeatUpload(browser, base) {
  let failed = 0
  const store = {}
  setKey(store, 'meta', DEFAULT_META)
  const { page, errors } = await openPage(browser)
  await arm(page, store)
  try {
    await load(page, base, '#/')
    await assertLogin(page)
    const status = await page.evaluate(async (url) => {
      const res = await fetch(url, {
        method: 'PUT',
        headers: { 'Content-Type': 'text/plain' },
        body: '{}',
      })
      return res.status
    }, `https://kvdb.io/${BUCKET}/meta`)
    if (status !== 200) throw new Error(`unauthenticated publish status ${status}`)
    await page.evaluate(() => window.dispatchEvent(new Event('focus')))
    await page.waitForResponse((res) => res.url().includes('values=true'), { timeout: 8000 })
    await page.waitForTimeout(400)
    await assertLogin(page)
    console.log('ok   a later empty publish does not blank the login')
  } catch (err) {
    failed++
    const detail = errors[0] ? ` (${errors[0].split('\n')[0]})` : ''
    console.error(`FAIL a later empty publish does not blank the login: ${err.message}${detail}`)
  } finally {
    await page.close()
  }

  const live = {}
  setKey(live, 'meta', DEFAULT_META)
  const signedIn = await openPage(browser, { session })
  await arm(signedIn.page, live)
  try {
    await load(signedIn.page, base, '#/round/r1')
    await assertScoreEntry(signedIn.page)
    await signedIn.page.evaluate(async (url) => {
      await fetch(url, {
        method: 'PUT',
        headers: { 'Content-Type': 'text/plain' },
        body: JSON.stringify({ eventName: 'Replaced' }),
      })
    }, `https://kvdb.io/${BUCKET}/meta`)
    await signedIn.page.evaluate(() => window.dispatchEvent(new Event('focus')))
    await signedIn.page.waitForResponse((res) => res.url().includes('values=true'), { timeout: 8000 })
    await signedIn.page.waitForTimeout(400)
    await assertScoreEntry(signedIn.page)
    console.log('ok   a later incomplete publish does not blank score entry')
  } catch (err) {
    failed++
    const detail = signedIn.errors[0] ? ` (${signedIn.errors[0].split('\n')[0]})` : ''
    console.error(`FAIL a later incomplete publish does not blank score entry: ${err.message}${detail}`)
  } finally {
    await signedIn.page.close()
  }
  return failed
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
