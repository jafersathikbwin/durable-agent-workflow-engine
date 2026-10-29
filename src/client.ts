import { randomUUID } from 'node:crypto';
import type { Store } from './store.js';
import { traceCarrier } from './telemetry.js';
import type { EventData, Json, Task } from './types.js';
import { replay, type WorkflowFn } from './workflow.js';

export function workflowTask(workflowId: string, queue: string, now: number): Task {
  return {
    id: `${workflowId}:wf:${randomUUID()}`,
    workflowId,
    queue,
    kind: 'workflow',
    seq: 0,
    name: '',
    input: null,
    options: {},
    attempt: 0,
    visibleAt: now,
    trace: traceCarrier(),
  };
}

export class QuotaError extends Error {
  override name = 'QuotaError';
}
export class NotRunningError extends Error {
  override name = 'NotRunningError';
}

export class Client {
  constructor(
    readonly store: Store,
    private now: () => number = Date.now,
  ) {}

  async start(
    type: string,
    input: Json,
    opts: { id?: string; tenant?: string; queue?: string; maxRunning?: number } = {},
  ): Promise<string> {
    const id = opts.id ?? randomUUID();
    const queue = opts.queue ?? 'default';
    const now = this.now();
    const res = await this.store.create(
      { id, type, queue, tenant: opts.tenant ?? 'default', status: 'running' },
      { type: 'WorkflowStarted', workflowType: type, input },
      workflowTask(id, queue, now),
      now,
      opts.maxRunning,
    );
    if (res === 'quota') throw new QuotaError('running workflow quota reached');
    return id;
  }

  private async deliver(id: string, event: EventData): Promise<void> {
    const wf = await this.store.get(id);
    if (!wf) throw new Error(`workflow not found: ${id}`);
    const now = this.now();
    const res = await this.store.commit({
      workflowId: id,
      now,
      events: [event],
      newTasks: [workflowTask(id, wf.queue, now)],
    });
    if (res !== 'ok') throw new NotRunningError(`cannot deliver ${event.type}: ${res}`);
  }

  signal(id: string, name: string, payload: Json = null): Promise<void> {
    return this.deliver(id, { type: 'SignalReceived', name, payload });
  }

  cancel(id: string): Promise<void> {
    return this.deliver(id, { type: 'CancelRequested' });
  }

  async query(id: string, fn: WorkflowFn, name: string): Promise<Json> {
    return (await replay(id, fn, await this.store.history(id))).query(name);
  }
}
