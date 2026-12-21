# ADR 0022 — A separate record of the displayed order of reasoning and tools

**Status:** Accepted\
**First recorded:** 2026-10-21\
**Scope:** Turn presentation and replay in the sidebar

## Context

A streamed answer may alternate between readable reasoning, intermediate
prose and tool calls. Separate buffers for the final text, reasoning and
tool activity lose the order in which those pieces appeared. Parallel
calls can complete out of order, and hosted search metadata can arrive
after the answer.

Saving every streaming delta would add a write for each small update.
Reconstructing the display by running tools again could expose changed
files or repeat a paid search.

## Decision

Keep an optional, versioned sequence of presentation steps for each new
turn. Record readable text and reasoning in segments. Refer to existing
tool activity by group and call ID. Represent parallel calls as siblings
and record only activity actually observed. Keep the final answer outside
the process display.

Flush closed segments at content, attempt and tool boundaries and save the
remaining segment before the turn finishes. Opening a tool detail reads
only recorded data.

## Consequences

The number of writes depends on segment boundaries. For example,
2,000 consecutive reasoning deltas before a tool call form a single
reasoning step. The sidebar can restore the order after reload without
using those steps for requests, accounting, compaction or permissions.

A crash can lose an open segment. Failure to save optional presentation
data leaves the answer usable. Older turns and incomplete records can
fall back to readable buffers and tool activity without claiming an exact
order. Both forms can coexist in one log without migration.

The interaction draws on the [DSH Web process view](https://github.com/deepseek-ai/deepseek-harness/tree/687f282e8625c6b8d11ff58211a90524be2e4317).
Quick Ask implements the presentation independently.
