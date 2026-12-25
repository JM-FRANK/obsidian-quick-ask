# ADR 0026 — Provider-neutral session log and an in-house request layer

**Status:** Accepted · Builds on [ADR 0010](0010-store-quick-ask-sessions-per-file.md), [ADR 0025](0025-let-older-quick-ask-versions-ignore-or-view-newer-data.md) and [ADR 0027](0027-project-history-for-the-target-connection.md). [ADR 0031](0031-switch-protocols-within-a-session.md) uses this format to switch protocols\
**First recorded:** 2026-12-15\
**Scope:** Quick Ask 1.2.0 onward

## Context

Up to 1.1.x, a session stored its model history in the native shape of its
protocol: Responses items or Chat Completions messages. Storage, replay
and request generation all depended on one protocol implementation.
Encrypted reasoning, hosted search items and signatures sat among ordinary
messages, with nothing to mark them as private to one provider.

Provider differences were spread across several modules, and each module
recognized a provider by comparing URLs and model names. Parameters that
only one provider accepts, such as OpenAI's `prompt_cache_key`, would have
added more of these checks.

One way out was to adopt pi-ai (`@earendil-works/pi-ai` 1.10.0) as the
protocol layer. A comparison across 50 plugin capabilities showed that it
covered most ordinary generation. Dedicated endpoints and native Gemini
search would have stayed local. Hosted search, citations, provider
compaction, the acceptance checkpoint, the effort handling of
[ADR 0017](0017-snapshot-request-reasoning-and-search-controls.md) and raw
usage would have needed a large adapter. The dependency added 468–813 KB
to the bundle.

## Decision

### Store meaning, and keep provider data beside it

Record model history as events in Quick Ask's own format. An input event
holds what one question sent. An assistant event holds one generation as
ordered blocks, such as reasoning, text and tool calls. A result event holds
one tool result. Every event names the connection that produced it.

Keep provider data only when the request cannot be rebuilt without it.
Store it beside the block it belongs to, with a version and its own copy of
the connection. Replay it only to that connection.

Express compaction boundaries as positions in this event history. Positions
in a protocol's item list change meaning when the list is converted. Record
which turn a compaction belongs to, so that withdrawing the turn also
withdraws its checkpoint.

### Rebuild the earlier shapes in memory

When a log is read, convert events back into the protocol items that the
rest of the code already uses. Requests, display, usage and editing keep
working on those items. The in-memory shape is an implementation detail and
must not influence the stored format. New events pass through the same
conversion as reloaded ones, so a live conversation and a reopened one send
the same request.

### Upgrade a conversation only when it continues

Opening an old session does not rewrite it. The first new question appends
a `session/features` record declaring `neutral-history-v1` with minimum
version 1.2.0, in the same write as the question. Earlier records stay as
they are, so one log can hold both forms.

Write the new events under the new kinds `history/input` and
`history/output`. Quick Ask 1.1.0 predates feature declarations and assumes
that every `item/output` record contains an item. It skips kinds it does not
know.

### Keep the request layer in house

Collect provider differences in one table, `provider-compat.js`, that
matches official endpoints exactly and recognizes the usage fields of
different providers. Use pi-ai as a reference, with attribution in the
third-party notices, and do not ship it.

Always stream conversation requests. When Quick Ask falls back to Obsidian's
network service, it still asks for a stream and parses the buffered result
with the same parser. Dedicated JSON endpoints and native Gemini search
remain JSON.

When a provider reports that the context is too long, end the attempt and
keep the question for a manual retry. Do not compact and resend
automatically.

## Consequences

The request layer can change without migrating stored conversations. The
format also lets 1.2 switch protocols within a session
([ADR 0031](0031-switch-protocols-within-a-session.md)).

Quick Ask 1.1.1 and 1.1.2 open an upgraded conversation read-only. Quick Ask
1.1.0 can still append to it. Version 1.2 reads those records, and ignores a
compaction made by 1.1.0 when its range cannot be mapped safely.

A tool call that the model completed but Quick Ask never ran is stored with
a result saying that its outcome is unknown. Without that result the history
would hold an unmatched call.

A conversation may miss the provider's prompt cache once when it upgrades,
because the rebuilt items can differ in insignificant fields.

Every append validates and decodes the whole log. In an offline test with a
synthetic 500-turn session, a complete turn took 70 ms instead of 50 ms, and
peak memory rose by about 18 MiB. No cache was added across requests.
