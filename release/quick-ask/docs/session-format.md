# Quick Ask session format

This document describes how Quick Ask 1.2 stores a conversation on disk and how the same log is read for different purposes. It is a reference for contributors who change storage, replay or editing, and for anyone who reads a session file directly.

The design behind the format is in [ADR 0010](adr/0010-store-quick-ask-sessions-per-file.md) (one log per session), [ADR 0024](adr/0024-edit-session-history-and-request-configuration.md) (edits as events), [ADR 0025](adr/0025-let-older-quick-ask-versions-ignore-or-view-newer-data.md) (reading data from newer versions) and [ADR 0026](adr/0026-store-sessions-as-a-neutral-event-log.md) (provider-neutral history). User-facing version rules are in [Compatibility and validation](compatibility.md#data-compatibility). The code lives in `src/quick-ask/sessions.js`, `session-format.js`, `session-editing.js` and `history-replay.js`.

## Files

Quick Ask keeps its data in the plugin directory, usually `.obsidian/plugins/quick-ask/`:

| Path | Content |
|---|---|
| `data.json` | Settings, including connection profiles and the names of secrets. API keys stay in Obsidian's secret storage. |
| `quick-ask/sessions/<session-id>.jsonl` | One append-only log per conversation. |
| `quick-ask/index.json` | The session list: titles, activity times, order and the active session. |
| `quick-ask/image-cache/` | Copies of pasted and external images. |

The index is a cache. If it is missing or invalid, Quick Ask rebuilds it from the session files. The order and the active selection may reset, but no conversation content is lost, because none is stored there.

Images are not stored in the log. Images from the Vault are referenced by path. Pasted and external images are copied into `quick-ask/image-cache/`, and the log references the copy ([ADR 0018](adr/0018-send-images-once-and-retain-only-paths.md)).

## Log structure

A session file is JSON Lines: one JSON object per line, each line ending in a newline. The first line is the header. Every later line is a record.

### Header

```json
{"kind":"header","schemaVersion":1,"sessionId":"mj8k2r1-0f3ab-1","createdAt":"2026-12-20T09:00:00.000Z","title":"","config":{"protocol":"responses","baseUrl":"https://api.openai.com/v1","secretId":"openai","model":"gpt-6.2-sol","contextWindowTokens":200000,"systemPrompt":""}}
```

`config` is the connection and role snapshot the session was created with. Later changes are recorded as `session/configured` records rather than by editing the header. The `config` above is shortened. A real snapshot also carries the role and connection profile identifiers, the provider search mode, the interface language and the creation time.

`schemaVersion` identifies the protocol and whether the log has been edited:

| Version | Meaning |
|---|---|
| 1 | Responses session, never edited |
| 2 | Chat Completions session, never edited |
| 3 | Responses session after its first withdrawal or role or model change |
| 4 | Chat Completions session after its first withdrawal or role or model change |

The first edit rewrites the header to 3 or 4 together with the edit record, in one atomic write. Quick Ask 1.0.x refuses versions 3 and 4, because ignoring an edit could bring withdrawn content back. A header version above 4 means a newer Quick Ask wrote the log. This version then refuses to open it.

The header version does not say whether the log uses the provider-neutral history of 1.2. A `session/features` record does, as [Upgrading from 1.1.x](#upgrading-from-11x) explains.

### Records

```json
{"seq":0,"at":"2026-12-20T09:00:05.120Z","kind":"turn/started","payload":{}}
```

| Field | Meaning |
|---|---|
| `seq` | Consecutive integer starting at 0. A gap or repeat marks the log as damaged. |
| `at` | ISO 8601 time of the write. |
| `kind` | Record type. |
| `payload` | Type-specific data. |

Records are only appended. An edit, such as withdrawing a turn, is a new record that changes how earlier records are read.

### Record kinds

Each record serves one or more readers: **replay** rebuilds the history sent to the model, **display** draws the conversation, and **usage** adds up reported tokens.

| Kind | Written when | Read by |
|---|---|---|
| `turn/started` | A question is about to be sent. Holds the question, staged context additions, image paths, captured effort and search choices, the connection snapshot, the renderer version and the original draft for withdrawal. | replay, display |
| `turn/response-created` | The provider accepted the request. Holds the response ID and `stored: false`. | replay, recovery |
| `turn/accepted` | The staged context became sent context. | replay |
| `history/input` | The rendered input of an accepted turn: optional state messages, the context envelope and the question. | replay, display |
| `history/output` | One generation by the model, or one tool result. Tool results carry any image paths. | replay, display |
| `item/input`, `item/output` | The same content as written by 1.1.x, in protocol-native form. Still read, and written only when recovery adds to a conversation that has not been upgraded. | replay, display |
| `turn/finished` | The turn ended. Holds the final state, answer text, readable reasoning, usage samples, error, search sources and the occupancy anchor. | replay, display, usage |
| `turn/usage` | Usage from a separate request inside a turn, such as an independent search. | usage |
| `turn/process` | Ordered reasoning, text and tool steps for the process list. | display |
| `turn/tool-started`, `turn/tool-finished` | Tool activity for the process list. | display |
| `search/result` | A web search run through the plugin's tool queue finished, including independent provider search. Holds the query, status and sources. | display |
| `context/file-added` | A file's full text was accepted as context, on first inclusion or on a full refresh. | replay, tracking |
| `context/file-diff` | A filtered diff of a tracked file was accepted. | tracking |
| `context/file-updated` | A tracked file changed only in ways the diff filter ignores. The new text becomes the baseline without sending anything. | tracking |
| `context/tool-baseline` | `get-full-file` read a tracked file, which resets its baseline. | tracking |
| `context/file-renamed`, `context/file-deleted`, `context/file-removed` | A tracked file was renamed, deleted from the Vault or removed by the user. | tracking |
| `context/selection-added` | A selection was accepted. | tracking |
| `context/file-reference` | A file reference was accepted. | tracking |
| `compaction/start`, `compaction/checkpoint`, `compaction/end` | A compaction began, produced its checkpoint and closed. | replay, usage |
| `session/renamed` | The title changed. The first question sets it from its first line. | display, index |
| `session/configured` | The role or model changed between turns. Holds the complete new snapshot. | replay, display |
| `session/withdrawn` | The last effective turn was withdrawn. Holds the turn ID and the restored draft. | replay, display |
| `session/features` | Declares a feature older readers must not ignore. Quick Ask 1.2 declares `neutral-history-v1`. | compatibility |
| `session/search-state` | The search switch, written by older versions. Still read. | replay |
| `context/selection-removed` | Recognized by the reader. Quick Ask 1.2 does not write it. | none |

A reader skips record kinds and payload fields it does not know.

### History events

`history/input` and `history/output` hold the model history in a form that does not depend on the request protocol. Each payload has an `event`:

| Event | Record | Content |
|---|---|---|
| `input` | `history/input` | The messages of one accepted question, as `blocks`. Each block names its `purpose`: the search state, the context envelope, a moved exploration or the question. |
| `assistant` | `history/output` | One generation, as ordered `blocks`: reasoning, messages, tool calls, hosted searches. |
| `result` | `history/output` | One tool result, matched to its call by `callId`. |

This generation asked for a file. It is shortened to one record:

```json
{"kind":"assistant","origin":{"protocol":"responses","baseUrl":"https://api.openai.com/v1","model":"gpt-6.2-sol","secretId":"openai"},"blocks":[
  {"kind":"reasoning","summary":["Check the current text."],"replay":{"v":1,"origin":{"protocol":"responses","baseUrl":"https://api.openai.com/v1","model":"gpt-6.2-sol","secretId":"openai"},"fields":{"id":"rs_1","encrypted_content":"..."}}},
  {"kind":"call","callId":"call_1","name":"get-full-file","args":"{\"path\":\"Papers/Smith 2024.md\"}"}
]}
```

- **`origin`** is the connection that produced the event. `secretId` is the name of a secret, never its value.
- **`replay`** holds what the provider needs back but Quick Ask cannot rebuild, such as encrypted reasoning, item IDs and signatures. It is sent only to the connection named in its own `origin`. A block that can be rebuilt completely has no `replay`.

Quick Ask converts events back into protocol items when it reads a log. A block or event of an unknown kind is skipped. An event whose `origin` contradicts the session's configuration makes the history invalid, and Quick Ask then refuses to build a request from it.

If the model completed a tool call that Quick Ask never ran, for example because you stopped the answer, the log gets a `result` saying that the outcome is unknown. If the plugin closed before writing it, the result is added when the session next opens, with `recovered: true`. It is appended at the end of the log and read as part of the turn it belongs to.

### Upgrading from 1.1.x

A new conversation starts with the feature declaration:

```json
{"seq":0,"at":"2026-12-20T09:00:00.000Z","kind":"session/features","payload":{"features":["neutral-history-v1"],"minVersion":"1.2.0"}}
```

Opening a conversation from 1.1.x does not upgrade it. Neither does renaming it, changing the role or model, withdrawing a turn or running `/compact`. The first new question does: `session/features` and `turn/started` are appended in one write, after the question passes the initial checks. Earlier records are not rewritten, so an upgraded log holds `item/*` records followed by `history/*` records.

Quick Ask 1.1.1 and 1.1.2 open an upgraded conversation read-only. [Compatibility and validation](compatibility.md#going-back-from-120-to-11x) describes what each older version does.

## An example session

The sequence below shows the records of a short new conversation on a Responses connection: a question with a file, a follow-up, the withdrawal of that follow-up and an edited resend. It is illustrative. Record order within one step, and the exact payload fields, can vary between versions and protocols.

| Step | Records appended |
|---|---|
| Create the conversation | `session/features` |
| Ask about a file | `turn/started`, `session/renamed`, `turn/response-created`, `context/file-added`, `context/file-reference`, `turn/accepted`, `history/input`, `turn/process`, `history/output`, `turn/finished` |
| Follow-up | `turn/started`, `turn/response-created`, `turn/accepted`, `history/input`, `turn/process`, `history/output`, `turn/finished` |
| Withdraw the follow-up | `session/withdrawn`, with the header rewritten from version 1 to 3 |
| Resend an edited question | `turn/started`, then the same records as the follow-up |

**Ask about a file.** `turn/started` is written before the request is sent, so a crash leaves evidence of the attempt. It holds the question, the staged file text and the original draft. The first question also gives the session its title. The file was added with `[[`, which stages its full text and also keeps the mention as a file reference. When the provider accepts the request, the file becomes sent context and its text becomes the tracking baseline. `history/input` then records what the model received: a search state message, because the session had none yet, the `<quick_ask_context>` envelope with the file and the question. `turn/finished` keeps the provider's usage for the turn.

**Follow-up.** With no new context and an unchanged search state, `history/input` holds only the question. The request also carried the whole first turn, rebuilt from the log.

**Withdraw the follow-up.** `/undo` appended `session/withdrawn` for the follow-up and restored its draft to the input. Because this was the session's first edit, the header was rewritten to the edited version in the same atomic write. The follow-up's records stay in the file.

**Resend an edited question.** The user edited the restored draft and sent it as a new turn. Its request carries the first turn, but nothing from the withdrawn one.

**Reopening.** After a restart, Quick Ask reads the index, then this log when the session opens. Replay rebuilds the history from the effective records, as described below. If the log ended after a `turn/started` without its `turn/finished`, Quick Ask would record that turn as interrupted and offer a retry. It never resends on its own.

## Four readings of one log

The same file answers different questions. Code that reads a log must choose the right reading.

| Reading | What it includes | Used for |
|---|---|---|
| **Physical log** | Every record, including withdrawn turns and failed attempts. | Export, preserved copies, damage checks. |
| **Effective records** | The physical log without the records of withdrawn turns. `session/*` records and file lifecycle events (renamed, deleted, removed) always remain. | Display, model history, file tracking, image permissions. |
| **Request history** | The effective canonical items, with the active compaction checkpoint applied and items from other connections converted for the target connection. | What the next request sends. |
| **Cumulative usage** | Usage from every turn and every compaction in the physical log, withdrawn turns included. | The session total. |

In the example, the effective records leave out the withdrawn follow-up. The conversation shows the first question and the resend, and the next request carries only those two turns. The session total still includes the follow-up's usage, because the provider already charged for it. Withdrawal can lower context occupancy, but it never lowers the total.

`session-editing.js` computes the effective records and cumulative usage. `session-format.js` converts history events into canonical items, and `history-replay.js` rebuilds the session's state and active checkpoint from the effective records. When `conversation.js` builds a request, it decides whether that checkpoint applies to the target connection and converts items from other connections.

Two other details affect what the effective records hold:

- **Role and model changes.** `session/configured` replaces the active snapshot from that point on. Items keep the connection that produced them. A request converts items from other connections and sends its own items unchanged ([ADR 0027](adr/0027-project-history-for-the-target-connection.md)).
- **Compaction.** A checkpoint takes effect only when its bracket closes with `compaction/end` and `ok: true`. An unclosed bracket, left by a crash, is closed as interrupted on the next load and never re-run. Compaction never deletes records. The full history stays in the log. A bracket records the turn that was latest when it ran, so withdrawing that turn also removes the checkpoint. In an upgraded log, `boundary` marks where the summarized part ends, as a position in the history events. `range` keeps the item position that 1.1.x used. Request history becomes references to the tracked files, the checkpoint and the retained recent items, in that order.

## Images

`turn/started` and `history/input` record the paths of attached images. The bytes go only into the first request of their question and are read again on a manual retry ([ADR 0018](adr/0018-send-images-once-and-retain-only-paths.md)). Image tool results record their resolved paths in `history/output`. Every request that replays such a result reads the current file at that path ([ADR 0020](adr/0020-retrieve-sent-images-on-explicit-tool-calls.md)). An export therefore contains no image data, and a missing source shows as a placeholder.

## Damaged and partial logs

- **Torn last line.** If a write stopped partway through the last line, the next read ignores that line and the next append removes it first. The rest of the log stays valid.
- **Damage elsewhere.** Invalid JSON, a missing header or a break in `seq` marks the log as damaged. Quick Ask does not append to it, and leaves the file in place for deletion or recovery from a preserved copy.
- **Concurrent writes.** Appends to one session are serialized, and each append rereads and validates the log first. The first question in a conversation from 1.1.x is refused if the log changed after it was loaded, and asks for a reload. An edit also checks that the log has not changed since the edit was prepared, and rejects the edit if it has.

## Export, import and preserved copies

**Data and backups** in settings offers three actions. Their code is in `portability.js` and `index.js`.

- **Export** writes one JSON document with each session's header and records, the index and the settings. Sessions are written in the 1.2 format, with the feature declaration first and `seq` renumbered. The local log does not change. A log with unknown features, or with a compaction by 1.1.0 that cannot be mapped safely, keeps its original layout. Settings and header configurations pass through an allowlist that keeps secret names and never secret values.
- **Import** accepts the 1.1.x format, the 1.2 format and logs that mix both. It validates every session before writing. It keeps each session's ID unless that ID already exists locally. A colliding session gets a new ID and a title suffix. A session whose schema is newer than this version is refused.
- **Preserved copy** is optional. After each local commit it mirrors the affected session into a Vault folder as plaintext, in the layout of the local log. A failure is reported in settings and never rolls back the live session.

## Rules for writers

When you add or change what Quick Ask writes:

- Add new information as a new record kind or a new payload field. Never change the meaning of an existing field. A new meaning needs a new name.
- Older readers skip what they do not know. If skipping your addition would change what history means, or would break a tool call and result pair, declare a feature in `session/features` before the first record that depends on it. Older readers then open the session read-only. Only a minor release may declare such a feature.
- Store provider data only in `replay`, and only if the request cannot be rebuilt without it. Do not shape a stored event to suit the in-memory items.
- Keep patch releases readable by the previous patch of the same minor version. Before a patch release, the maintainer replays conversations written by the new code with the previous release.
- Do not rewrite existing records. Apart from discarding a torn last line, the only rewrite is the header upgrade that accompanies the first edit.

[Compatibility and validation](compatibility.md#data-compatibility) lists what each released version does with newer data.
