import { API_BASE } from './defaults.js'
import { canWrite } from './policy.js'

// Client for the event data API (server/index.mjs). Records:
//   meta                  event config (teams, rounds, matches, courses...)
//   prof:{pid}            per-player profile { hcp, displayName?, claimed }
//   scores:{rid}:{pid}    array[18] of gross strokes (null = not played)
//   comps:{rid}           { ctp: {holeIdx: {pid, dist}}, ld: {holeIdx: {pid, dist}} }
//
// Every data request carries the signed-in session. The server checks the
// session token and decides what the caller may read and write.
//
// Writes are queued in localStorage and retried, so spotty course wifi
// doesn't eat anybody's scores.

const QKEY = 'mc_pending_writes'
export const SESSION_KEY = 'mc_session'

function loadQueue() {
  try { return JSON.parse(localStorage.getItem(QKEY)) || {} } catch { return {} }
}
function saveQueue(q) {
  localStorage.setItem(QKEY, JSON.stringify(q))
}

export function loadSession() {
  try { return JSON.parse(localStorage.getItem(SESSION_KEY)) || null } catch { return null }
}

function actorOf(session) {
  if (!session || !session.pid) return null
  return { role: session.admin ? 'commissioner' : 'player', pid: session.pid }
}

function authHeaders(session) {
  const actor = actorOf(session)
  if (!actor) return {}
  const headers = {
    Authorization: `Bearer ${actor.role === 'commissioner' ? 'commissioner' : `player:${actor.pid}`}`,
  }
  if (session.token) headers['X-Session-Token'] = session.token
  return headers
}

export class ForbiddenError extends Error {}
export class SessionExpiredError extends Error {}

export function pendingCount() {
  return Object.keys(loadQueue()).length
}

export async function fetchAll() {
  const session = loadSession()
  if (!actorOf(session)) throw new ForbiddenError('not signed in')
  const res = await fetch(`${API_BASE}/?values=true&format=json&limit=1000&t=${Date.now()}`, {
    headers: authHeaders(session),
  })
  if (res.status === 401) throw new SessionExpiredError('session expired')
  if (res.status === 403) throw new ForbiddenError('fetch refused')
  if (!res.ok) throw new Error(`fetch failed: ${res.status}`)
  const pairs = await res.json()
  const data = {}
  for (const [k, v] of pairs) {
    try { data[k] = JSON.parse(v) } catch { data[k] = v }
  }
  // Anything still queued locally is newer than what the server returned.
  const q = loadQueue()
  for (const [k, v] of Object.entries(q)) data[k] = v
  return data
}

// Event config and claimed/unclaimed state for the login screen. No scores, no PIN hashes.
export async function fetchPublic() {
  const res = await fetch(`${API_BASE}/public?t=${Date.now()}`)
  if (!res.ok) throw new Error(`fetch failed: ${res.status}`)
  return res.json()
}

async function postJson(path, body, session) {
  const res = await fetch(`${API_BASE}/${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...authHeaders(session) },
    body: JSON.stringify(body),
  })
  let json = {}
  try { json = await res.json() } catch { /* empty body */ }
  return { ok: res.ok, status: res.status, ...json }
}

// Player sign-in (or first claim of an unclaimed slot). Returns { ok, token, claimed?, error? }.
export function signIn(pid, pin) {
  return postJson('session', { pid, pin })
}

// Upgrade the current player session to a commissioner session.
export function unlockCommissioner(session, pin) {
  return postJson('session/commissioner', { pin }, session)
}

// Change the signed-in caller's PIN (or the commissioner PIN). Returns a fresh token.
export function changePin(session, target, pin) {
  return postJson('pin', { target, pin }, session)
}

async function putNow(key, value, session) {
  const res = await fetch(`${API_BASE}/${encodeURIComponent(key)}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'text/plain', ...authHeaders(session) },
    body: JSON.stringify(value),
  })
  if (res.status === 401) throw new SessionExpiredError('session expired')
  if (res.status === 400 || res.status === 403) throw new ForbiddenError(`put refused: ${res.status}`)
  if (!res.ok) throw new Error(`put failed: ${res.status}`)
}

// Optimistic write: queue first, then try to flush. Returns true if synced.
// A write this session is not allowed to make is refused here, before it is queued.
export async function put(key, value) {
  if (!canWrite(actorOf(loadSession()), key, value)) return false
  const q = loadQueue()
  q[key] = value
  saveQueue(q)
  return flush()
}

let flushing = false
export async function flush() {
  if (flushing) return false
  flushing = true
  try {
    let ok = true
    const session = loadSession()
    const actor = actorOf(session)
    const q = loadQueue()
    for (const [key, value] of Object.entries(q)) {
      const drop = () => { const cur = loadQueue(); delete cur[key]; saveQueue(cur) }
      if (!actor) { ok = false; continue }
      if (!canWrite(actor, key, value)) { drop(); ok = false; continue }
      try {
        await putNow(key, value, session)
        drop()
      } catch (e) {
        // A refused write will never succeed on retry. Network errors and an
        // expired session stay queued until the next sign-in.
        if (e instanceof ForbiddenError) drop()
        ok = false
      }
    }
    return ok
  } finally {
    flushing = false
  }
}
