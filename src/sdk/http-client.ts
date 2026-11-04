import type { HistoryEvent, WorkflowRecord } from '../types.js';
import type { WorkflowDef } from './define.js';

export interface Handle<O> extends Omit<WorkflowRecord, 'result'> {
  result?: O;
  pendingApproval?: unknown;
}

export class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

export class HttpClient {
  constructor(
    private baseUrl: string,
    private apiKey: string,
  ) {}

  private async call<T>(method: string, path: string, body?: unknown): Promise<T> {
    const res = await fetch(`${this.baseUrl}${path}`, {
      method,
      headers: { 'x-api-key': this.apiKey, 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const data = (await res.json()) as T & { error?: string };
    if (!res.ok) throw new ApiError(res.status, data.error ?? res.statusText);
    return data;
  }

  private path(id: string, rest = ''): string {
    return `/workflows/${encodeURIComponent(id)}${rest}`;
  }

  async start<I, O>(def: WorkflowDef<I, O>, input: I, id?: string): Promise<string> {
    const res = await this.call<{ id: string }>('POST', '/workflows', {
      type: def.name,
      input,
      id,
    });
    return res.id;
  }

  get<O = unknown>(id: string): Promise<Handle<O>> {
    return this.call('GET', this.path(id));
  }

  history(id: string): Promise<HistoryEvent[]> {
    return this.call('GET', this.path(id, '/history'));
  }

  audit(id: string): Promise<unknown[]> {
    return this.call('GET', this.path(id, '/audit'));
  }

  async query<T = unknown>(id: string, name: string): Promise<T> {
    const res = await this.call<{ value: T }>(
      'GET',
      this.path(id, `/query/${encodeURIComponent(name)}`),
    );
    return res.value;
  }

  async signal(id: string, name: string, payload: unknown = null): Promise<void> {
    await this.call('POST', this.path(id, '/signal'), { name, payload });
  }

  async cancel(id: string): Promise<void> {
    await this.call('POST', this.path(id, '/cancel'), {});
  }

  async approve(id: string, approved: boolean, by: string, comment?: string): Promise<void> {
    await this.call('POST', this.path(id, '/approve'), { approved, by, comment });
  }
}
