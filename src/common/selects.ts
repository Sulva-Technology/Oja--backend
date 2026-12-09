import { Prisma } from '@prisma/client';

/** The only user fields another party may see. Never `select` password/2FA/e-mail of a counterpart. */
export const counterpartSelect = { id: true, name: true } satisfies Prisma.UserSelect;

export const pageParams = (page?: number, limit?: number, maxLimit = 100) => {
  const take = Math.min(Math.max(Number(limit) || 20, 1), maxLimit);
  const current = Math.max(Number(page) || 1, 1);
  return { take, skip: (current - 1) * take, page: current };
};
