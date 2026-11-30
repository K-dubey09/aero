import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  dataCacheHash,
  DATA_CACHE_UPSERT_SQL,
  deltaUpsertDataCache,
  type DeltaDb,
} from '../../src/lib/data-delta'

/**
 * Delta writes — "update only those in db which is changed":
 *
 *   - the hash is a stable SHA-256 of the payload
 *   - the upsert is ONE atomic statement with a hash-guarded WHERE clause
 *   - identical payload  → the database touches NOTHING (changed:false)
 *   - different payload  → the row updates (changed:true)
 *   - legacy rows (hash NULL) upgrade on their next real write instead of
 *     sticking forever
 */

function fakeDb(returnRows: unknown[][]): DeltaDb & { sqls: string[]; paramSets: unknown[][] } {
  const sqls: string[] = []
  const paramSets: unknown[][] = []
  let call = 0
  return {
    sqls,
    paramSets,
    async $queryRawUnsafe(sql: string, ...params: unknown[]) {
      sqls.push(sql)
      paramSets.push(params)
      const rows = returnRows[Math.min(call, returnRows.length - 1)] ?? []
      call++
      return rows
    },
  }
}

test('the hash is a stable, well-formed SHA-256 of the payload', () => {
  const h1 = dataCacheHash('{"aqi":314}')
  const h2 = dataCacheHash('{"aqi":314}')
  const h3 = dataCacheHash('{"aqi":288}')
  assert.equal(h1, h2, 'identical payloads hash identically')
  assert.notEqual(h1, h3, 'different payloads hash differently')
  assert.match(h1, /^[0-9a-f]{64}$/)
})

test('the delta SQL guards the update on the stored hash and returns the key', () => {
  assert.match(DATA_CACHE_UPSERT_SQL, /ON CONFLICT\("key"\) DO UPDATE SET/)
  assert.match(DATA_CACHE_UPSERT_SQL, /WHERE "DataCache"\."hash" IS NULL/)
  assert.match(DATA_CACHE_UPSERT_SQL, /OR "excluded"\."hash" != "DataCache"\."hash"/)
  assert.match(DATA_CACHE_UPSERT_SQL, /RETURNING "key"/)
})

test('an identical payload performs the write but changes nothing (changed:false)', async () => {
  const io = fakeDb([[]]) // RETURNING is empty — SQLite wrote nothing
  const hash = dataCacheHash('same')
  const res = await deltaUpsertDataCache(io, 'data:aq:x', 'same', '2026-11-30T00:00:00.000Z', hash)
  assert.equal(res.changed, false, 'no row returned ⇒ the stored payload was identical')
  assert.equal(io.sqls.length, 1)
  assert.deepEqual(io.paramSets[0], ['data:aq:x', 'same', '2026-11-30T00:00:00.000Z', hash])
})

test('a changed payload reports changed:true (row updated)', async () => {
  const io = fakeDb([[['data:aq:x']]])
  const res = await deltaUpsertDataCache(io, 'data:aq:x', 'new-payload', '2026-11-30T00:00:01.000Z', dataCacheHash('new-payload'))
  assert.equal(res.changed, true)
})

test('a NULL-hash legacy row still upgrades on the next real write', () => {
  // the SQL must treat NULL as "unknown history → write" — verified by the
  // IS NULL clause being an OR term, not an AND term
  assert.match(DATA_CACHE_UPSERT_SQL, /WHERE "DataCache"\."hash" IS NULL\s+OR /)
})
