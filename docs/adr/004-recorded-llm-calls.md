# ADR 4: Record LLM calls as activities

Status: accepted

## Context

Model output is not deterministic and every call costs money.

## Decision

Run LLM calls as activities, storing request and response in history.

## Consequences

Replay never re-calls a recorded step. History holds prompts, which may contain personal data. A crash between the response and the commit repeats the call.
