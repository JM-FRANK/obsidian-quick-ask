# ADR 0011 — Quick Ask as an optional Scholar Workbench feature

**Status:** Partially superseded by [ADR 0013](0013-publish-quick-ask-from-one-upstream-source.md)\
**First recorded:** 2026-09-12\
**Scope:** The original desktop distribution. The built-in feature remains available.

## Context

Quick Ask was designed to work alongside the reading tools in Scholar
Workbench. Shipping a second plugin would give it an independent release
schedule, but users who wanted both features would have to install,
configure and update two plugins.

Obsidian's plugin manifest had no dependency mechanism. Its public API
provided no way for Scholar Workbench to install and activate another
plugin. Downloading executable plugin code on first use would still require
writing to the configuration directory and reloading the application.
A cache for runtime data could not solve that installation problem.

## Decision

Ship Quick Ask in the Scholar Workbench bundle as an optional desktop
feature, enabled by default. Disabling it removes its runtime registrations.
Enabling it alone sends no note content. A user must submit a question
before Quick Ask sends that content.

Keep the implementation together under `src/quick-ask/` so another build
target can reuse it.

## Consequences

Users get both features with one installation. The bundle includes the
Quick Ask code even for users who turn it off. The size cost depends on
the built bundle.

The source boundary made a second distribution possible without a fork.
ADR 0013 ended the restriction to a single release and retained the
built-in option.
