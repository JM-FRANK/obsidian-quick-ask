# ADR 0012 — Local conversation replay for Responses requests

**Status:** Accepted\
**First recorded:** 2026-09-12\
**Scope:** OpenAI and compatible Responses endpoints

## Context

The [Responses API](https://developers.openai.com/api/docs/guides/conversation-state)
allows a client to send the conversation history or refer to a previous
response and rely on the server to restore it. Quick Ask originally used
the response ID to continue a conversation.

In one five-turn conversation, a paper remained in the local log while
provider-reported input fell from 15,251 tokens to about 550 on later
requests. The counts alone could not establish what the server had retained.
A successful request and a valid response ID gave Quick Ask no way to verify
that the next request would include the paper.

## Decision

Build each turn's input from the local history that still applies to the
conversation. Send `store: false` and omit `previous_response_id` on every
Responses endpoint. Existing sessions adopt this policy on their next
turn without a log rewrite.

Replay accepted context, questions, assistant output, reasoning items,
function calls and results in their recorded order. A continuation includes
each call and result once, even when the tool executor has already appended
them to history.

## Consequences

Quick Ask controls the history it submits and can continue after a restart
without relying on remote retention or paying for a capability probe.
Follow-ups carry more data. Replayed items use context space, and the
provider's usage reports remain the basis for accounting.

Compaction preserves the full local log. When a checkpoint applies to
the target connection, Quick Ask sends tracked file references, the
checkpoint and the retained history in that order. Quick Ask can use the log
to reconstruct the prefix for a connection that cannot use the checkpoint
([ADR 0027](0027-project-history-for-the-target-connection.md)).

Quick Ask keeps response IDs for diagnostics. It marks new runs with
`stored: false`, skips remote retrieval and deletion for them, and allows
interrupted turns to be retried. For older runs without that marker it can
still attempt to retrieve or delete responses stored by earlier releases.
