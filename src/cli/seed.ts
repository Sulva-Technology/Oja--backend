import { PrismaClient } from '@prisma/client';
import '../config';

// Safe to run more than once: existing categories keep whatever an admin changed.
const categories: [string, string][] = [
  ['Cleaning', '🧹'], ['Plumbing', '🔧'], ['Electrical', '⚡'], ['Handyman', '🛠️'], ['Landscaping', '🌿'],
  ['Moving Help', '📦'], ['Painting', '🎨'], ['Assembly', '🪑'], ['Tutoring', '📚'], ['Events', '📸'],
  ['Beauty', '💇'], ['Tech Help', '💻'], ['Auto Repair', '🚗'], ['Design', '✏️'],
];

async function main() {
  const prisma = new PrismaClient();
  for (const [name, icon] of categories) {
    await prisma.serviceCategory.upsert({ where: { name }, update: {}, create: { name, icon } });
  }
  console.log(`${categories.length} service categories are ready`);
  await prisma.$disconnect();
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
