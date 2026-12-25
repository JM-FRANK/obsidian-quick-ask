# ADR 0030 — Anthropic Messages as a third request protocol

**Status:** Accepted · Extends [ADR 0016](0016-support-chat-completions-by-explicit-selection.md). [ADR 0031](0031-switch-protocols-within-a-session.md) lets a session switch to and from this protocol\
**First recorded:** 2026-12-24\
**Scope:** Quick Ask 1.2.0 onward, Anthropic Messages connections

## Context

Claude models can be reached through Anthropic's OpenAI-compatible
endpoint, which would need no new protocol. Anthropic
[documents](https://platform.claude.com/docs/en/cli-sdks-libraries/libraries/openai-sdk)
it for testing and comparison: it has no prompt caching, ignores the
reasoning effort and returns no reasoning.

The native Messages API provides all three. It also signs each thinking
block, and newer models bind that signature to the system prompt, tools
and messages before it. Quick Ask normally only appends to a
conversation, but a role change, an image replaced by text or a
compaction changes earlier content. Some models then reject the request.
Others may accept it.

## Decision

Add Anthropic Messages as a third protocol, spoken natively, both to the
official API and to relays that offer it. As in ADR 0016, the user selects
the protocol and Quick Ask never probes or switches by itself. New and fetched
models on the official Anthropic address start with it selected.

Keep each completed thinking block as the provider returned it, and send
it back only to the connection that produced it
([ADR 0027](0027-project-history-for-the-target-connection.md)).

Do not predict which changes invalidate a signature. Send the history as
it is. If the provider answers with a 400 that contains the documented
text `The block is bound to a different conversation`, stop sending every
thinking block recorded so far from that connection. Record that decision in the session first,
then send the request once more. Show any further error. Anthropic
[describes](https://platform.claude.com/docs/en/build-with-claude/preserved-thinking/fix-bound-to-a-different-conversation#remove-by-hand)
this as the way to recover by hand.

All earlier blocks of that connection are removed, not only the one named in the error,
because the reported position may be off and a chain of thinking cannot
have gaps.

Two alternatives were rejected. Comparing each request with what was
signed would copy the provider's rules into Quick Ask and could drift
from them. The beta setting for controlling the check may not exist on a
relay.

Run the provider's web search as a separate request that carries only the
query, as independent mode does in
[ADR 0023](0023-manually-select-provider-search-execution.md). Mixing it
into the main request would require keeping encrypted search results and
resuming paused turns. That can be added later.

## Consequences

A relay that rewords the error is not recognized, and the question fails.
A model that accepts changed history may read reasoning that no longer
matches it, with no error to act on.

After a discard, the model continues from the answers and tool records
without its earlier reasoning. The changed history can also cost cached
input. The log keeps the original blocks.

A search on a Messages connection adds a model request and its usage.
Quick Ask versions that do not know the protocol cannot continue sessions
that began on it.
