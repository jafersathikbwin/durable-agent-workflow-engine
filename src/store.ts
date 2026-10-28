import type { EventData, HistoryEvent, Status, Task, WorkflowRecord, Json } from './types.js';

/** One atomic transaction: append events, change tasks, close the workflow. */
export interface Commit {
  workflowId: string;
  now: number;
  events?: EventData[];
  newTasks?: Task[];
  deleteTaskId?: string;
  /** Reschedule the held task (retry). */
  retryTask?: { id: string; visibleAt: number };
  /** Reject if the caller no longer owns this task (stale worker). */
  lock?: { taskId: string; token: string };
  /** Optimistic concurrency: reject if history has grown. */
  expectedLength?: number;
  close?: { status: Status; result?: Json; error?: string };
}

export interface Leadership {
  alive(): Promise<boolean>;
  release(): Promise<void>;
}

export type CommitResult = 'ok' | 'conflict' | 'lost_lock' | 'closed' | 'not_found';

export type CreateResult = 'created' | 'exists' | 'quota';

export interface Store {
  stats(now: number): Promise<{ running: number; readyTasks: number }>;
  /** Idempotent start. maxRunning is the tenant's quota, checked atomically. */
  create(
    wf: WorkflowRecord,
    first: EventData,
    task: Task,
    now: number,
    maxRunning?: number,
  ): Promise<CreateResult>;
  /** A tenant's workflows, newest first. */
  list(tenant: string, limit: number): Promise<WorkflowRecord[]>;
  /** Fixed-window rate limit shared by all processes. False means over the limit. */
  consume(key: string, limit: number, windowMs: number, now: number): Promise<boolean>;
  /** Delete rate-limit windows that ended before the given time. */
  prune(before: number): Promise<void>;
  /** Leader election. Undefined means another process is the leader. */
  tryLead(name: string): Promise<Leadership | undefined>;
  get(id: string): Promise<WorkflowRecord | undefined>;
  history(id: string): Promise<HistoryEvent[]>;
  commit(c: Commit): Promise<CommitResult>;
  claim(queue: string, now: number, leaseMs: number): Promise<Task | undefined>;
  /** Extend the lease. False means the task was taken over or removed. */
  heartbeat(taskId: string, token: string, now: number, leaseMs: number): Promise<boolean>;
}
