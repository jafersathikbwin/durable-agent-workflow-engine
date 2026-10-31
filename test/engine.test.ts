import { afterAll, describe, expect, it } from 'vitest';
import {
  backoffMs,
  Client,
  DeterminismError,
  MemoryStore,
  replay,
  Worker,
  type ActivityFn,
  type Store,
  type WorkflowFn,
} from '../src/index.js';
import { PostgresStore } from '../src/postgres-store.js';

const url = process.env.DATABASE_URL;
const pgStore = url ? new PostgresStore(url) : undefined;
if (pgStore) await pgStore.migrate();

const backends: Array<[string, () => Store]> = [['memory', () => new MemoryStore()]];
if (pgStore) backends.push(['postgres', () => pgStore]);

let counter = 0;

for (const [name, makeStore] of backends) {
  describe(`engine (${name})`, () => {
    // A unique queue per test keeps tests isolated in a shared database.
    function setup(
      workflows: Record<string, WorkflowFn>,
      activities: Record<string, ActivityFn> = {},
    ) {
      const time = { now: 1_000_000 };
      const now = () => time.now;
      const store = makeStore();
      const queue = `q-${Date.now()}-${++counter}`;
      const client = new Client(store, now);
      const newWorker = () =>
        new Worker({ store, queue, workflows, activities, now, random: () => 0, leaseMs: 30_000 });
      const worker = newWorker();
      const run = async (w = worker) => {
        for (let i = 0; i < 200 && (await w.runOnce()); i++);
      };
      const start = (type: string, input: unknown = null) => client.start(type, input, { queue });
      const types = async (id: string) => (await store.history(id)).map((e) => e.type);
      return { time, store, client, worker, newWorker, run, start, types, queue };
    }

    it('runs activities in order and completes', async () => {
      const t = setup(
        { w: async (ctx, n: number) => ctx.activity('double', await ctx.activity('double', n)) },
        { double: async (n: number) => n * 2 },
      );
      const id = await t.start('w', 5);
      await t.run();
      expect(await t.store.get(id)).toMatchObject({ status: 'completed', result: 20 });
    });

    it('replays deterministically', async () => {
      const w: WorkflowFn = async (ctx) => {
        const a = ctx.random();
        const t0 = ctx.now();
        const b = await ctx.activity('id', a);
        return [a, b, t0];
      };
      const t = setup({ w }, { id: async (x) => x });
      const id = await t.start('w');
      await t.run();
      const done = await replay(id, w, await t.store.history(id));
      expect(done.commands).toEqual([]);
      expect(done.outcome).toEqual({
        status: 'completed',
        result: (await t.store.get(id))?.result,
      });
    });

    it('detects a determinism violation', async () => {
      const t = setup({ w: async (ctx) => ctx.activity('a') }, { a: async () => 1 });
      const id = await t.start('w');
      await t.run();
      const history = await t.store.history(id);
      await expect(replay(id, async (ctx) => ctx.activity('b'), history)).rejects.toThrow(
        DeterminismError,
      );
      await expect(replay(id, async () => 1, history)).rejects.toThrow(DeterminismError);
    });

    it('resumes after a crash without re-running completed steps', async () => {
      const calls: string[] = [];
      const t = setup(
        {
          w: async (ctx) => {
            await ctx.activity('one');
            await ctx.activity('two');
          },
        },
        {
          one: async () => void calls.push('one'),
          two: async () => void calls.push('two'),
        },
      );
      const id = await t.start('w');
      await t.worker.runOnce(); // decide: schedule "one"
      await t.worker.runOnce(); // run "one"
      await t.worker.runOnce(); // decide: schedule "two"
      await t.store.claim(t.queue, t.time.now, 30_000); // a worker takes "two", then dies
      const other = t.newWorker();
      expect(await other.runOnce()).toBe(false); // lease still held
      t.time.now += 30_001;
      await t.run(other);
      expect((await t.store.get(id))?.status).toBe('completed');
      expect(calls).toEqual(['one', 'two']);
    });

    it('retries with backoff and keeps the idempotency key', async () => {
      const keys: string[] = [];
      const t = setup(
        { w: async (ctx) => ctx.activity('flaky') },
        {
          flaky: async (_i, c) => {
            keys.push(c.idempotencyKey);
            if (c.attempt < 3) throw new Error('boom');
            return 'ok';
          },
        },
      );
      const id = await t.start('w');
      await t.run();
      expect(keys.length).toBe(1);
      t.time.now += 500; // first backoff with random()=0 is 500 ms
      await t.run();
      expect(keys.length).toBe(2);
      t.time.now += 1000;
      await t.run();
      expect((await t.store.get(id))?.result).toBe('ok');
      expect(new Set(keys).size).toBe(1);
    });

    it('caps backoff', () => {
      const p = { maxAttempts: 9, initialMs: 1000, factor: 2, maxMs: 5000 };
      expect(backoffMs(1, p, () => 1)).toBe(1000);
      expect(backoffMs(9, p, () => 1)).toBe(5000);
    });

    it('times out a hung activity', async () => {
      const t = setup(
        {
          w: async (ctx) =>
            ctx.activity('hang', null, { timeoutMs: 20, retry: { maxAttempts: 1 } }),
        },
        { hang: () => new Promise(() => {}) },
      );
      const id = await t.start('w');
      await t.run();
      expect(await t.store.get(id)).toMatchObject({ status: 'failed', error: 'activity timeout' });
    });

    it('runs saga compensations in reverse order', async () => {
      const calls: string[] = [];
      const record = (n: string) => async () => void calls.push(n);
      const t = setup(
        {
          w: async (ctx) => {
            await ctx.activity('a');
            ctx.addCompensation(() => ctx.activity('undoA'));
            await ctx.activity('b');
            ctx.addCompensation(() => ctx.activity('undoB'));
            await ctx.activity('fail', null, { retry: { maxAttempts: 1 } });
          },
        },
        {
          a: record('a'),
          b: record('b'),
          undoA: record('undoA'),
          undoB: record('undoB'),
          fail: async () => {
            throw new Error('no stock');
          },
        },
      );
      const id = await t.start('w');
      await t.run();
      expect(calls).toEqual(['a', 'b', 'undoB', 'undoA']);
      expect(await t.store.get(id)).toMatchObject({ status: 'failed', error: 'no stock' });
    });

    it('waits on a durable timer', async () => {
      const t = setup({ w: async (ctx) => ctx.sleep(60_000) });
      const id = await t.start('w');
      await t.run();
      expect((await t.store.get(id))?.status).toBe('running');
      t.time.now += 60_000;
      await t.run(t.newWorker());
      expect((await t.store.get(id))?.status).toBe('completed');
    });

    it('handles signals, queries and signal timeouts', async () => {
      const w: WorkflowFn = async (ctx) => {
        let state = 'waiting';
        ctx.setQuery('state', () => state);
        const first = await ctx.waitSignal<string>('go');
        state = 'got go';
        const second = await ctx.waitSignal('never', 1000);
        return [first, second ?? 'timed out'];
      };
      const t = setup({ w });
      const id = await t.start('w');
      await t.run();
      expect(await t.client.query(id, w, 'state')).toBe('waiting');
      await t.client.signal(id, 'go', 'yes');
      await t.run();
      expect(await t.client.query(id, w, 'state')).toBe('got go');
      t.time.now += 1000;
      await t.run();
      expect((await t.store.get(id))?.result).toEqual(['yes', 'timed out']);
    });

    it('cancels and compensates', async () => {
      const calls: string[] = [];
      const t = setup(
        {
          w: async (ctx) => {
            ctx.addCompensation(() => ctx.activity('undo'));
            await ctx.sleep(60_000);
          },
        },
        { undo: async () => void calls.push('undo') },
      );
      const id = await t.start('w');
      await t.run();
      await t.client.cancel(id);
      await t.run();
      expect((await t.store.get(id))?.status).toBe('cancelled');
      expect(calls).toEqual(['undo']);
    });

    it('rejects a stale worker', async () => {
      const t = setup({ w: async () => 1 });
      const id = await t.start('w');
      const stale = (await t.store.claim(t.queue, t.time.now, 100))!;
      t.time.now += 101;
      await t.store.claim(t.queue, t.time.now, 100);
      const res = await t.store.commit({
        workflowId: id,
        now: t.time.now,
        lock: { taskId: stale.id, token: stale.lockToken! },
      });
      expect(res).toBe('lost_lock');
    });

    it('never hands one task to two workers', async () => {
      const t = setup({ w: async () => 1 });
      await t.start('w');
      const claims = await Promise.all(
        [1, 2, 3, 4].map(() => t.store.claim(t.queue, t.time.now, 100)),
      );
      expect(claims.filter(Boolean).length).toBe(1);
    });

    it('starts a workflow id only once', async () => {
      const t = setup({ w: async () => 1 });
      const opts = { id: `same-${t.queue}`, queue: t.queue };
      await t.client.start('w', 1, opts);
      await t.client.start('w', 2, opts);
      expect(await t.types(opts.id)).toEqual(['WorkflowStarted']);
    });
  });
}

afterAll(async () => {
  await pgStore?.close();
});
