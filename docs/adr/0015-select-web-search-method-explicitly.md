# ADR 0015 — Explicit selection of the web search service

**Status:** Accepted · Supersedes automatic routing in [ADR 0014](0014-route-web-search-by-configured-service-and-capability.md)\
**First recorded:** 2026-09-13

## Context

Automatic routing could send a query to a different service when the
selected model lacked hosted search or a dedicated service was unconfigured.
A successful fallback could also conceal a configuration problem. Users
need to know which service will receive a query before enabling search.

## Decision

Use the search service the user selects. The choices are DuckDuckGo
(the default), the model provider's search service, or a dedicated API
from Firecrawl, Exa, Parallel or Perplexity Search.
A capability mismatch or request failure never changes the selection.

Keep a separate named SecretStorage reference for each third-party
search API. The model provider's search service uses the conversation's
model credential, including when it has a separate search endpoint.
DuckDuckGo requires no API key. Each question still needs authorization.

## Consequences

When search is enabled, Quick Ask can reject an invalid selection, a
missing local credential or a known unsupported combination before creating
a turn or clearing the draft. Remote credential rejection may surface only
during the request. Quick Ask makes no extra paid request to test the key.

Users must correct the configuration or choose another service themselves.
On upgrade, an existing dedicated service retains its selection and named
key. The former automatic mode becomes DuckDuckGo.

[ADR 0023](0023-manually-select-provider-search-execution.md) covers how to
execute a search once the user has selected the model provider's service.
