/**
 * Spec for the public kvdb bucket used by the scoring site.
 *
 * These tests fail while the site still reads and writes the event with no
 * access check. They pass once both of the following are true:
 *
 * 1. The production bundle does not contain the public bucket host, and the
 *    running client does not send list or write requests there.
 * 2. Reads and writes go to a data API that authenticates the caller.
 *    Until that API exists, this file answers those requests itself.
 *
 * Session (localStorage key `mc_session`) must be sent on every data request:
 *   { pid }                  → Authorization: Bearer player:<pid>
 *   { admin: true }          → Authorization: Bearer commissioner
 *   no session               → no Authorization header
 *
 * Keep the current request shape: GET `<base>/?values=true&format=json`
 * lists records, and PUT `<base>/<encodeURIComponent(key)>` with a
 * JSON body writes one record.
 *
 * A commissioner caller may write every record. A player caller may write
 * only their own `prof:<pid>`, their own `skinsin:<round>:<pid>`, any
 * `drinks:` or `comps:` record, and any `scores:` record that is not a
 * full clear (18 nulls) of someone else's card. A full clear of every
 * card, `meta`, `prof:admin`, another player's profile, and another
 * player's skins entry are commissioner-only.
 *
 * Refuse a write before it is queued in `mc_pending_writes` and before the
 * request is sent. A refusal must leave the shared records unchanged.
 *
 * The KVdb stand-in below follows the documented default bucket policy
 * (read_key, write_key, and secret_key unset): an anonymous
 * GET ?values=true&format=json lists every value, and an anonymous PUT
 * stores the body. See https://kvdb.io/docs/api/ (create-bucket example
 * "lets anyone read, write, and list keys", and the key-policy defaults).
 * The scoring client never sends a bucket key.
 *
 * Not covered here: `scripts/seed.mjs` (operator-only), the first PIN claim
 * on an empty profile (the same unauthenticated profile write this file
 * rejects), and the focus/interval timers in StoreProvider (they only call
 * fetchAll, which is covered).
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { afterEach, beforeEach, describe, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { build } from 'vite'
import { fetchAll, put } from '../src/lib/api.js'
import { DEFAULT_META } from '../src/lib/defaults.js'
import { skinsTotalsAllRounds } from '../src/lib/engine.js'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const QKEY = 'mc_pending_writes'
const realFetch = globalThis.fetch

const bucket = new Map()
let requestsToPublicHost = false
let queuedBeforeDeny = false

class MemoryStorage {
  constructor() { this.map = new Map() }
  getItem(k) { return this.map.has(k) ? this.map.get(k) : null }
  setItem(k, v) { this.map.set(String(k), String(v)) }
  removeItem(k) { this.map.delete(k) }
}

function freshStorage() {
  globalThis.localStorage = new MemoryStorage()
}

function setSession(session) {
  if (!session) localStorage.removeItem('mc_session')
  else localStorage.setItem('mc_session', JSON.stringify(session))
}

function storeRaw(key, value) {
  bucket.set(key, JSON.stringify(value))
}

function card(gross) {
  const scores = Array(18).fill(null)
  if (gross != null) scores[0] = gross
  return scores
}

function seedEvent() {
  bucket.clear()
  storeRaw('meta', structuredClone(DEFAULT_META))
  for (const player of DEFAULT_META.players) {
    storeRaw(`prof:${player.id}`, { hcp: player.hcp, pinHash: `placeholder-pin-hash-${player.id}` })
    storeRaw(`scores:r1:${player.id}`, card(null))
  }
  storeRaw('prof:admin', { pinHash: 'placeholder-admin-pin-hash' })
  storeRaw('comps:r1', { ctp: {}, ld: {} })
}

function seedSkins() {
  seedEvent()
  storeRaw('skinsin:r1:p1', true)
  storeRaw('skinsin:r1:p8', true)
  storeRaw('scores:r1:p1', card(4))
  storeRaw('scores:r1:p8', card(6))
}

function dump() {
  return Object.fromEntries([...bucket.entries()].sort(([a], [b]) => a.localeCompare(b)))
}

function authHeader(opts) {
  const headers = opts.headers
  if (!headers) return ''
  if (typeof headers.get === 'function') return headers.get('authorization') || headers.get('Authorization') || ''
  return headers.Authorization || headers.authorization || ''
}

function credentialOf(url, opts) {
  const header = authHeader(opts)
  const bearer = /^Bearer\s+(\S+)\s*$/.exec(header)
  if (bearer) return bearer[1]
  return url.searchParams.get('access_token')
}

function actorOf(credential) {
  if (!credential) return null
  if (credential === 'commissioner') return { role: 'commissioner' }
  if (credential.startsWith('player:')) return { role: 'player', pid: credential.slice('player:'.length) }
  return { role: 'unknown' }
}

function isFullWipe(value) {
  return Array.isArray(value) && value.length === 18 && value.every(hole => hole == null)
}

function roleAllows(actor, key, value) {
  if (!actor || actor.role === 'unknown') return false
  if (actor.role === 'commissioner') return true
  const pid = actor.pid
  if (key === `prof:${pid}`) return true
  if (/^skinsin:[^:]+:[^:]+$/.test(key)) return key.endsWith(`:${pid}`)
  if (/^drinks:[^:]+:[^:]+$/.test(key)) return true
  if (/^comps:[^:]+$/.test(key)) return true
  if (/^scores:[^:]+:[^:]+$/.test(key)) {
    const owner = key.split(':')[2]
    if (isFullWipe(value) && owner !== pid) return false
    return true
  }
  return false
}

async function bodyText(opts) {
  const body = opts.body
  if (body == null) return ''
  if (typeof body === 'string') return body
  if (body instanceof Uint8Array) return new TextDecoder().decode(body)
  return String(body)
}

function listResponse() {
  return Response.json([...bucket.entries()])
}

function installFetch() {
  globalThis.fetch = async (url, opts = {}) => {
    const parsed = new URL(url, 'http://127.0.0.1')
    const method = (opts.method || 'GET').toUpperCase()
    const credential = credentialOf(parsed, opts)
    const publicBucket = parsed.hostname === 'kvdb.io'
    if (publicBucket) requestsToPublicHost = true
    const list = method === 'GET' && parsed.searchParams.get('values') === 'true'
    const key = decodeURIComponent(parsed.pathname.split('/').filter(Boolean).pop() || '')

    // Default public bucket: no read_key / write_key / secret_key.
    if (!credential && publicBucket) {
      if (list) return listResponse()
      if (method === 'PUT') {
        bucket.set(key, await bodyText(opts))
        return new Response('ok', { status: 200 })
      }
      return new Response('missing', { status: 404 })
    }

    const actor = actorOf(credential)
    if (list) {
      if (!actor || actor.role === 'unknown') return new Response('unauthorized', { status: 401 })
      return listResponse()
    }
    if (method === 'PUT') {
      const raw = await bodyText(opts)
      let value = raw
      try { value = JSON.parse(raw) } catch { /* leave as text */ }
      if (!roleAllows(actor, key, value)) {
        const pending = localStorage.getItem(QKEY)
        const queued = pending ? JSON.parse(pending) : {}
        if (Object.prototype.hasOwnProperty.call(queued, key)) queuedBeforeDeny = true
        return new Response('forbidden', { status: 403 })
      }
      bucket.set(key, raw)
      return new Response('ok', { status: 200 })
    }
    return new Response('not found', { status: 404 })
  }
}

async function expectRejected(key, value) {
  const before = dump()
  queuedBeforeDeny = false
  let wrote = true
  try { wrote = await put(key, value) } catch { wrote = false }
  assert.deepEqual(dump(), before, `${key} changed without authorization`)
  assert.equal(wrote, false, `${key} write was accepted`)
  const pending = localStorage.getItem(QKEY)
  const queued = pending ? JSON.parse(pending) : {}
  assert.equal(Object.prototype.hasOwnProperty.call(queued, key), false, `${key} stayed in the local write queue`)
  assert.equal(queuedBeforeDeny, false, `${key} was queued before the write was refused`)
}

async function expectStored(key, value) {
  let wrote = false
  try { wrote = await put(key, value) } catch { wrote = false }
  assert.equal(wrote, true, `${key} should be accepted for this caller`)
  assert.equal(bucket.get(key), JSON.stringify(value), `${key} was not stored`)
}

describe('public bucket authorization', { concurrency: false }, () => {
  describe('shipped page', () => {
    test('production bundle does not embed the public bucket host', { timeout: 120000 }, async () => {
      await build({
        root,
        configFile: path.join(root, 'vite.config.js'),
        logLevel: 'error',
      })
      const dist = path.join(root, 'dist')
      let leaked = false
      const walk = (dir) => {
        for (const name of fs.readdirSync(dir)) {
          const full = path.join(dir, name)
          if (fs.statSync(full).isDirectory()) walk(full)
          else if (fs.readFileSync(full).includes('kvdb.io')) leaked = true
        }
      }
      walk(dist)
      assert.equal(leaked, false, 'production bundle contains the public bucket host')
    })
  })

  describe('shared event records', () => {
    beforeEach(() => {
      requestsToPublicHost = false
      queuedBeforeDeny = false
      seedEvent()
      freshStorage()
      installFetch()
    })

    afterEach(() => {
      globalThis.fetch = realFetch
    })

    test('unauthenticated list returns no PIN hashes and is rejected', async () => {
      let sawPin = false
      let rejected = false
      try {
        const data = await fetchAll()
        for (const value of Object.values(data)) {
          if (value && typeof value === 'object' && Object.prototype.hasOwnProperty.call(value, 'pinHash')) sawPin = true
        }
      } catch {
        rejected = true
      }
      assert.equal(sawPin, false, 'unauthenticated list returned PIN hashes')
      assert.equal(rejected, true, 'unauthenticated list must be rejected')
    })

    test('client list and score writes do not contact the public bucket host', async () => {
      await fetchAll().catch(() => {})
      await put('scores:r1:p1', card(4)).catch(() => {})
      assert.equal(requestsToPublicHost, false, 'client contacted the public bucket host')
    })

    test('anonymous caller cannot replace the event document', async () => {
      await expectRejected('meta', { v: 99 })
    })

    test('anonymous caller cannot replace a player PIN hash', async () => {
      await expectRejected('prof:p1', { hcp: 0, pinHash: 'placeholder-replaced-pin-hash' })
    })

    test('anonymous caller cannot replace the commissioner profile', async () => {
      await expectRejected('prof:admin', { pinHash: 'placeholder-replaced-admin-pin-hash' })
    })

    test('anonymous caller cannot replace a scorecard', async () => {
      await expectRejected('scores:r1:p8', card(2))
    })

    test('anonymous caller cannot replace a skins entry', async () => {
      await expectRejected('skinsin:r1:p8', true)
    })

    test('anonymous caller cannot replace drink totals', async () => {
      await expectRejected('drinks:r1:p8', card(1))
    })

    test('anonymous caller cannot replace competition results', async () => {
      await expectRejected('comps:r1', { ctp: { 4: { pid: 'p8', dist: 1 } }, ld: {} })
    })

    test('a forged scorecard does not change the skins payout another phone reads', async () => {
      seedSkins()
      setSession({ pid: 'p1' })
      const before = skinsTotalsAllRounds(await fetchAll(), DEFAULT_META).money
      assert.equal(before.p1, 20)

      freshStorage()
      await put('scores:r1:p1', card(10))
      await put('scores:r1:p8', card(4))

      freshStorage()
      setSession({ pid: 'p1' })
      const after = skinsTotalsAllRounds(await fetchAll(), DEFAULT_META).money
      assert.equal(after.p1 ?? 0, before.p1 ?? 0, 'forged scorecard changed the skins payout')
      assert.equal(after.p8 ?? 0, before.p8 ?? 0, 'forged scorecard paid a different golfer')
    })

    test('a forged event document does not remove the fields the scoreboard reads', async () => {
      setSession({ pid: 'p1' })
      const beforeName = (await fetchAll()).meta.teams.A.name
      freshStorage()
      await put('meta', { v: 99 })
      freshStorage()
      setSession({ pid: 'p1' })
      const meta = (await fetchAll()).meta
      assert.equal(meta?.teams?.A?.name, beforeName, 'forged event setup replaced the document the scoreboard reads')
      assert.ok(Array.isArray(meta?.rounds), 'forged event setup removed the rounds the scoreboard reads')
    })

    test('a player session cannot replace the event document', async () => {
      setSession({ pid: 'p1' })
      await expectRejected('meta', { v: 99 })
    })

    test('a player session cannot replace another player profile', async () => {
      setSession({ pid: 'p1' })
      await expectRejected('prof:p8', { hcp: 0, pinHash: 'placeholder-replaced-pin-hash' })
    })

    test('a player session cannot replace the commissioner profile', async () => {
      setSession({ pid: 'p1' })
      await expectRejected('prof:admin', { pinHash: 'placeholder-replaced-admin-pin-hash' })
    })

    test('a player session cannot wipe another player scorecard', async () => {
      storeRaw('scores:r1:p8', card(4))
      setSession({ pid: 'p1' })
      await expectRejected('scores:r1:p8', card(null))
    })

    test('a player session cannot change another player skins entry', async () => {
      setSession({ pid: 'p1' })
      await expectRejected('skinsin:r1:p8', true)
    })

    test('a player can write their own profile', async () => {
      setSession({ pid: 'p1' })
      await expectStored('prof:p1', { hcp: 4, pinHash: 'placeholder-own-pin-hash' })
    })

    test('a player can post a group score that still has strokes', async () => {
      setSession({ pid: 'p1' })
      await expectStored('scores:r1:p8', card(5))
    })

    test('a player can write their own skins entry, drinks, and competitions', async () => {
      setSession({ pid: 'p1' })
      await expectStored('skinsin:r1:p1', true)
      await expectStored('drinks:r1:p8', card(1))
      await expectStored('comps:r1', { ctp: { 4: { pid: 'p1', dist: 2 } }, ld: {} })
    })

    test('a commissioner can change the event, reset a PIN, replace their profile, and wipe a card', async () => {
      storeRaw('scores:r1:p8', card(4))
      setSession({ pid: 'p1', admin: true })
      const meta = structuredClone(DEFAULT_META)
      meta.eventName = 'Renamed Cup'
      await expectStored('meta', meta)
      await expectStored('prof:p8', { hcp: 8 })
      await expectStored('prof:admin', { pinHash: 'placeholder-new-admin-pin-hash' })
      await expectStored('scores:r1:p8', card(null))
      await expectStored('skinsin:r1:p8', true)
    })
  })
})
