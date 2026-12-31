# Context and cache in Quick Ask

**English** · [简体中文](context-and-cache_zh.md)

This document explains what Quick Ask keeps locally, what each request sends, and how both relate to the numbers you see: context occupancy, token usage and cached input. It also covers which actions let a provider reuse an earlier request's prefix and which ones prevent it. It describes Quick Ask 1.2.

Read it if you want to understand your usage, or if you are changing code that affects what a request contains. The [architecture overview](architecture.md) shows where that code lives, and the [session format](session-format.md) describes the log on disk.

## Three separate things

It helps to keep three things apart.

- **The local log** holds everything that happened in a conversation: every question, answer, file text, tool result and withdrawn turn. It only grows. Nothing in it is deleted to save space.
- **The next request** is built from that log each time you send. It holds only what still applies: no withdrawn turns, no history replaced by compaction, and nothing private to another connection.
- **The provider's bill** depends on what each request sent and on how the provider priced it. Quick Ask reports the token counts the provider returns. It does not calculate prices.

Quick Ask sends the full history it means to send with every request. It does not ask the provider to remember the conversation between requests ([ADR 0012](adr/0012-prefer-local-quick-ask-conversation-replay.md)). A long conversation therefore sends more input with each question. Prefix caching, where the provider supports it, makes that repeated input cheaper and faster.

## The numbers you see

| Number | Where | What it means |
|---|---|---|
| **Context occupancy** | The ring next to the input | How much of the model's context window the next request would use, without your unsent draft. It is an estimate, corrected by the provider's last reported input count, and is marked `~` unless it is exact. Click the ring for the split into instructions, tools and messages. |
| **Input** | Turn usage, under each answer | Input tokens the provider reported for this turn, summed over all its requests: retries, tool rounds and any independent search. Cached input is part of this number. |
| **Cached input** | Turn usage | The part of input the provider served from its cache. Shown only when the provider reports it for every request in the turn. |
| **Output** and **Reasoning** | Turn usage | Output tokens, and the part of them spent on reasoning. Reasoning is included in output, not added to it. |
| **Total** | Turn usage | The provider's total for the turn. |
| **Session total** | The panel that opens from the ring | The sum of every turn's total and every compaction request, including withdrawn turns. |

Occupancy and input measure different things. Occupancy describes one request: the next one. Input adds up every request of a turn. A turn with three tool rounds can report input close to three times the occupancy, because each round resends the conversation.

Quick Ask shows no cost. When a provider reports cache-creation tokens as a separate field, Quick Ask counts them as input and also lists them as **Cache writes**, if every request in the turn reports them. How cached input is priced, and whether writing to the cache costs extra, depends on the provider.

## A conversation, step by step

The example follows one conversation from the first question to compaction. Each step says what is stored locally and what the next request sends.

### 1. Add a paper and ask

You type `[[` to add `Papers/Smith 2024.md` and ask a question.

**Sent:** the instructions, the tool definitions, and three user messages: a short search state message, a `<quick_ask_context>` envelope holding the complete paper with numbered lines, and your question.

**Stored:** the question, the envelope exactly as sent, and the paper's text as the baseline for tracking changes. From now on the paper is a tracked file, and the model may read it again with the `read-text-file` tool.

Most of the input is the paper. Turn usage shows roughly its size plus the instructions.

### 2. Ask a follow-up

**Sent:** everything from step 1, unchanged, followed by the answer and the new question.

Because the beginning of the request is identical to the previous one, a provider with prefix caching can serve it from cache. Cached input should then cover most of the paper. Whether it does depends on the provider: some cache only above a minimum length, and caches expire.

### 3. Edit the paper and ask again

You fix a paragraph in the note, then ask another question.

**Sent:** the earlier history unchanged, then an envelope with a unified diff of your edit, then the question. The paper is not sent again.

Before comparing, Quick Ask filters out changes that do not alter the visible prose, such as line endings, emphasis marks, link destinations and citations. The diff is computed on this filtered text, and an edit that changes only filtered parts sends nothing and quietly updates the baseline. Code and math are compared exactly.

After several effective changes since the file was last sent in full, Quick Ask sends the complete current text instead of another diff. The model then has an up-to-date copy without piecing together several diffs.

The earlier full text stays in history, so the prefix is preserved. The diff adds to the end.

### 4. The model reads the file

If the model is unsure about the current text, it can call `read-text-file`. Quick Ask returns the current file with numbered lines.

**Stored:** the call and its result, as part of the turn. The file's baseline moves to the text the model just read.

**Sent:** the result goes into a continuation request within the same turn. That request repeats the conversation so far plus the call and result. Each tool round is a full request, so a turn with tool calls reports more input than a turn without.

### 5. Attach an image

You paste a screenshot and ask about it.

**Sent:** the image with this question, and again with every later request that includes the question.

**Stored:** the image's path, content hash and size, not its bytes ([ADR 0029](adr/0029-retain-sent-images-by-reference-and-hash.md)).

Before each request, Quick Ask checks that the file still has the content that was sent. If it does, the request repeats the image unchanged and extends the previous one. A result from `get-image` is kept in the same way.

If the file was changed or deleted, a short text takes the place of the image. The oldest images are also replaced when a request would exceed 100 images or 45 MB of image data. Quick Ask then replaces about a quarter at once, so the next few images do not each cause another replacement. A replacement is permanent, so it interrupts the reusable prefix once. The model can call `get-image` to see the current version of a file ([ADR 0020](adr/0020-retrieve-sent-images-on-explicit-tool-calls.md)).

### 6. Compaction

As the conversation grows, occupancy rises. When the next request, including your question, would come close to filling the context window, Quick Ask compacts before sending. You can also run `/compact` at any time.

Compaction replaces an older part of the history with a shorter checkpoint and keeps the most recent part as it is. It uses one of two methods:

- **A written summary.** Quick Ask asks the model to summarize the older part. The summary request repeats the instructions, tools and leading history of a normal request, so it can read the cached prefix. Chat Completions and Anthropic Messages connections always use this method, and so do official endpoints where provider compaction would not help. OpenAI's compaction endpoint, for example, keeps user messages verbatim, while Quick Ask sends file text in user messages, so its checkpoint would barely shrink the history.
- **Provider compaction.** If the older part contains images or PDFs, Quick Ask requests a written summary directly. Otherwise, other Responses endpoints are first asked for a checkpoint from their compaction endpoint. The checkpoint is opaque, and only the same connection can use it. If the endpoint does not support compaction, or the checkpoint is not smaller than what it replaces, Quick Ask writes a summary instead.

**Stored:** the checkpoint and the compaction's usage. The original history stays in the log.

**Sent afterwards:** references to the tracked files (paths only), the checkpoint, then the retained recent history and the new turn. The model can still read any tracked file in full with `read-text-file`.

Compaction resets the prefix. The first request afterwards starts a new prefix, so expect little cached input on that request. The compaction request itself appears in the session total.

## What keeps the prefix stable

A provider can reuse cached input only up to the first difference between two requests. Quick Ask keeps the beginning of the request stable where it can:

- **Instructions** depend only on the session's role, the prompt renderer version and whether the model supports images. They contain no dates or other changing values.
- **The tool list** stays the same when you turn web search on or off for a search service the plugin runs (DuckDuckGo or a dedicated API, or provider search in independent mode). The switch is sent as a `<web_search enabled="…">` message added to the history instead ([ADR 0017](adr/0017-snapshot-request-reasoning-and-search-controls.md)).
- **History items** are rebuilt from the log the same way every time, whether the conversation stayed open or was reopened. Edits to tracked files add diffs at the end instead of rewriting earlier content.
- **Summary requests** for compaction repeat the beginning of a normal request and keep the last request-level reasoning effort.
- **GPT-6 effort changes** keep the prefix. The request-level effort stays the same and the change is sent as an update message ([ADR 0028](adr/0028-preserve-request-prefixes-on-effort-changes.md)). This applies only to supported GPT-6 models on the official OpenAI endpoint with the Responses protocol.

These actions change the beginning of the request, so the next request reuses less or nothing:

- **Changing the role** changes the instructions.
- **Updating Quick Ask** may change the instructions or tool descriptions if the new version uses a newer prompt renderer.
- **Switching the model or connection.** A different model has its own cache. History is also converted for the new connection, which drops content private to the previous one ([ADR 0027](adr/0027-project-history-for-the-target-connection.md)). This includes a switch to another protocol ([ADR 0031](adr/0031-switch-protocols-within-a-session.md)).
- **Changing the reasoning effort**, except in the GPT-6 case above.
- **Turning provider search on or off in mixed mode** adds or removes the provider's search tool.
- **Compaction** replaces the older history.
- **Continuing a conversation from 1.1.x** upgrades its format. The first request afterwards may reuse less, because the rebuilt history can differ in insignificant fields ([ADR 0026](adr/0026-store-sessions-as-a-neutral-event-log.md)).
- **Replacing an image** with text, as described in step 5, changes the history from that image onward.
- **Withdrawing a turn** removes that turn. The part of the conversation before it is unchanged.

Quick Ask sends three kinds of cache setting:

- **To the official OpenAI endpoint**, `prompt_cache_key`, set to the ID of the connection profile. It helps OpenAI route related requests to the same cache and contains no note content.
- **To the official OpenAI endpoint with [Extend prompt cache](user-guide.md#extend-prompt-cache) on**, `prompt_cache_options: {"ttl": "12h"}`, for GPT-5.6 and later on the Responses protocol. It raises the minimum lifetime from 30 minutes to 12 hours at twice the write price. A conversation cached for 30 minutes is written again in full on the first request after you turn this on. After you turn it off, requests can still read what is cached for 12 hours.
- **On Anthropic Messages**, `cache_control` marks. The Messages API caches nothing without them. Quick Ask puts one at the end of the instructions and one at the end of the conversation, with the provider's default lifetime of five minutes.

None of them changes what the request says. Whether a request is cached, for how long and at what price is up to the provider.

## Thinking on Anthropic Messages

Claude returns its thinking in signed blocks. Quick Ask sends them back unchanged with later requests to the same connection. Newer models check that everything before a block is still the same. A role change, an image replaced by text or a compaction can break that.

If the provider rejects the request for this reason, Quick Ask removes all earlier thinking of that connection from what it sends, notes this in the log and sends the request once more ([ADR 0030](adr/0030-speak-anthropic-messages-natively.md)). Answers, tool calls and results stay. This request may reuse less of the cache.

## How occupancy is estimated

Quick Ask counts tokens locally with a model-independent estimator. After each request it compares the provider's reported input count with its own estimate for that exact request. Later estimates are corrected by that difference. The ring shows an exact number only when nothing has changed since the provider's count and no images are involved.

Before a send, Quick Ask prices the whole request, including your draft and a reserve for the answer. Near the limit it may ask the provider for an exact input count, on endpoints that offer one. That count request sends the same content as the question would. If the request cannot fit even after compaction, Quick Ask refuses it before sending. Without a configured context window, Quick Ask neither checks the token count nor compacts automatically. The image limit always applies. If the provider rejects a request as too long, Quick Ask shows its message and keeps your question. Run `/compact`, then retry.

The context window is a setting for each model; the [user guide](user-guide.md#model-connections-and-settings) gives its default. Set it to your provider's actual capacity, so the ring and compaction reflect it.

## Frequently asked questions

**Why is input much larger than the ring?** Input adds up every request in the turn. Tool rounds and retries each resend the conversation.

**Why did cached input drop to zero?** Something changed the beginning of the request: a role or model change, compaction, an update with new instructions, or a provider cache that expired. See the lists above.

**Does withdrawing a turn refund its tokens?** No. The provider already processed them. Withdrawal removes the turn from future requests and lowers occupancy, but the session total keeps its usage.

**Does compaction delete my history?** No. The full history stays in the local log and in exports. Only what is sent to the model changes.

**Does Quick Ask send my whole Vault?** No. It sends only the files and selections you add, later diffs of those files, and files the model reads with `read-text-file`, which only reads files already added to the conversation.
