import type { HistoryEvent } from '../types.js';

export interface AuditEntry {
  seq: number;
  activity: string;
  input: unknown;
  output?: unknown;
  error?: string;
  failedAttempts: string[];
  startedAt: number;
  finishedAt?: number;
}

/** Every activity call, including LLM requests and tool calls, from history. */
export function auditTrail(history: HistoryEvent[]): AuditEntry[] {
  const entries = new Map<number, AuditEntry>();
  for (const e of history) {
    if (e.type === 'ActivityScheduled') {
      entries.set(e.seq, {
        seq: e.seq,
        activity: e.name,
        input: e.input,
        failedAttempts: [],
        startedAt: e.at,
      });
      continue;
    }
    if (!('seq' in e)) continue;
    const entry = entries.get(e.seq);
    if (!entry) continue;
    if (e.type === 'ActivityAttemptFailed') entry.failedAttempts.push(e.error);
    else if (e.type === 'ActivityCompleted') {
      Object.assign(entry, { output: e.result, finishedAt: e.at });
    } else if (e.type === 'ActivityFailed') {
      Object.assign(entry, { error: e.error, finishedAt: e.at });
    }
  }
  return [...entries.values()];
}
