# ADR 0013 — Two plugin distributions from one Quick Ask source

**Status:** Accepted · Supersedes the single-release decision in [ADR 0011](0011-ship-quick-ask-inside-the-scholar-workbench-release.md)\
**First recorded:** 2026-09-13\
**Scope:** Scholar Workbench and the standalone Quick Ask plugin

## Context

Some users want Quick Ask without the PDF and citation features of
Scholar Workbench. A standalone plugin can ship on its own schedule.
Maintaining a second implementation would require applying the same
changes to conversation handling, settings and the editor in two places.
Existing Scholar Workbench installations also have saved workspaces and
session data tied to their plugin identity.

## Decision

Maintain one implementation in `src/quick-ask/` and build it for two hosts.
The hosts own startup, integration with plugin settings and distribution
metadata. Both use the same feature code, translations, styles and build
machinery for the Composer and its dependencies.

Generate the standalone repository from an explicit set of files at a
selected upstream commit. Record the source and managed files in
`upstream.json`. Reject unaccounted changes to managed files during sync
and remove files that leave the selected set. A working-tree export is
a preview and cannot be released.

## Consequences

The standalone plugin has its own versions and release schedule. A sync
can be reviewed and built independently before publication. Changes to
shared behavior must reach the common source to survive future exports.

Each host keeps its own view identity and storage directory. Scholar
Workbench retains `scholar-quick-ask-view` for saved workspaces. The
standalone plugin uses `quick-ask-view`. Moving a conversation between
hosts requires explicit export and import. If both hosts keep plaintext
backups, each needs a separate destination.

The standalone distribution is licensed under Apache License 2.0, a choice
made on 2026-09-13. Bundled dependencies retain their own licenses.
