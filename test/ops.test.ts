import { describe, expect, it } from 'vitest';
import { createApi, MemoryStore } from '../src/index.js';

describe('operations endpoints', () => {
  it('serves the UI and metrics without a key, but not the data', async () => {
    const server = createApi({ store: new MemoryStore(), workflows: {}, apiKeys: { k: 't' } });
    await new Promise<void>((r) => server.listen(0, r));
    const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    try {
      expect((await (await fetch(base)).text()).includes('Workflow Timeline')).toBe(true);
      const metrics = await (await fetch(`${base}/metrics`)).text();
      expect(metrics.includes('wf_http_requests_total')).toBe(true);
      expect((await fetch(`${base}/workflows`)).status).toBe(401);
    } finally {
      server.closeAllConnections();
      server.close();
    }
  });
});
