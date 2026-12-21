# ADR 0025 — Feature declarations for backward-compatible session data

**Status:** Accepted\
**First recorded:** 2026-12-14\
**Scope:** Quick Ask readers and writers from 1.1.1 onward

## Context

A rollback or a Vault synced between devices can expose an older plugin
to a newer writer's data. During the transition from 1.1.0 to 1.1.1, two
changes showed why checking schema numbers and record kinds was insufficient.

Quick Ask 1.1.0 rejected an unfamiliar reasoning update when switching
connections. A subtler problem involved the compaction boundary
`range.to`. After a Responses connection switch, 1.1.0 counted a shorter
list of items than the new reader kept in memory. Interpreting the same
integer in both lists could resend summarized content on upgrade or lose
recent messages on rollback.

## Decision

Classify additions by what happens when an older reader ignores them.
A patch must leave conversations usable by earlier patches of the same
minor version. Only a minor release may declare an incompatible feature.

**Ignorable additions** can appear in either kind of release. Skip unknown
records and fields during replay. Hide unknown provider items in the view,
preserve them for their originating connection and omit them when projecting
history for another connection.

**Incompatible additions** require a named feature if skipping them would
change the meaning of history or break a tool call and result pair. Write
a `session/features` record naming the feature and minimum reader version
before the first dependent record. Declare each feature once and retain
it for the life of the log. Withdrawal leaves the original records on disk.

Give a new meaning a new field name. Preserve unknown settings and values
when saving unrelated settings so an older installation can round-trip
data it cannot interpret.

## Consequences

A reader that recognizes the header but encounters an unknown required
feature can display the conversation read-only. It identifies the feature
and minimum version, refuses writes to the log and still permits export
and deletion. A newer, unknown header schema prevents opening the session.

Readers retain support for the original Responses and Chat schemas (1 and
2) and their edited variants (3 and 4). Future incompatible additions use
feature declarations within those formats.

Quick Ask 1.1.1 introduced the reader without declaring any features.
It translates compaction positions on both read and write to preserve
the 1.1.0 meaning of `range.to`. Replaying new logs with an older release
can expose errors in that translation.

Versions through 1.1.0 predate feature declarations. The one documented
exception to patch compatibility in 1.1.1 is the opt-in GPT-6 effort
update described in [ADR 0028](0028-preserve-request-prefixes-on-effort-changes.md).
