// Security property: a score list, drink list, or competition distance stored in
// the shared event bucket must not blank the scorecard. Finite scores from
// that same payload stay visible, and a player can still enter a score.
// These assertions fail while an object cell is rendered as page content.
//
// Run: node scripts/object-cell-dos.test.mjs

import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { chromium } from 'playwright'
import { API_BASE, DEFAULT_META } from '../src/lib/defaults.js'

const PORT = 4179
const ORIGIN = `http://127.0.0.1:${PORT}`
const ROUND = 'r1'
const HOLES = 18

const emptyScores = () => Array(HOLES).fill(null)
const emptyDrinks = () => Array(HOLES).fill(0)

function pair(key, value) {
  // kvdb returns text/plain values as strings. fetchAll JSON.parses them.
  return [key, JSON.stringify(value)]
}

function bucket(entries) {
  const pairs = [pair('meta', DEFAULT_META)]
  for (const [key, value] of Object.entries(entries)) pairs.push(pair(key, value))
  return pairs
}

function run(cmd, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { stdio: 'inherit' })
    child.on('error', reject)
    child.on('exit', code => {
      if (code === 0) resolve()
      else reject(new Error(`${cmd} ${args.join(' ')} exited ${code}`))
    })
  })
}

async function startPreview() {
  const child = spawn('npx', ['vite', 'preview', '--host', '127.0.0.1', '--port', String(PORT), '--strictPort'], {
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let log = ''
  let settled = false
  const ready = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`preview did not start\n${log}`)), 20000)
    const finish = (err) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (err) reject(err)
      else resolve()
    }
    const onData = buf => {
      log += buf.toString()
      if (log.includes('Local:') || log.includes(`${PORT}`)) finish()
    }
    child.stdout.on('data', onData)
    child.stderr.on('data', onData)
    child.on('exit', code => finish(new Error(`preview exited ${code}\n${log}`)))
  })
  await ready
  return child
}

function installBucket(context, getPairs) {
  return context.route('https://kvdb.io/**', route => {
    const req = route.request()
    const url = new URL(req.url())
    if (!url.href.startsWith(API_BASE)) {
      return route.abort()
    }
    if (req.method() === 'PUT') {
      return route.fulfill({ status: 200, contentType: 'text/plain', body: 'ok' })
    }
    if (url.searchParams.get('values') === 'true') {
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify(getPairs()),
      })
    }
    return route.fulfill({ status: 404, contentType: 'text/plain', body: '' })
  })
}

async function poll(page) {
  await page.evaluate(() => window.dispatchEvent(new Event('focus')))
}

async function rootStillMounted(page) {
  return page.locator('#root .app').isVisible()
}

async function waitVisible(locator, page, errors) {
  try {
    await locator.waitFor({ timeout: 8000 })
  } catch (err) {
    const text = await page.locator('#root').innerText().catch(() => '')
    const mounted = await page.locator('#root .app').count().catch(() => 0)
    throw new Error(
      `${err.message}\napp mounted: ${mounted}\nroot text: ${JSON.stringify(text.slice(0, 500))}\npageerrors:\n${errors.join('\n') || '(none)'}`,
    )
  }
}

async function parOfOpenHole(page) {
  const text = await page.locator('.holemeta').innerText()
  const match = text.match(/Par\s+(\d+)/)
  assert.ok(match, `hole header did not show a par (${text})`)
  return Number(match[1])
}

const failures = []

function test(name, fn) {
  return fn().then(
    () => console.log(`ok   ${name}`),
    err => {
      console.error(`FAIL ${name}\n${err && err.stack || err}`)
      failures.push(name)
    },
  )
}

await run('npx', ['vite', 'build'])
const preview = await startPreview()
const browser = await chromium.launch()

try {
  await test('object score cell from the next poll does not blank the card', async () => {
    let pairs = bucket({
      [`scores:${ROUND}:p11`]: Object.assign(emptyScores(), { 0: 5 }),
    })
    const context = await browser.newContext()
    await installBucket(context, () => pairs)
    const page = await context.newPage()
    const errors = []
    page.on('pageerror', err => errors.push(String(err)))
    await page.addInitScript(() => {
      localStorage.setItem('mc_session', JSON.stringify({ pid: 'p1' }))
    })
    try {
      await page.goto(`${ORIGIN}/#/round/${ROUND}/score`, { waitUntil: 'domcontentloaded' })
      await waitVisible(page.locator('.stepval', { hasText: '5' }), page, errors)

      const poisoned = emptyScores()
      poisoned[0] = { strokes: 'not-a-number' }
      const noodle = emptyScores()
      noodle[0] = 6
      pairs = bucket({
        [`scores:${ROUND}:p1`]: poisoned,
        [`scores:${ROUND}:p11`]: noodle,
      })
      await poll(page)

      await waitVisible(page.locator('.stepval', { hasText: '6' }), page, errors)
      assert.equal(await rootStillMounted(page), true)
      assert.equal(await page.locator('.scorerow').count() >= 4, true)

      await page.reload({ waitUntil: 'domcontentloaded' })
      await waitVisible(page.locator('.stepval', { hasText: '6' }), page, errors)
      assert.equal(await rootStillMounted(page), true)

      const par = await parOfOpenHole(page)
      const cleanRow = page.locator('.scorerow').nth(2)
      await cleanRow.locator('.stepbtn').nth(1).click()
      await page.waitForFunction(expected => {
        const rows = document.querySelectorAll('.scorerow')
        const val = rows[2]?.querySelector('.stepval')?.textContent
        return val != null && Number(val) === expected
      }, par, { timeout: 4000 })
      assert.equal(await page.locator('.stepval', { hasText: '6' }).count() > 0, true)
      assert.equal(errors.length, 0, errors.join('\n'))
    } finally {
      await context.close()
    }
  })

  await test('reloading the open scorecard with a cached object cell does not stay blank', async () => {
    const poisoned = emptyScores()
    poisoned[0] = { strokes: 'not-a-number' }
    const noodle = emptyScores()
    noodle[0] = 6
    const cached = {
      meta: DEFAULT_META,
      [`scores:${ROUND}:p1`]: poisoned,
      [`scores:${ROUND}:p11`]: noodle,
    }
    const pairs = bucket({
      [`scores:${ROUND}:p1`]: poisoned,
      [`scores:${ROUND}:p11`]: noodle,
    })
    const context = await browser.newContext()
    await installBucket(context, () => pairs)
    const page = await context.newPage()
    const errors = []
    page.on('pageerror', err => errors.push(String(err)))
    await page.addInitScript(snapshot => {
      localStorage.setItem('mc_session', JSON.stringify({ pid: 'p1' }))
      localStorage.setItem('mc_cache', JSON.stringify(snapshot))
    }, cached)
    try {
      await page.goto(`${ORIGIN}/#/round/${ROUND}/score`, { waitUntil: 'domcontentloaded' })
      await waitVisible(page.locator('.stepval', { hasText: '6' }), page, errors)
      assert.equal(await rootStillMounted(page), true)
      const par = await parOfOpenHole(page)
      const cleanRow = page.locator('.scorerow').nth(2)
      await cleanRow.locator('.stepbtn').nth(1).click()
      await page.waitForFunction(expected => {
        const rows = document.querySelectorAll('.scorerow')
        const val = rows[2]?.querySelector('.stepval')?.textContent
        return val != null && Number(val) === expected
      }, par, { timeout: 4000 })
      assert.equal(errors.length, 0, errors.join('\n'))
    } finally {
      await context.close()
    }
  })

  await test('object score cell on another hole does not blank the full card', async () => {
    const luke = emptyScores()
    luke[5] = { hole: 6, gross: { bad: true } }
    const noodle = emptyScores()
    noodle[0] = 6
    const pairs = bucket({
      [`scores:${ROUND}:p1`]: luke,
      [`scores:${ROUND}:p11`]: noodle,
    })
    const context = await browser.newContext()
    await installBucket(context, () => pairs)
    const page = await context.newPage()
    const errors = []
    page.on('pageerror', err => errors.push(String(err)))
    await page.addInitScript(() => {
      localStorage.setItem('mc_session', JSON.stringify({ pid: 'p1' }))
    })
    try {
      await page.goto(`${ORIGIN}/#/round/${ROUND}/score`, { waitUntil: 'domcontentloaded' })
      await waitVisible(page.locator('.stepval', { hasText: '6' }), page, errors)
      await page.getByRole('button', { name: 'Full card' }).click()
      await waitVisible(page.locator('.cardtable td', { hasText: '6' }), page, errors)
      assert.equal(await rootStillMounted(page), true)
      assert.equal(errors.length, 0, errors.join('\n'))
    } finally {
      await context.close()
    }
  })

  await test('object drink cell does not blank the scorecard', async () => {
    const drinks = emptyDrinks()
    drinks[0] = { count: 2 }
    const noodle = emptyScores()
    noodle[0] = 6
    const pairs = bucket({
      [`drinks:${ROUND}:p1`]: drinks,
      [`scores:${ROUND}:p11`]: noodle,
    })
    const context = await browser.newContext()
    await installBucket(context, () => pairs)
    const page = await context.newPage()
    const errors = []
    page.on('pageerror', err => errors.push(String(err)))
    await page.addInitScript(() => {
      localStorage.setItem('mc_session', JSON.stringify({ pid: 'p1' }))
    })
    try {
      await page.goto(`${ORIGIN}/#/round/${ROUND}/score`, { waitUntil: 'domcontentloaded' })
      await waitVisible(page.locator('.stepval', { hasText: '6' }), page, errors)
      assert.equal(await rootStillMounted(page), true)
      const cleanRow = page.locator('.scorerow').nth(1)
      await cleanRow.locator('.drinkbtn.add').click()
      await page.locator('.drinkcount', { hasText: '1 drink' }).waitFor({ timeout: 4000 })
      assert.equal(await page.locator('.stepval', { hasText: '6' }).count() > 0, true)
      assert.equal(errors.length, 0, errors.join('\n'))
    } finally {
      await context.close()
    }
  })

  await test('object competition distance does not blank the comps tab', async () => {
    const pairs = bucket({
      [`comps:${ROUND}`]: {
        ctp: {
          4: { pid: 'p1', dist: { yards: 3, inches: 2 } },
          7: { pid: 'p8', dist: '12 ft' },
        },
        ld: {},
      },
    })
    const context = await browser.newContext()
    await installBucket(context, () => pairs)
    const page = await context.newPage()
    const errors = []
    page.on('pageerror', err => errors.push(String(err)))
    await page.addInitScript(() => {
      localStorage.setItem('mc_session', JSON.stringify({ pid: 'p1' }))
    })
    try {
      await page.goto(`${ORIGIN}/#/round/${ROUND}/comps`, { waitUntil: 'domcontentloaded' })
      await waitVisible(page.locator('.compdist', { hasText: '12 ft' }), page, errors)
      assert.equal(await page.locator('.compcard').count() >= 2, true)
      assert.equal(await rootStillMounted(page), true)
      await page.locator('.compleader', { hasText: 'John' }).waitFor({ timeout: 4000 })
      assert.equal(errors.length, 0, errors.join('\n'))
    } finally {
      await context.close()
    }
  })
} finally {
  await browser.close()
  preview.kill('SIGTERM')
}

if (failures.length) {
  console.error(`\n${failures.length} test(s) failed: ${failures.join(', ')}`)
  process.exit(1)
}
console.log('\nall object-cell scorecard tests passed')
