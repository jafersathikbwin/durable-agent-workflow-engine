// Saga demo: shipping fails, so the charge and the reservation are undone.
import { Client, MemoryStore, Worker, type WorkflowFn } from '../src/index.js';

const order: WorkflowFn = async (ctx, input: { id: string }) => {
  await ctx.activity('reserve', input);
  ctx.addCompensation(() => ctx.activity('release', input));
  await ctx.activity('charge', input);
  ctx.addCompensation(() => ctx.activity('refund', input));
  await ctx.activity('ship', input, { retry: { maxAttempts: 3, initialMs: 100 } });
};

const log = (name: string) => async () => {
  console.log('activity:', name);
  return null;
};

const store = new MemoryStore();
const client = new Client(store);
const worker = new Worker({
  store,
  pollMs: 20,
  workflows: { order },
  activities: {
    reserve: log('reserve'),
    charge: log('charge'),
    release: log('release'),
    refund: log('refund'),
    ship: async (_input, ctx) => {
      console.log('activity: ship, attempt', ctx.attempt);
      throw new Error('carrier down');
    },
  },
});

const id = await client.start('order', { id: 'A-1' });
worker.start();
while ((await store.get(id))?.status === 'running') await new Promise((r) => setTimeout(r, 50));
await worker.stop();
console.log(await store.get(id));
