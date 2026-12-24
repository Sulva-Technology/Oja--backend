/** The only user fields other people are ever shown. */
export const personSelect = { id: true, name: true, avatarFileId: true } as const;

export type Person = { id: string; name: string; avatarFileId: string | null };

/** "Sarah Jenkins" -> "Sarah J." for people who have no booking together yet. */
export function shortName(name: string): string {
  const [first, ...rest] = name.trim().split(/\s+/);
  const last = rest.at(-1);
  return last ? `${first} ${last[0].toUpperCase()}.` : first;
}

export const toPerson = (p: Person) => ({ id: p.id, name: p.name, avatarFileId: p.avatarFileId });
export const toPublicPerson = (p: Person) => ({ ...toPerson(p), name: shortName(p.name) });

export const dollars = (cents: number) =>
  (cents / 100).toLocaleString('en-US', { style: 'currency', currency: 'USD' });
