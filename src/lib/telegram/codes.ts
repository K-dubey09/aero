/**
 * @module telegram/codes
 * Shared random-code generator for the Telegram surface. One unambiguous
 * alphabet serves both the "Connect Telegram" deep-link codes and the
 * auto-generated webhook secret. No I/O — crypto.getRandomValues only.
 */

/** no 0/O/1/I — codes are read aloud and typed from a phone screen */
export const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'

export function randomCode(len = 8): string {
  const bytes = crypto.getRandomValues(new Uint8Array(len))
  let out = ''
  for (const b of bytes) out += CODE_ALPHABET[b % CODE_ALPHABET.length]
  return out
}
