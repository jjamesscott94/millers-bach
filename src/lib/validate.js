// The shared bucket is world-writable, so everything read from it (or from the
// local cache of it) is checked against the shapes the pages render before it
// is used. A `meta` that fails is ignored in favor of the last good copy or the
// built-in event; other keys that fail are dropped.

const isObj = v => v !== null && typeof v === 'object' && !Array.isArray(v)
const isStr = v => typeof v === 'string'
const optStr = v => v === undefined || isStr(v)
const isNum = v => typeof v === 'number' && Number.isFinite(v)
const isHole = v => Number.isInteger(v) && v >= 0 && v < 18
const isStrArr = v => Array.isArray(v) && v.every(isStr)
const hasOwn = (o, k) => Object.prototype.hasOwnProperty.call(o, k)

function isTeam(t) {
  return isObj(t) && isStr(t.name) && isStr(t.color)
}

function isPlayer(p) {
  return isObj(p) && isStr(p.id) && p.id !== '' && isStr(p.name) && (p.team === 'A' || p.team === 'B')
}

function isHoleArr(a) {
  return Array.isArray(a) && a.length === 18 && a.every(isNum)
}

function isCourse(c) {
  return isObj(c) && isStr(c.name) && optStr(c.loc) && isHoleArr(c.par) && isHoleArr(c.si) && isHoleArr(c.yards)
}

function isSide(s) {
  return Array.isArray(s) && s.every(pid => pid === null || isStr(pid))
}

function isMatch(m) {
  return isObj(m) && isStr(m.id) && isSide(m.a) && isSide(m.b)
}

function isRound(r, courses) {
  return isObj(r) && isStr(r.id) && isStr(r.name) && optStr(r.date) && optStr(r.format) &&
    isStr(r.course) && hasOwn(courses, r.course) &&
    Array.isArray(r.matches) && r.matches.every(isMatch) &&
    Array.isArray(r.ctpHoles) && r.ctpHoles.every(isHole) &&
    isHole(r.ldHole) &&
    (r.sitting == null || isStrArr(r.sitting))
}

export function isValidMeta(m) {
  if (!isObj(m)) return false
  if (!optStr(m.eventName) || !optStr(m.subtitle) || !optStr(m.dates)) return false
  if (m.skinsValue !== undefined && !isNum(m.skinsValue)) return false
  if (m.skinsBuyIn !== undefined && !isNum(m.skinsBuyIn)) return false
  if (!isObj(m.teams) || !isTeam(m.teams.A) || !isTeam(m.teams.B)) return false
  if (!Array.isArray(m.players) || m.players.length === 0 || !m.players.every(isPlayer)) return false
  if (!isObj(m.courses)) return false
  const courses = Object.values(m.courses)
  if (courses.length === 0 || !courses.every(isCourse)) return false
  if (!Array.isArray(m.rounds) || m.rounds.length === 0 || !m.rounds.every(r => isRound(r, m.courses))) return false
  if (!isStrArr(m.games) || !isStrArr(m.rules)) return false
  return true
}

const isScoreArr = a => Array.isArray(a) && a.every(v => v === null || isNum(v))

function isCompEntry(e) {
  return isObj(e) && isStr(e.pid) && optStr(e.dist)
}

function isComps(c) {
  if (!isObj(c)) return false
  for (const kind of ['ctp', 'ld']) {
    if (c[kind] === undefined) continue
    if (!isObj(c[kind]) || !Object.values(c[kind]).every(isCompEntry)) return false
  }
  return true
}

function isValidValue(key, value) {
  if (key.startsWith('scores:') || key.startsWith('drinks:')) return isScoreArr(value)
  if (key.startsWith('comps:')) return isComps(value)
  if (key.startsWith('prof:')) return isObj(value)
  if (key.startsWith('skinsin:')) return typeof value === 'boolean'
  return true
}

// Returns a copy of `data` that is safe to render. An invalid `meta` is
// replaced by `fallbackMeta` (when that is valid) or removed so the built-in
// event is used. An absent `meta` stays absent, which also means the built-in
// event.
export function sanitizeData(data, fallbackMeta) {
  if (!isObj(data)) return null
  const out = {}
  for (const [k, v] of Object.entries(data)) {
    if (k === 'meta') continue
    if (isValidValue(k, v)) out[k] = v
  }
  if (isValidMeta(data.meta)) out.meta = data.meta
  else if (data.meta !== undefined && isValidMeta(fallbackMeta)) out.meta = fallbackMeta
  return out
}
