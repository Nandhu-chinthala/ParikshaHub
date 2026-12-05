/**
 * Demo seed (fictional data only). Idempotent: safe to run repeatedly.
 * Usage: npm run build && npm run db:seed        (needs DATABASE_URL pointing at the migrated database)
 * Creates one account per role + a demo department. The EXAM itself (districts, centres, shifts) is created through the
 * examination-service API - `npm run scenario -- setup-demo` - and reaches the other services by EVENT.
 */
import { createDb } from '@parikshahub/database';
import { hashPassword } from '@parikshahub/platform';

async function main() {
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error('DATABASE_URL is required');
  const password = process.env.SEED_PASSWORD ?? 'Demo-Passw0rd!x';
  const db = createDb(url);
  const passwordHash = await hashPassword(password);
  const dept = await db.department.upsert({ where: { code: 'HEALTH' }, create: { code: 'HEALTH', name: 'Department of Health (demo)' }, update: {} });

  const staff = [
    ['admin@demo.local', 'SYSTEM_ADMIN'], ['exam@demo.local', 'EXAM_ADMIN'], ['finance@demo.local', 'FINANCE_ADMIN'], ['scan@demo.local', 'SCANNING_OPERATOR'],
    ['evaluator@demo.local', 'EVALUATOR'], ['controller@demo.local', 'CONTROLLER'],
  ] as const;
  for (const [email, role] of staff) await db.user.upsert({ where: { email }, create: { email, role, passwordHash }, update: {} });
  await db.user.upsert({ where: { email: 'dept@demo.local' }, create: { email: 'dept@demo.local', role: 'DEPARTMENT_OFFICER', passwordHash, departmentId: dept.id }, update: {} });

  const candidates = [['candidate@demo.local', 'Asha Verma', 'GENERAL', false], ['waiver@demo.local', 'Ravi Kumar', 'SC', true]] as const;
  for (const [email, fullName, category, waiver] of candidates) {
    const user = await db.user.upsert({ where: { email }, create: { email, role: 'CANDIDATE', passwordHash }, update: {} });
    await db.candidateProfile.upsert({ where: { userId: user.id }, create: { userId: user.id, fullName, dateOfBirth: new Date('2000-01-15T00:00:00Z'), phone: '+919999900001', category, feeWaiverEligible: waiver }, update: {} });
  }
  console.log('Seeded demo accounts (password: SEED_PASSWORD or the documented demo default).');
  await db.$disconnect();
}
main().catch((e) => { console.error(e); process.exit(1); });
