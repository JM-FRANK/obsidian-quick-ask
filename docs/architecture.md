# Quick Ask architecture

This document explains how Quick Ask turns a question into a request and an answer, which module owns each step, and where to start when you change one. It describes Quick Ask 1.2.

The [architecture decision records](adr/README.md) explain why the design is shaped this way. Two companion documents go deeper into specific topics:

- [Session format](session-format.md) describes the conversation log on disk and the ways it is read back.
- [Context and cache](context-and-cache.md) explains what each request sends and what affects prefix caching and usage.

All source paths below are relative to the repository root.

## Layers

```mermaid
flowchart TD
  Host["Host plugin<br/>release/quick-ask/main.js"] --> Entry["Integration entry<br/>src/quick-ask/index.js"]
  Entry --> Env["Capability slices<br/>environment.js"]
  Entry --> View["Sidebar<br/>view.js"]
  Entry --> Explore["Selection exploration<br/>selection-entry.js"]
  View --> Runtime["Conversation runtime<br/>conversation.js"]
  Runtime --> Store["Session store<br/>sessions.js, session-format.js,<br/>history-replay.js"]
  Runtime --> Tracker["Context tracker<br/>tracking.js"]
  Runtime --> Renderer["Prompt renderer<br/>prompt-renderer.js"]
  Runtime --> Tools["Tools<br/>tool-loop.js, tool.js"]
  Runtime --> Wire["Protocol and transport<br/>protocol.js, transport.js"]
  Explore --> Wire
```

**Host.** Quick Ask ships in two plugins built from the same source ([ADR 0013](adr/0013-publish-quick-ask-from-one-upstream-source.md)). The standalone host, `release/quick-ask/main.js`, loads settings, builds the settings tab and starts the shared integration. Scholar Workbench has its own host. Everything under `src/quick-ask/` is shared.

**Integration entry.** `src/quick-ask/index.js` registers the view, commands, ribbon icon, drag sources for note and PDF selections, and selection exploration, but only on desktop with Quick Ask enabled. Turning the setting off removes every registration without a reload. It also owns the per-session context trackers, Vault event routing, export, import and deletion.

**Capability slices.** `environment.js` is the only module that touches the Obsidian application. It hands the rest of the code plain capability objects for Vault access, plugin storage, secrets, the network, timers and the interface. Core modules such as `conversation.js`, `transport.js`, `tracking.js` and `sessions.js` receive these objects and never read `window`, `document`, global `fetch` or the `obsidian` module. This is what lets most tests run in plain Node.

**Conversation runtime.** `conversation.js` owns the lifecycle of a conversation: one live state per session, loading, sending, stopping, recovery and editing. It allows one running turn per session and limits how many run at once across sessions. Three modules do the work and share that state. `conversation-request.js` builds each request from local history and estimates its size. `conversation-turn.js` runs an accepted question through streaming and tool rounds, and writes its outcome to the session log. `conversation-compaction.js` replaces older history with a checkpoint. The last two use the request module but not each other.

**Session store.** `sessions.js` keeps one append-only JSON Lines log per session and a small, rebuildable index ([ADR 0010](adr/0010-store-quick-ask-sessions-per-file.md)). `session-format.js` converts between the provider-neutral events in the log and the protocol items the rest of the code works with ([ADR 0026](adr/0026-store-sessions-as-a-neutral-event-log.md)). `history-replay.js` rebuilds a session's in-memory state from those items. `session-editing.js` holds the pure projections over a log: effective records after withdrawal, cumulative usage, and the conversion of history for another connection.

**Images.** `image-files.js` reads, stores and finds image files, and `image-resize.js` shrinks the few that are too large. `image-selection.js` decides which images each request carries and which are replaced by text ([ADR 0029](adr/0029-retain-sent-images-by-reference-and-hash.md)). `image-cleanup.js` removes stored images with their last conversation or draft.

**PDF files.** `pdf-files.js` prepares the text and images of a PDF for a question. On each text page, `pdf-layout.js` finds formulas, tables and figures with a bundled recognition model, and `pdf-regions.js` puts placeholders for them into the text. `pdf-references.js` leaves out the reference list. `pdf-attachments.js` runs this in the background for the PDFs and selections waiting above the input. Only `pdfjs/` calls pdf.js, which comes with Obsidian, or knows how its viewer lays out selectable text. The other modules get plain data from it, so a new pdf.js version is handled there.

**Context tracker.** `tracking.js` owns the files and selections a user adds. It decides what the next question carries: a whole file the first time, a filtered diff after an edit, or a reference.

**Prompt renderer.** `prompt-renderer.js` turns those additions into the `<quick_ask_context>` envelope and assembles the fixed instructions. Each turn records the renderer version it used.

**Tools.** `tool-loop.js` executes the calls a model makes in one batch. `tool.js` implements the read-only `read-text-file` and `get-image` tools against session allowlists, and `pdf-tools.js` implements `read-pdf-pages`, `read-pdf-region` and `search-pdf`. All of them run through one queue shared by all sessions ([ADR 0021](adr/0021-share-tool-concurrency-without-per-question-call-limits.md)). Web search policy starts in `web-search.js`.

**Protocol and transport.** `protocol.js` holds one descriptor per request protocol: Responses, Chat Completions and Anthropic Messages. Each descriptor supplies message shapes, the request body, tool shapes and capability flags ([ADR 0016](adr/0016-support-chat-completions-by-explicit-selection.md), [ADR 0030](adr/0030-speak-anthropic-messages-natively.md)). A session can use any of them in turn; `session-editing.js` converts earlier history into the shapes of the protocol in use ([ADR 0031](adr/0031-switch-protocols-within-a-session.md)). `transport.js` runs one attempt: it sends the request, parses the stream, classifies failures and applies the retry policy. Protocol-specific wire adapters such as `anthropic-messages.js` plug into this shared transport. `provider-compat.js` is the one table of provider differences: which official endpoints and models support what, and how each provider reports usage.

**Presentation.** `view.js` is the sidebar, `sidebar-drawer.js` its list of conversations and explorations, and `session-search-view.js` the search within a conversation. The view captures the draft and renders projections the runtime publishes, but it never builds a request. Other presentation modules draw the conversation, the composer and the exploration popup.

## A sidebar question, end to end

The sidebar path touches most of the code. Following it once is the fastest way to orient yourself.

1. **Submit.** The sidebar captures the draft: question text, `[[` references, dragged selections, images and any moved exploration. It reserves the session first, so a second send on the same session is refused before it can touch the context tracker.
2. **Stage context.** The tracker reads each file that needs it and returns this question's additions in a fixed order: new files with their text, diffs for changed tracked files, renames and deletions, references and selections.
3. **Validate and capture choices.** The runtime checks the session's connection and secret, then captures the reasoning effort, search authorization and image support for this question. Later clicks do not affect a running turn ([ADR 0017](adr/0017-snapshot-request-reasoning-and-search-controls.md)). Attached images are read once and reused for the whole turn.
4. **Price the request.** The runtime estimates the whole prospective request against the session's context window. Near the limit it may ask the provider for an exact input count. A request that cannot fit, even after compacting older history, is refused here.
5. **Record the start.** The runtime appends `turn/started`, with the question, the staged additions, image paths, the captured choices, the connection snapshot and the original draft for withdrawal. In a conversation from 1.1.x, the first new question also declares the 1.2 format in the same write. If pricing found that older history must be compacted, compaction runs now, and the request is priced again.
6. **Build and send.** The request is assembled from local history: instructions, tools, the history converted for the current connection, and the new turn's input. Images from earlier turns are checked against their recorded hashes. The transport sends it and reports stream events.
7. **Acceptance.** When the provider signals that it accepted the request, the tracker commits the staged additions as sent context and starts tracking those files. The rendered input is appended to history and to the log as `history/input`. Before this point a failure leaves the question retryable with the same staged context. The one change that can remain is a replacement for an earlier image that is no longer available.
8. **Stream.** Answers in all three protocols arrive as a stream. If the direct connection fails before any event, the transport falls back to Obsidian's network service, which delivers the whole stream at once. Native Gemini search is the exception and does not stream. Text and readable reasoning update the turn as they arrive. The runtime publishes projections for the view and saves the ordered presentation steps separately ([ADR 0022](adr/0022-replay-ordered-reasoning-and-tool-presentation.md)).
9. **Tools.** If the completed attempt asks for tools, the tool loop executes the batch. The generation and each tool result are appended to history and to the log, and a continuation request is sent within the same turn. This repeats until the model answers without tool calls.
10. **Finish.** The runtime appends the final generation, gives any completed call that never ran a result saying its outcome is unknown, adds the turn's usage to the session total and writes `turn/finished` with the final state.

One rejection is retried with a changed history. If an Anthropic Messages request is refused because earlier thinking no longer matches the conversation, `conversation-request.js` records that the thinking is discarded and sends the request once more ([ADR 0030](adr/0030-speak-anthropic-messages-natively.md)). This covers questions, tool rounds and summaries.

A failure after acceptance keeps the partial answer and never resubmits on its own, so the same context is never accepted twice. When the provider rejects a request because the context is too long, the turn fails and the question stays available for a manual retry. Quick Ask does not compact and resend by itself. A restart during a turn leaves `turn/started` without `turn/finished`. When the session next opens, that turn is marked interrupted and offered for an explicit retry.

## A selection exploration

Selection exploration is a separate path that shares only the transport, protocol descriptors and settings. Its modules are named `selection-*.js`. `selection-entry.js` registers the entry points: the editor context menu, the optional selection button and sidebar messages. `selection-exploration.js` runs the requests.

Each exploration binds its own connection snapshot and builds every request from its source and the branch being continued. An exploration started from a sidebar message freezes the conversation's questions and answers once, when it starts, as a Markdown note, and from then on follows the same path as one started from a note.

Each exploration is an append-only log of its own under `quick-ask/explorations/`, in the event format of sessions plus records for the tree. `exploration-log.js` reads and writes the logs, `exploration-index.js` keeps a rebuildable list of cards, and `exploration-storage.js` decides when to save. A card can exist without its content in memory: the content is read when a card is opened, and beyond 32 MiB the least recently used content is released.

Moving one into a conversation adds it to the sidebar draft. It becomes part of the session only when the next question is accepted, like any other staged context.

## Rules the code keeps

These hold across the codebase. A change that breaks one usually needs a decision record first.

- **Nothing is sent without a submitted question.** Opening the sidebar, enabling the plugin, selecting a model and replaying a log make no request. Model discovery runs only when the user saves connection details or asks for a refresh ([ADR 0019](adr/0019-manage-model-connections-as-provider-profiles.md)).
- **The log is written before the answer is requested.** `turn/started` is durable before compaction or the generation request, and each later fact is appended as it happens. Earlier records are never changed. Edits are new events, and the first edit also upgrades the header ([ADR 0024](adr/0024-edit-session-history-and-request-configuration.md)).
- **Requests come from local history.** Quick Ask does not rely on provider-side conversation state ([ADR 0012](adr/0012-prefer-local-quick-ask-conversation-replay.md)). Items keep the connection that produced them, and each request converts history for its target connection ([ADR 0027](adr/0027-project-history-for-the-target-connection.md)). A connection is its protocol, address, key reference and model.
- **The user chooses the protocol.** A session changes protocol only when the user selects a connection that uses another one while the session is idle ([ADR 0031](adr/0031-switch-protocols-within-a-session.md)). No request probes for another protocol or switches after an error.
- **A switch drops nothing silently.** What another connection cannot receive is fixed by rule. If a turn cannot be converted, the switch is refused and nothing changes.
- **Display data never drives requests.** Presentation steps, tool activity, usage pills and history windows are read only by the view. Replay, permissions and accounting use the canonical items and records.
- **Tools are read-only and allowlisted.** `read-text-file` reads only files the user sent in this session, including the source note of a moved exploration, and `get-image` reads only images the session has authorized ([ADR 0020](adr/0020-retrieve-sent-images-on-explicit-tool-calls.md)). `read-pdf-pages`, `read-pdf-region` and `search-pdf` reach only PDFs added to this session. None of them can list, search or modify the Vault.
- **A PDF search cannot block Obsidian.** `search-pdf` matches the model's regular expression in a separate worker, which is stopped after two seconds or when the user stops the answer.
- **Core modules stay host-free.** New behavior that needs Obsidian goes through a capability slice in `environment.js`.

## Where to change what

Start from the area you are changing. The modules listed are entry points; each one leads to the smaller modules it uses.

| Area | Start in `src/quick-ask/` |
|---|---|
| Request protocols, streaming and retries | `protocol.js`, `transport.js`, `chat-completions.js`, `anthropic-messages.js` |
| Provider differences and usage fields | `provider-compat.js` |
| Conversation lifecycle: loading, sending, recovery, editing | `conversation.js` |
| What a request contains | `conversation-request.js` |
| Running a turn: streaming, tool rounds, results | `conversation-turn.js` |
| Session storage, replay and editing | `sessions.js`, `session-format.js`, `history-replay.js`, `session-editing.js` |
| Context: tracked files, selections, the envelope and instructions | `tracking.js`, `prompt-renderer.js` |
| Compaction, token estimates and usage | `conversation-compaction.js`, `compaction.js`, `tokens.js` |
| PDF files: reading, recognition, page images and tools | `pdf-files.js`, `pdf-attachments.js`, `pdf-tools.js`, `pdfjs/index.js` |
| Tools and web search | `tool.js`, `tool-loop.js`, `web-search.js` |
| Connections, roles and settings | `settings.js`, `provider-profiles.js` |
| Selection exploration | `selection-entry.js`, `selection-exploration.js` |
| Sidebar and rendering | `view.js` |

Most test suites are named after the module they cover, so `tests/quick-ask-tracking.cjs` covers `tracking.js`. Integration suites cover several modules together. To find every suite that loads a module, search the tests for its path:

```sh
grep -l "quick-ask/tracking" tests/quick-ask-*.cjs
```

`npm test` runs every suite in this repository. To run one, pass its file to Node, for example `node tests/quick-ask-tracking.cjs`.

Some suites drive the sidebar through test doubles. The DOM suites, such as those for the sidebar view and the composer view, run only in the maintainer's main project, as [Compatibility and validation](compatibility.md#automated-evidence) describes. A change to that code is tested there when the pull request is imported.
