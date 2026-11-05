import { createServer } from 'node:http';
import { providerFromEnv } from './ai/provider.js';
import { supportActivities, supportTicketAgent } from './ai/support-ticket.js';
import { storeFromEnv } from './config.js';
import { log } from './log.js';
import { metrics, registry as metricsRegistry } from './metrics.js';
import { Scheduler } from './scheduler.js';
import { registry } from './sdk/define.js';
import { startTracing } from './telemetry.js';
import { Worker } from './worker.js';

const stopTracing = startTracing('workflow-worker');
const store = await storeFromEnv();
const activities = supportActivities(providerFromEnv()).activities;
const workers = Array.from(
  { length: Number(process.env.WORKER_CONCURRENCY ?? 4) },
  () =>
    new Worker({
      store,
      workflows: registry(supportTicketAgent),
      activities,
      leaseMs: Number(process.env.LEASE_MS ?? 30_000),
      onError: (err, task) => log.error({ err, taskId: task?.id }, 'task failed'),
    }),
);
const scheduler = new Scheduler(store, [
  (now) => store.prune(now),
  async (now) => {
    const stats = await store.stats(now);
    metrics.running.set(stats.running);
    metrics.ready.set(stats.readyTasks);
  },
]);
workers.forEach((w) => w.start());
scheduler.start(5000, (err) => log.error({ err }, 'scheduler failed'));

const metricsPort = process.env.METRICS_PORT;
if (metricsPort) {
  createServer((_req, res) => {
    res.writeHead(200, { 'content-type': metricsRegistry.contentType });
    void metricsRegistry.metrics().then((body) => res.end(body));
  }).listen(Number(metricsPort));
}
log.info({ pid: process.pid }, 'worker started');

for (const sig of ['SIGINT', 'SIGTERM'] as const) {
  process.once(sig, () => {
    void (async () => {
      await Promise.all(workers.map((w) => w.stop()));
      await scheduler.stop();
      await Promise.all([store.close(), stopTracing()]);
      process.exit(0);
    })();
  });
}
