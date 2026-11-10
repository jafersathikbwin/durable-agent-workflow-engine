# ADR 1: Event sourcing in PostgreSQL

Status: accepted

## Context

Workflows must survive crashes and be auditable.

## Decision

Store an append-only event history per workflow; rebuild state by replay.

## Consequences

Full audit trail. Replay cost grows with history length; there is no continue-as-new yet.
