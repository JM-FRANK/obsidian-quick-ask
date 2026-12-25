# ADR 0031 — Switching request protocols within a session

**Status:** Accepted · Supersedes the fixed session protocol of [ADR 0016](0016-support-chat-completions-by-explicit-selection.md), [ADR 0024](0024-edit-session-history-and-request-configuration.md) and [ADR 0030](0030-speak-anthropic-messages-natively.md). Extends [ADR 0027](0027-project-history-for-the-target-connection.md)\
**First recorded:** 2026-12-25\
**Scope:** Quick Ask 1.2.0 onward

## Context

A session kept one request protocol for its whole life. Using a model
that speaks another protocol meant starting a new conversation and losing
the earlier questions, images and tool results. Since
[ADR 0026](0026-store-sessions-as-a-neutral-event-log.md), every history
event records its protocol and connection and keeps private provider data
apart, so the log holds enough to build a request in another protocol.

## Decision

A session can switch between Responses, Chat Completions and Anthropic
Messages, and back, whenever it is idle. The user chooses. Quick Ask never
detects or changes the protocol by itself.

A connection is identified by its protocol, address, key reference and
model. Items the current connection produced are sent as recorded,
reasoning included. Everything else is converted when the request is
built. The log keeps every item as its producer wrote it, so switching
back restores native replay.

A converted history carries text, written refusals, images and their
placeholders, tool calls and results, and readable summaries. Another
connection does not receive reasoning in any form, signatures, encrypted
content, private compaction checkpoints, hosted search state or the
provider's explanation of a refusal. It gets the full history in place of
a private checkpoint. Reasoning stays visible in the sidebar.

A tool call converted from another protocol gets an ID derived from its
turn, batch and original ID, at most 40 characters of `[A-Za-z0-9_-]`.
The ID is the same across requests, reloads and imports, so the cached
prefix does not move.

If a turn cannot be converted, for example because its recorded tool
arguments are not valid JSON, the switch is refused. The notice names the
question and nothing changes. Quick Ask never drops content silently.

The first switch across protocols writes the feature `mixed-protocols-v1`
and the new configuration in one atomic write
([ADR 0025](0025-let-older-quick-ask-versions-ignore-or-view-newer-data.md)).
Like any first edit, it raises the header schema to 3 or 4
([ADR 0024](0024-edit-session-history-and-request-configuration.md)), so
Quick Ask 1.0.x refuses the file. There is no new schema for switching.
The header configuration still describes only the initial connection, and
from then on each turn must match the configuration in force. Existing
sessions need no migration, and a session that never switches protocol
keeps its format.

Three alternatives were rejected.

- A new schema 6 for switched sessions would have made every older version
  refuse the file. With a feature declaration, 1.1.1 and later can still
  show it read-only.
- Sending reasoning to another protocol as ordinary text would keep more
  of it. Another client did this and
  [reverted it](https://github.com/anomalyco/opencode/pull/60498): models
  then refused, some endpoints returned 400 and the text leaked into
  summaries.
- Detecting the protocol automatically can cost a second charge and hides
  which request was sent, as
  [ADR 0016](0016-support-chat-completions-by-explicit-selection.md) notes.

## Consequences

Quick Ask 1.1.1, 1.1.2 and 1.2.0-beta.1 open a switched session
read-only. A session that began on Anthropic Messages cannot be opened by
those versions at all, as before. Quick Ask 1.1.0 knows the edited schema
but not feature declarations. It can open a switched session, sends only
part of the history and may append to it.

The new model continues without the earlier reasoning, and the first
request after a switch may reuse little cached input. A refused or failed
reasoning signature drops only the reasoning of the connection that
reported it.

The context estimate starts afresh for the target, while usage already
spent keeps adding up. Search and effort choices stay and are judged again
against the target's abilities. Deleting a session asks each connection
that stored remote responses to delete its own. A response that cannot be
attributed to a connection is reported as not deleted.

The sidebar's model menu lists the models of all connections. A selection
exploration still offers only models of its own protocol, and moving an
exploration into an empty session does not change that session's protocol.

Offline tests cannot show that every endpoint accepts converted history.
