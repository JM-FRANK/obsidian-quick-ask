# ADR 0016 — A fixed request protocol for each session

**Status:** Accepted · [ADR 0024](0024-edit-session-history-and-request-configuration.md) later allowed role and model changes within the same protocol\
**First recorded:** 2026-09-13\
**Scope:** Responses and Chat Completions sessions with protocol-native history

## Context

Quick Ask originally supported only the Responses API. Adding Chat
Completions made more endpoints usable, but the two protocols represent
messages, tool calls and results differently. A request that fails on one
endpoint provides little evidence that another protocol will work.
Trying both can incur a second charge.

## Decision

Default to Responses and use Chat Completions only when explicitly
selected. Save the protocol at session creation and keep it through
retries, export, import and changes to global settings. Never probe for
a protocol or switch after an error.

Store conversation items in the form produced by their protocol. Share
retry, idle timeout, cancellation, stream framing and failure handling.
Each protocol adapter owns its endpoint paths, request body, event mapping
and tool representation.

## Consequences

Existing sessions without a protocol field continue to use Responses.
The original log formats distinguish Responses (schema 1) from Chat
Completions (schema 2), so an older writer can refuse an unfamiliar
history. No conversion is required when an existing session opens.

Chat Completions uses local replay and structured summaries. Quick Ask
does not opt into remote Chat storage or use Responses endpoints for
counting, compaction or recovery in a Chat session. Switching protocols
requires a separate session.

A session's protocol determines how to replay its history. An individual
operation can still use a provider-specific endpoint. When Chat gained
provider search on 2026-10-18, for example, the Gemini adapter could send
a native search request while preserving the Chat message and its native
metadata for later replay. Ordinary Chat requests use the regular fields.

[ADR 0017](0017-snapshot-request-reasoning-and-search-controls.md) covers
readable Chat reasoning. From 2026-10-21, provider search could run
alongside local read tools. [ADR 0023](0023-manually-select-provider-search-execution.md)
covers the execution modes.
