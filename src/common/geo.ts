import * as zipcodes from 'zipcodes';

export function isUsZip(zip: string): boolean {
  return /^\d{5}$/.test(zip) && Boolean(zipcodes.lookup(zip));
}

/** Straight-line miles between two US zip codes, or null when either is unknown. */
export function milesBetween(a?: string | null, b?: string | null): number | null {
  if (!a || !b || !isUsZip(a) || !isUsZip(b)) return null;
  return zipcodes.distance(a, b);
}
