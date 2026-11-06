// Throughput and latency of 3-step workflows with no simulated work.
import { cpus } from 'node:os';
import { harness } from './harness.js';

const COUNT = Number(process.env.COUNT ?? 500);
const WORKERS = Number(process.env.WORKERS ?? 2);
const h = await harness(COUNT, WORKERS, 0);
await h.waitAll(300_000);

const starts: number[] = [];
const ends: number[] = [];
const latency: number[] = [];
for (const id of h.ids) {
  const history = await h.store.history(id);
  const first = history[0]!;
  const last = history.at(-1)!;
  if (last.type !== 'WorkflowCompleted') continue;
  starts.push(first.at);
  ends.push(last.at);
  latency.push(last.at - first.at);
}
await h.close();
if (!latency.length) throw new Error('no workflow completed');

latency.sort((a, b) => a - b);
const pct = (p: number) => latency[Math.ceil((p / 100) * latency.length) - 1];
const seconds = (Math.max(...ends) - Math.min(...starts)) / 1000;
console.log({
  workflows: COUNT,
  completed: latency.length,
  workerProcesses: WORKERS,
  cpus: cpus().length,
  node: process.version,
  workflowsPerSecond: Number((latency.length / seconds).toFixed(1)),
  p50LatencyMs: pct(50),
  p95LatencyMs: pct(95),
});
process.exit(0);
