# ADR 0014 — Automatic routing of authorized web searches

**Status:** Routing superseded by [ADR 0015](0015-select-web-search-method-explicitly.md) on 2026-09-13\
**First recorded:** 2026-09-13\
**Scope:** Original search routing and per-question authorization

## Context

Quick Ask could obtain public web results through a dedicated search
service, a model provider's hosted search or a client-managed DuckDuckGo
request. The routes differed in credential requirements and in how much
control the plugin had over execution. Earlier turns could already contain
web sources when a user disabled search.

## Decision

The original policy preferred a configured search API because Quick Ask
could schedule the query and replay its result through the existing tool
system. Hosted search came next on supported connections, with DuckDuckGo
as the last option. Only missing configuration or known lack of support
allowed fallback. Authentication failures, rate limits, network failures
and server errors remained visible.

Capture permission to search for each question. A manual retry uses the
permission selected at retry time. Keep credentials in SecretStorage and
make the route and returned sources visible. Web access grants no additional
permission to discover, read or modify Vault files.

## Consequences

Automatic routing made search available across different configurations,
but the service receiving a query could change when the configuration or
recognized capabilities changed. ADR 0015 replaced that choice with an
explicit service selection.

Previously returned sources can remain in history after search is disabled.
They confer no authority to run another search. This boundary survives the
change in routing.

The original per-question budget applied only to client-executed calls.
A provider could perform several internal searches beyond the client's
control. [ADR 0021](0021-share-tool-concurrency-without-per-question-call-limits.md)
later removed the local total-call limit.
