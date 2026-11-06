// Kills random workers with SIGKILL during a run, then checks nothing was lost or duplicated.
import { harness } from './harness.js';
import { spawnWorker, STEPS } from './lib.js';

const COUNT = Number(process.env.COUNT ?? 1000);
const h = await harness(COUNT, 3, 50);

let kills = 0;
const killer = setInterval(() => {
  const i = Math.floor(Math.random() * h.pool.length);
  h.pool[i]!.kill('SIGKILL');
  h.pool[i] = spawnWorker(h.env);
  kills++;
}, 1000);
await h.waitAll(180_000);
clearInterval(killer);

let lost = 0;
let duplicated = 0;
for (const id of h.ids) {
  const wf = await h.store.get(id);
  const history = await h.store.history(id);
  if (wf?.status !== 'completed') lost++;
  const done = history.filter((e) => e.type === 'ActivityCompleted').map((e) => e.seq);
  const closed = history.filter((e) => e.type === 'WorkflowCompleted').length;
  if (closed > 1 || done.length !== new Set(done).size) duplicated++;
}
const keys = h.ids.flatMap((id) => STEPS.map((_, i) => `${id}:${i + 1}`));
const count = async (table: string) =>
  (await h.db.query(`SELECT count(*)::int AS n FROM ${table} WHERE key = ANY($1)`, [keys])).rows[0]
    .n as number;
const effects = await count('bench_effects');
const runs = await count('bench_runs');
await h.close();

const passed = lost === 0 && duplicated === 0 && effects === keys.length;
console.log({
  workflows: COUNT,
  workerKills: kills,
  notCompleted: lost,
  duplicatedHistory: duplicated,
  expectedEffects: keys.length,
  uniqueEffects: effects,
  activityExecutions: runs,
  result: passed ? 'PASS' : 'FAIL',
});
process.exit(passed ? 0 : 1);
