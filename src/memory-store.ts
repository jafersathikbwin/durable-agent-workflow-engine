import { randomUUID } from 'node:crypto';
import type { Commit, CommitResult, CreateResult, Leadership, Store } from './store.js';
import type { EventData, HistoryEvent, Task, WorkflowRecord } from './types.js';

type Row = Task & { lockedUntil: number };

const copy = <T>(v: T): T => (v === undefined ? v : (JSON.parse(JSON.stringify(v)) as T));

export class MemoryStore implements Store {
  private workflows = new Map<string, WorkflowRecord>();
  private events = new Map<string, HistoryEvent[]>();
  private tasks = new Map<string, Row>();

  private windows = new Map<string, { start: number; end: number; count: number }>();
  private leaders = new Set<string>();

  async create(
    wf: WorkflowRecord,
    first: EventData,
    task: Task,
    now: number,
    maxRunning?: number,
  ): Promise<CreateResult> {
    if (this.workflows.has(wf.id)) return 'exists';
    if (maxRunning !== undefined) {
      const running = [...this.workflows.values()].filter(
        (w) => w.tenant === wf.tenant && w.status === 'running',
      );
      if (running.length >= maxRunning) return 'quota';
    }
    this.workflows.set(wf.id, copy(wf));
    this.events.set(wf.id, [copy({ ...first, at: now })]);
    this.tasks.set(task.id, { ...copy(task), lockedUntil: 0 });
    return 'created';
  }

  async list(tenant: string, limit: number): Promise<WorkflowRecord[]> {
    const own = [...this.workflows.values()].filter((w) => w.tenant === tenant);
    return copy(own.reverse().slice(0, limit));
  }

  async consume(key: string, limit: number, windowMs: number, now: number): Promise<boolean> {
    const start = now - (now % windowMs);
    let w = this.windows.get(key);
    if (!w || w.start !== start) {
      w = { start, end: start + windowMs, count: 0 };
      this.windows.set(key, w);
    }
    return ++w.count <= limit;
  }

  async prune(before: number): Promise<void> {
    for (const [key, w] of this.windows) if (w.end < before) this.windows.delete(key);
  }

  async tryLead(name: string): Promise<Leadership | undefined> {
    if (this.leaders.has(name)) return undefined;
    this.leaders.add(name);
    let held = true;
    return {
      alive: async () => held,
      release: async () => {
        if (held) this.leaders.delete(name);
        held = false;
      },
    };
  }

  async stats(now: number) {
    return {
      running: [...this.workflows.values()].filter((w) => w.status === 'running').length,
      readyTasks: [...this.tasks.values()].filter((t) => t.visibleAt <= now).length,
    };
  }

  async get(id: string): Promise<WorkflowRecord | undefined> {
    return copy(this.workflows.get(id));
  }

  async history(id: string): Promise<HistoryEvent[]> {
    return copy(this.events.get(id) ?? []);
  }

  async commit(c: Commit): Promise<CommitResult> {
    const wf = this.workflows.get(c.workflowId);
    const log = this.events.get(c.workflowId);
    if (!wf || !log) return 'not_found';
    if (c.lock && this.tasks.get(c.lock.taskId)?.lockToken !== c.lock.token) return 'lost_lock';
    if (wf.status !== 'running') return 'closed';
    if (c.expectedLength !== undefined && log.length !== c.expectedLength) return 'conflict';

    for (const e of c.events ?? []) log.push(copy({ ...e, at: c.now }));
    for (const t of c.newTasks ?? []) this.tasks.set(t.id, { ...copy(t), lockedUntil: 0 });
    if (c.deleteTaskId) this.tasks.delete(c.deleteTaskId);
    if (c.retryTask) {
      const t = this.tasks.get(c.retryTask.id);
      if (t)
        Object.assign(t, {
          visibleAt: c.retryTask.visibleAt,
          lockedUntil: 0,
          lockToken: undefined,
        });
    }
    if (c.close) {
      Object.assign(wf, copy(c.close));
      for (const [id, t] of this.tasks) if (t.workflowId === wf.id) this.tasks.delete(id);
    }
    return 'ok';
  }

  async claim(queue: string, now: number, leaseMs: number): Promise<Task | undefined> {
    const next = [...this.tasks.values()]
      .filter((t) => t.queue === queue && t.visibleAt <= now && t.lockedUntil <= now)
      .sort((a, b) => a.visibleAt - b.visibleAt)[0];
    if (!next) return undefined;
    next.lockToken = randomUUID();
    next.lockedUntil = now + leaseMs;
    next.attempt += 1;
    const { lockedUntil: _ignored, ...task } = next;
    return copy(task);
  }

  async heartbeat(taskId: string, token: string, now: number, leaseMs: number): Promise<boolean> {
    const t = this.tasks.get(taskId);
    if (!t || t.lockToken !== token) return false;
    t.lockedUntil = now + leaseMs;
    return true;
  }
}
