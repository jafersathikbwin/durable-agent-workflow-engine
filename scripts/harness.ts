import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { Client } from '../src/client.js';
import { PostgresStore } from '../src/postgres-store.js';
import { BENCH_SCHEMA, QUEUE, spawnWorker } from './lib.js';

export async function harness(count: number, workers: number, workMs: number) {
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error('DATABASE_URL is required');
  const store = new PostgresStore(url);
  await store.migrate();
  const db = new pg.Pool({ connectionString: url });
  await db.query(BENCH_SCHEMA);

  const queue = `bench-${randomUUID()}`;
  const env = { [QUEUE]: queue, WORK_MS: String(workMs) };
  const pool = Array.from({ length: workers }, () => spawnWorker(env));
  // Give the workers time to boot, so start-up is not measured.
  await new Promise((r) => setTimeout(r, 2000));

  const client = new Client(store);
  const ids: string[] = [];
  for (let i = 0; i < count; i++) ids.push(await client.start('steps', null, { queue }));

  const waitAll = async (timeoutMs: number) => {
    const end = Date.now() + timeoutMs;
    while (Date.now() < end) {
      const { rows } = await db.query(
        "SELECT count(*)::int AS n FROM workflows WHERE queue=$1 AND status='running'",
        [queue],
      );
      if (rows[0].n === 0) return;
      await new Promise((r) => setTimeout(r, 200));
    }
  };

  const close = async () => {
    pool.forEach((p) => p.kill('SIGKILL'));
    await Promise.all([db.end(), store.close()]);
  };
  return { store, db, ids, pool, env, waitAll, close };
}
