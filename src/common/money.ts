import { Prisma } from '@prisma/client';

export const Decimal = Prisma.Decimal;
export type Decimal = Prisma.Decimal;

export const dec = (v: Prisma.Decimal.Value): Prisma.Decimal => new Prisma.Decimal(v);

/** commission = price × rate, rounded half-up to kobo precision (2 dp). */
export function commissionFor(price: Prisma.Decimal.Value, rate: Prisma.Decimal.Value): Prisma.Decimal {
  return dec(price).mul(dec(rate)).toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP);
}

/** Naira → kobo as an exact integer (gateways take the minor unit). */
export function toKobo(naira: Prisma.Decimal.Value): number {
  return dec(naira).mul(100).toDecimalPlaces(0, Prisma.Decimal.ROUND_HALF_UP).toNumber();
}

export function fromKobo(kobo: number): Prisma.Decimal {
  return dec(kobo).div(100);
}
