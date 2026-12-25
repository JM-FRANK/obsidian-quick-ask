# ADR 0016 — Explicit selection of the request protocol

**Status:** Accepted · [ADR 0024](0024-edit-session-history-and-request-configuration.md) later allowed role and model changes. [ADR 0030](0030-speak-anthropic-messages-natively.md) added Anthropic Messages. [ADR 0031](0031-switch-protocols-within-a-session.md) replaced the fixed session protocol; explicit selection remains\
**First recorded:** 2026-09-13\
**Scope:** Responses and Chat Completions requests

## Context

Quick Ask originally supported only the Responses API. Adding Chat
Completions made more endpoints usable, but the two protocols represent
messages, tool calls and results differently. A request that fails on one
endpoint provides little evidence that another protocol will work.
Trying both can incur a second charge.

## Decision

Default to Responses and use Chat Completions only when explicitly
selected. Save the protocol with the session's configuration and keep it
through retries, export, import and changes to global settings. It changes
only when the user selects a connection that uses another protocol
([ADR 0031](0031-switch-protocols-within-a-session.md)). Never probe for a
protocol or switch after an error.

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
counting, compaction or recovery on a Chat connection. A session can
switch protocols while idle
([ADR 0031](0031-switch-protocols-within-a-session.md)).

The protocol in use determines how history is sent. An individual
operation can still use a provider-specific endpoint. When Chat gained
provider search on 2026-10-18, for example, the Gemini adapter could send
a native search request while preserving the Chat message and its native
metadata for later replay. Ordinary Chat requests use the regular fields.

[ADR 0017](0017-snapshot-request-reasoning-and-search-controls.md) covers
readable Chat reasoning. From 2026-10-21, provider search could run
alongside local read tools. [ADR 0023](0023-manually-select-provider-search-execution.md)
covers the execution modes.
