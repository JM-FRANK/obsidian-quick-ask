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

From 1.1.3, resolve the context window at the start of each question.
Capacity controls local budgeting and can be corrected without changing
the destination. Use the profile matching the saved ID, address and
secret reference. For sessions without an ID, require a unique match by
address and secret reference. Use the current window for the same model
ID on that profile, or the saved window if either match fails. Keep the
value fixed through preparation, retries, tool calls and compaction.
Existing logs and the session format stay unchanged.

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

Keep the source alongside each model's numeric window so a refresh can
replace the 200K default or an earlier provider value while respecting a
manual entry, even one of 200K. Clearing is a manual choice that disables
proactive compaction. A manually added model inherits the protocol and
starts at the default window. Older settings cannot distinguish an
explicit 200K from the default. Treat it as the default and preserve all
other saved values, including a blank, as manual choices.
