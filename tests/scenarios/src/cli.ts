import { writeFileSync } from 'node:fs';
import { AssertionFailure, http, login, makeCtx, seedSynthetic, setupExam } from './lib';
import { SCENARIOS } from './scenarios';

/**
 * Scenario runner.
 *   npm run scenario -- list
 *   npm run scenario -- run 1            (or: run 1,2,10  |  run all)
 *   npm run scenario -- run all --seed 42 --cards 1200 --candidates 8000
 *   npm run scenario -- setup-demo
 * Each scenario drives the RUNNING system over its public HTTP interfaces, injects faults (gateway switches, network
 * failures, killing a worker container), waits for the asynchronous flow to settle, then asserts the invariants through the
 * services' own /admin/invariants checks. Exit code: 0 all passed, 1 any failure, 2 usage/environment error.
 * Seeds make runs repeatable: the same --seed produces the same synthetic data, sheet contents and fault pattern.
 */
function parse(argv: string[]) {
  const flags: Record<string, string> = {};
  const rest: string[] = [];
  for (let i = 0; i < argv.length; i++) { const a = argv[i]!; if (a.startsWith('--')) flags[a.slice(2)] = argv[++i] ?? 'true'; else rest.push(a); }
  return { cmd: rest[0] ?? 'list', arg: rest[1], flags };
}

async function main(): Promise<number> {
  const { cmd, arg, flags } = parse(process.argv.slice(2));
  const seed = Number(flags['seed'] ?? 42);
  const stamp = () => new Date().toISOString().slice(11, 19);
  const logLines: string[] = [];
  const log = (m: string) => { const line = `[${stamp()}]   ${m}`; logLines.push(line); console.log(line); };
  const ctx = makeCtx({ seed, cards: flags['cards'] ? Number(flags['cards']) : undefined, candidates: flags['candidates'] ? Number(flags['candidates']) : undefined, log });

  if (cmd === 'list') {
    for (const s of SCENARIOS) console.log(`  ${String(s.id).padStart(2)}  ${s.name}   [${s.invariants}]`);
    return 0;
  }
  if (cmd === 'setup-demo') {
    const fx = await setupExam(ctx, { districts: 4, centresPerDistrict: 2, shifts: 3, seatsPerCentreShift: 100 });
    console.log(`Demo exam created: ${fx.examId} (${fx.totalSeats} seats). It is now selectable in the application form.`);
    return 0;
  }
  if (cmd !== 'run' || !arg) { console.error('usage: scenario list | run <id[,id]|all> [--seed N] [--cards N] [--candidates N] | setup-demo'); return 2; }

  const wanted = arg === 'all' ? SCENARIOS : SCENARIOS.filter((s) => arg.split(',').map(Number).includes(s.id));
  if (!wanted.length) { console.error(`no such scenario: ${arg}`); return 2; }

  try { await http('GET', `${ctx.urls.app}/ready`); await login(ctx, 'exam'); } catch (e) {
    console.error(`BLOCKED: cannot reach/log in to the platform (${(e as Error).message}). Start it with: docker compose up -d --build`);
    return 2;
  }

  const results: Array<{ id: number; name: string; status: 'PASSED' | 'FAILED'; seconds: number; error?: string; log: string[] }> = [];
  for (const s of wanted) {
    console.log(`\n=== Scenario ${s.id}: ${s.name} (seed ${seed}) ===`);
    const start = Date.now();
    const before = logLines.length;
    try {
      await s.run(ctx);
      results.push({ id: s.id, name: s.name, status: 'PASSED', seconds: (Date.now() - start) / 1000, log: logLines.slice(before) });
      console.log(`--- PASSED (${((Date.now() - start) / 1000).toFixed(1)}s)`);
    } catch (e) {
      const msg = e instanceof AssertionFailure ? e.message : `${(e as Error).name}: ${(e as Error).message}`;
      results.push({ id: s.id, name: s.name, status: 'FAILED', seconds: (Date.now() - start) / 1000, error: msg, log: logLines.slice(before) });
      console.log(`--- FAILED: ${msg}`);
    }
  }

  console.log('\nSummary');
  for (const r of results) console.log(`  ${r.status === 'PASSED' ? 'PASS' : 'FAIL'}  #${r.id}  ${r.name}  (${r.seconds.toFixed(1)}s)${r.error ? `\n        ${r.error}` : ''}`);
  writeFileSync('tests/scenarios/last-run.json', JSON.stringify({ seed, at: new Date().toISOString(), results }, null, 2));
  return results.every((r) => r.status === 'PASSED') ? 0 : 1;
}

main().then((code) => process.exit(code), (e) => { console.error(e); process.exit(2); });
void seedSynthetic;
