import { PrismaClient } from '@prisma/client';
import * as bcrypt from 'bcrypt';
import '../config';
import { referralCode } from '../common/crypto';

/** Creates the first super admin: ADMIN_EMAIL=... ADMIN_NAME=... ADMIN_PASSWORD=... npm run admin:create */
async function main() {
  const email = process.env.ADMIN_EMAIL?.trim().toLowerCase();
  const name = process.env.ADMIN_NAME?.trim() || 'Admin';
  const password = process.env.ADMIN_PASSWORD ?? '';
  if (!email?.includes('@')) throw new Error('Set ADMIN_EMAIL');
  if (password.length < 12 || password.length > 72) throw new Error('Set ADMIN_PASSWORD to 12 to 72 characters');

  const prisma = new PrismaClient();
  try {
    if (await prisma.user.findUnique({ where: { email } })) throw new Error(`${email} already has an account`);
    await prisma.user.create({
      data: {
        email, name, role: 'admin', passwordHash: await bcrypt.hash(password, 12), emailVerifiedAt: new Date(),
        referralCode: referralCode(), adminProfile: { create: { tier: 'super_admin' } },
      },
    });
    console.log(`Super admin ${email} created. Turn on two-factor sign-in under Settings.`);
  } finally {
    await prisma.$disconnect();
  }
}

main().catch((e: Error) => {
  console.error(e.message);
  process.exit(1);
});
