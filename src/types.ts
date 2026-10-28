export type Json = unknown;
export type Status = 'running' | 'completed' | 'failed' | 'cancelled';

export interface RetryPolicy {
  maxAttempts: number;
  initialMs: number;
  factor: number;
  maxMs: number;
}

export interface ActivityOptions {
  retry?: Partial<RetryPolicy>;
  timeoutMs?: number;
  heartbeatTimeoutMs?: number;
}

export type EventData =
  | { type: 'WorkflowStarted'; workflowType: string; input: Json }
  | { type: 'ActivityScheduled'; seq: number; name: string; input: Json }
  | { type: 'ActivityAttemptFailed'; seq: number; attempt: number; error: string }
  | { type: 'ActivityCompleted'; seq: number; result: Json }
  | { type: 'ActivityFailed'; seq: number; error: string }
  | { type: 'TimerStarted'; seq: number; fireAt: number }
  | { type: 'TimerFired'; seq: number }
  | { type: 'SignalReceived'; name: string; payload: Json }
  | { type: 'CancelRequested' }
  | { type: 'WorkflowCompleted'; result: Json }
  | { type: 'WorkflowFailed'; error: string }
  | { type: 'WorkflowCancelled' };

export type HistoryEvent = EventData & { at: number };

export interface Task {
  id: string;
  workflowId: string;
  queue: string;
  kind: 'workflow' | 'activity' | 'timer';
  seq: number;
  name: string;
  input: Json;
  options: ActivityOptions;
  attempt: number;
  visibleAt: number;
  lockToken?: string;
  /** W3C trace context, so one trace spans API, workers and activities. */
  trace?: Record<string, string>;
}

export interface WorkflowRecord {
  id: string;
  tenant: string;
  type: string;
  queue: string;
  status: Status;
  result?: Json;
  error?: string;
}
