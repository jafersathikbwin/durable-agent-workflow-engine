import { readFileSync } from 'node:fs';
import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { z } from 'zod';
import { Client, NotRunningError, QuotaError } from '../client.js';
import { log } from '../log.js';
import { metrics, registry } from '../metrics.js';
import type { Store } from '../store.js';
import { withSpan } from '../telemetry.js';
import type { WorkflowRecord } from '../types.js';
import { replay, type WorkflowFn } from '../workflow.js';
import { auditTrail } from './audit.js';

export interface ApiOptions {
  store: Store;
  workflows: Record<string, WorkflowFn>;
  /** Optional per-type input validation. */
  inputSchemas?: Record<string, z.ZodTypeAny>;
  /** API key to tenant. */
  apiKeys: Record<string, string>;
  limits?: { requestsPerMinute?: number; maxRunning?: number };
  queue?: string;
  ssePollMs?: number;
  now?: () => number;
}

const startBody = z.object({
  type: z.string().min(1),
  input: z.unknown(),
  id: z
    .string()
    .regex(/^[\w.-]{1,100}$/)
    .optional(),
});
const signalBody = z.object({ name: z.string().min(1).max(100), payload: z.unknown() });
const approveBody = z.object({
  approved: z.boolean(),
  by: z.string().min(1).max(100),
  comment: z.string().max(1000).optional(),
});

class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

const MAX_BODY = 64 * 1024;

const JSON_HEADERS = { 'content-type': 'application/json', 'x-content-type-options': 'nosniff' };

const CSP = [
  "default-src 'self'",
  "script-src 'unsafe-inline'",
  "style-src 'unsafe-inline'",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'",
].join('; ');

async function readJson(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY) throw new HttpError(413, 'body too large');
    chunks.push(chunk as Buffer);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString() || '{}');
  } catch {
    throw new HttpError(400, 'invalid JSON');
  }
}

function parse<T extends z.ZodTypeAny>(schema: T, value: unknown): z.infer<T> {
  const res = schema.safeParse(value);
  if (!res.success) {
    const issues = res.error.issues.map((i) => `${i.path.join('.') || 'body'}: ${i.message}`);
    throw new HttpError(400, issues.join('; '));
  }
  return res.data;
}

function decode(part: string): string {
  try {
    return decodeURIComponent(part);
  } catch {
    throw new HttpError(400, 'malformed percent-encoding in path');
  }
}

const page = readFileSync(new URL('../ui/index.html', import.meta.url));

const digest = (v: string) => createHash('sha256').update(v).digest();

export function createApi(o: ApiOptions) {
  const now = o.now ?? Date.now;
  const client = new Client(o.store, now);
  const keys = Object.entries(o.apiKeys).map(([key, tenant]) => ({ hash: digest(key), tenant }));
  const perMinute = o.limits?.requestsPerMinute ?? 600;

  const authenticate = (req: IncomingMessage): string => {
    const hash = digest(String(req.headers['x-api-key'] ?? ''));
    const match = keys.find((k) => timingSafeEqual(k.hash, hash));
    if (!match) throw new HttpError(401, 'invalid API key');
    return match.tenant;
  };

  // Ids are namespaced per tenant, so tenants cannot collide or see each other.
  const full = (tenant: string, id: string) => `${tenant}:${id}`;
  const publicView = (tenant: string, wf: WorkflowRecord) => ({
    ...wf,
    id: wf.id.slice(tenant.length + 1),
  });

  const load = async (tenant: string, id: string) => {
    const wf = await o.store.get(full(tenant, id));
    if (!wf || wf.tenant !== tenant) throw new HttpError(404, 'workflow not found');
    return wf;
  };

  const query = async (wf: WorkflowRecord, name: string) => {
    const fn = o.workflows[wf.type];
    if (!fn) throw new HttpError(500, 'workflow type not registered');
    const state = await replay(wf.id, fn, await o.store.history(wf.id));
    try {
      return state.query(name);
    } catch (e) {
      throw new HttpError(404, (e as Error).message);
    }
  };

  const stream = async (req: IncomingMessage, res: ServerResponse, wf: WorkflowRecord) => {
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
    let sent = Number(req.headers['last-event-id'] ?? -1) + 1 || 0;
    while (!res.writableEnded && !res.destroyed) {
      // Read status first: if it is closed, the history read after it is final.
      const status = (await o.store.get(wf.id))?.status;
      const history = await o.store.history(wf.id);
      for (; sent < history.length; sent++) {
        res.write(`id: ${sent}\ndata: ${JSON.stringify(history[sent])}\n\n`);
      }
      if (status !== 'running') {
        res.write(`event: end\ndata: ${JSON.stringify({ status })}\n\n`);
        break;
      }
      await new Promise((r) => setTimeout(r, o.ssePollMs ?? 500));
    }
    res.end();
  };

  const route = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const send = (status: number, body: unknown) => {
      res.writeHead(status, JSON_HEADERS);
      res.end(JSON.stringify(body));
    };
    const url = new URL(req.url ?? '/', 'http://localhost');
    const [root, rawId, action, extra] = url.pathname.split('/').filter(Boolean);
    if (req.method === 'GET' && root === 'healthz') return send(200, { ok: true });

    // The page holds no data: every call it makes needs an API key.
    if (req.method === 'GET' && url.pathname === '/') {
      res.writeHead(200, {
        'content-type': 'text/html; charset=utf-8',
        'content-security-policy': CSP,
        'x-content-type-options': 'nosniff',
        'referrer-policy': 'no-referrer',
      });
      return void res.end(page);
    }
    // Unauthenticated for Prometheus. Do not expose this port publicly.
    if (req.method === 'GET' && root === 'metrics') {
      res.writeHead(200, { 'content-type': registry.contentType });
      return void res.end(await registry.metrics());
    }

    const tenant = authenticate(req);
    if (!(await o.store.consume(`api:${tenant}`, perMinute, 60_000, now()))) {
      throw new HttpError(429, 'rate limit exceeded');
    }
    if (root !== 'workflows') throw new HttpError(404, 'not found');
    const method = req.method;

    if (!rawId) {
      if (method === 'GET') {
        const list = await o.store.list(tenant, 100);
        return send(
          200,
          list.map((w) => publicView(tenant, w)),
        );
      }
      if (method !== 'POST') throw new HttpError(405, 'method not allowed');
      const body = parse(startBody, await readJson(req));
      if (!Object.hasOwn(o.workflows, body.type)) throw new HttpError(400, 'unknown workflow type');
      const schema = o.inputSchemas?.[body.type];
      const input = schema ? parse(schema, body.input) : body.input;
      const publicId = body.id ?? randomUUID();
      await client.start(body.type, input, {
        id: full(tenant, publicId),
        tenant,
        queue: o.queue,
        maxRunning: o.limits?.maxRunning ?? 1000,
      });
      return send(201, { id: publicId });
    }

    const wf = await load(tenant, decode(rawId));
    if (method === 'GET') {
      if (!action) {
        const pendingApproval =
          wf.status === 'running' ? await query(wf, 'pendingApproval').catch(() => null) : null;
        return send(200, { ...publicView(tenant, wf), pendingApproval });
      }
      if (action === 'history') return send(200, await o.store.history(wf.id));
      if (action === 'audit') return send(200, auditTrail(await o.store.history(wf.id)));
      if (action === 'events') return stream(req, res, wf);
      if (action === 'query' && extra) {
        return send(200, { value: await query(wf, decode(extra)) });
      }
    }
    if (method === 'POST') {
      if (action === 'cancel') {
        await client.cancel(wf.id);
        return send(202, { ok: true });
      }
      if (action === 'signal') {
        const body = parse(signalBody, await readJson(req));
        if (body.name === 'approval') throw new HttpError(400, 'use the approve endpoint');
        await client.signal(wf.id, body.name, body.payload ?? null);
        return send(202, { ok: true });
      }
      if (action === 'approve') {
        const body = parse(approveBody, await readJson(req));
        if (wf.status !== 'running' || !(await query(wf, 'pendingApproval'))) {
          throw new HttpError(409, 'workflow is not waiting for approval');
        }
        await client.signal(wf.id, 'approval', body);
        return send(202, { ok: true });
      }
    }
    throw new HttpError(404, 'not found');
  };

  return createServer((req, res) => {
    res.on('finish', () =>
      metrics.http.inc({ method: req.method ?? '', status: String(res.statusCode) }),
    );
    const method = req.method ?? '';
    withSpan(`HTTP ${method}`, { 'http.method': method }, undefined, () => route(req, res)).catch(
      (e: Error) => {
        const status =
          e instanceof HttpError
            ? e.status
            : e instanceof QuotaError
              ? 429
              : e instanceof NotRunningError
                ? 409
                : 500;
        if (status === 500) log.error({ err: e }, 'request failed');
        if (res.headersSent) return void res.end();
        res.writeHead(status, JSON_HEADERS);
        res.end(JSON.stringify({ error: status === 500 ? 'internal error' : e.message }));
      },
    );
  });
}
