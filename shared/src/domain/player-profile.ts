/**
 * Block E — the player's persistent anonymous identity. There are no accounts in Neon Tetris: the
 * browser keeps one profile id in localStorage (shared by all its tabs, unlike the per-tab rejoin
 * token), and the display name stays a separate, changeable value (`player-name.ts`). Ratings
 * (Glicko-2, block E) key on this id, so losing it means losing the rating history — it is never
 * regenerated once stored, and the server treats whatever arrives as an untrusted pseudonym
 * (sanitized, length-capped) rather than an authentication.
 */

export const PROFILE_ID_KEY = 'neon-tetris.profileId';
/** Server-side bound for the wire value (roomServer sanitizes to the same shape). */
export const PROFILE_ID_MAX = 64;
const PROFILE_ID_RE = /^[A-Za-z0-9_-]{8,64}$/;

/** True when `raw` is a well-formed profile id (the shape the server accepts). */
export function isValidProfileId(raw: unknown): raw is string {
  return typeof raw === 'string' && PROFILE_ID_RE.test(raw);
}

/** RFC-4122-shaped v4 id without requiring crypto.randomUUID (older browsers/jsdom). */
function generateProfileId(): string {
  const hex = (n: number): string =>
    Array.from({ length: n }, () => Math.floor(Math.random() * 16).toString(16)).join('');
  const c = globalThis.crypto as Crypto | undefined;
  if (c && typeof c.randomUUID === 'function') return c.randomUUID();
  // 8-4-4-4-12 with the v4 variant bits, matching randomUUID's shape.
  const a = hex(8);
  const b = hex(4);
  let c4 = hex(4);
  c4 = '4' + c4.slice(1);
  let d = hex(4);
  d = ((parseInt(d[0], 16) & 0x3) | 0x8).toString(16) + d.slice(1);
  return `${a}-${b}-${c4}-${d}-${hex(12)}`;
}

/**
 * The stored profile id, generating and saving one on first call. Storage failure (private mode,
 * disabled localStorage) degrades to a fresh id for this session — the player still plays, the
 * rating simply will not persist across sessions.
 */
export function loadProfileId(): string {
  try {
    const stored = localStorage.getItem(PROFILE_ID_KEY);
    if (isValidProfileId(stored)) return stored;
    const generated = generateProfileId();
    try {
      localStorage.setItem(PROFILE_ID_KEY, generated);
    } catch {
      // Best-effort persistence: the id still works for this session.
    }
    return generated;
  } catch {
    return generateProfileId();
  }
}