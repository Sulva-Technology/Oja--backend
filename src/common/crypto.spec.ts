import { decrypt, encrypt, randomToken, safeEqual, sha256 } from './crypto';

describe('crypto helpers', () => {
  const key = Buffer.alloc(32, 7);

  it('round-trips AES-256-GCM and never repeats ciphertext', () => {
    const a = encrypt('JBSWY3DPEHPK3PXP', key);
    const b = encrypt('JBSWY3DPEHPK3PXP', key);
    expect(a).not.toBe(b); // random IV
    expect(a).not.toContain('JBSWY3DPEHPK3PXP');
    expect(decrypt(a, key)).toBe('JBSWY3DPEHPK3PXP');
  });

  it('detects tampering and wrong keys (authenticated encryption)', () => {
    const c = encrypt('secret', key);
    const parts = c.split('.');
    parts[3] = Buffer.from('tampered!').toString('base64url');
    expect(() => decrypt(parts.join('.'), key)).toThrow();
    expect(() => decrypt(c, Buffer.alloc(32, 8))).toThrow();
    expect(() => decrypt('v2.a.b.c', key)).toThrow(/Unsupported/);
  });

  it('hashes deterministically and generates unguessable tokens', () => {
    expect(sha256('abc')).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
    const tokens = new Set(Array.from({ length: 500 }, () => randomToken()));
    expect(tokens.size).toBe(500);
    expect(randomToken().length).toBeGreaterThanOrEqual(43);
  });

  it('compares in constant time and handles unequal lengths', () => {
    expect(safeEqual('abc', 'abc')).toBe(true);
    expect(safeEqual('abc', 'abd')).toBe(false);
    expect(safeEqual('abc', 'abcd')).toBe(false);
  });
});
