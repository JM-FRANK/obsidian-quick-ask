# ADR 0029 — Sent images retained by reference and content hash

**Status:** Accepted · Supersedes the replay rule of [ADR 0018](0018-send-images-once-and-retain-only-paths.md) and the re-read rule of [ADR 0020](0020-retrieve-sent-images-on-explicit-tool-calls.md)\
**First recorded:** 2026-12-24\
**Scope:** Quick Ask 1.2.0 onward

## Context

Quick Ask sent an attachment only with the first request of a question.
After one tool call, the model could no longer see the image it was asked
about. A `get-image` result stayed in history, but each request read the
file again, so an edited file silently changed earlier context.

Both behaviors change input that a provider has already seen. That costs
cached input, and recent Claude models can reject reasoning returned after
such a change.

Keeping a private copy of every image would make history immutable. It
would also store most Vault images twice.

## Decision

Replay every sent image, on every protocol, for as long as its question or
tool result remains in active history. This applies to attachments and to
`get-image` results.

Store a reference instead of a copy: the path, the SHA-256 of the bytes that
were sent, and their size. Before each request, read the file and compare
the hash. Within one turn, reuse the bytes already read. If the path is gone,
look for a file with the same size and hash. A match changes only where the
bytes are read from. Text already sent to the model keeps the original path.

Keep a file of our own only when the Vault has no identical one. Pasted and
external images go to the plugin's image directory, named by hash. An image
that must be shrunk before sending also gets a stored result, because
encoding it again might produce different bytes.

When the original bytes are no longer available, replace the image with a
fixed sentence and record that choice in the session. Use one sentence for a
changed file and another for a missing one. Apply the same method to the
oldest images when a request would exceed the session limit, and remove
about a quarter at once. Never revise a recorded replacement, even if the
file returns.

Delete a stored image with the last session or draft that uses it. Decide by
location: only files in the plugin's own image directory may be removed.

## Consequences

Follow-up questions keep their images without another tool call. Each request
uploads the images again and their tokens occupy context, usually at the
cached input price.

A replacement costs one cache miss from that image onward. Recording it
prevents repeated misses when a file changes back and forth. The model can
still call `get-image` for the current version of a file.

An image overwritten in the Vault cannot be recovered for the conversation.
Accepting that loss is what allows most images to be stored once.

Exports still contain no image data. An imported conversation replaces an
image it cannot find when it continues.

Sessions with retained images declare a required feature
([ADR 0025](0025-let-older-quick-ask-versions-ignore-or-view-newer-data.md)).
Images sent before the upgrade are not added to history, because nothing
proves that the current file is the one that was sent.
