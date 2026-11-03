import { z } from 'zod';
import { PostgresStore } from './postgres-store.js';

export const ticketSchema = z.object({
  ticketId: z.string().min(1).max(100),
  customerEmail: z.string().email(),
  text: z.string().min(1).max(5000),
  approvalTimeoutMs: z.number().int().positive().optional(),
});
// Budgets are deliberately not accepted from API callers.

/** "key1:tenantA,key2:tenantB" */
export function parseApiKeys(value: string | undefined): Record<string, string> {
  const pairs = (value ?? '')
    .split(',')
    .filter(Boolean)
    .map((p) => p.split(':'));
  if (!pairs.length || pairs.some((p) => p.length !== 2 || !p[0] || !p[1])) {
    throw new Error('API_KEYS must look like "key1:tenantA,key2:tenantB"');
  }
  return Object.fromEntries(pairs as Array<[string, string]>);
}

export async function storeFromEnv(): Promise<PostgresStore> {
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error('DATABASE_URL is required');
  const store = new PostgresStore(url);
  await store.migrate();
  return store;
}
