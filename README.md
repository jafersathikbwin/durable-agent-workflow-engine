<div align="center">

# Durable Agent Workflow Engine

**A small Temporal-style engine for long-running AI-agent workflows, written in TypeScript on PostgreSQL.**

[![CI](https://img.shields.io/github/actions/workflow/status/jafersathikbwin/durable-agent-workflow-engine/ci.yml?branch=main&style=flat-square&label=CI)](https://github.com/jafersathikbwin/durable-agent-workflow-engine/actions/workflows/ci.yml) [![License: MIT](https://img.shields.io/badge/License-MIT-yellow?style=flat-square)](LICENSE) ![TypeScript](https://img.shields.io/badge/TypeScript-3178C6?style=flat-square&logo=typescript&logoColor=white) ![Node.js](https://img.shields.io/badge/Node.js-20%2B-339933?style=flat-square&logo=nodedotjs&logoColor=white) ![PostgreSQL](https://img.shields.io/badge/PostgreSQL-16-4169E1?style=flat-square&logo=postgresql&logoColor=white)

[Overview](#overview) · [Features](#features) · [Architecture](#architecture) · [Getting Started](#getting-started) · [Usage](#usage) · [Trade-offs](#design-trade-offs) · [Limitations](#limitations)

</div>

---

## Overview

Agent workflows call slow, costly and unreliable services, and often wait hours for a person to approve a result. A plain script loses its place when the process crashes and may repeat side effects.

This engine records every step of a workflow in an append-only history, resumes after failures by replaying that history, and can pause for human approval.

## Features

| Area | Capability |
|---|---|
| **Durable execution** | Event-sourced workflow history with deterministic replay and a determinism-violation detector. |
| **Reliable activities** | Retries, exponential backoff with jitter, timeouts, heartbeats and idempotency keys. |
| **Workflow primitives** | Saga compensation, durable timers, signals, queries, cancellation and human approval. |
| **Task queue** | PostgreSQL queue using `FOR UPDATE SKIP LOCKED`, leases, advisory-lock leader election and graceful shutdown. |
| **Multi-tenancy** | Per-tenant API keys, a shared rate limit and a running-workflow quota. |
| **AI agent** | LLM tool-calling agent with an offline mock model or the Anthropic Messages API, a token and cost budget, and an audit trail. |
| **Interfaces** | REST and Server-Sent Events API, a web timeline page and a typed TypeScript client. |
| **Observability** | OpenTelemetry traces, Prometheus metrics, a Grafana dashboard and JSON logs. |

<!--
SCREENSHOTS: add your own images to docs/images/, then remove the comment markers
around this block. Capture them after `docker compose up -d --build` and `npm run ticket`.

## Screenshots

| Workflow timeline (http://localhost:3000) | Grafana dashboard (http://localhost:3001) |
|---|---|
| <img src="docs/images/workflow-timeline.png" alt="Web timeline showing a support-ticket workflow awaiting approval"> | <img src="docs/images/grafana-dashboard.png" alt="Grafana dashboard with engine metrics"> |
-->

## Tech Stack

| Area | Tools |
|---|---|
| Language and runtime | TypeScript (ES2022, ES modules), Node.js 20 or later |
| Storage | PostgreSQL 16 (`pg`), in-memory store for tests |
| Validation | zod |
| Observability | OpenTelemetry, prom-client, pino, Prometheus, Grafana, Jaeger |
| Tooling | tsx, Vitest, ESLint, Prettier, Docker Compose |

## Architecture

```mermaid
flowchart LR
  UI[Web UI / SDK] -->|REST + SSE| API
  API --> DB[(PostgreSQL: history, tasks, limits)]
  W1[Worker 1] <-->|claim and commit| DB
  W2[Worker 2] <-->|claim and commit| DB
  W1 --> LLM[LLM provider]
  API -.-> J[Jaeger]
  W1 -.-> J
  P[Prometheus] -.-> API
  P -.-> W1
  G[Grafana] --> P
```

```mermaid
stateDiagram-v2
  [*] --> running
  running --> running: activity, timer, signal
  running --> completed
  running --> failed: after compensation
  running --> cancelled: after compensation
```

### How It Works

1. Starting a workflow stores a `WorkflowStarted` event and a workflow task in one transaction.
2. A worker claims a task, replays the workflow function against the stored history and gets back the new steps it needs to run (activities or timers).
3. New events and tasks are committed only if the history has not grown in the meantime (optimistic concurrency); otherwise the worker replays again.
4. Activity tasks run with a lease that is renewed while the worker is healthy. When a worker dies, the lease expires and another worker picks the task up.
5. Completed activity results, timer firings and signals are appended to the history and wake the workflow again, until it completes, fails or is cancelled.

### Project Structure

```text
src/            engine, stores, worker, scheduler
src/ai/         LLM providers, budget, support-ticket agent
src/api/        REST + SSE server, audit
src/sdk/        typed definitions and HTTP client
src/ui/         web timeline
examples/       order saga and support-ticket client
scripts/        chaos and load tests
test/           engine, agent, API and operations tests
ops/            Prometheus and Grafana configuration
docs/adr/       architecture decision records
```

## Getting Started

### Prerequisites

- Node.js 20 or later and npm
- Docker with Compose (for the full stack) or a reachable PostgreSQL server

### Run the Full Stack with Docker Compose

```bash
git clone https://github.com/jafersathikbwin/durable-agent-workflow-engine.git
cd durable-agent-workflow-engine
npm install
docker compose up -d --build
npm run ticket          # starts a support ticket and approves the draft
```

| Service | URL |
|---|---|
| Web UI and API | http://localhost:3000 (key `dev-key`) |
| Grafana | http://localhost:3001 |
| Prometheus | http://localhost:9090 |
| Jaeger | http://localhost:16686 |

The credentials in `docker-compose.yml` are for local use only.

### Run Without Docker

Start a PostgreSQL server, then run the API and a worker in two terminals.

```bash
export DATABASE_URL=postgres://postgres:pg@localhost:5432/postgres
export API_KEYS=dev-key:acme
npm run api
```

```bash
export DATABASE_URL=postgres://postgres:pg@localhost:5432/postgres
npm run worker
```

In PowerShell, set the variables with `$env:DATABASE_URL = "postgres://..."` instead of `export`.

### Offline Demo

`npm run demo` runs a saga example on the in-memory store. Shipping fails, so the charge and the reservation are undone. No database is needed.

### Configuration

The processes read environment variables only; they do not load a `.env` file. `.env.example` lists the variables. Docker Compose substitutes `ANTHROPIC_API_KEY` and `ANTHROPIC_MODEL` from the shell or a `.env` file next to `docker-compose.yml`.

| Variable | Used by | Default | Purpose |
|---|---|---|---|
| `DATABASE_URL` | API, worker | required | PostgreSQL connection string; tables are created on start-up |
| `API_KEYS` | API | required | Comma-separated `key:tenant` pairs |
| `PORT` | API | `3000` | HTTP port |
| `LOG_LEVEL` | API, worker | `info` | pino log level |
| `WORKER_CONCURRENCY` | worker | `4` | Task loops per worker process |
| `LEASE_MS` | worker | `30000` | Task lease duration in milliseconds |
| `METRICS_PORT` | worker | none | When set, the worker serves Prometheus metrics on this port |
| `OTEL_EXPORTER_OTLP_ENDPOINT` | API, worker | none | When set, traces are exported over OTLP/HTTP |
| `ANTHROPIC_API_KEY` | worker | none | When set, the agent calls the Anthropic Messages API |
| `ANTHROPIC_MODEL` | worker | `claude-sonnet-5-5` | Model id used with `ANTHROPIC_API_KEY` |

Without `ANTHROPIC_API_KEY` the agent uses a deterministic offline mock model.

## Usage

### REST API

Every endpoint except `/`, `/healthz` and `/metrics` needs an `x-api-key` header. Workflows are scoped to the tenant that owns the key.

| Method | Path | Description |
|---|---|---|
| `POST` | `/workflows` | Start a workflow: `{ "type", "input", "id"? }` |
| `GET` | `/workflows` | List the tenant's 100 most recent workflows |
| `GET` | `/workflows/:id` | Status, result and any pending approval |
| `GET` | `/workflows/:id/history` | Raw event history |
| `GET` | `/workflows/:id/audit` | Every activity call, including LLM requests and tool calls |
| `GET` | `/workflows/:id/events` | Server-Sent Events stream of the history |
| `GET` | `/workflows/:id/query/:name` | Run a workflow query, for example `stage` or `usage` |
| `POST` | `/workflows/:id/signal` | Send a signal: `{ "name", "payload" }` |
| `POST` | `/workflows/:id/approve` | Approve or reject a draft: `{ "approved", "by", "comment"? }` |
| `POST` | `/workflows/:id/cancel` | Request cancellation |

Errors are returned as `{ "error": "..." }` with status 400 (validation), 401 (invalid key), 404, 409 (workflow not running or not waiting for approval), 413 (body over 64 KiB) or 429 (rate limit or quota).

```bash
H='x-api-key: dev-key'
curl -H "$H" -d '{"type":"support-ticket-agent","id":"t1","input":{"ticketId":"T-1","customerEmail":"a@example.com","text":"Refund ORD-42"}}' localhost:3000/workflows
curl -H "$H" localhost:3000/workflows/t1
curl -H "$H" localhost:3000/workflows/t1/audit
curl -H "$H" localhost:3000/workflows/t1/query/usage
curl -H "$H" -d '{"approved":true,"by":"lead"}' localhost:3000/workflows/t1/approve
curl -H "$H" -N localhost:3000/workflows/t1/events
```

Open http://localhost:3000, enter the API key and use the timeline page to follow a workflow and approve or reject drafts.

### Writing a Workflow

Workflow code decides what happens next; activities do the real work. This is the saga from `examples/order.ts`:

```ts
const order: WorkflowFn = async (ctx, input: { id: string }) => {
  await ctx.activity('reserve', input);
  ctx.addCompensation(() => ctx.activity('release', input));
  await ctx.activity('charge', input);
  ctx.addCompensation(() => ctx.activity('refund', input));
  await ctx.activity('ship', input, { retry: { maxAttempts: 3, initialMs: 100 } });
};
```

`defineWorkflow`, `registry` and `proxyActivities` (in `src/sdk/define.ts`) give workflows typed inputs and typed activity calls, and `HttpClient` (in `src/sdk/http-client.ts`) calls the API with the same definitions. `examples/ticket.ts` shows the client end to end.

### npm Scripts

| Script | Description |
|---|---|
| `npm run api` | Start the API server |
| `npm run worker` | Start a worker and the leader-elected scheduler |
| `npm run ticket` | Run the support-ticket example against the API |
| `npm run demo` | Run the in-memory saga example |
| `npm run build` | Compile to `dist/` and copy the web page |
| `npm run typecheck` | Type-check sources, tests, examples and scripts |
| `npm run lint` | Run ESLint |
| `npm run format:check` | Check formatting with Prettier |
| `npm test` | Run the Vitest suite |
| `npm run chaos` | Kill workers during a run and check for loss |
| `npm run load` | Measure throughput of three-step workflows |

`make check` runs lint, format check, type-check and tests together. The Makefile also has `install`, `up`, `down`, `example`, `chaos` and `load` targets.

## Testing

```bash
npm test                                   # in-memory store
DATABASE_URL=postgres://... npm test       # also runs the suite against PostgreSQL
npm run chaos                              # needs DATABASE_URL
npm run load                               # needs DATABASE_URL
```

`chaos` starts worker processes, kills random ones with SIGKILL while workflows run, then checks that no workflow was lost, no history was duplicated and every effect was applied once per idempotency key. `load` starts workflows up front and reports completion count, throughput and p50/p95 latency. Both scripts accept `COUNT` (and `WORKERS` for `load`) to change the size of the run. Results depend on the machine and are printed at the end of each run.

## Design Trade-offs

**At-least-once execution, not exactly-once.** A worker can crash after an external effect and before recording it, so the activity runs again. Every attempt gets the same idempotency key; the receiving service must use it to apply the effect once. History records each completion once.

**Determinism rules.** Workflow code must:

- take time from `ctx.now()` and randomness from `ctx.random()`
- do all I/O in activities
- await only promises created by the context
- not change the order of steps for workflows already running

The detector compares step types and activity names (and unreached steps). It does not compare activity inputs or timer durations.

**Why LLM calls are recorded.** The model is not deterministic and costs money. Its response is stored in history, so replay reads it and does not call the model again.

**Budget.** A call is refused once the limit is reached, so the last allowed call can overshoot. Failed attempts are not counted. Default prices are placeholders: set your provider's rates.

More background is in [`docs/adr`](docs/adr).

## Limitations

- Single PostgreSQL instance; no sharding
- Full history replay on every decision; no snapshots or continue-as-new
- No workflow versioning
- Demo activities (ticket, order lookup, email) are in-memory stubs
- `/metrics` is unauthenticated; do not expose the port publicly
- Rate limit is a fixed window, so short bursts can reach twice the limit
- Completed activity results are not size-limited

## License

Released under the [MIT License](LICENSE).

## Author

**Jafer Sathik B** · [@jafersathikbwin](https://github.com/jafersathikbwin)
