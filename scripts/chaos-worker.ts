// Worker process used by the chaos and load tests.
import pg from 'pg';
import { PostgresStore } from '../src/postgres-store.js';
import { Worker } from '../src/worker.js';
import { activities, QUEUE, workflows } from './lib.js';

const url = process.env.DATABASE_URL!;
const store = new PostgresStore(url);
const db = new pg.Pool({ connectionString: url });
const acts = activities(db, Number(process.env.WORK_MS ?? 0));
for (let i = 0; i < 4; i++) {
  new Worker({
    store,
    workflows,
    activities: acts,
    queue: process.env[QUEUE]!,
    leaseMs: 2000,
    pollMs: 20,
  }).start();
}
