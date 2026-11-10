# ADR 5: Advisory lock for leader election

Status: accepted

## Context

Housekeeping should run in one process.

## Decision

Hold a session advisory lock on a dedicated connection.

## Consequences

No extra service. Leadership is lost with the connection, and jobs must be safe to repeat.
