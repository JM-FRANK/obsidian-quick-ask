# Compatibility and validation

## Supported runtime

Quick Ask declares **Obsidian 1.13.7+ on desktop**, with no older-client fallback and no mobile support. It uses public Plugin lifecycle/registration methods, declarative `PluginSettingTab` definitions, `SecretComponent`/secret storage, Vault access and Markdown rendering APIs. Host editor extensions use Obsidian's CodeMirror; the owned composer has its own bundled CodeMirror graph.

The standalone command ID is `open` (qualified by Obsidian as `quick-ask:open`), with the displayed command name **Quick Ask: Open sidebar**. The Scholar host retains its original `open-quick-ask` ID for existing hotkeys. No default hotkey is assigned.

Settings use `Plugin.loadData()`/`saveData()`. Per-session append-only logs use the Adapter API within the owning plugin directory; they are not collapsed into one potentially large settings file. The actual configuration directory comes from `Vault.configDir`. Existing note contents are read through the Vault API.

Model requests use the explicitly selected Responses, Chat Completions or Anthropic Messages protocol at the configured API endpoint. A conversation can switch protocols while idle, and only when the user chooses a model that uses another one; the plugin does not detect or switch protocols by itself. Generation requires SSE in all three protocols. The owning window's fetch/AbortController supports incremental output and cancellation. Obsidian's requestUrl fallback buffers the entire SSE response. That API does not expose transport cancellation, so aborting stops awaiting its result. This is an intentional streaming-specific choice, not a claim that every endpoint or proxy supports streaming/CORS. When web search is enabled, requests may also contact the user-selected search service; provider search includes DeepSeek’s independent Search API for all DeepSeek models in either protocol, Gemini search through Responses and Chat Completions relays such as CPA/AGY, and native Gemini API-key search for Gemini Chat sessions (existing Vertex configurations keep their Chat route). Compatible relay Base URLs are supported. Google native search uses a nonstreaming per-turn wire bridge; stored Chat history retains the full native content and grounding metadata for later native replay, while plain Chat requests project only the usual conversation fields. In the default mixed mode, search is declared alongside the local file and image tools; independent mode sends a separate search request without local tools or conversation history. See [setup](native-search.md).

### Anthropic Messages

Anthropic Messages requests go to `{baseUrl}/messages` on the official API or on a relay that offers the same protocol ([ADR 0030](adr/0030-speak-anthropic-messages-natively.md)).

- The key is sent in `x-api-key`, with `anthropic-version: 2023-06-01`. A relay must accept that header. Requests also carry `anthropic-dangerous-direct-browser-access: true`, without which the official API refuses them from Obsidian.
- The API requires an output limit, and Quick Ask picks it from the model name: up to 128,000 tokens for Claude 4.6 and later models it knows, 64,000 for the 4.5 models and 32,000 for names it does not recognize. There is no setting for it.
- Reasoning settings are fitted to Claude 4.5 and later. The 4.5 models get a fixed thinking budget, and other names get adaptive thinking with the chosen effort. A model that does not accept the effort reports an error.
- On the official address, the effort menu leaves out levels that the model is known not to support. On a relay it shows every level.
- On the official address, the model list is requested with the same headers and fills in each model's context window unless you have set it yourself.

Leaving the context window blank disables automatic compaction. If the provider rejects a request because the context is too long, Quick Ask keeps the question and Context for manual retry. Compact the context manually before retrying.

## Data compatibility

Conversations are JSONL event logs. Installing an update does not migrate existing logs; in 1.1, the first successful withdrawal or saved role or model change upgrades that conversation's header while keeping its history.

Release rule: patch releases (only the last number changes) must keep conversations usable by the previous patch of the same minor version, and must not declare incompatible conversation features. Only a minor release may change conversations in a way older versions cannot fully use. Any exception must be opt-in, explained before the user turns it on, and listed here.

From 1.1.1 on, older versions handle newer data as follows:

- Unknown record kinds and fields are kept in the log but do not affect replay.
- Unknown item types are hidden from the conversation view. Replay sends them unchanged to the connection that produced them and omits them for other connections.
- A conversation that declares features this version does not know (a `session/features` record) opens read-only: history may be incomplete, every write is refused, deleting and exporting still work.
- An unknown schema version makes the conversation unavailable, with a message asking the user to update.
- Saving settings keeps keys and values this version does not understand, as long as the user does not change them.

Writers must declare an incompatible feature in `session/features` before writing any record that depends on it, and must never change the meaning of an existing field.

### Anthropic Messages conversations

A conversation that starts on Anthropic Messages uses header version 5 and declares `anthropic-messages-v1`. Quick Ask 1.1.x and 1.2.0-beta.1 cannot open or continue it, and do not write to it. Use 1.2.0 or a later version.

### Conversations that switched protocols

From 1.2.0 a conversation can switch between Responses, Chat Completions and Anthropic Messages ([ADR 0031](adr/0031-switch-protocols-within-a-session.md)). The first switch declares the feature `mixed-protocols-v1` in the same write as the new configuration. Like any first edit, it raises header version 1 to 3 or 2 to 4. The header configuration still describes only the initial connection. Existing conversations need no migration, and one that never switches protocol keeps its format.

- Quick Ask 1.1.1 to 1.1.3 and 1.2.0-beta.1 open a switched conversation read-only. They cannot open one that started on Anthropic Messages, switched or not.
- Quick Ask 1.0.x refuses a switched conversation.
- Quick Ask 1.1.0 predates feature declarations and cannot protect a switched conversation. It sends only part of the history and may append records. Do not use it with one.
- Switching back does not remove the declaration.

### Going back from 1.2.0 to 1.1.x

1.2.0 stores conversations as a provider-neutral event log ([ADR 0026](adr/0026-store-sessions-as-a-neutral-event-log.md)). New conversations use it from the start. An older conversation is read in memory and not rewritten when opened, though recovery may append records after an interruption. It upgrades the first time a new question in it passes the initial checks and is recorded. In the same write, before that question, 1.2.0 declares the feature `neutral-history-v1` with `minVersion` `1.2.0` in a `session/features` record. Renaming, switching the role or a model of the same protocol, withdrawing and manual compaction alone keep writing the old format and do not upgrade it. Switching to another protocol does upgrade it, in the write that records the switch.

- 1.1.1 to 1.1.3 open upgraded conversations read-only and name 1.2.0 as the version to update to. They cannot display new-format questions and may show answers without their questions. Every write is refused. Deleting and exporting still work.
- Conversations never continued or switched to another protocol in 1.2.0 keep their 1.1 format and stay fully usable in 1.1.x.
- Exports from 1.2.0 normally use the new format with the declaration, so 1.1.1 to 1.1.3 open those copies read-only. Logs with unknown features and mixed logs with a 1.1.0 compaction that cannot be mapped safely keep their original layout. Exporting does not change local conversations.
- 1.1.0 predates feature declarations, so it cannot protect upgraded conversations and may append records to them. 1.2.0 reads those records without damaging the conversation. A compaction that 1.1.0 makes after the upgrade is used only when its range maps safely onto the new history; otherwise 1.2.0 keeps the record but ignores it and continues from the full history.
- The first request after a conversation upgrades may miss the provider's prompt cache once. Later requests on the same connection keep a stable prefix.

### Going back from 1.1.3 to 1.1.2

1.1.3 opens and continues some conversations that 1.1.2 cannot open. All of them had their model or connection switched, and their log contains one of these:

- a tool call ID that was used again after its first call was answered
- a tool call without a recorded result, usually written by 1.1.2 or earlier; 1.1.3 records an explicit result for calls it did not run
- text between a Responses tool call and its result

1.1.2 fails on the same logs whether or not 1.1.3 continued them. The log is unchanged, so installing 1.1.3 again opens the conversation. 1.1.3 still refuses to switch models in a conversation with such a log, so that it does not make more of them unreadable.

### Going back from 1.1.2 to 1.1.1

1.1.1 opens 1.1.2 conversations normally. An exploration transfer with several branches appears there as a single thread, and question-only ancestors count as turns with empty answers. Resending uses the saved text, so the model still receives the branch structure, and note access and withdrawal still work.

### Going back from 1.1.1 to 1.1.0

1.1.0 predates these rules, so going back has known limits:

- Web search status notes and exploration branches moved into a conversation appear as ordinary questions.
- Retrying a failed or interrupted 1.1.1 turn is refused because it used a newer prompt renderer; submit the question again instead.
- 1.1.0 discards settings it does not know, such as the export order and the 1.1.x GPT-6 setting below, when it saves settings.
- Compaction ranges keep their 1.1.0 meaning in both directions.
- The one exception to the patch rule is the opt-in 1.1.x setting that keeps the cache when changing GPT-6 effort. 1.2 has no such setting: it always writes these updates, in conversations that it has already upgraded to the new format. A 1.1.x conversation where the setting wrote an effort change cannot switch connections in 1.1.0; if the connection was also changed in 1.1.1, 1.1.0 cannot open that conversation. Reinstalling 1.1.1 opens it again.

## Automated evidence

In the standalone repository, `npm test` runs the portable suites: logic, editor-state and host-stub tests. Upstream CI runs `npm run test:quick-ask-core`, which adds upstream-only tests such as sidebar state and DOM structure on offline test doubles, and `npm run test:quick-ask-distribution` for module isolation, settings persistence, identities and source export. None of these needs a browser, Obsidian or a live AI provider. Release preparation adds version/manifest/lock/provenance and packaging checks. Builds use pinned dependencies and committed lockfiles. CI runs on Ubuntu with Node.js 22. Local builds and source tests require Node.js 22.12+ for synchronous loading of tokenx ESM; installed plugins use its bundled CommonJS factory.

Before a patch release, the maintainer completes the compatibility checklist in the upstream `docs/development/branch-management.md` and, from an upstream checkout with Git history, runs `node scripts/quick-ask-replay-previous.cjs <previous-release-commit>`. That check replays conversations written by the current code with the previous release's code, covering the next Responses request after connection switches and compaction with both official compaction and fallback summaries; it does not cover every conversation shape. A clean check needs no write-up; a problem it finds is recorded in the ticket that introduced it.

These checks do not open Obsidian or send a request to an actual AI provider, and they do not establish a Windows/macOS/Linux UI acceptance matrix.

## Maintainer-owned manual acceptance

Each release's manual acceptance is recorded in the upstream tickets of the changes it ships; no automated result substitutes for it. For a change that touches installation or the plugin lifecycle, check in the dedicated test Vault:

- Install only Quick Ask; confirm it enables, opens from ribbon/command, and does not require Scholar Workbench or ZotLit.
- Configure named secret, endpoint and model; reopen settings and reload the plugin to confirm persistence.
- Select Markdown text, add a file using `[[`/`【【`, submit a real question, stop a stream and send a follow-up.
- Confirm local history survives reload, and export/import from Scholar retains the original sessions.
- Disable the built-in feature while switching; confirm independent sessions and separate view identities.
- Disable/re-enable/unload Quick Ask and confirm no duplicate view, ribbon or command registration remains.

API reference: [Official Obsidian declarations](https://github.com/obsidianmd/obsidian-api/blob/master/obsidian.d.ts).
