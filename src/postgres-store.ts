import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { log } from './log.js';
import type { Commit, CommitResult, CreateResult, Leadership, Store } from './store.js';
import type { EventData, HistoryEvent, Task, WorkflowRecord } from './types.js';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS workflows (
  id text PRIMARY KEY, tenant text NOT NULL, type text NOT NULL, queue text NOT NULL,
  status text NOT NULL, result jsonb, error text, length int NOT NULL);
CREATE TABLE IF NOT EXISTS events (
  workflow_id text NOT NULL REFERENCES workflows(id), idx int NOT NULL, data jsonb NOT NULL,
  PRIMARY KEY (workflow_id, idx));
CREATE TABLE IF NOT EXISTS tasks (
  id text PRIMARY KEY, workflow_id text NOT NULL REFERENCES workflows(id), queue text NOT NULL,
  data jsonb NOT NULL, attempt int NOT NULL, visible_at bigint NOT NULL,
  locked_until bigint NOT NULL DEFAULT 0, lock_token text);
CREATE INDEX IF NOT EXISTS tasks_ready ON tasks (queue, visible_at);
ALTER TABLE workflows ADD COLUMN IF NOT EXISTS created_at bigint NOT NULL DEFAULT 0;
CREATE INDEX IF NOT EXISTS workflows_tenant ON workflows (tenant, status);
CREATE TABLE IF NOT EXISTS rate_windows (
  key text NOT NULL, start bigint NOT NULL, ends bigint NOT NULL, count int NOT NULL,
  PRIMARY KEY (key, start));
`;

export class PostgresStore implements Store {
  private pool: pg.Pool;

  constructor(url: string) {
    this.pool = new pg.Pool({ connectionString: url });
    // Without a listener, an error on an idle client would crash the process.
    this.pool.on('error', (err) => log.error({ err }, 'idle database client failed'));
  }

  async migrate(): Promise<void> {
    await this.tx(async (c) => {
      // Serialise concurrent migrations from several processes.
      await c.query('SELECT pg_advisory_xact_lock(727272)');
      await c.query(SCHEMA);
    });
  }

  async close(): Promise<void> {
    await this.pool.end();
  }

  private async tx<T>(fn: (c: pg.PoolClient) => Promise<T>): Promise<T> {
    const client = await this.pool.connect();
    let broken = false;
    try {
      await client.query('BEGIN');
      const out = await fn(client);
      await client.query('COMMIT');
      return out;
    } catch (e) {
      // A dead connection cannot roll back: keep the original error and drop the client.
      await client.query('ROLLBACK').catch(() => (broken = true));
      throw e;
    } finally {
      client.release(broken);
    }
  }

  private async insertTask(c: pg.PoolClient, t: Task): Promise<void> {
    await c.query(
      `INSERT INTO tasks (id, workflow_id, queue, data, attempt, visible_at)
       VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT (id) DO NOTHING`,
      [t.id, t.workflowId, t.queue, JSON.stringify(t), t.attempt, t.visibleAt],
    );
  }

  private async append(
    c: pg.PoolClient,
    id: string,
    from: number,
    now: number,
    events: EventData[],
  ) {
    for (const [i, e] of events.entries()) {
      await c.query('INSERT INTO events (workflow_id, idx, data) VALUES ($1,$2,$3)', [
        id,
        from + i,
        JSON.stringify({ ...e, at: now }),
      ]);
    }
  }

  async create(
    wf: WorkflowRecord,
    first: EventData,
    task: Task,
    now: number,
    maxRunning?: number,
  ): Promise<CreateResult> {
    return this.tx(async (c): Promise<CreateResult> => {
      if (maxRunning !== undefined) {
        // One start at a time per tenant, so the quota cannot be overshot.
        await c.query('SELECT pg_advisory_xact_lock(1, hashtext($1))', [wf.tenant]);
        const existing = await c.query('SELECT 1 FROM workflows WHERE id=$1', [wf.id]);
        if (existing.rowCount) return 'exists';
        const { rows } = await c.query(
          "SELECT count(*)::int AS n FROM workflows WHERE tenant=$1 AND status='running'",
          [wf.tenant],
        );
        if (rows[0].n >= maxRunning) return 'quota';
      }
      const res = await c.query(
        `INSERT INTO workflows (id, tenant, type, queue, status, length, created_at)
         VALUES ($1,$2,$3,$4,$5,1,$6) ON CONFLICT (id) DO NOTHING`,
        [wf.id, wf.tenant, wf.type, wf.queue, wf.status, now],
      );
      if (res.rowCount === 0) return 'exists';
      await this.append(c, wf.id, 0, now, [first]);
      await this.insertTask(c, task);
      return 'created';
    });
  }

  async list(tenant: string, limit: number): Promise<WorkflowRecord[]> {
    const { rows } = await this.pool.query(
      `SELECT id, tenant, type, queue, status, result, error FROM workflows
       WHERE tenant=$1 ORDER BY created_at DESC LIMIT $2`,
      [tenant, limit],
    );
    return rows.map((r: any) => ({
      ...r,
      result: r.result ?? undefined,
      error: r.error ?? undefined,
    }));
  }

  async consume(key: string, limit: number, windowMs: number, now: number): Promise<boolean> {
    const start = now - (now % windowMs);
    const { rows } = await this.pool.query(
      `INSERT INTO rate_windows (key, start, ends, count) VALUES ($1,$2,$3,1)
       ON CONFLICT (key, start) DO UPDATE SET count = rate_windows.count + 1
       RETURNING count`,
      [key, start, start + windowMs],
    );
    return rows[0].count <= limit;
  }

  async prune(before: number): Promise<void> {
    await this.pool.query('DELETE FROM rate_windows WHERE ends < $1', [before]);
  }

  async tryLead(name: string): Promise<Leadership | undefined> {
    // A session-level advisory lock lives as long as this dedicated connection.
    const client = await this.pool.connect();
    let held = false;
    try {
      const { rows } = await client.query('SELECT pg_try_advisory_lock(2, hashtext($1)) AS ok', [
        name,
      ]);
      held = rows[0].ok;
    } finally {
      if (!held) client.release();
    }
    if (!held) return undefined;
    const lost = () => (held = false);
    client.on('error', lost);
    const release = async () => {
      client.removeListener('error', lost);
      held = false;
      // Destroying the connection always frees the lock.
      client.release(true);
    };
    let released = false;
    return {
      alive: async () => {
        if (!held) return false;
        return client.query('SELECT 1').then(
          () => true,
          () => false,
        );
      },
      release: async () => {
        if (released) return;
        released = true;
        await release();
      },
    };
  }

  async stats(now: number) {
    const { rows } = await this.pool.query(
      `SELECT (SELECT count(*)::int FROM workflows WHERE status='running') AS running,
              (SELECT count(*)::int FROM tasks WHERE visible_at <= $1) AS ready`,
      [now],
    );
    return { running: rows[0].running as number, readyTasks: rows[0].ready as number };
  }

  async get(id: string): Promise<WorkflowRecord | undefined> {
    const { rows } = await this.pool.query(
      'SELECT id, tenant, type, queue, status, result, error FROM workflows WHERE id=$1',
      [id],
    );
    const r = rows[0];
    if (!r) return undefined;
    return { ...r, result: r.result ?? undefined, error: r.error ?? undefined };
  }

  async history(id: string): Promise<HistoryEvent[]> {
    const { rows } = await this.pool.query(
      'SELECT data FROM events WHERE workflow_id=$1 ORDER BY idx',
      [id],
    );
    return rows.map((r) => r.data as HistoryEvent);
  }

  async commit(x: Commit): Promise<CommitResult> {
    return this.tx(async (c): Promise<CommitResult> => {
      const wf = (
        await c.query('SELECT status, length FROM workflows WHERE id=$1 FOR UPDATE', [x.workflowId])
      ).rows[0];
      if (!wf) return 'not_found';
      if (x.lock) {
        const held = await c.query('SELECT 1 FROM tasks WHERE id=$1 AND lock_token=$2 FOR UPDATE', [
          x.lock.taskId,
          x.lock.token,
        ]);
        if (held.rowCount === 0) return 'lost_lock';
      }
      if (wf.status !== 'running') return 'closed';
      if (x.expectedLength !== undefined && wf.length !== x.expectedLength) return 'conflict';

      const events = x.events ?? [];
      await this.append(c, x.workflowId, wf.length, x.now, events);
      await c.query('UPDATE workflows SET length = length + $2 WHERE id=$1', [
        x.workflowId,
        events.length,
      ]);
      for (const t of x.newTasks ?? []) await this.insertTask(c, t);
      if (x.deleteTaskId) await c.query('DELETE FROM tasks WHERE id=$1', [x.deleteTaskId]);
      if (x.retryTask) {
        await c.query(
          'UPDATE tasks SET visible_at=$2, locked_until=0, lock_token=NULL WHERE id=$1',
          [x.retryTask.id, x.retryTask.visibleAt],
        );
      }
      if (x.close) {
        await c.query('UPDATE workflows SET status=$2, result=$3, error=$4 WHERE id=$1', [
          x.workflowId,
          x.close.status,
          JSON.stringify(x.close.result ?? null),
          x.close.error ?? null,
        ]);
        await c.query('DELETE FROM tasks WHERE workflow_id=$1', [x.workflowId]);
      }
      return 'ok';
    });
  }

  async claim(queue: string, now: number, leaseMs: number): Promise<Task | undefined> {
    const token = randomUUID();
    const { rows } = await this.pool.query(
      `UPDATE tasks SET lock_token=$3, locked_until=$4, attempt=attempt+1
       WHERE id = (
         SELECT id FROM tasks WHERE queue=$1 AND visible_at <= $2 AND locked_until <= $2
         ORDER BY visible_at FOR UPDATE SKIP LOCKED LIMIT 1)
       RETURNING data, attempt`,
      [queue, now, token, now + leaseMs],
    );
    const r = rows[0];
    return r ? { ...(r.data as Task), attempt: r.attempt, lockToken: token } : undefined;
  }

  async heartbeat(taskId: string, token: string, now: number, leaseMs: number): Promise<boolean> {
    const res = await this.pool.query(
      'UPDATE tasks SET locked_until=$3 WHERE id=$1 AND lock_token=$2',
      [taskId, token, now + leaseMs],
    );
    return res.rowCount === 1;
  }
}
