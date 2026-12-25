# ADR 0027 — Connection-specific history at request time

**Status:** Accepted · Revises the timing of history conversion in [ADR 0024](0024-edit-session-history-and-request-configuration.md). [ADR 0031](0031-switch-protocols-within-a-session.md) extends it across protocols\
**First recorded:** 2026-12-09\
**Scope:** Connection changes from Quick Ask 1.1.1 onward, across protocols from 1.2.0

## Context

A conversation may contain provider response IDs, encrypted reasoning,
native signatures and hosted search records. Another connection may be
able to use the messages and tool results while being unable to interpret
that private state.

Quick Ask 1.1.0 converted the in-memory history as soon as the user
selected another connection. Switching from A to B and back without
sending dropped encrypted reasoning and assistant phase metadata from
Responses requests and `reasoning_content` from DeepSeek Chat requests.
The original log still held those items.

## Decision

Keep the recorded items in memory with the connection that produced
each one. A change to the protocol, model, base URL or named credential
reference changes the connection.

At selection time, validate the full effective history, including any
prefix hidden by compaction. Reject malformed message structures and
unmatched function calls before saving the choice. Selection sends no
request, so it cannot establish which inputs the endpoint will accept.

Build the actual history for the target connection when sending. Preserve
its own native items. For other connections, keep readable messages,
paired function calls and results, and the path references attached to
image results. Omit provider-specific state, including private signatures
and DeepSeek reasoning content.

## Consequences

Selecting B and returning to A without sending restores A's original
request history if nothing else changed. After a turn on B, A can still
receive its own native items alongside the portable parts of B's turn.

An opaque compaction checkpoint applies only to the connection that
produced it. Another connection must use the full effective prefix,
which may require compaction on the next send. Returning to the original
connection makes its checkpoint usable again while it remains the active
checkpoint. A readable summary can travel between connections.

Keeping more items in memory changes the positions of compaction
boundaries. The log still uses the positions understood by 1.1.0
([ADR 0025](0025-let-older-quick-ask-versions-ignore-or-view-newer-data.md)).
