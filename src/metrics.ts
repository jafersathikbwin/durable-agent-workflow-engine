import { Counter, Gauge, Histogram, Registry } from 'prom-client';

export const registry = new Registry();
const registers = [registry];

export const metrics = {
  tasks: new Counter({
    name: 'wf_tasks_total',
    help: 'Tasks processed',
    labelNames: ['kind', 'result'],
    registers,
  }),
  taskSeconds: new Histogram({
    name: 'wf_task_duration_seconds',
    help: 'Task processing time',
    labelNames: ['kind'],
    registers,
  }),
  retries: new Counter({
    name: 'wf_activity_retries_total',
    help: 'Activity retries',
    labelNames: ['activity'],
    registers,
  }),
  closed: new Counter({
    name: 'wf_workflows_closed_total',
    help: 'Workflows finished',
    labelNames: ['status'],
    registers,
  }),
  llmTokens: new Counter({
    name: 'wf_llm_tokens_total',
    help: 'LLM tokens used',
    labelNames: ['direction'],
    registers,
  }),
  http: new Counter({
    name: 'wf_http_requests_total',
    help: 'API requests',
    labelNames: ['method', 'status'],
    registers,
  }),
  running: new Gauge({ name: 'wf_running_workflows', help: 'Set by the leader', registers }),
  ready: new Gauge({ name: 'wf_ready_tasks', help: 'Set by the leader', registers }),
};
