import { spawn, type ChildProcess } from 'node:child_process';
import type pg from 'pg';
import type { ActivityFn } from '../src/worker.js';
import type { WorkflowFn } from '../src/workflow.js';

export const QUEUE = 'BENCH_QUEUE';
export const STEPS = ['a', 'b', 'c'];

export const workflows: Record<string, WorkflowFn> = {
  steps: async (ctx) => {
    // A crash uses up an attempt, so allow many while workers are being killed.
    for (const step of STEPS) await ctx.activity(step, null, { retry: { maxAttempts: 50 } });
  },
};

/** Each step counts every execution but applies its effect once per idempotency key. */
export function activities(db: pg.Pool, workMs: number): Record<string, ActivityFn> {
  const step: ActivityFn = async (_input, ctx) => {
    await db.query('INSERT INTO bench_runs (key) VALUES ($1)', [ctx.idempotencyKey]);
    await new Promise((r) => setTimeout(r, workMs));
    await db.query('INSERT INTO bench_effects (key) VALUES ($1) ON CONFLICT DO NOTHING', [
      ctx.idempotencyKey,
    ]);
    return null;
  };
  return Object.fromEntries(STEPS.map((s) => [s, step]));
}

export const BENCH_SCHEMA = `
CREATE TABLE IF NOT EXISTS bench_runs (key text NOT NULL);
CREATE TABLE IF NOT EXISTS bench_effects (key text PRIMARY KEY);`;

// "--import tsx" keeps one process per worker, so SIGKILL really kills it.
export function spawnWorker(env: Record<string, string>): ChildProcess {
  return spawn(process.execPath, ['--import', 'tsx', 'scripts/chaos-worker.ts'], {
    env: { ...process.env, ...env },
    stdio: ['ignore', 'ignore', 'inherit'],
  });
}
