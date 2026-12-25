# ADR 0020 — Replayable path references for image tool results

**Status:** Accepted · Extends [ADR 0018](0018-send-images-once-and-retain-only-paths.md) · Re-reading and combined limits superseded by [ADR 0029](0029-retain-sent-images-by-reference-and-hash.md) from Quick Ask 1.2.0\
**First recorded:** 2026-10-21\
**Scope:** Explicit `get-image` calls and their results

## Context

Quick Ask omits ordinary attachments from follow-up requests. A later
question may depend on a figure in an attachment or in a paper already
shared with the conversation. Fetching every embedded image would send
unrelated material. Searching the Vault for a matching filename could
disclose a different document's figure.

A tool result also has a different lifetime from an attachment. The model
may need the result across several tool rounds, including after a restart.

## Decision

Allow the model to request an image explicitly in either of two ways.

- **Direct access.** Require an exact Vault-relative image path authorized
  by an accepted attachment or a successful image read in this session.
  A draft gives no permission.
- **Document link.** First check that the session may read the specified
  Markdown file. Verify that its current contents contain the requested
  link and resolve it to one exact image path. A successful read also
  authorizes that path for direct access.

Resolve Markdown destinations relative to the document directory, even
without a leading `./`. Resolve wikilinks from the Vault root unless
they begin with `./` or `../`. Reject external URLs, absolute filesystem
paths and paths escaping the Vault. A missing file stays missing even if
another directory contains the same name.

Store the tool's text and resolved image path in the session. For every
request that includes the result, read the current bytes at that path.
A new document-link call checks the document again. Replaying an existing
result keeps its resolved target even if the document has changed.

## Consequences

Compaction can remove a result from active history while leaving its path
authorized for a later call. Withdrawal has a different effect. If the
withdrawn turn was the only grant, the session loses direct access to
that path ([ADR 0024](0024-edit-session-history-and-request-configuration.md)).

A missing, unauthorized or invalid source yields a text error for that
request and leaves the saved record intact. A restored file can be read
later, and a changed file can yield different pixels.

Responses carries image blocks in the function result. Chat Completions
places the images in a user message after the complete batch of tool
results. Input counting and compaction must account for the same images.

Each occurrence counts toward the combined limit of 20 images and
200 MiB of source data, including pending attachments. The per-file
limit is 20 MiB. Duplicate paths may share a read within one request.
If the combined limit fails, Quick Ask stops reading further sources and
returns text errors for the tool images. Valid pending attachments retain
their usual behavior.

Replaying a result can incur image input costs without a new tool call.
[ADR 0021](0021-share-tool-concurrency-without-per-question-call-limits.md)
replaced the original per-question tool budget with shared concurrency.
