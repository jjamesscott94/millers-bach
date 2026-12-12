// Event data API and static host for the scoring site.
//
//   node server/index.mjs
//
// Environment:
//   PORT            listen port (default 8787)
//   SESSION_SECRET  HMAC key for session tokens. Required in production; without it
//                   a random key is used and every phone must sign in again after a restart.
//   DATA_FILE       JSON file holding the event (default server/data/event.json)
//   STATIC_DIR      built site to serve (default dist)
//
// Records are only readable with a valid session, PIN hashes never leave the
// server, and every write is checked against src/lib/policy.js.
import http from 'node:http'
import fs from 'node:fs'
import path from 'node:path'
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { canWrite, isValidValue } from '../src/lib/policy.js'

const here = path.dirname(fileURLToPath(import.meta.url))
const PORT = Number(process.env.PORT) || 8787
const DATA_FILE = path.resolve(process.env.DATA_FILE || path.join(here, 'data', 'event.json'))
const STATIC_DIR = path.resolve(process.env.STATIC_DIR || path.join(here, '..', 'dist'))
const SESSION_TTL_MS = 3 * 24 * 60 * 60 * 1000
const MAX_BODY = 256 * 1024

const SECRET = process.env.SESSION_SECRET || randomBytes(32).toString('hex')

export const sha256 = s => createHash('sha256').update(s).digest('hex')

// ---------- storage ----------
export function loadRecords(file = DATA_FILE) {
  try { return new Map(Object.entries(JSON.parse(fs.readFileSync(file, 'utf8')))) } catch { return new Map() }
}
export function saveRecords(records, file = DATA_FILE) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const tmp = `${file}.${process.pid}.tmp`
  fs.writeFileSync(tmp, JSON.stringify(Object.fromEntries(records)))
  fs.renameSync(tmp, file)
}

// ---------- sessions ----------
const b64 = buf => Buffer.from(buf).toString('base64url')
const sign = body => createHmac('sha256', SECRET).update(body).digest('base64url')
// Ties a token to the PIN hash it was issued against, so a PIN change or reset ends it.
const pinVersion = hash => (hash ? sha256(`v:${hash}`).slice(0, 16) : null)

function safeEqual(a, b) {
  const x = Buffer.from(String(a)), y = Buffer.from(String(b))
  return x.length === y.length && timingSafeEqual(x, y)
}

function issueToken(records, pid, admin) {
  const payload = {
    pid,
    admin: !!admin,
    pv: pinVersion(records.get(`prof:${pid}`)?.pinHash),
    av: admin ? pinVersion(records.get('prof:admin')?.pinHash) : null,
    exp: Date.now() + SESSION_TTL_MS,
  }
  const body = b64(JSON.stringify(payload))
  return `${body}.${sign(body)}`
}

function verifyToken(records, token) {
  if (typeof token !== 'string') return null
  const [body, sig, extra] = token.split('.')
  if (!body || !sig || extra !== undefined || !safeEqual(sig, sign(body))) return null
  let p
  try { p = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) } catch { return null }
  if (!p || typeof p.pid !== 'string' || !(p.exp > Date.now())) return null
  if (!playerIds(records).has(p.pid)) return null
  const pv = pinVersion(records.get(`prof:${p.pid}`)?.pinHash)
  if (!pv || pv !== p.pv) return null
  if (p.admin) {
    const av = pinVersion(records.get('prof:admin')?.pinHash)
    if (!av || av !== p.av) return null
  }
  return { role: p.admin ? 'commissioner' : 'player', pid: p.pid }
}

function playerIds(records) {
  const players = records.get('meta')?.players
  return new Set(Array.isArray(players) ? players.map(p => p && p.id).filter(Boolean) : [])
}

// The session token is the credential. The Authorization header names the
// role the client believes it holds and must agree with the token.
function actorFor(records, req) {
  const actor = verifyToken(records, req.headers['x-session-token'])
  if (!actor) return null
  const claimed = /^Bearer\s+(\S+)\s*$/.exec(req.headers.authorization || '')?.[1]
  const expected = actor.role === 'commissioner' ? 'commissioner' : `player:${actor.pid}`
  if (claimed && claimed !== expected) return null
  return actor
}

// ---------- PIN attempt throttling ----------
const attempts = new Map()
function lockedFor(key) {
  const a = attempts.get(key)
  return a && a.until > Date.now() ? a.until - Date.now() : 0
}
function recordFailure(key) {
  const a = attempts.get(key) || { fails: 0, until: 0 }
  a.fails += 1
  if (a.fails >= 5) a.until = Date.now() + Math.min(15 * 60 * 1000, 30 * 1000 * 2 ** (a.fails - 5))
  attempts.set(key, a)
}
const clearFailures = key => attempts.delete(key)
const validPin = pin => typeof pin === 'string' && /^\d{4,8}$/.test(pin)

// ---------- views ----------
function publicProfile(prof) {
  const { pinHash, ...rest } = prof && typeof prof === 'object' ? prof : {}
  return { ...rest, claimed: !!pinHash }
}

function listPairs(records) {
  const pairs = []
  for (const [k, v] of records) {
    pairs.push([k, JSON.stringify(k.startsWith('prof:') ? publicProfile(v) : v)])
  }
  return pairs
}

function publicView(records) {
  const out = { meta: records.get('meta') || null }
  for (const pid of playerIds(records)) {
    const { claimed, displayName } = publicProfile(records.get(`prof:${pid}`))
    out[`prof:${pid}`] = displayName ? { claimed, displayName } : { claimed }
  }
  return out
}

// ---------- handlers ----------
export function createApp({ records = loadRecords(), persist = r => saveRecords(r) } = {}) {
  const commit = () => persist(records)

  async function api(req, res, route) {
    const method = req.method
    if (method === 'GET' && route === 'public') return send(res, 200, publicView(records))

    if (method === 'GET' && route === '') {
      const actor = actorFor(records, req)
      if (!actor) return send(res, 401, { error: 'sign in first' })
      return send(res, 200, listPairs(records))
    }

    if (method === 'POST' && route === 'session') {
      const body = await readJson(req)
      if (!body) return send(res, 400, { error: 'bad request' })
      const { pid, pin } = body
      if (typeof pid !== 'string' || !playerIds(records).has(pid)) return send(res, 404, { error: 'Unknown player.' })
      if (!validPin(pin)) return send(res, 400, { error: 'PIN must be 4 to 8 digits.' })
      const lockKey = `prof:${pid}`
      if (lockedFor(lockKey)) return send(res, 429, { error: 'Too many tries. Wait a minute and try again.' })
      const prof = records.get(lockKey) || {}
      const hash = sha256(`${pid}:${pin}`)
      if (!prof.pinHash) {
        records.set(lockKey, { ...prof, hcp: prof.hcp ?? 20, pinHash: hash })
        commit()
        return send(res, 200, { token: issueToken(records, pid, false), claimed: true })
      }
      if (!safeEqual(prof.pinHash, hash)) {
        recordFailure(lockKey)
        return send(res, 403, { error: 'Wrong PIN. Ask the Commissioner for a reset if you forgot it.' })
      }
      clearFailures(lockKey)
      return send(res, 200, { token: issueToken(records, pid, false) })
    }

    if (method === 'POST' && route === 'session/commissioner') {
      const actor = actorFor(records, req)
      if (!actor) return send(res, 401, { error: 'sign in first' })
      const body = await readJson(req)
      if (!body || !validPin(body.pin)) return send(res, 400, { error: 'Nope. Wrong PIN.' })
      if (lockedFor('prof:admin')) return send(res, 429, { error: 'Too many tries. Wait a minute and try again.' })
      const stored = records.get('prof:admin')?.pinHash
      if (!stored || !safeEqual(stored, sha256(`admin:${body.pin}`))) {
        recordFailure('prof:admin')
        return send(res, 403, { error: 'Nope. Wrong PIN.' })
      }
      clearFailures('prof:admin')
      return send(res, 200, { token: issueToken(records, actor.pid, true) })
    }

    if (method === 'POST' && route === 'pin') {
      const actor = actorFor(records, req)
      if (!actor) return send(res, 401, { error: 'sign in first' })
      const body = await readJson(req)
      if (!body || !validPin(body.pin)) return send(res, 400, { error: 'PIN must be 4 to 8 digits.' })
      if (body.target === 'admin') {
        if (actor.role !== 'commissioner') return send(res, 403, { error: 'Commissioner only.' })
        records.set('prof:admin', { ...(records.get('prof:admin') || {}), pinHash: sha256(`admin:${body.pin}`) })
      } else if (body.target === 'self') {
        const key = `prof:${actor.pid}`
        records.set(key, { ...(records.get(key) || {}), pinHash: sha256(`${actor.pid}:${body.pin}`) })
      } else {
        return send(res, 400, { error: 'bad request' })
      }
      commit()
      return send(res, 200, { token: issueToken(records, actor.pid, actor.role === 'commissioner') })
    }

    if (method === 'PUT' && route && !route.includes('/')) {
      const actor = actorFor(records, req)
      if (!actor) return send(res, 401, { error: 'sign in first' })
      let key
      try { key = decodeURIComponent(route) } catch { return send(res, 400, { error: 'bad key' }) }
      const value = await readJson(req, true)
      if (value === undefined) return send(res, 400, { error: 'bad request' })
      if (!canWrite(actor, key, value)) return send(res, 403, { error: 'not allowed' })
      if (!isValidValue(key, value)) return send(res, 400, { error: 'invalid value' })
      records.set(key, key.startsWith('prof:') ? mergeProfile(records.get(key), value, actor, key) : value)
      commit()
      return send(res, 200, { ok: true })
    }

    return send(res, 404, { error: 'not found' })
  }

  return async function handler(req, res) {
    try {
      const url = new URL(req.url, 'http://localhost')
      if (url.pathname === '/api' || url.pathname.startsWith('/api/')) {
        return await api(req, res, url.pathname.slice('/api'.length).replace(/^\/+/, ''))
      }
      return serveStatic(req, res, url.pathname)
    } catch (e) {
      if (e && e.status) return send(res, e.status, { error: e.message })
      console.error(e)
      return send(res, 500, { error: 'server error' })
    }
  }
}

// PIN hashes are set only by sign-in and the /pin endpoint. Through a record
// write, the commissioner may clear a player's PIN (pinHash: null) and nothing else.
function mergeProfile(stored, value, actor, key) {
  const prev = stored && typeof stored === 'object' ? stored : {}
  const { pinHash, claimed, ...rest } = value
  const next = { ...rest }
  const resetting = pinHash === null && actor.role === 'commissioner' && key !== 'prof:admin'
  if (prev.pinHash && !resetting) next.pinHash = prev.pinHash
  return next
}

function send(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
  res.end(JSON.stringify(body))
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0
    const chunks = []
    req.on('data', c => {
      size += c.length
      if (size > MAX_BODY) { reject(Object.assign(new Error('body too large'), { status: 413 })); req.destroy() }
      else chunks.push(c)
    })
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    req.on('error', reject)
  })
}

// Returns the parsed body, or null (undefined when allowAnyJson) if it is not valid JSON.
async function readJson(req, allowAnyJson = false) {
  const raw = await readBody(req)
  try {
    const v = JSON.parse(raw)
    if (!allowAnyJson && (v === null || typeof v !== 'object')) return null
    return v
  } catch {
    return allowAnyJson ? undefined : null
  }
}

const TYPES = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css',
  '.png': 'image/png', '.svg': 'image/svg+xml', '.json': 'application/json', '.ico': 'image/x-icon',
  '.webp': 'image/webp', '.jpg': 'image/jpeg', '.woff2': 'font/woff2',
}

function serveStatic(req, res, pathname) {
  if (req.method !== 'GET' && req.method !== 'HEAD') return send(res, 405, { error: 'method not allowed' })
  let rel
  try { rel = decodeURIComponent(pathname) } catch { return send(res, 400, { error: 'bad path' }) }
  let file = path.resolve(STATIC_DIR, `.${path.posix.normalize(`/${rel}`)}`)
  if (file !== STATIC_DIR && !file.startsWith(STATIC_DIR + path.sep)) return send(res, 404, { error: 'not found' })
  if (!fs.existsSync(file) || fs.statSync(file).isDirectory()) file = path.join(STATIC_DIR, 'index.html')
  if (!fs.existsSync(file)) return send(res, 404, { error: 'site not built; run npm run build' })
  res.writeHead(200, { 'Content-Type': TYPES[path.extname(file)] || 'application/octet-stream' })
  if (req.method === 'HEAD') return res.end()
  fs.createReadStream(file).pipe(res)
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (!process.env.SESSION_SECRET) console.warn('SESSION_SECRET is not set; sessions will not survive a restart.')
  http.createServer(createApp()).listen(PORT, () => {
    console.log(`Miller Cup server on http://localhost:${PORT} (data: ${DATA_FILE})`)
  })
}
