import React, { createContext, useContext, useEffect, useState, useCallback, useRef } from 'react'
import { fetchAll, fetchPublic, put, flush, pendingCount, signIn, unlockCommissioner, changePin, loadSession, SessionExpiredError, SESSION_KEY } from './api.js'
import { DEFAULT_META } from './defaults.js'

const Ctx = createContext(null)
export const useStore = () => useContext(Ctx)

const CACHE_KEY = 'mc_cache'
const POLL_MS = 15000

export function StoreProvider({ children }) {
  const [data, setData] = useState(() => {
    try { return JSON.parse(localStorage.getItem(CACHE_KEY)) || null } catch { return null }
  })
  const [session, setSessionState] = useState(() => {
    const s = loadSession()
    return s && s.token ? s : null
  })
  const [online, setOnline] = useState(true)
  const [pending, setPending] = useState(pendingCount())
  const dataRef = useRef(data)
  dataRef.current = data

  const saveSession = useCallback((s) => {
    setSessionState(s)
    if (s) localStorage.setItem(SESSION_KEY, JSON.stringify(s))
    else { localStorage.removeItem(SESSION_KEY); localStorage.removeItem(CACHE_KEY) }
  }, [])

  const refresh = useCallback(async () => {
    try {
      const s = loadSession()
      if (s && s.token) {
        await flush()
        const d = await fetchAll()
        setData(d)
        localStorage.setItem(CACHE_KEY, JSON.stringify(d))
      } else {
        setData(await fetchPublic())
      }
      setOnline(true)
    } catch (e) {
      if (e instanceof SessionExpiredError) { saveSession(null); setData(null) }
      setOnline(false)
    } finally {
      setPending(pendingCount())
    }
  }, [saveSession])

  useEffect(() => {
    refresh()
    const iv = setInterval(refresh, POLL_MS)
    const onFocus = () => refresh()
    window.addEventListener('focus', onFocus)
    document.addEventListener('visibilitychange', onFocus)
    return () => { clearInterval(iv); window.removeEventListener('focus', onFocus); document.removeEventListener('visibilitychange', onFocus) }
  }, [refresh])

  // Optimistic local write + queue to server.
  const write = useCallback((key, value) => {
    setData(prev => {
      const next = { ...(prev || {}), [key]: value }
      localStorage.setItem(CACHE_KEY, JSON.stringify(next))
      return next
    })
    put(key, value).then(ok => { setOnline(ok); setPending(pendingCount()) })
  }, [])

  const meta = withDisplayNames((data && data.meta) || DEFAULT_META, data)

  // ---------- auth ----------
  const login = useCallback(async (pid, pin) => {
    let res
    try { res = await signIn(pid, pin) } catch { return { ok: false, error: 'Still connecting to the clubhouse \u2014 give it a second and try again.' } }
    if (!res.ok || !res.token) return { ok: false, error: res.error || 'Could not sign in.' }
    saveSession({ pid, token: res.token })
    refresh()
    return { ok: true, claimed: !!res.claimed }
  }, [saveSession, refresh])

  const logout = useCallback(() => {
    saveSession(null)
    setData(null)
    refresh()
  }, [saveSession, refresh])

  const unlockAdmin = useCallback(async (pin) => {
    if (!session) return false
    let res
    try { res = await unlockCommissioner(session, pin) } catch { return false }
    if (!res.ok || !res.token) return false
    saveSession({ ...session, admin: true, token: res.token })
    return true
  }, [session, saveSession])

  // ---------- mutations ----------
  const setScore = useCallback((rid, pid, holeIdx, gross) => {
    const cur = dataRef.current?.[`scores:${rid}:${pid}`]
    const arr = Array.isArray(cur) ? [...cur] : Array(18).fill(null)
    arr[holeIdx] = gross
    write(`scores:${rid}:${pid}`, arr)
  }, [write])

  const setHcp = useCallback((pid, hcp) => {
    const prof = dataRef.current?.[`prof:${pid}`] || {}
    write(`prof:${pid}`, { ...prof, hcp })
  }, [write])

  const setDisplayName = useCallback((pid, displayName) => {
    const prof = dataRef.current?.[`prof:${pid}`] || {}
    write(`prof:${pid}`, { ...prof, displayName })
  }, [write])

  // Changes the signed-in player's own PIN. Returns true on success.
  const setPin = useCallback(async (pin) => {
    if (!session) return false
    const res = await changePin(session, 'self', pin).catch(() => ({ ok: false }))
    if (res.ok && res.token) saveSession({ ...session, token: res.token })
    return !!res.ok
  }, [session, saveSession])

  const resetPin = useCallback((pid) => {
    const prof = dataRef.current?.[`prof:${pid}`] || {}
    write(`prof:${pid}`, { ...prof, pinHash: null, claimed: false })
  }, [write])

  const setAdminPin = useCallback(async (pin) => {
    if (!session) return false
    const res = await changePin(session, 'admin', pin).catch(() => ({ ok: false }))
    if (res.ok && res.token) saveSession({ ...session, token: res.token })
    return !!res.ok
  }, [session, saveSession])

  const updateMeta = useCallback((mutator) => {
    const cur = dataRef.current?.meta || DEFAULT_META
    write('meta', mutator(structuredClone(cur)))
  }, [write])

  const setSkinsIn = useCallback((rid, pid, isIn) => {
    write(`skinsin:${rid}:${pid}`, !!isIn)
  }, [write])

  const addDrink = useCallback((rid, pid, holeIdx, delta) => {
    const cur = dataRef.current?.[`drinks:${rid}:${pid}`]
    const arr = Array.isArray(cur) ? [...cur] : Array(18).fill(0)
    arr[holeIdx] = Math.max(0, (arr[holeIdx] || 0) + delta)
    write(`drinks:${rid}:${pid}`, arr)
  }, [write])

  const setComp = useCallback((rid, kind, holeIdx, entry) => {
    const cur = dataRef.current?.[`comps:${rid}`] || { ctp: {}, ld: {} }
    const next = structuredClone(cur)
    if (!next[kind]) next[kind] = {}
    if (entry) next[kind][holeIdx] = entry
    else delete next[kind][holeIdx]
    write(`comps:${rid}`, next)
  }, [write])

  const clearRoundScores = useCallback((rid) => {
    const m = dataRef.current?.meta || DEFAULT_META
    for (const p of m.players) write(`scores:${rid}:${p.id}`, Array(18).fill(null))
  }, [write])

  const value = {
    data: data || {}, meta, session, online, pending, refresh,
    login, logout, unlockAdmin,
    setScore, setHcp, setDisplayName, setPin, resetPin, setAdminPin, updateMeta, setComp, setSkinsIn, addDrink, clearRoundScores,
    me: session ? meta.players.find(p => p.id === session.pid) : null,
    isAdmin: !!session?.admin,
  }
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>
}

function withDisplayNames(meta, data) {
  if (!data || !Array.isArray(meta.players)) return meta
  if (!meta.players.some(p => data[`prof:${p.id}`]?.displayName)) return meta
  return { ...meta, players: meta.players.map(p => {
    const n = data[`prof:${p.id}`]?.displayName
    return n ? { ...p, name: n } : p
  }) }
}
