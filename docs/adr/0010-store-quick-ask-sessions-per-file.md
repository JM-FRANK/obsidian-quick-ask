# ADR 0010 — One append-only log per Quick Ask session

**Status:** Accepted\
**First recorded:** 2026-09-11\
**Scope:** Local session storage in each Quick Ask host

## Context

A session can contain complete Markdown files, tool results and a long
conversation. Storing all of that in the plugin's `data.json` would make a
change to one setting or one answer require a rewrite of every conversation.
At startup the sidebar needs only enough information to list sessions.

Obsidian's `Plugin.loadData()` and `Plugin.saveData()` operate on a single
settings file. Separate session files require the host to manage their
paths, write order and recovery.

## Decision

Keep settings in `data.json`. Give each session a JSON Lines log at
`quick-ask/sessions/<session-id>.jsonl` and maintain a small, rebuildable
index at `quick-ask/index.json`. The host resolves both paths relative to
`PluginManifest.dir` and handles file access through Obsidian's public
`DataAdapter`.

Write a versioned header when creating a session. Serialize subsequent
appends within that session and give each record a consecutive sequence
number. Record operations on earlier content as new entries.

## Consequences

Startup can read the index and load conversations on demand. A write to one
session leaves every other log untouched. If the index is lost, Quick Ask can
rebuild it from the session directory.

Quick Ask reads and validates the session log before each append, so the
cost grows with the conversation. An invalid record or a break in the
sequence blocks further appends. If a write stopped partway through the
final line, Quick Ask can discard that line and retain the valid prefix.

A long conversation continues to consume disk space even when only part of
it is sent to the model. The host also has to handle format changes that
require updating the header together with a new record, as described in
[ADR 0024](0024-edit-session-history-and-request-configuration.md).
