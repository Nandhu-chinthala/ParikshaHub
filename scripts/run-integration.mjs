// Runs tests/integration against a LIVE stack. Reports BLOCKED (exit 2) - never "passed" - when the stack is down.
import { spawnSync } from 'node:child_process';
const api = process.env.INTEGRATION_API_URL ?? 'http://localhost:4001';
try {
  const r = await fetch(`${api}/ready`, { signal: AbortSignal.timeout(3000) });
  const body = await r.json();
  if (r.status !== 200) throw new Error(`/ready returned ${r.status}: ${JSON.stringify(body)}`);
} catch (e) {
  console.error(`BLOCKED: application-service is not ready at ${api} (${e.message}).`);
  console.error('Start the stack first:  docker compose up -d --build   (Docker is required for infrastructure tests)');
  process.exit(2);
}
const res = spawnSync('npx', ['vitest', 'run', '--config', 'vitest.integration.config.ts'], { stdio: 'inherit', shell: true });
process.exit(res.status ?? 1);
