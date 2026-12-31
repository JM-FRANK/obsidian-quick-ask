# Quick Ask session format

This document describes how Quick Ask 1.2 stores a conversation on disk and how the same log is read for different purposes. It is a reference for contributors who change storage, replay or editing, and for anyone who reads a session file directly.

The design behind the format is in [ADR 0010](adr/0010-store-quick-ask-sessions-per-file.md) (one log per session), [ADR 0024](adr/0024-edit-session-history-and-request-configuration.md) (edits as events), [ADR 0025](adr/0025-let-older-quick-ask-versions-ignore-or-view-newer-data.md) (reading data from newer versions), [ADR 0026](adr/0026-store-sessions-as-a-neutral-event-log.md) (provider-neutral history) and [ADR 0030](adr/0030-speak-anthropic-messages-natively.md) (Anthropic Messages). User-facing version rules are in [Compatibility and validation](compatibility.md#data-compatibility). The code lives in `src/quick-ask/sessions.js`, `session-format.js`, `session-editing.js` and `history-replay.js`.

## Files

Quick Ask keeps its data in the plugin directory, usually `.obsidian/plugins/quick-ask/`:

| Path | Content |
|---|---|
| `data.json` | Settings, including connection profiles and the names of secrets. API keys stay in Obsidian's secret storage. |
| `quick-ask/sessions/<session-id>.jsonl` | One append-only log per conversation. |
| `quick-ask/index.json` | The session list: titles, activity times, order and the active session. |
| `quick-ask/explorations/<exploration-id>.jsonl` | One append-only log per selection exploration, described [below](#selection-explorations). `index.json` beside them is a cache of the cards. |
| `quick-ask/image-cache/` | Pasted and external images that have no identical file in the Vault, images shrunk before sending and rendered PDF pages and regions. Files are named by content hash. |

The index is a cache. If it is missing or invalid, Quick Ask rebuilds it from the session files. The order and the active selection may reset, but no conversation content is lost, because none is stored there.

Images are not stored in the log. The log holds the path, content hash and size of each image that was sent ([ADR 0029](adr/0029-retain-sent-images-by-reference-and-hash.md)). An image from the Vault is read from its original file. A pasted or external image is stored in `quick-ask/image-cache/` unless the Vault already has an identical file. Deleting a conversation removes the stored images that no other conversation or draft uses. Vault images are never removed.

## Log structure

A session file is JSON Lines: one JSON object per line, each line ending in a newline. The first line is the header. Every later line is a record.

### Header

```json
{"kind":"header","schemaVersion":1,"sessionId":"mj8k2r1-0f3ab-1","createdAt":"2026-12-20T09:00:00.000Z","title":"","config":{"protocol":"responses","baseUrl":"https://api.openai.com/v1","secretId":"openai","model":"gpt-6.2-sol","contextWindowTokens":200000,"systemPrompt":""}}
```

`config` is the connection and role snapshot the session was created with. It describes only that initial connection. Later changes, including a change of protocol, are recorded as `session/configured` records rather than by editing the header. The `config` above is shortened. A real snapshot also carries the role and connection profile identifiers, the provider search mode, the interface language and the creation time.

`schemaVersion` identifies the initial protocol and whether the log has been edited:

| Version | Meaning |
|---|---|
| 1 | Responses session, never edited |
| 2 | Chat Completions session, never edited |
| 3 | Session that began on Responses, after its first withdrawal or role or model change |
| 4 | Session that began on Chat Completions, after its first withdrawal or role or model change |
| 5 | Anthropic Messages session, never edited or after its first edit |

In a Responses or Chat Completions session, the first edit rewrites the header to 3 or 4 together with the edit record, in one atomic write. Quick Ask 1.0.x refuses versions 3 and 4, because ignoring an edit could bring withdrawn content back. An Anthropic Messages session is 5 from the start and keeps that number. A header version above 5 means a newer Quick Ask wrote the log. This version then refuses to open it.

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
| `history/input` | The rendered input of an accepted turn: optional state messages, the context envelope and the question, with references to its images. | replay, display |
| `history/output` | One generation by the model, or one tool result. Tool results carry references to any images. | replay, display |
| `item/input`, `item/output` | The same content as written by 1.1.x, in protocol-native form. Still read, and written only when recovery adds to a conversation that has not been upgraded. | replay, display |
| `turn/finished` | The turn ended. Holds the final state, answer text, readable reasoning, usage samples, error, search sources and the occupancy anchor. For a refusal without any text, also the reason. | replay, display, usage |
| `turn/usage` | Usage from a separate request inside a turn, such as an independent search. | usage |
| `turn/process` | Ordered reasoning, text and tool steps for the process list. | display |
| `turn/tool-started`, `turn/tool-finished` | Tool activity for the process list. | display |
| `search/result` | A web search run through the plugin's tool queue finished, including independent provider search. Holds the query, status and sources. | display |
| `context/file-added` | A file's full text was accepted as context, on first inclusion or on a full refresh. | replay, tracking |
| `context/file-diff` | A filtered diff of a tracked file was accepted. | tracking |
| `context/file-updated` | A tracked file changed only in ways the diff filter ignores. The new text becomes the baseline without sending anything. | tracking |
| `context/tool-baseline` | `read-text-file` read a tracked file, which resets its baseline. | tracking |
| `context/file-renamed`, `context/file-deleted`, `context/file-removed` | A tracked file was renamed, deleted from the Vault or removed by the user. | tracking |
| `context/selection-added` | A selection was accepted. | tracking |
| `context/file-reference` | A file reference was accepted. | tracking |
| `compaction/start`, `compaction/checkpoint`, `compaction/end` | A compaction began, produced its checkpoint and closed. | replay, usage |
| `session/renamed` | The title changed. The first question sets it from its first line. | display, index |
| `session/configured` | The role or model changed between turns. Holds the complete new snapshot. | replay, display |
| `session/withdrawn` | The last effective turn was withdrawn. Holds the turn ID and the restored draft. | replay, display |
| `session/images` | A retained image got a permanent replacement text, or an image result from an older version got its first content hash. | replay |
| `session/thinking-discarded` | The provider rejected earlier thinking as belonging to a different conversation. Holds the connection that reported it. Replay drops the thinking blocks that connection recorded before this point. Anthropic Messages only. | replay |
| `session/features` | Declares a feature older readers must not ignore. Quick Ask 1.2 declares `neutral-history-v1`, `retained-images-v1` before the first record that depends on retained images, `anthropic-messages-v1` when it creates an Anthropic Messages session, `mixed-protocols-v1` with the first switch to another protocol and `pdf-input-v1` with the first PDF question. | compatibility |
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
  {"kind":"call","callId":"call_1","name":"read-text-file","args":"{\"path\":\"Papers/Smith 2024.md\"}"}
]}
```

- **`origin`** is the connection that produced the event. `secretId` is the name of a secret, never its value.
- **`replay`** holds what the provider needs back but Quick Ask cannot rebuild, such as encrypted reasoning, item IDs and signatures. It is sent only to the connection named in its own `origin`. A block that can be rebuilt completely has no `replay`.

An Anthropic Messages generation is one `message` block. Its `parts` keep the provider's order: text, `thinking` and tool calls, with `args` as an object. A thinking part holds the readable text, and its `replay` holds the signature. A redacted block is a thinking part with empty text whose `replay` holds the encrypted data.

```json
{"kind":"message","role":"assistant","parts":[
  {"kind":"thinking","text":"Check the current text.","replay":{"v":1,"origin":{"protocol":"anthropic-messages","baseUrl":"https://api.anthropic.com/v1","model":"claude-sonnet-5-5","secretId":"anthropic"},"fields":{"signature":"..."}}},
  {"kind":"call","callId":"toolu_1","name":"read-text-file","args":{"path":"Papers/Smith 2024.md"}}
]}
```

`session/thinking-discarded` holds the `origin` of the connection that rejected its thinking. Its position in the log matters: thinking that connection recorded before it is no longer sent, and thinking recorded after it is. Other connections are not affected. It is written before the request is sent again, and it stays in effect after a withdrawal. The earlier events are not rewritten.

Quick Ask converts events back into protocol items when it reads a log. The file tool was called `get-full-file` in 1.1.x and in test builds before 1.2.0. Calls recorded under that name, including those in `item/*` records and in replay fields, are sent as `read-text-file` and stay unchanged on disk. A block or event of an unknown kind is skipped. An event whose `origin` contradicts the configuration in force at that point makes the history invalid, and Quick Ask then refuses to build a request from it.

If the model completed a tool call that Quick Ask never ran, for example because you stopped the answer, the log gets a `result` saying that the outcome is unknown. If the plugin closed before writing it, the result is added when the session next opens, with `recovered: true`. It is appended at the end of the log and read as part of the turn it belongs to.

### Upgrading from 1.1.x

A new conversation starts with the feature declaration. An Anthropic Messages conversation lists `anthropic-messages-v1` there too:

```json
{"seq":0,"at":"2026-12-20T09:00:00.000Z","kind":"session/features","payload":{"features":["neutral-history-v1"],"minVersion":"1.2.0"}}
```

Opening a conversation from 1.1.x does not upgrade it. Neither does renaming it, changing the role, choosing another model of the same protocol, withdrawing a turn or running `/compact`. Switching to another protocol does, as described below. So does the first new question: `session/features` and `turn/started` are appended in one write, after the question passes the initial checks. Earlier records are not rewritten, so an upgraded log holds `item/*` records followed by `history/*` records.

Quick Ask 1.1.1 to 1.1.3 open an upgraded conversation read-only. [Compatibility and validation](compatibility.md#going-back-from-120-to-11x) describes what each older version does.

### Switching protocols

The first `session/configured` record that names another protocol is written together with a declaration of `mixed-protocols-v1`, in one atomic write. A log that had no `neutral-history-v1` yet declares both. If this is the session's first edit, the same write also raises `schemaVersion` as described under the header. The header `config` stays as it is. From that declaration on, every turn and history event must match the configuration in force.

The records before and after a switch keep the form their producer wrote. Conversion happens only while a request is built ([ADR 0031](adr/0031-switch-protocols-within-a-session.md)). Quick Ask 1.1.1 to 1.1.3 and 1.2.0-beta.1 open such a log read-only, and 1.0.x refuses it. One that began on Anthropic Messages has version 5, which none of them can open.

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

Images stay in the conversation: every request that includes a question or an image tool result also carries its images ([ADR 0029](adr/0029-retain-sent-images-by-reference-and-hash.md)).

`history/input` and `history/output` hold `retainedImages`, one reference per image:

```json
{"path":"figures/a.png","sha256":"<64 hex digits>","size":184320}
```

`path` is the original attachment or tool result path and never changes. Quick Ask sends a Vault attachment's path as a separate text part immediately before the image. Attachments from either plugin's image cache have no label. `storedPath` is added when the bytes that were sent live in another file, such as a shrunk copy. Before each request, Quick Ask reads the file and compares its hash. If the path is gone, it looks in the Vault for a file with the same size and hash.

When the original bytes are not available, or the request would exceed 100 images or 45 MB of base64 data, `session/images` records a replacement text for that image. A replacement is written once and stays, even if the file returns. Each change names its image by turn ID, tool call ID (`null` for an attachment) and zero-based position. If a tool call ID repeats in the same turn, the position continues across its results in log order. A read error that does not prove the file is missing stops the send and records nothing.

Records from before `retained-images-v1` hold only paths. Their attachments are not added to later requests, and a question that had only images remains absent from the history. An image tool result from that time gets its hash in `session/images` the first time a request includes it.

An export contains the references but no image data. After an import, an image that cannot be found gets a replacement text when the conversation continues. The preview in the conversation reads the file at the recorded path, so it can show a newer version or a placeholder.

## PDF input

The first `turn/started` with PDFs shares a write with a preceding `session/features` record declaring `pdf-input-v1` with `minVersion` set to `1.2.0`. Older readers that understand the header open the log read-only. Withdrawal leaves the declaration in place. A turn start lists only `pdfs: [{path, content, pages}]`, where `pages` is an ascending array of one-based physical page numbers. Its optional `removedPdfPages` counts the page images dropped for the request limits while the question was prepared, before the turn was recorded. It is for display only.

The accepted `history/input` payload adds two fields alongside `event`. In this example the search state occupies block zero.

```json
{
  "pdfIndex": 1,
  "pdfs": [{
    "path": "papers/a.pdf",
    "totalPages": 80,
    "content": "pages",
    "outline": "Introduction p.1",
    "pages": [
      {"number": 3, "kind": "text", "text": "Page text"},
      {"number": 4, "kind": "image", "images": [
        {"part": null, "image": {"path": "papers/a.pdf#page=4", "sha256": "<64 hex digits>", "size": 43210, "storedPath": ".obsidian/plugins/quick-ask/quick-ask/image-cache/<hash>.webp"}}
      ]}
    ]
  }]
}
```

- `pdfIndex` is the zero-based index of the user block with `purpose: "context"` in `event.blocks`. The stored envelope contains the non-PDF additions only. It can be empty. Projection inserts the PDF elements between notes and selections. Empty text pages contribute no page element.
- `full` has pages and no outline field. `outline` has an empty page list. `pages` carries selected pages and includes the outline on first attachment. A null outline records that the PDF has no bookmarks. No PDF baseline or file hash is stored.
- An image page with an empty image list, such as `{"number":4,"kind":"image","images":[]}`, records that image input was disabled for that question. This applies to attachments and tool reads, including explicit image reads. The page has no slot or cache file. Its body always reads `[Page image not included: the model used for this question cannot view images.]`. A new attachment or read can supply the image later. The setting itself lives only in the model profile. Changing it leaves earlier pages and retained images intact.
- An image page shows a whole page when it has no usable text, the model requested an image, or recognition failed during attachment or a tool read. It has one image with `part: null`. Test builds before 1.2.0 could split a page into two, `"top"` and `"bottom"` in that order, with `-top` or `-bottom` added to the display path. This version reads such pages but no longer writes them. Only `storedPath` is read. Neither path grants access to `get-image`. An image already present in active context is recorded as `{"part":null,"referenceOnly":true}`. It has no slot. If compaction later takes the image out of the context, the first remaining reference sends it.
- Page images use `retained-images-v1` and share the request limits. Their `session/images` targets have a null call ID and positions starting after the last ordinary attachment, in PDF, page and part order. On the wire each label and image pair follows the envelope text in the same message. Ordinary attachments stay with the question.
- A summary replaces compacted PDF bodies. Projection derives one reference per still-attached path from the covered inputs, with total pages and any outline, after the summary. The recent tail keeps its original content. A later question can send an omitted or compacted image again.
- Withdrawal restores `draft.pending.pdfs` as the turn summaries with `totalPages` when the input was accepted. Export keeps the structured input and image references without image bytes.

### PDF regions

A region is a part of a page that is sent as one image, at once or when the model asks for it: a display formula or several adjacent ones, a table, a figure, or a paragraph dense with inline formulas that could not be restored. A text page with regions also has `regions`, `marks` and, if any of them was sent, `images`, in questions and in `read-pdf-pages` results alike.

```json
{"number": 8, "kind": "text", "text": "Page text", "size": [612, 792],
 "regions": [{"id": "r2", "box": [51.6, 67.6, 560.4, 264.55]}],
 "marks": [{"at": 9, "region": "r2", "type": "formula", "labels": ["10", "11"]}],
 "images": [{"part": "r2", "image": {"path": "papers/a.pdf#page=8-r2", "sha256": "<64 hex digits>", "size": 4321, "storedPath": ".obsidian/plugins/quick-ask/quick-ask/image-cache/<hash>.webp"}}]}
```

| Field | Meaning |
|---|---|
| `size` | Width and height of the displayed page in points, rounded to two decimals, with rotation and cropping applied. With it, projection turns `box` into percent for the text sent before an image, such as `papers/a.pdf p8-r2 box=[8.4, 8.5, 91.6, 33.4]`: left, top, right, bottom. Optional. Without it, that text has no box. |
| `regions` | `id` and `box`. `box` is the image's left, top, right and bottom edge on the displayed page, in points from the top left corner, rounded to two decimals. Rotation, cropping and margin are already applied, so the box is all that is needed to render the image again. |
| `marks` | Where projection puts a placeholder such as `[Formulas (10)-(11), region p8-r2: image attached]`, in ascending order. `at` is a UTF-16 offset in `text`, `region` is the ID of a region on this page and `type` is `formula`, `table`, `figure` or `paragraph`. `labels` holds the numbers read from the page and is empty if there are none. Only adjacent formulas have more than one. Several marks can share an offset or a region. |
| `images` | As on an image page, with the region ID as `part`. A region without an entry was not sent, and its placeholder tells the model to call `read-pdf-region`. `regions` and `marks` are required. |

- `text` leaves out what a placeholder replaces. A region that contains prose keeps its text as well. So does a paragraph: its mark follows the text and has no labels, and the page has no image of it. For a model without image support, projection skips the mark. Neither the placeholders nor the original text is stored.
- A page without regions, or read for a model without image support, has none of these fields. Readers ignore fields they do not know in a page, region, mark or image.
- A region ID counts from `r1` within its page. Numbers can be missing, because regions in omitted references are not recorded. Within a page, a box that the history already holds keeps its ID, and any other box gets an unused one. The model sees it with the page, as `p8-r2`. `read-pdf-region` looks up path, page and ID in the effective history, where the latest record of an ID counts. A rename moves the regions to the new path, and deleting the file drops them. Reading a page again detects its regions again and leaves earlier records as they are.
- A selection adds one PDF entry per region it touches, after the entries for whole files and picked pages. The page has `kind: "image"`, no text and no marks:

```json
{"path": "papers/a.pdf", "totalPages": 12, "content": "region",
 "pages": [{"number": 8, "kind": "image", "size": [612, 792], "regions": [{"id": "r2", "box": [51.6, 67.6, 560.4, 264.55]}],
   "images": [{"part": "r2", "referenceOnly": true}]}]}
```

- A selection can also bring a box without a mark in the page text: a table or small figure that the page leaves unmarked, or the box around selected inline formulas. It gets an ID by the same rule.
- `region` entries do not make a PDF count as long. Withdrawal and retry leave them out and derive them from the selections again.
- Quick Ask 1.1.1 to 1.1.3 and 1.2.0-beta.1 and beta.2 do not know `pdf-input-v1` and open such a log read-only.

### PDF selections

A PDF selection in `draft.pending.selections` and the accepted `context/selection-added` payload has this shape.

```json
{"path":"books/a.pdf","text":"was also sup-4784\nported by","page":9,"endPage":10,
 "spans":[{"page":9,"first":212,"last":214,"count":215,"start":17},{"page":10,"first":0,"last":1,"count":188,"end":9}]}
```

`page` is the first physical page, starting at 1. The inclusive `endPage` is omitted for a single page. The captured text preserves line breaks and joins pages with one newline. PDF selections have no editor offsets or line positions. The optional `spans` holds, for each page with selected text, the zero-based index of the first and last selected span in the text layer and the number of spans there. These four fields are required, and the entries run in page order from `page` to `endPage`. `start`, only in the first entry, is where the selection begins within its first span. `end`, only in the last entry, is where it stops within its last span, exclusive. Both are UTF-16 offsets into the text of the span with ligatures spelled out, so that ﬁ counts as two. Without them the whole span counts. `spans` locates the regions the selection touches. Without it, or for a model without image support, only the text is sent. Otherwise, if `count` does not match the page, the question is not sent.

If the selected text occurs more than once on its page, `before` and `after` hold up to 80 UTF-16 units of the page text on each side. Either can be empty, but both are present or neither. A selection over several pages has neither. Projection puts them around the text as `<before>`, `<text>` and `<after>`.

`turn/started.additions` carries the same fields with `kind: "selection"` and a staging ID. It adds `images` to a selection that brought any: their page and region ID in reading order, such as `["p9-r1", "p10-r2"]`. Each has a `region` entry in the same turn. Projection writes them as `images="p9-r1 p10-r2"`, and the conversation marks the selection as sent with an image. Drafts and withdrawn questions leave `images` out. Test builds before 1.2.0 did not write it. A question without it marks its selections by the `region` entries on their pages. The context block in `history/input` keeps the selection text with a `page="9-10"` or `page="9"` attribute. A first attachment declares `pdf-input-v1` as above. Later selections alone add no PDF body. Withdrawal restores the selection with its question.

### PDF tool results

A successful `read-pdf-pages` writes one `history/output` with the following payload (origin shortened).

```json
{
  "tool": true,
  "event": {"kind": "result", "origin": {"protocol": "responses"}, "result": {
    "kind": "result", "callId": "c1", "parts": [{"kind": "text", "text": ""}]
  }},
  "pdfs": [{"path": "papers/a.pdf", "totalPages": 80, "content": "pages",
    "pages": [{"number": 3, "kind": "text", "text": "Page text"}]}],
  "unreadTo": 5
}
```

The single PDF holds the pages actually read, in order, including reference entries. The empty text part reserves the tool result's position. Projection generates the page elements from the recorded pages and puts them in a `<quick_ask_context>` envelope. If the read stopped early, `unreadTo` gives the last requested page, so the example reports pages 4–5 as unread.

When an image failure stops a partial read, `unreadReason` accompanies `unreadTo`, even for one unread page. It describes the first page after the recorded pages. `"screenshot"` means a region screenshot failed and `"render"` means the whole page could not be drawn. Projection generates the failure message from these fields. A read stopped by a limit omits `unreadReason`. If the first page fails, the tool returns only a text error.

A successful `read-pdf-region` has the same payload, with one `content: "region"` entry as shown under [PDF regions](#pdf-regions) and no `unreadTo`. If the model gave a page and a box in percent instead of a region ID, the box is converted to points and recorded like any other region. The model can use its ID in later calls.

Images follow the input rules above. Their `session/images` targets use the tool call ID and count only stored images, in page and part order. A reference-only part takes no position. Responses and Messages put labeled images in the result. Chat Completions sends them after all results in the batch.

A search or failed read is an ordinary text result. The text of a successful search, like that of `read-text-file`, is stored with its envelope. Results from older versions have none and are sent as recorded. Search excerpts grant no access and contribute no read pages. Only accepted PDF inputs in effective history authorize the exact path. Removal and deletion end tracking but leave the grant, as for notes. An accepted rename moves the grant. Compaction retains grants, and withdrawal of the only granting input revokes access while leaving the feature declaration on disk.

For display, `turn/tool-started` records the PDF path and what was asked for: the range and mode for `read-pdf-pages`, the region reference, such as `p8-r2`, or `page` and `box` for `read-pdf-region`, and the regular expression in `pattern` for a search. Earlier searches retain their original `query` argument and text result on replay.

For a viewed region, the `turn/tool-finished` summary holds `page`, `region` and, if known, `type` and `labels`. For a page read, it lists `pages`, `imagePages` for those returned as images and `omittedPages` for those left out because the model has no image support. For a successful search, it records `matches` (matching pages) and `skipped` (pages without usable text). Counts per matched text and excerpts stay in the text result.

## Selection explorations

An exploration log has the header, record layout and history events of a session, but holds a tree of questions instead of one line. It declares `exploration-tree-v1` next to `neutral-history-v1` in its first record. The sidebar does not support that feature, so it would open such a log read-only rather than read the branches as one conversation. `exploration-log.js` reads and writes these logs.

| Record | Content |
|---|---|
| `exploration/source` | Where the exploration started: a note path, or a session with the selected message, its number and the rendered text around the passage. If the conversation could not be read yet, it has `frozen: false` and the passage as `text` instead of the number. A later record replaces it, for example after a rename. |
| `exploration/asked` | Written when a question is asked: attempt `turnId`, `nodeId`, `parentId`, `kind` (`selection` or `question`), text, quote and connection. The first one that has the source text also carries it, with the selection, in `additions`. For a session that text is Markdown with one `[!question]` callout per turn, and `path` holds the conversation's title at that time, not a Vault path. |
| `turn/started`, `history/input`, `history/output`, `turn/finished` | One attempt, appended together when the answer completes, fails or is stopped. |
| `exploration/suggestions` | Suggested questions that arrived after the answer, with their usage. |
| `exploration/view` | Active branch, scroll positions, drafts, popup place and tree view. The latest record counts. History stays correct without it. |

Rules that later versions must keep:

- Node IDs are permanent, start at 0 and follow question order without gaps. A retry is a new attempt on the same node, and the last attempt is the one shown.
- An `exploration/asked` record without a finished attempt reads as a stopped question that can be retried.
- Quote offsets count UTF-16 units in the rendered answer. The stored text before and after the quote is for finding it again if rendering changes.
- An attempt has exactly one input and one output. A version that needs more must declare a feature.
- An unknown source or question kind makes the log read-only, not damaged.
- A view record is replaced whole, and older versions drop fields they do not know. New lasting data needs its own record kind.

Before each write, Quick Ask compares the log with what it last read or wrote, and refuses to write over a change made elsewhere. A write that failed is retried from memory with the next one.

## Damaged and partial logs

- **Torn last line.** If a write stopped partway through the last line, the next read ignores that line and the next append removes it first. The rest of the log stays valid.
- **Damage elsewhere.** Invalid JSON, a missing header or a break in `seq` marks the log as damaged. Quick Ask does not append to it, and leaves the file in place for deletion or recovery from a preserved copy.
- **Concurrent writes.** Appends to one session are serialized, and each append rereads and validates the log first. The first question in a conversation from 1.1.x is refused if the log changed after it was loaded, and asks for a reload. An edit also checks that the log has not changed since the edit was prepared, and rejects the edit if it has.

## Export, import and preserved copies

**Data and backups** in settings offers three actions. Their code is in `portability.js` and `index.js`.

- **Export** writes one JSON document with each session's header and records, the index and the settings. Sessions are written in the 1.2 format, with the `neutral-history-v1` declaration first and `seq` renumbered. A `mixed-protocols-v1` declaration stays at the first switch. The local log does not change. A log with unknown features, or with a compaction by 1.1.0 that cannot be mapped safely, keeps its original layout. Settings and header configurations pass through an allowlist that keeps secret names and never secret values.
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
