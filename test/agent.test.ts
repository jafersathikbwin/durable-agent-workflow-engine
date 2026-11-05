import { afterAll, describe, expect, it } from 'vitest';
import {
  Client,
  createApi,
  HttpClient,
  MemoryStore,
  MockProvider,
  registry,
  Scheduler,
  supportActivities,
  supportTicketAgent,
  Worker,
  type LlmProvider,
  type Store,
  type TicketInput,
} from '../src/index.js';
import { PostgresStore } from '../src/postgres-store.js';

const url = process.env.DATABASE_URL;
const pgStore = url ? new PostgresStore(url) : undefined;
if (pgStore) await pgStore.migrate();

const backends: Array<[string, () => Store]> = [['memory', () => new MemoryStore()]];
if (pgStore) backends.push(['postgres', () => pgStore]);

let counter = 0;
const unique = () => `${Date.now()}-${++counter}`;
const ticket: TicketInput = {
  ticketId: 'T-1',
  customerEmail: 'a@example.com',
  text: 'Refund for ORD-7 please',
};
const workflows = registry(supportTicketAgent);

for (const [name, makeStore] of backends) {
  describe(`agent and API (${name})`, () => {
    function setup(provider: LlmProvider = new MockProvider()) {
      const time = { now: 1_000_000 };
      const now = () => time.now;
      const store = makeStore();
      const queue = `q-${unique()}`;
      let modelCalls = 0;
      const support = supportActivities({
        complete: (r) => {
          modelCalls++;
          return provider.complete(r);
        },
      });
      const worker = new Worker({
        store,
        queue,
        now,
        workflows,
        activities: support.activities,
        random: () => 0,
      });
      const run = async () => {
        for (let i = 0; i < 200 && (await worker.runOnce()); i++);
      };
      const client = new Client(store, now);
      const start = (input: TicketInput = ticket) =>
        client.start(supportTicketAgent.name, input, { queue });
      return { time, now, store, queue, client, run, start, support, calls: () => modelCalls };
    }

    async function api(t: ReturnType<typeof setup>, limits = {}) {
      const a = `a${unique()}`;
      const b = `b${unique()}`;
      const server = createApi({
        store: t.store,
        queue: t.queue,
        now: t.now,
        workflows,
        apiKeys: { [a]: a, [b]: b },
        limits,
      });
      await new Promise<void>((r) => server.listen(0, r));
      const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
      return {
        base,
        a: new HttpClient(base, a),
        b: new HttpClient(base, b),
        keyA: a,
        close: () => {
          server.closeAllConnections();
          server.close();
        },
      };
    }

    it('waits for approval, then sends exactly one reply', async () => {
      const t = setup();
      const id = await t.start();
      await t.run();
      expect((await t.store.get(id))?.status).toBe('running');
      expect(t.support.outbox.size).toBe(0);
      const before = t.calls();
      await t.client.signal(id, 'approval', { approved: true, by: 'lead' });
      await t.run();
      expect((await t.store.get(id))?.result).toMatchObject({
        status: 'sent',
        category: 'billing',
      });
      expect(t.support.outbox.size).toBe(1);
      expect(before).toBe(3);
      expect(t.calls()).toBe(3); // replays never called the model again
    });

    it('releases the ticket when rejected or expired', async () => {
      const t = setup();
      const rejected = await t.start();
      await t.run();
      await t.client.signal(rejected, 'approval', { approved: false, by: 'lead' });
      await t.run();
      expect((await t.store.get(rejected))?.result).toMatchObject({ status: 'rejected' });
      const expired = await t.start({ ...ticket, ticketId: 'T-2', approvalTimeoutMs: 5000 });
      await t.run();
      t.time.now += 5000;
      await t.run();
      expect((await t.store.get(expired))?.result).toMatchObject({ status: 'expired' });
      expect(t.support.claimed.size).toBe(0);
      expect(t.support.outbox.size).toBe(0);
    });

    it('stops a runaway agent at the budget and compensates', async () => {
      const t = setup({
        complete: async () => ({
          text: '',
          toolCalls: [{ id: 'x', name: 'lookupOrder', input: { orderId: 'ORD-1' } }],
          inputTokens: 400,
          outputTokens: 100,
        }),
      });
      const id = await t.start({ ...ticket, budget: { maxTokens: 1200 } });
      await t.run();
      const wf = await t.store.get(id);
      expect(wf?.status).toBe('failed');
      expect(String(wf?.error).startsWith('budget exceeded')).toBe(true);
      expect(t.calls()).toBe(3);
      expect(t.support.claimed.size).toBe(0);
    });

    it('serves the approval flow, query and audit over HTTP', async () => {
      const t = setup();
      const s = await api(t);
      try {
        const id = await s.a.start(supportTicketAgent, ticket);
        await expect(s.a.approve(id, true, 'x')).rejects.toThrow(/not waiting/);
        await t.run();
        expect(await s.a.query(id, 'stage')).toBe('awaiting approval');
        await expect(s.a.signal(id, 'approval', {})).rejects.toThrow(/approve endpoint/);
        await s.a.approve(id, true, 'lead');
        await t.run();
        expect((await s.a.get(id)).status).toBe('completed');
        const audit = (await s.a.audit(id)) as Array<{ activity: string }>;
        expect(audit.map((e) => e.activity)).toEqual([
          'claimTicket',
          'llm',
          'llm',
          'lookupOrder',
          'llm',
          'sendReply',
        ]);
        const events = await fetch(`${s.base}/workflows/${id}/events`, {
          headers: { 'x-api-key': s.keyA },
        });
        const text = await events.text();
        expect(text.includes('WorkflowCompleted') && text.includes('event: end')).toBe(true);
      } finally {
        s.close();
      }
    });

    it('isolates tenants and checks the API key', async () => {
      const t = setup();
      const s = await api(t);
      try {
        const id = await s.a.start(supportTicketAgent, ticket, 'same-id');
        await expect(s.b.get(id)).rejects.toThrow(/not found/);
        await expect(new HttpClient(s.base, 'wrong').get(id)).rejects.toThrow(/invalid API key/);
        await s.b.start(supportTicketAgent, ticket, 'same-id'); // separate namespace
        expect((await s.b.get('same-id')).status).toBe('running');
      } finally {
        s.close();
      }
    });

    it('rate limits per tenant', async () => {
      const t = setup();
      const s = await api(t, { requestsPerMinute: 2 });
      try {
        const id = await s.a.start(supportTicketAgent, ticket);
        await s.a.get(id);
        await expect(s.a.get(id)).rejects.toThrow(/rate limit/);
        await s.b.start(supportTicketAgent, ticket); // other tenant unaffected
        t.time.now += 60_000;
        await s.a.get(id);
      } finally {
        s.close();
      }
    });

    it('enforces the running-workflow quota, even for concurrent starts', async () => {
      const t = setup();
      const tenant = `t-${unique()}`;
      const results = await Promise.allSettled(
        [1, 2, 3, 4, 5].map(() =>
          t.client.start(supportTicketAgent.name, ticket, {
            tenant,
            queue: t.queue,
            maxRunning: 2,
          }),
        ),
      );
      expect(results.filter((r) => r.status === 'fulfilled').length).toBe(2);
    });

    it('elects one scheduler leader and fails over', async () => {
      const store = makeStore();
      const first = new Scheduler(store);
      const second = new Scheduler(store);
      await first.tick();
      await second.tick();
      expect([first.isLeader, second.isLeader]).toEqual([true, false]);
      await first.stop();
      await second.tick();
      expect(second.isLeader).toBe(true);
      await second.stop();
    });
  });
}

afterAll(async () => {
  await pgStore?.close();
});
