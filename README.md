# Durable Agent Workflow Engine

A small Temporal-style engine for long-running AI-agent workflows, written in TypeScript on PostgreSQL.

## Features

- Event-sourced workflow history with deterministic replay
- Activities with retries, backoff, timeouts, heartbeats and idempotency keys
- Saga compensation, durable timers, signals, queries, cancellation and human approval
- PostgreSQL task queue with leases, leader election and graceful shutdown
- Per-tenant API keys, rate limit and running-workflow quota
- LLM tool-calling agent with a token and cost budget and an audit trail
- REST and SSE API, web timeline, OpenTelemetry traces and Prometheus metrics

## Quick start

```bash
npm install
docker compose up -d --build
npm run ticket
```

The API and web timeline are served at http://localhost:3000 with the API key `dev-key`.

## License

MIT
