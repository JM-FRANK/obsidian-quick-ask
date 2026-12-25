# Quick Ask architecture decisions

Each record explains a design choice and its consequences. The numbers follow the original decision log, so gaps are expected.

## Distribution

- [ADR 0011 — Quick Ask as an optional Scholar Workbench feature](0011-ship-quick-ask-inside-the-scholar-workbench-release.md)
- [ADR 0013 — Two plugin distributions from one Quick Ask source](0013-publish-quick-ask-from-one-upstream-source.md)

## Session storage and replay

- [ADR 0010 — One append-only log per Quick Ask session](0010-store-quick-ask-sessions-per-file.md)
- [ADR 0012 — Local conversation replay for Responses requests](0012-prefer-local-quick-ask-conversation-replay.md)
- [ADR 0024 — Session edits as events between turns](0024-edit-session-history-and-request-configuration.md)
- [ADR 0025 — Feature declarations for backward-compatible session data](0025-let-older-quick-ask-versions-ignore-or-view-newer-data.md)
- [ADR 0026 — Provider-neutral session log and an in-house request layer](0026-store-sessions-as-a-neutral-event-log.md)
- [ADR 0027 — Connection-specific history at request time](0027-project-history-for-the-target-connection.md)

## Models and request protocols

- [ADR 0016 — Explicit selection of the request protocol](0016-support-chat-completions-by-explicit-selection.md)
- [ADR 0030 — Anthropic Messages as a third request protocol](0030-speak-anthropic-messages-natively.md)
- [ADR 0031 — Switching request protocols within a session](0031-switch-protocols-within-a-session.md)
- [ADR 0019 — Connection profiles and session configuration snapshots](0019-manage-model-connections-as-provider-profiles.md)
- [ADR 0017 — Reasoning effort and search authorization at send time](0017-snapshot-request-reasoning-and-search-controls.md)
- [ADR 0028 — Stable request prefixes across reasoning effort changes](0028-preserve-request-prefixes-on-effort-changes.md)

## Web search

- [ADR 0014 — Automatic routing of authorized web searches](0014-route-web-search-by-configured-service-and-capability.md)
- [ADR 0015 — Explicit selection of the web search service](0015-select-web-search-method-explicitly.md)
- [ADR 0023 — Explicit execution modes for provider search](0023-manually-select-provider-search-execution.md)

## Images, tools and process history

- [ADR 0018 — Image attachments in the first generation request](0018-send-images-once-and-retain-only-paths.md)
- [ADR 0020 — Replayable path references for image tool results](0020-retrieve-sent-images-on-explicit-tool-calls.md)
- [ADR 0029 — Sent images retained by reference and content hash](0029-retain-sent-images-by-reference-and-hash.md)
- [ADR 0021 — Shared tool concurrency across sessions](0021-share-tool-concurrency-without-per-question-call-limits.md)
- [ADR 0022 — A separate record of the displayed order of reasoning and tools](0022-replay-ordered-reasoning-and-tool-presentation.md)
