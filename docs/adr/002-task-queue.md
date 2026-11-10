# ADR 2: Task queue with SKIP LOCKED and leases

Status: accepted

## Context

Several workers must share work without a separate broker.

## Decision

Claim rows with FOR UPDATE SKIP LOCKED, hold them with a lease and a lock token.

## Consequences

One datastore to operate. Delivery is at-least-once and polling adds latency and database load.
