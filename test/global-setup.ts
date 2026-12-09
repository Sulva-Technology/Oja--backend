import { execSync } from 'child_process';

/** Apply the real migrations to the test database (also proves they apply cleanly from scratch). */
export default async function globalSetup() {
  const url = process.env.TEST_DATABASE_URL || 'postgresql://postgres@localhost:5433/oja_test';
  execSync('npx prisma migrate reset --force --skip-generate --skip-seed', { env: { ...process.env, DATABASE_URL: url }, stdio: 'pipe' });
}
