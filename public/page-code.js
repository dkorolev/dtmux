// The sign-in code the page shows: Crockford base32 of 80 bits, grouped
// ABCD-EFGH-IJKL-MNOP. The page and the daemon both import this, so the
// alphabet and the grouping are written once. No Node imports: the browser
// loads it as a module.

export const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
export const CODE_CHARS = 16;

// 80 bits as 16 Crockford characters. `bytes` must be exactly 10 bytes.
export function crockfordEncode(bytes) {
  if (!bytes || bytes.length !== 10) return null;
  let bits = 0;
  let value = 0;
  let out = '';
  for (let i = 0; i < 10; i++) {
    value = (value << 8) | bytes[i];
    bits += 8;
    while (bits >= 5) {
      out += CROCKFORD[(value >>> (bits - 5)) & 31];
      bits -= 5;
      value &= (1 << bits) - 1;
    }
  }
  return out;
}

// The typed code, as 16 Crockford characters, or null. Spaces and hyphens
// are ignored, case does not matter, and O, I and L are read as 0, 1 and 1.
export function normalizeCode(input) {
  if (typeof input !== 'string') return null;
  const raw = input.toUpperCase().replace(/[\s-]/g, '').replace(/O/g, '0').replace(/[IL]/g, '1');
  if (raw.length !== CODE_CHARS) return null;
  for (const c of raw) if (!CROCKFORD.includes(c)) return null;
  return raw;
}

export function formatCode(code) {
  const raw = normalizeCode(code);
  if (!raw) return null;
  return `${raw.slice(0, 4)}-${raw.slice(4, 8)}-${raw.slice(8, 12)}-${raw.slice(12, 16)}`;
}
