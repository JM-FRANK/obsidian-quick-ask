# ADR 0024 — Session edits as events between turns

**Status:** Accepted · Amends [ADR 0019](0019-manage-model-connections-as-provider-profiles.md) on the lifetime of session settings\
**First recorded:** 2026-10-24\
**Scope:** Quick Ask 1.1 session editing. [ADR 0027](0027-project-history-for-the-target-connection.md) revises how another connection receives history, and [ADR 0031](0031-switch-protocols-within-a-session.md) lets a selection change the protocol.

## Context

Users need to correct a question or change the role or model used for
the next answer. Deleting the last exchange would also remove evidence
of usage already reported by the provider. Updating an earlier configuration
in place would obscure which model produced an answer. Either operation
could race with a tool continuation or compaction.

## Decision

Allow edits only when the session is idle. Record each edit as a new event
and keep earlier turns and their actual configurations intact.

A role or model selection appends `session/configured` with a concrete
snapshot. From 1.2.0 the model may use another request protocol
([ADR 0031](0031-switch-protocols-within-a-session.md)).
Validate the effective history before committing a changed connection.
Automatic retries, tools and compaction stay with the request that
started them. A manual retry uses the current selection.

Withdrawal appends `session/withdrawn` for the last effective turn and
restores its saved draft, including selections, files and image paths.
A completed, failed or stopped turn is eligible if the original draft is
available. Protect unsent work by refusing withdrawal over a newer draft
and locking input briefly during the commit.

## Consequences

Two readings of the same log serve different purposes.

- **Effective history** excludes the withdrawn turn and checkpoints that
  incorporated it. Messages, model input, file tracking, image permissions
  and tools all use that history. Independent file renames, deletions,
  removals and explicit configuration changes survive withdrawal.
- **Cumulative usage** includes reported attempts and compaction charges
  from the full log. Withdrawal can reduce context occupancy without
  reducing the total usage already incurred.

Withdrawal leaves the original question, answer and tool records in the
log and in exports. The restored draft survives restart and export/import.
Clearing it allows another withdrawal. A legacy turn without a complete
draft remains readable but cannot be withdrawn.

The first edit upgrades the Responses header from schema 1 to 3 or the
Chat Completions header from 2 to 4. An older reader must refuse the
upgraded log because ignoring an edit could revive withdrawn content.
Opening an unedited log leaves its format unchanged.

The header and event must commit together. Renaming a temporary file
over an existing destination failed in the Vault, so Quick Ask uses
`DataAdapter.process` to check the original content and commit the
change atomically. A stale sequence or intervening write rejects the edit.
