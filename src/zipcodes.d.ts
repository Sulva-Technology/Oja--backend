declare module 'zipcodes' {
  export function lookup(zip: string): { zip: string; city: string; state: string } | undefined;
  export function distance(a: string, b: string): number | null;
}
