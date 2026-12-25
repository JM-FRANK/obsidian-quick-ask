# ADR 0018 — Image attachments in the first generation request

**Status:** Replay and cache cleanup superseded by [ADR 0029](0029-retain-sent-images-by-reference-and-hash.md) from Quick Ask 1.2.0 · Extended by [ADR 0020](0020-retrieve-sent-images-on-explicit-tool-calls.md) for image tool results\
**First recorded:** 2026-10-05\
**Scope:** Images attached to a question

## Context

Replaying an image with every follow-up would repeatedly send its bytes,
even when the rest of the conversation concerned only text. Keeping a
permanent copy in the session would also increase the size of logs,
exports and backups. A path is enough to locate a preview as long as
the source remains available.

## Decision

Include attachment bytes in the initial generation request for a question.
Exclude them from the history replayed for tool continuations, follow-ups
and compaction. This is an exception to the local replay policy in
[ADR 0012](0012-prefer-local-quick-ask-conversation-replay.md).

Keep Vault-relative paths in the session. Reference original Vault images
in place and store pasted or external files in the plugin's image cache.

## Consequences

Logs and exports stay smaller, but an export alone cannot reproduce the
images. A preview may show a changed file or a placeholder. An explicit
retry reads the current source and stops if the image is unavailable.

The same bytes can cross the network more than once. Near the context
limit, Quick Ask may send the proposed input, including images, to the
Responses input-token counting endpoint before asking for an answer.
Transport retries can also repeat the initial request.

Cached files are kept by default. With retention disabled, the next
Obsidian reopen clears the cache. Reloading the plugin leaves it intact.
Cleanup never removes original Vault images.

An explicit request by the model to read the image creates a separate
tool result with the replay lifetime defined in ADR 0020.
