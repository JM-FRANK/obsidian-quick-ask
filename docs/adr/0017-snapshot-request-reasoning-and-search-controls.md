# ADR 0017 — Reasoning effort and search authorization at send time

**Status:** Accepted · Extends [ADR 0016](0016-support-chat-completions-by-explicit-selection.md) to readable Chat reasoning\
**First recorded:** 2026-09-13\
**Scope:** Sidebar questions, tool continuations and summaries

## Context

A user can change reasoning effort or web access several times before
sending a question. Persisting each click adds log and backup writes for
choices that may never be used. Reading the controls again during a tool
round could give a running question different permissions or a different
effort level from the one it started with.

## Decision

Keep unsent choices in memory for each session. Capture effort and search
authorization before preparing the question. Once validation and preflight
succeed, record both choices and the next search state in `turn/started`.
Tool continuations use the same choices throughout the turn.

With search off by default, sending consumes a single grant. With search
on by default, the selected state carries forward. An explicit retry takes
the current authorization.

## Consequences

Switching views or sessions preserves unsent choices while the plugin is
running. A restart restores the last committed state. Older
`session/search-state` records remain readable.

From 1.1.1, Quick Ask keeps the declaration for plugin-executed search
in the request even when search is off. This preserves the tool list
for prefix caching. A message records the current setting when it changes
or is missing from active history. The plugin refuses unauthorized calls.
When the provider executes the search itself, Quick Ask instead omits
the hosted tool while search is off.

Compaction summaries never inherit permission to search. Manual
compaction captures the current effort separately. When the previous
request-level effort still applies, the summary reuses it to preserve
the prefix. A pending change then takes effect on the next question.

The requested effort gives no measure of the reasoning performed. Quick
Ask displays only readable reasoning the provider returns, including
Chat's `reasoning_content` or `reasoning` fields. When both aliases are
present, it preserves both fields and displays the text once.

[ADR 0028](0028-preserve-request-prefixes-on-effort-changes.md) describes
how a supported connection can apply a new effort without changing the
beginning of the request.
