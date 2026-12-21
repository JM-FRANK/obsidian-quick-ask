# ADR 0019 — Connection profiles and session configuration snapshots

**Status:** Partially superseded by [ADR 0024](0024-edit-session-history-and-request-configuration.md) for explicit changes to an existing session\
**First recorded:** 2026-10-18

## Context

Several models can share a service address and a credential while using
different request protocols or context windows. A single set of global
fields makes switching services disruptive. A live reference to those
fields could also redirect a follow-up or an automatic retry when the
user edits settings.

## Decision

Group a base URL, a named secret reference and a catalog of models in a
connection profile. Each profile remembers its selected model. Each model
has its own protocol and context capacity. System roles and independent
search services remain separate.

Copy concrete connection and model values into each new session. The
original policy fixed them for the lifetime of the session. ADR 0024 later
allowed an explicit change while idle. Editing or deleting a catalog entry
still cannot silently redirect a session.

## Consequences

A user can change the defaults for future sessions without changing
where an existing conversation is sent. Removing a profile leaves its
named secret and existing sessions intact. A session stores the secret's
name and resolves its value when making a request. Replacing a key under
the same name therefore affects existing sessions. Exports include only
the name, and importing conversations leaves the global catalog in place.

Older single-connection settings become a default profile, preserving
incomplete values and a deliberately blank capacity. Compatibility fields
mirror the selected connection and model so older settings remain usable.

A saved change to the address or credential, or an explicit refresh, can
request the model list from that connection. Opening settings or selecting
a profile alone causes no request. Discovery sends no note content and
preserves manual entries and overrides. A listed model may still reject
the chosen protocol or tools, so manual configuration remains available
even when discovery fails.
