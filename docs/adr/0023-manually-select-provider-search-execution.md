# ADR 0023 — Explicit execution modes for provider search

**Status:** Accepted\
**First recorded:** 2026-10-22\
**Scope:** Connections using the model provider's hosted search service

## Context

Some endpoints accept hosted search and local read functions together.
Others reject the combination. A relay can also silently discard a tool.
An answer with no citations gives too little evidence to distinguish that
case from a model choosing to answer without searching.

Automatically retrying with another mode could add a paid request and
change which conversation data accompanies the search.

## Decision

Once the user selects provider search under [ADR 0015](0015-select-web-search-method-explicitly.md),
use the matching connection profile's mode for the next question. Keep
the session's endpoint and credential. If no unique profile matches,
use the mode saved in the session. Freeze the route for the turn.

**Mixed mode** is the default. When the question allows search, declare
hosted search alongside file and image functions in the main request.
On a compatibility error, suggest independent mode and leave the choice
to the user.

**Independent mode** exposes a local `web_search(query)` function to
the main model. Schedule authorized calls through the shared tool queue.
Use the same connection and model for a separate request with native
search enabled. The query is its only user content. Omit the main role,
history, attachments and local functions. Reject any function call
returned by the search request.

## Consequences

Mixed mode can use the main conversation directly. Independent mode
isolates the search request but adds model calls. Its output budget is
2,048 tokens, with up to 12,000 characters of answer text returned to the
main conversation along with validated source links.

Treat that output as untrusted evidence. Save the tool result for replay
without repeating the search or importing the child request's private
protocol state. Search usage counts toward turn and session totals.
It cannot measure how much of the main model's context window is occupied.

The modes apply only to hosted search. Dedicated APIs, including
DeepSeek Search, and DuckDuckGo keep their own execution paths.
