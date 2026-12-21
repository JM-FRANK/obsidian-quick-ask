# ADR 0021 — Shared tool concurrency across sessions

**Status:** Accepted · Replaces the per-question call budget used in [ADR 0020](0020-retrieve-sent-images-on-explicit-tool-calls.md)\
**First recorded:** 2026-10-21\
**Scope:** File, image and web search calls executed by one Quick Ask runtime

## Context

A question may need several rounds of dependent reads. A fixed total
can stop the question before a later round retrieves the material it
needs. At the same time, a separate allowance for each question gives
little control over the combined load of multiple active sessions.

Parallel execution introduces another constraint. Results must still
match the model's call order even if a later read finishes first.

## Decision

Use one first-in, first-out queue for explicit tool calls across all
sessions in a runtime. Limit concurrent execution and remove the total
call and continuation-round caps. The concurrency setting applies live.
Raising it can release queued work immediately. Lowering it lets active
work finish.

Run independent calls in a batch concurrently. Once the batch settles,
return results and commit file baselines in call order. A failed call
returns its own error and allows siblings to finish. Dependent calls
belong in a later batch.

## Consequences

Sessions share capacity while keeping separate read permissions.
Concurrent duplicate full-file requests within a question can share a
pending read and still produce a result for every call. Cancelling a turn
removes its queued work. Unfinished calls appear interrupted after restart.

Concurrency alone puts no ceiling on the total work of a question.
Context capacity, image limits, timeouts, authorization and cancellation
still apply. Separate plugin installations have separate queues. Searches
performed internally by a provider fall outside both queues.

Older logs can retain their former limits and errors. The runtime ignores
the obsolete limits without rewriting those sessions.
