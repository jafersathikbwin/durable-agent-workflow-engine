import type { ActivityOptions, HistoryEvent, Json } from './types.js';

export class DeterminismError extends Error {
  override name = 'DeterminismError';
}
export class ActivityError extends Error {
  override name = 'ActivityError';
}
export class CancelledError extends Error {
  override name = 'CancelledError';
}

export interface WorkflowContext {
  readonly workflowId: string;
  /** Deterministic clock: time of the event being replayed. */
  now(): number;
  /** Deterministic random: seeded from the workflow id. */
  random(): number;
  activity<T = Json>(name: string, input?: Json, options?: ActivityOptions): Promise<T>;
  sleep(ms: number): Promise<void>;
  /** Resolves with undefined if timeoutMs passes first. */
  waitSignal<T = Json>(name: string, timeoutMs?: number): Promise<T | undefined>;
  /** Saga: compensations run in reverse order if the workflow fails or is cancelled. */
  addCompensation(fn: () => Promise<unknown>): void;
  setQuery(name: string, fn: () => Json): void;
}

export type WorkflowFn = (ctx: WorkflowContext, input: any) => Promise<Json>;

export type Command =
  | { kind: 'activity'; seq: number; name: string; input: Json; options: ActivityOptions }
  | { kind: 'timer'; seq: number; fireAt: number };

export type Outcome =
  | { status: 'running' }
  | { status: 'completed'; result: Json }
  | { status: 'failed'; error: string }
  | { status: 'cancelled' };

interface Deferred {
  resolve(v: any): void;
  reject(e: Error): void;
}

function seededRandom(seed: string): () => number {
  let a = 2166136261;
  for (const ch of seed) a = Math.imul(a ^ ch.charCodeAt(0), 16777619);
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Let all pending promise callbacks run before applying the next event. */
const drain = () => new Promise<void>((r) => setImmediate(r));

/**
 * Re-runs workflow code against its history. Completed steps resolve from
 * history; only steps not yet recorded are returned as new commands.
 * Workflow code must await only promises created by the context.
 */
export async function replay(workflowId: string, fn: WorkflowFn, history: HistoryEvent[]) {
  const first = history[0];
  if (first?.type !== 'WorkflowStarted') throw new Error('history must start with WorkflowStarted');

  const recorded = new Map<number, HistoryEvent>();
  for (const e of history) {
    if (e.type === 'ActivityScheduled' || e.type === 'TimerStarted') recorded.set(e.seq, e);
  }

  let clock = first.at;
  let seq = 0;
  let violation: DeterminismError | undefined;
  let outcome: Outcome = { status: 'running' };
  const commands: Command[] = [];
  const pending = new Map<number, Deferred>();
  const signals = new Map<string, Json[]>();
  const waiters = new Map<string, Deferred[]>();
  const compensations: Array<() => Promise<unknown>> = [];
  const queries = new Map<string, () => Json>();
  const random = seededRandom(workflowId);

  const issue = (cmd: Command): Promise<any> => {
    const old = recorded.get(cmd.seq);
    if (!old) {
      commands.push(cmd);
    } else {
      const was = old.type === 'ActivityScheduled' ? `activity ${old.name}` : 'timer';
      const is = cmd.kind === 'activity' ? `activity ${cmd.name}` : 'timer';
      if (was !== is) {
        violation ??= new DeterminismError(
          `step ${cmd.seq}: history has ${was}, code asked for ${is}`,
        );
      }
    }
    return new Promise((resolve, reject) => pending.set(cmd.seq, { resolve, reject }));
  };

  const ctx: WorkflowContext = {
    workflowId,
    now: () => clock,
    random,
    activity: (name, input = null, options = {}) =>
      issue({ kind: 'activity', seq: ++seq, name, input, options }),
    sleep: (ms) => issue({ kind: 'timer', seq: ++seq, fireAt: clock + ms }),
    waitSignal: <T>(name: string, timeoutMs?: number) => {
      const queued = signals.get(name);
      if (queued?.length) return Promise.resolve(queued.shift() as T);
      return new Promise<T | undefined>((resolve, reject) => {
        let done = false;
        const waiter: Deferred = {
          resolve: (v) => {
            done = true;
            resolve(v);
          },
          reject: (e) => {
            done = true;
            reject(e);
          },
        };
        const list = waiters.get(name) ?? [];
        waiters.set(name, [...list, waiter]);
        if (timeoutMs !== undefined) {
          void ctx.sleep(timeoutMs).then(
            () => {
              if (done) return;
              waiters.set(
                name,
                (waiters.get(name) ?? []).filter((w) => w !== waiter),
              );
              waiter.resolve(undefined);
            },
            () => {},
          );
        }
      });
    },
    addCompensation: (c) => void compensations.push(c),
    setQuery: (name, q) => void queries.set(name, q),
  };

  const main = async (): Promise<Json> => {
    try {
      return await fn(ctx, first.input);
    } catch (err) {
      const failures: string[] = [];
      for (const undo of compensations.splice(0).reverse()) {
        try {
          await undo();
        } catch (e) {
          failures.push((e as Error).message);
        }
      }
      if (failures.length) {
        throw new Error(`${(err as Error).message}; compensation failed: ${failures.join(', ')}`);
      }
      throw err;
    }
  };

  void main().then(
    (result) => (outcome = { status: 'completed', result }),
    (e: Error) =>
      (outcome =
        e instanceof CancelledError
          ? { status: 'cancelled' }
          : { status: 'failed', error: e.message }),
  );
  await drain();

  const settle = (n: number, apply: (d: Deferred) => void) => {
    const d = pending.get(n);
    if (d) {
      pending.delete(n);
      apply(d);
    }
  };

  for (const e of history.slice(1)) {
    clock = e.at;
    if (e.type === 'ActivityCompleted') settle(e.seq, (d) => d.resolve(e.result));
    else if (e.type === 'ActivityFailed')
      settle(e.seq, (d) => d.reject(new ActivityError(e.error)));
    else if (e.type === 'TimerFired') settle(e.seq, (d) => d.resolve(undefined));
    else if (e.type === 'SignalReceived') {
      const waiter = waiters.get(e.name)?.shift();
      if (waiter) waiter.resolve(e.payload);
      else signals.set(e.name, [...(signals.get(e.name) ?? []), e.payload]);
    } else if (e.type === 'CancelRequested') {
      const open = [...pending.values(), ...[...waiters.values()].flat()];
      pending.clear();
      waiters.clear();
      for (const d of open) d.reject(new CancelledError('cancelled'));
    }
    await drain();
  }

  for (const n of recorded.keys()) {
    if (n > seq)
      violation ??= new DeterminismError(`step ${n} is in history but code never reached it`);
  }
  if (violation) throw violation;

  return {
    commands,
    outcome: outcome as Outcome,
    query: (name: string): Json => {
      const q = queries.get(name);
      if (!q) throw new Error(`unknown query: ${name}`);
      return q();
    },
  };
}
