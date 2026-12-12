// Seeds the server's event data file with the initial event state.
// Usage: npm run seed            (won't overwrite an existing meta)
//        npm run seed -- --force (overwrites meta/profiles, keeps scores)
// Uses DATA_FILE like the server does. Stop the server before seeding.
import { DEFAULT_META, PLAYERS } from '../src/lib/defaults.js'
import { loadRecords, saveRecords, sha256 } from '../server/index.mjs'

const force = process.argv.includes('--force')
const records = loadRecords()

if (records.has('meta') && !force) {
  console.log('Already seeded (meta exists). Use --force to overwrite config.')
  process.exit(0)
}

console.log('Seeding event data ...')
records.set('meta', DEFAULT_META)

// Commissioner PIN starts as 1313 — change it in the app after first login.
records.set('prof:admin', { pinHash: sha256('admin:1313') })

for (const p of PLAYERS) {
  records.set(`prof:${p.id}`, { hcp: p.hcp ?? 20 })
  for (const r of DEFAULT_META.rounds) {
    if (!records.has(`scores:${r.id}:${p.id}`)) records.set(`scores:${r.id}:${p.id}`, Array(18).fill(null))
  }
}
for (const r of DEFAULT_META.rounds) {
  if (!records.has(`comps:${r.id}`)) records.set(`comps:${r.id}`, { ctp: {}, ld: {} })
}
saveRecords(records)
console.log('Done. Commissioner PIN: 1313 (change it in the app).')
