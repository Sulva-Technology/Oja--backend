/**
 * Idempotent bootstrap: default service categories + (optionally) the first super admin.
 *   dev:   npm run seed
 *   prod:  node dist/seed.js        (ADMIN_EMAIL / ADMIN_PASSWORD from the environment)
 * Safe to run on every deploy: existing rows are left untouched.
 */
import { PrismaClient } from '@prisma/client';
import * as bcrypt from 'bcrypt';

const CATEGORIES = [
  { name: 'Cleaning', icon: '🧹', description: 'Home, office and post-event cleaning' },
  { name: 'Plumbing', icon: '🔧', description: 'Leaks, pipes, taps, water heaters and drainage' },
  { name: 'Electrical', icon: '⚡', description: 'Wiring, fittings, inverters and generator hookups' },
  { name: 'Handyman', icon: '🛠️', description: 'Repairs, assembly and odd jobs' },
  { name: 'Landscaping', icon: '🌿', description: 'Gardening, lawn care and compound upkeep' },
  { name: 'Painting', icon: '🎨', description: 'Interior and exterior painting and POP finishing' },
  { name: 'Carpentry', icon: '🪚', description: 'Furniture, doors, wardrobes and woodwork' },
  { name: 'AC & Appliance Repair', icon: '❄️', description: 'Air conditioners, fridges, washing machines and more' },
  { name: 'Moving & Delivery', icon: '🚚', description: 'House moves, haulage and errands' },
];

async function main() {
  const prisma = new PrismaClient();
  try {
    for (const c of CATEGORIES) {
      await prisma.serviceCategory.upsert({ where: { name: c.name }, create: c, update: {} });
    }
    console.log(`Seeded ${CATEGORIES.length} categories`);

    const email = process.env.ADMIN_EMAIL?.trim().toLowerCase();
    const password = process.env.ADMIN_PASSWORD;
    if (email && password) {
      const existing = await prisma.user.findUnique({ where: { email } });
      if (existing) {
        console.log(`Admin ${email} already exists — left unchanged`);
      } else {
        if (!/^(?=.*[A-Za-z])(?=.*\d).{12,72}$/.test(password)) throw new Error('ADMIN_PASSWORD must be 12–72 characters with at least one letter and one number');
        await prisma.user.create({
          data: { email, name: process.env.ADMIN_NAME || 'Oja Admin', password: await bcrypt.hash(password, 12), role: 'admin', emailVerifiedAt: new Date(), adminProfile: { create: { permissionTier: 'super_admin' } } },
        });
        console.log(`Created super admin ${email}. Enable 2FA from the admin portal after first sign-in.`);
      }
    } else {
      console.log('ADMIN_EMAIL/ADMIN_PASSWORD not set — no admin created');
    }
  } finally {
    await prisma.$disconnect();
  }
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
