// Needs the API and a worker running. Starts a ticket and approves the draft.
import { HttpClient, supportTicketAgent } from '../src/index.js';

const client = new HttpClient(
  process.env.API_URL ?? 'http://localhost:3000',
  process.env.API_KEY ?? 'dev-key',
);
const until = async <T>(fn: () => Promise<T | undefined | null | false>): Promise<T> => {
  for (let i = 0; i < 150; i++) {
    const value = await fn();
    if (value) return value;
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error('timed out: is a worker running?');
};

const id = await client.start(supportTicketAgent, {
  ticketId: 'T-100',
  customerEmail: 'asha@example.com',
  text: 'I was charged twice for ORD-42, please refund.',
});
console.log('started', id);
const waiting = await until(async () => (await client.get(id)).pendingApproval);
console.log('waiting for approval:', waiting);
await client.approve(id, true, 'demo-user');
const done = await until(async () => {
  const wf = await client.get(id);
  return wf.status !== 'running' && wf;
});
console.log('finished:', done.status, done.result);
console.log('usage:', await client.query(id, 'usage'));
console.log('audit:', (await client.audit(id)).map((a: any) => a.activity).join(' -> '));
