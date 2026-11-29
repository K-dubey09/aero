/** Subprocess probe for the AUTH_SECRET fail-closed guard (crypto-guard.test.ts). */
import { ensureProductionSecret } from '../../src/lib/crypto'

try {
  ensureProductionSecret()
  console.log('GUARD-PASSED')
} catch (e) {
  console.log('GUARD-THREW: ' + (e as Error).message.slice(0, 40))
}
