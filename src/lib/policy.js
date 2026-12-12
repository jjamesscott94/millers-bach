// Who may write which record. Shared by the browser client (to refuse a write
// before it is queued) and the server (which is the actual enforcement point).
//
// actor: null (no session), { role: 'commissioner', pid }, or { role: 'player', pid }

const SEG = '[A-Za-z0-9_-]+'
const PROF = new RegExp(`^prof:(${SEG})$`)
const SCORES = new RegExp(`^scores:(${SEG}):(${SEG})$`)
const SKINSIN = new RegExp(`^skinsin:(${SEG}):(${SEG})$`)
const DRINKS = new RegExp(`^drinks:(${SEG}):(${SEG})$`)
const COMPS = new RegExp(`^comps:(${SEG})$`)

export function isKnownKey(key) {
  return key === 'meta' || [PROF, SCORES, SKINSIN, DRINKS, COMPS].some(re => re.test(key))
}

export function isFullWipe(value) {
  return Array.isArray(value) && value.length === 18 && value.every(hole => hole == null)
}

export function canWrite(actor, key, value) {
  if (!actor || !actor.pid || !isKnownKey(key)) return false
  if (actor.role === 'commissioner') return true
  if (actor.role !== 'player') return false
  const pid = actor.pid
  let m
  if ((m = PROF.exec(key))) return m[1] === pid
  if ((m = SKINSIN.exec(key))) return m[2] === pid
  if (DRINKS.test(key) || COMPS.test(key)) return true
  if ((m = SCORES.exec(key))) return !(isFullWipe(value) && m[2] !== pid)
  return false
}

const isStroke = v => v === null || (Number.isInteger(v) && v >= 1 && v <= 20)
const isCount = v => v === null || (Number.isInteger(v) && v >= 0 && v <= 99)
const isObj = v => v !== null && typeof v === 'object' && !Array.isArray(v)

// Shape checks so a write cannot leave the screens without the fields they read.
export function isValidValue(key, value) {
  if (key === 'meta') {
    return isObj(value) && isObj(value.teams) && isObj(value.teams.A) && isObj(value.teams.B) &&
      Array.isArray(value.players) && Array.isArray(value.rounds) && isObj(value.courses)
  }
  if (PROF.test(key)) {
    if (!isObj(value)) return false
    if ('hcp' in value && !(Number.isFinite(value.hcp) && value.hcp >= 0 && value.hcp <= 54)) return false
    if ('displayName' in value && !(typeof value.displayName === 'string' && value.displayName.length <= 40)) return false
    if ('pinHash' in value && !(value.pinHash === null || /^[0-9a-f]{64}$/.test(value.pinHash))) return false
    return true
  }
  if (SCORES.test(key)) return Array.isArray(value) && value.length === 18 && value.every(isStroke)
  if (DRINKS.test(key)) return Array.isArray(value) && value.length === 18 && value.every(isCount)
  if (SKINSIN.test(key)) return typeof value === 'boolean'
  if (COMPS.test(key)) return isObj(value) && Object.values(value).every(isObj)
  return false
}
