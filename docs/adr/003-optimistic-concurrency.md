# ADR 3: Optimistic concurrency for workflow decisions

Status: accepted

## Context

A signal can arrive while a worker is deciding.

## Decision

Commit only if the history length is unchanged; otherwise replay again.

## Consequences

No long locks. Busy workflows may be replayed more than once.
