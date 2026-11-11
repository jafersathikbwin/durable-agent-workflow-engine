import { describe, expect, it } from 'vitest';
import { createApi, MemoryStore } from '../src/index.js';

async function withServer(run: (base: string) => Promise<void>): Promise<void> {
  const server = createApi({ store: new MemoryStore(), workflows: {}, apiKeys: { k: 't' } });
  await new Promise<void>((r) => server.listen(0, r));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  try {
    await run(base);
  } finally {
    server.closeAllConnections();
    server.close();
  }
}

describe('operations endpoints', () => {
  it('serves the UI and metrics without a key, but not the data', async () => {
    await withServer(async (base) => {
      expect((await (await fetch(base)).text()).includes('Workflow Timeline')).toBe(true);
      const metrics = await (await fetch(`${base}/metrics`)).text();
      expect(metrics.includes('wf_http_requests_total')).toBe(true);
      expect((await fetch(`${base}/workflows`)).status).toBe(401);
    });
  });

  it('sends hardening headers on the page and on JSON responses', async () => {
    await withServer(async (base) => {
      const page = await fetch(base);
      expect(page.headers.get('x-content-type-options')).toBe('nosniff');
      expect(page.headers.get('content-security-policy')).toMatch(/frame-ancestors 'none'/);
      const health = await fetch(`${base}/healthz`);
      expect(health.headers.get('x-content-type-options')).toBe('nosniff');
    });
  });

  it('answers 400 for malformed percent-encoding in a workflow id', async () => {
    await withServer(async (base) => {
      const res = await fetch(`${base}/workflows/%E0%A4%A`, { headers: { 'x-api-key': 'k' } });
      expect(res.status).toBe(400);
      expect(((await res.json()) as { error: string }).error).toMatch(/percent-encoding/);
    });
  });
});
