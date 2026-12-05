// MP block B — shared wire-protocol helpers (backend and frontend share this module, so it is
// tested from either suite; here it rides the frontend runner).
import { normalizeRoomCode, MP_CLIENT_PING_MS, loadProfileId, isValidProfileId, PROFILE_ID_KEY } from '@neon-tetris/shared';

describe('normalizeRoomCode', () => {
  test('trims, uppercases and strips separators', () => {
    expect(normalizeRoomCode(' ab-12 ')).toBe('AB12');
    expect(normalizeRoomCode('ab_12')).toBe('AB12');
    expect(normalizeRoomCode('AB12')).toBe('AB12');
  });
  test('non-strings normalize to empty (the server then answers room_not_found)', () => {
    expect(normalizeRoomCode(undefined)).toBe('');
    expect(normalizeRoomCode(42)).toBe('');
    expect(normalizeRoomCode(null)).toBe('');
  });
  test('a lone code survives normalization byte-for-byte in shape', () => {
    expect(normalizeRoomCode('KP7Q')).toBe('KP7Q');
  });
});

describe('protocol constants', () => {
  test('client keepalive fires inside the nginx idle window (60 s)', () => {
    expect(MP_CLIENT_PING_MS).toBeGreaterThan(0);
    expect(MP_CLIENT_PING_MS).toBeLessThan(60_000);
  });
});

describe('player profile id (block E)', () => {
  beforeEach(() => {
    localStorage.clear();
  });

  test('loadProfileId generates a uuid-shaped id once and persists it', () => {
    const first = loadProfileId();
    expect(first).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(isValidProfileId(first)).toBe(true);
    expect(localStorage.getItem(PROFILE_ID_KEY)).toBe(first);
    // A second call (e.g. another join in the same session) keeps the very same identity.
    expect(loadProfileId()).toBe(first);
  });

  test('a stored valid id is reused, a corrupted one is replaced', () => {
    localStorage.setItem(PROFILE_ID_KEY, 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee');
    expect(loadProfileId()).toBe('aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee');
    localStorage.setItem(PROFILE_ID_KEY, 'not a profile id!!');
    const fresh = loadProfileId();
    expect(fresh).not.toBe('not a profile id!!');
    expect(isValidProfileId(fresh)).toBe(true);
  });

  test('isValidProfileId accepts the server-side alphabet and rejects everything else', () => {
    expect(isValidProfileId('ab12-CD_ef-34')).toBe(true);
    expect(isValidProfileId('short')).toBe(false); // < 8 chars
    expect(isValidProfileId('has space and punctuation!')).toBe(false);
    expect(isValidProfileId(42)).toBe(false);
    expect(isValidProfileId(undefined)).toBe(false);
  });
});
