import type { Store } from './store.js';
import type { EventData, Json, RetryPolicy, Task } from './types.js';
import { workflowTask } from './client.js';
import { metrics } from './metrics.js';
import { traceCarrier, withSpan } from './telemetry.js';
import { replay, type WorkflowFn } from './workflow.js';

export interface ActivityContext {
  /** Same value on every attempt: pass it to external APIs to de-duplicate effects. */
  idempotencyKey: string;
  attempt: number;
  /** Aborted on timeout, heartbeat timeout or lost lease. */
  signal: AbortSignal;
  heartbeat(): void;
}

export type ActivityFn = (input: any, ctx: ActivityContext) => Promise<Json>;

export interface WorkerOptions {
  store: Store;
  workflows: Record<string, WorkflowFn>;
  activities: Record<string, ActivityFn>;
  queue?: string;
  leaseMs?: number;
  pollMs?: number;
  now?: () => number;
  random?: () => number;
  onError?: (error: Error, task?: Task) => void;
}

const DEFAULT_RETRY: RetryPolicy = { maxAttempts: 3, initialMs: 1000, factor: 2, maxMs: 60_000 };

/** Exponential backoff with equal jitter. */
export function backoffMs(attempt: number, p: RetryPolicy, random: () => number = Math.random) {
  const exp = Math.min(p.maxMs, p.initialMs * p.factor ** (attempt - 1));
  return Math.round(exp / 2 + random() * (exp / 2));
}

export class Worker {
  private stopping = false;
  private loop?: Promise<void>;
  private queue: string;
  private leaseMs: number;
  private now: () => number;

  constructor(private o: WorkerOptions) {
    this.queue = o.queue ?? 'default';
    this.leaseMs = o.leaseMs ?? 30_000;
    this.now = o.now ?? Date.now;
  }

  /** Process at most one task. Returns false when nothing is ready. */
  async runOnce(): Promise<boolean> {
    const task = await this.o.store.claim(this.queue, this.now(), this.leaseMs);
    if (!task) return false;
    const done = metrics.taskSeconds.startTimer({ kind: task.kind });
    const attributes = { 'workflow.id': task.workflowId, 'task.attempt': task.attempt };
    try {
      await withSpan(`${task.kind} ${task.name}`.trim(), attributes, task.trace, async () => {
        if (task.kind === 'workflow') await this.runWorkflow(task);
        else if (task.kind === 'timer') await this.fireTimer(task);
        else await this.runActivity(task);
      });
      metrics.tasks.inc({ kind: task.kind, result: 'ok' });
    } catch (e) {
      metrics.tasks.inc({ kind: task.kind, result: 'error' });
      // Leave the task locked; it becomes claimable again when the lease ends.
      this.o.onError?.(e as Error, task);
    } finally {
      done();
    }
    return true;
  }

  start(): void {
    this.stopping = false;
    this.loop = (async () => {
      while (!this.stopping) {
        let busy = false;
        try {
          busy = await this.runOnce();
        } catch (e) {
          this.o.onError?.(e as Error);
        }
        if (!busy) await new Promise((r) => setTimeout(r, this.o.pollMs ?? 200));
      }
    })();
  }

  /** Graceful shutdown: finish the task in hand, take no new ones. */
  async stop(): Promise<void> {
    this.stopping = true;
    await this.loop;
  }

  private lock(task: Task) {
    return { taskId: task.id, token: task.lockToken! };
  }

  private async runWorkflow(task: Task): Promise<void> {
    const wf = await this.o.store.get(task.workflowId);
    // Closing a workflow deletes its tasks, so there is nothing to clean up here.
    if (!wf || wf.status !== 'running') return;
    const fn = this.o.workflows[wf.type];
    if (!fn) throw new Error(`unknown workflow type: ${wf.type}`);

    const history = await this.o.store.history(wf.id);
    // A determinism violation throws here: the workflow stays running until the code is fixed.
    const { commands, outcome } = await replay(wf.id, fn, history);

    const now = this.now();
    const events: EventData[] = [];
    const newTasks: Task[] = [];
    for (const c of commands) {
      const base = {
        id: `${wf.id}:${c.seq}`,
        workflowId: wf.id,
        queue: wf.queue,
        seq: c.seq,
        attempt: 0,
        trace: traceCarrier(),
      };
      if (c.kind === 'activity') {
        events.push({ type: 'ActivityScheduled', seq: c.seq, name: c.name, input: c.input });
        newTasks.push({
          ...base,
          kind: 'activity',
          name: c.name,
          input: c.input,
          options: c.options,
          visibleAt: now,
        });
      } else {
        events.push({ type: 'TimerStarted', seq: c.seq, fireAt: c.fireAt });
        newTasks.push({
          ...base,
          kind: 'timer',
          name: '',
          input: null,
          options: {},
          visibleAt: c.fireAt,
        });
      }
    }

    if (outcome.status === 'completed') {
      events.push({ type: 'WorkflowCompleted', result: outcome.result });
    } else if (outcome.status === 'failed') {
      events.push({ type: 'WorkflowFailed', error: outcome.error });
    } else if (outcome.status === 'cancelled') {
      events.push({ type: 'WorkflowCancelled' });
    }

    const res = await this.o.store.commit({
      workflowId: wf.id,
      now,
      events,
      newTasks,
      deleteTaskId: task.id,
      lock: this.lock(task),
      expectedLength: history.length,
      close:
        outcome.status === 'running'
          ? undefined
          : {
              status: outcome.status,
              result: outcome.status === 'completed' ? outcome.result : undefined,
              error: outcome.status === 'failed' ? outcome.error : undefined,
            },
    });
    if (res === 'ok' && outcome.status !== 'running') {
      metrics.closed.inc({ status: outcome.status });
    }
    // New events arrived while deciding: replay again with the longer history.
    if (res === 'conflict') {
      await this.o.store.commit({
        workflowId: wf.id,
        now,
        retryTask: { id: task.id, visibleAt: now },
        lock: this.lock(task),
      });
    }
  }

  private async finish(task: Task, event: EventData): Promise<void> {
    const now = this.now();
    await this.o.store.commit({
      workflowId: task.workflowId,
      now,
      events: [event],
      newTasks: [workflowTask(task.workflowId, task.queue, now)],
      deleteTaskId: task.id,
      lock: this.lock(task),
    });
  }

  private fireTimer(task: Task): Promise<void> {
    return this.finish(task, { type: 'TimerFired', seq: task.seq });
  }

  private async runActivity(task: Task): Promise<void> {
    const policy = { ...DEFAULT_RETRY, ...task.options.retry };
    // Attempts are counted at claim time, so crash loops are bounded too.
    if (task.attempt > policy.maxAttempts) {
      return this.finish(task, {
        type: 'ActivityFailed',
        seq: task.seq,
        error: 'attempts exhausted (worker crashed)',
      });
    }
    try {
      const result = await this.execute(task);
      await this.finish(task, { type: 'ActivityCompleted', seq: task.seq, result });
    } catch (e) {
      const error = (e as Error).message;
      if (task.attempt >= policy.maxAttempts) {
        return this.finish(task, { type: 'ActivityFailed', seq: task.seq, error });
      }
      metrics.retries.inc({ activity: task.name });
      const now = this.now();
      await this.o.store.commit({
        workflowId: task.workflowId,
        now,
        events: [{ type: 'ActivityAttemptFailed', seq: task.seq, attempt: task.attempt, error }],
        retryTask: { id: task.id, visibleAt: now + backoffMs(task.attempt, policy, this.o.random) },
        lock: this.lock(task),
      });
    }
  }

  private async execute(task: Task): Promise<Json> {
    const fn = this.o.activities[task.name];
    if (!fn) throw new Error(`unknown activity: ${task.name}`);
    const { timeoutMs, heartbeatTimeoutMs } = task.options;
    const abort = new AbortController();
    const timers: NodeJS.Timeout[] = [];
    let beat: NodeJS.Timeout | undefined;

    const aborted = new Promise<never>((_, reject) => {
      abort.signal.addEventListener('abort', () => reject(abort.signal.reason));
    });
    const fail = (message: string) => abort.abort(new Error(message));
    const heartbeat = () => {
      if (!heartbeatTimeoutMs) return;
      clearTimeout(beat);
      beat = setTimeout(() => fail('heartbeat timeout'), heartbeatTimeoutMs);
    };

    if (timeoutMs) timers.push(setTimeout(() => fail('activity timeout'), timeoutMs));
    heartbeat();
    // Keep the lease alive while this process is healthy.
    timers.push(
      setInterval(
        () => {
          this.o.store
            .heartbeat(task.id, task.lockToken!, this.now(), this.leaseMs)
            .then((ok) => ok || fail('lease lost'))
            .catch((e: Error) => this.o.onError?.(e, task));
        },
        Math.max(10, this.leaseMs / 3),
      ),
    );

    try {
      return await Promise.race([
        fn(task.input, {
          idempotencyKey: `${task.workflowId}:${task.seq}`,
          attempt: task.attempt,
          signal: abort.signal,
          heartbeat,
        }),
        aborted,
      ]);
    } finally {
      timers.forEach(clearTimeout);
      clearTimeout(beat);
    }
  }
}
