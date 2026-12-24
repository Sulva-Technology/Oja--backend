import { createHash, randomBytes, randomInt, timingSafeEqual } from 'crypto';

export const sha256 = (value: string) => createHash('sha256').update(value).digest('hex');
export const randomToken = () => randomBytes(32).toString('base64url');
export const sixDigitCode = () => String(randomInt(0, 1_000_000)).padStart(6, '0');

export function safeEqual(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

const ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
export const referralCode = () =>
  Array.from({ length: 8 }, () => ALPHABET[randomInt(0, ALPHABET.length)]).join('');
