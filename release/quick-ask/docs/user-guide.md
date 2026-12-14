# Quick Ask user guide

**English** · [简体中文](user-guide_zh.md) · [Project overview](../README.md)

Configuration, daily use, image handling, network access and local data.

## Installation

Requires **Obsidian 1.13.7+ on desktop**. Mobile is not supported.

Install from the Obsidian community plugin directory:

1. Open **Settings → Community plugins → Browse**.
2. Search for **Quick Ask**, select **Install**, and enable it.
3. Configure a model connection in Quick Ask settings before submitting a question.

For manual installation, download `main.js`, `manifest.json` and `styles.css` from a [published release](https://github.com/JM-FRANK/obsidian-quick-ask/releases). Copy them into your Vault's `.obsidian/plugins/quick-ask/` directory, then enable Quick Ask. Use the actual Vault configuration directory if you have customized it. Check the [changelog](../CHANGELOG.md) for changes included in your installed version.

## Getting help

For questions, bugs or feature requests, [open a GitHub issue](https://github.com/JM-FRANK/obsidian-quick-ask/issues). Include your Obsidian/plugin versions, operating system, request protocol and steps to reproduce. For layout problems, include the theme name and a screenshot. Leave out API keys and private note content.

## Set up your models

Open **Settings → Quick Ask → Model connections**. Add a connection with a **Base URL** and **named API secret**, then choose a model and set its **request protocol** and **context window**.

- Use **Base URL preset** to fill the official OpenAI or DeepSeek address, or enter a custom URL. If a preset changes the address, select the API secret again.
- Select **Responses** or **Chat Completions** explicitly to match your service. For a compatible `/v1` endpoint, enter the Base URL without appending `/responses` or `/chat/completions`. The plugin does not switch protocols automatically after errors.
- Each connection remembers its selected model. Each model stores its own protocol and context window. The default window is **200K tokens**; configure it to match your service.
- When both address and secret are configured, editing either triggers a model-list request. **Refresh models** repeats it. Opening settings, selecting a saved connection and restarting do not fetch model lists. Discovery sends no note content, preserves existing selections and model overrides, and does not verify generation compatibility. You can enter a model ID manually.
- Existing single-connection settings migrate to a default connection. Settings changes do not automatically refresh existing conversations. Use the current conversation’s effort-label menu to explicitly select another saved model with the same protocol. Removing a connection does not alter saved session snapshots.

Settings are organized into **General**, **Selection exploration**, **Model connections**, **System roles**, **Web search**, **Appearance**, and **Data and backups**. API access comes from your chosen provider; no model access is included with the plugin.

Local file, image and web-search tools share a concurrency setting across all sessions (default 3, range 1–10). Same-batch calls can execute in parallel; results return in the model’s original order. There is no per-question total-call limit. Image tool details show the complete Vault-relative image path.

## Explore a selection

Selection exploration explains a passage in a popup beside your note. You keep your place in the note, and the exploration does not create a sidebar conversation.

1. Select text in Reading view or Live Preview, right-click and choose **Quick Ask: Explain selection**. To show a button next to selections as well, turn on **Show Quick Ask button next to selections** in **Settings → Quick Ask → Selection exploration**.
2. The answer appears in a popup beside the selection and ends with suggested follow-up questions.
3. To go deeper, select a phrase in the answer and choose **Explain this passage**. You can also choose **Quote in follow-up** and type your own question about that phrase, or ask about the whole answer in the follow-up box. Press Enter to send and Shift+Enter for a new line.

The first answer uses your default model connection and leaves reasoning effort to the provider. Use **Choose model and reasoning effort** beside the question box, or beside **Retry** when an answer failed, to select a saved model with the same protocol and set the effort for this exploration. The next question or manual retry uses that choice. Each answer request sends the selected text and the full note to the selected model. A follow-up also includes the question and answer it starts from. Quick Ask reads the note once, when the exploration starts; later edits to the note do not reach that exploration. When the provider returns reasoning, it appears in the same process list as in the sidebar. You can't select reasoning text, and it is never sent with follow-ups.

### Explore a sidebar message

You can also explore a passage in a Quick Ask conversation without adding to it. Select text inside one finished question or answer in the sidebar and use the same right-click entry or button. Reasoning, tool steps and answers still generating can't be explored.

- The popup opens beside the sidebar, facing your notes, and you can drag it anywhere in the window.
- The exploration uses the conversation's current model and reasoning effort. It sends the conversation's questions, the passages you attached to them and the final answers as reference text, never its files, images, tool results or reasoning. In a long conversation, the selected question and answer are always included, then the nearest earlier and later turns until a size limit. Quick Ask reads the conversation once, when the exploration starts.
- The exploration explains the passage on its own terms and may point out mistakes in the original answer. Nothing is added to the conversation, its history or its context.
- As with notes, switching to another conversation hides its explorations while their answers continue, and they come back when you return. **Pin** keeps one on screen in other conversations. Minimized ones collect in a tray over their conversation, never in a note's tray. Deleting a conversation also discards its explorations.
- **Export to note** works as for notes, without the link back to a note's heading. A sidebar exploration can't be dropped on a conversation to move it there.

### Follow the branches

- The popup shows one answer at a time. Use the path at the top to return to any earlier answer. The source bar above a follow-up jumps to the quoted sentence in its parent answer.
- Under each answer, the **Follow-ups** list groups the questions started there by the sentence they quote. Questions about the whole answer form their own group. Sentences that already have follow-ups are marked in the answer.
- When one sentence has several follow-ups, a **‹ 1 / 3 ›** switcher next to the title moves between them.
- Click the tree icon at the left of the path to see the whole exploration as a tree. Click a node to open its answer. Drag with the right mouse button to pan, starting anywhere. Press Esc or click the icon again to return.
- A suggested question you have already asked shows a check mark. Clicking it opens the existing answer instead of asking again.

### Export to a note

**Export to note**, at the end of the path row, turns the exploration into Markdown for your notes. Drag the icon into a note, or into the sidebar's input box, to insert it where you drop it; Ctrl+Z undoes the insert. Drop a note exploration's icon on the sidebar conversation instead to move the current branch into the open session. A session with no questions yet also takes the exploration's model and reasoning effort, as a new session would. Click the icon to copy the Markdown, for example when the note is in Reading view, which does not accept drops. Quick Ask never writes the file itself. To export into another note, **Pin** the popup before switching, or open both notes side by side.

- In the answer view, the export is the current branch, from the first question to the answer you are viewing.
- In the tree view, the export is the nodes you selected, or the whole tree when nothing is selected. Drag on empty space to select the nodes the box touches. Ctrl-click (Cmd-click on macOS) adds or removes one node, and Shift-click selects every node between it and the last one you picked. Press Space to select the focused node and Esc to clear the selection.
- The ancestors of selected nodes come along automatically and appear lighter in the tree. They are exported with their question only. Click a lighter node to export its answer too.
- Each answer becomes a `[!question]` callout with its question as the title and the answer text unchanged. Callouts link to the one they continue, and the export opens with the passage you started from and, for a note exploration, a link back to its heading. Reasoning, suggested questions you did not ask, and answers that did not finish are left out.
- **Export order** in the **Selection exploration** settings chooses between **Chronological**, the order you asked in, and **Depth-first**, one branch to its end before the next.

### Minimize, stop and close

- **Copy answer** copies an answer so you can paste it into your notes.
- **Stop** in the title bar stops the answer you are viewing. The text received so far stays, and you can retry.
- **−** minimizes the popup to a tray in the note's lower-right corner, and answers keep generating. Esc does the same when focus is in the popup or outside an editor, so editor shortcuts such as Vim keys still work. A tray card shows a spinner while an answer is generating and a marker when one finished while hidden. Click the card to restore the popup.
- **×** closes the exploration and clears it immediately, without confirmation. Turn on **Return to the original passage when closing an exploration** in the **Selection exploration** settings to scroll the note back to where the exploration started. Minimizing never moves the note.
- You can keep several explorations open, including more than one per note. Switching to another note hides that note's popups while their answers continue; they reappear when you return. Click **Pin** in the title bar to keep a popup on screen in other notes; the title bar then shows which note it belongs to, and once minimized, a pinned exploration appears in every note's tray. Unpin it to send it back to its note.

### Memory only

Explorations are kept in memory. They are not written to conversation history or to disk, and they are cleared when you quit Obsidian or disable Quick Ask. Closing a secondary Obsidian window moves its explorations to the tray, where you can restore them in another window. To keep an answer, export it or copy it into a note.

Each exploration can hold up to **8 MiB** of text, and all explorations together up to **32 MiB**. At either limit, new questions are refused with a message until you close an exploration. A draft you were typing is kept.

## Ask about your notes

1. Open Quick Ask from its ribbon icon or the **Quick Ask: Open sidebar** command. Quick Ask runs in one panel: a second panel, such as a split of its tab, closes and brings the open one forward.
2. Select text in a Markdown editor and drag it into Quick Ask, or add a file using `[[` or file-explorer drag and drop. `【【` also opens the file picker when using full-width punctuation. Review or remove pending selections and references before sending.
3. Type your question and submit it. Added Markdown files become tracked context after the request is accepted. The model may use the read-only full-file tool for files already included in that conversation.
4. Return to a conversation to see its answers and submitted selections. Selection previews keep the original text; hovering shows the full quote. They do not open or navigate to the source file.

Newly sent text context includes source lines and selection word/character positions without modifying your notes. Editor offsets stay local. Retried questions use the current fixed instructions. The default role omits line-number details from answers unless you ask for them. PDF input is not supported. English and Simplified Chinese interfaces are available, with some remaining English text.

### Appearance and workspace

Adjust user/assistant bubble colors, text size and paragraph spacing in **Appearance**. Drag the top edge of the input to resize it. Quick Ask reserves bottom space when a status bar overlaps its pane, and does not add that space when the theme already leaves room.

### Formulas, diagrams and code

After an answer finishes, formulas and Mermaid code blocks use Obsidian's renderer. Formulas keep their text size; a thin local horizontal scrollbar overlays the formula bottom only when needed, without changing the formula height, and disappears when the pane is wide enough. Inline formulas have no toolbar. Hover or focus a display formula and use **View source** (`</>`) to select and copy its LaTeX; use the same button to restore that formula.

Mermaid diagrams have **Preview image**, **View source** and source-copy controls at the upper right. Preview uses the image viewer; Escape closes it. Source view changes only that diagram. Supported diagram syntax follows your Obsidian version; a diagram that cannot render shows its source and a local message. Code blocks (including text and unlabelled blocks), Mermaid diagrams and Markdown tables share upper-right copy buttons, visible on hover or keyboard focus. Successful copying shows a green check for one second. Tables copy their full original Markdown; code blocks copy their contents without fences. The controls stay visible while the content scrolls horizontally.

### Roles, reasoning and compaction

In **System roles**, choose, create, rename or edit a role profile. Literature Reading and Study Quiz are supplied initially with English prompt text; Study Quiz starts with three questions. Unedited legacy Study Quiz presets upgrade to English, while edited prompts and existing conversations keep their saved text. Custom prompts replace the built-in reading role while preserving fixed tool, read-only and math/diagram formatting rules. Click the role name beside the session selector to choose a saved role for the current conversation. Global edits never automatically refresh that snapshot. New conversations inherit the current role; models still use the global default.

Click the effort label to open two lists: same-protocol saved models and **Off / Low / Medium / High / XHigh / Max** effort. The label itself continues to show only effort. Duplicate model names include `connection name · model`. You can also use the reasoning-effort command. In Model connections, open **Available reasoning levels** and check the levels to show in both selectors. Changes save to the current connection as you select them. If the current level is hidden, the next request uses **High** when visible, or the first visible level. Actual support depends on the provider. Readable reasoning is shown when the API returns it. New questions show thoughts and individual tool calls in an ordered process list. The list opens during generation while each thought and tool detail stays collapsed. Click a thought to read its Markdown or copy the complete source; tool details retain their recorded parameters, paths and result summaries. Long lists scroll internally, and successful completion folds the process while keeping the answer visible. Switching sessions or restarting resets historical disclosures. Older conversation records remain readable without migration.

Type `/` in the input to see commands such as `/compact` and `/web_search`. Choosing a suggestion completes the text. Press Enter or click Send with the command on its own to run it. Automatic or manual compaction shortens the context sent to the model without deleting local conversation history. Tracked files remain available to the allowed full-file tool. Unsent search/effort choices stay in memory and do not survive a plugin restart.

### Withdraw and edit

Send `/undo` or `/rewind` to withdraw the last turn.
The whole turn, including its answer, thoughts and tools, leaves active history;
the original question, selections and images return to the input for manual
resubmission. Failed/stopped turns are eligible. Clear that restored draft to
withdraw the preceding turn. Withdrawal is disabled while generating/compacting,
when a new draft or pending attachment exists, or when an older turn lacks the
original-draft metadata. Current role/model and billed token totals are retained.
Manual retries use the current role/model.

Switching models/providers may rebuild portable history and require compaction
on the next send. An incompatible history rejects the switch without changing
the selection. Older sessions remain readable; the first explicit role/model
switch or withdrawal upgrades that session’s format, which older plugin versions
cannot reopen. Export and preserved copies retain the edit history.

### Images

Add **PNG/JPEG/WebP** using `[[`, Vault/external drag and drop, or clipboard paste. You can send an image without question text. Limits are **20 MiB per image**, **20 images**, and **200 MiB combined per question**; original bytes are sent without resizing or compression.

Image bytes go only to the first model request of that question. Tool continuations, later questions and compaction do not resend them. Explicit retry rereads the image source. History and exports store paths, not image files; previews show the current source, with a placeholder when it is missing.

External and pasted images are copied into the plugin cache; original Vault images are not. **Keep cached images** defaults to on. Turning it off clears cached images on the next Obsidian reopen, not on plugin reload. Context occupancy uses provider input counts when applicable, including images, plus estimated subsequent changes. Image token subtotals are not tracked or displayed. Unsent drafts are excluded from the displayed occupancy and checked separately before sending. Provider-reported usage remains the billing authority.

### Web search

Search is **off by default**, and the default service is **DuckDuckGo**. Use the globe button or send `/web_search` to enable it for the next question. You can change the default behavior in **Web search** settings and select **Firecrawl**, **Exa**, **Parallel**, **Perplexity Search**, or **Model provider’s web search**. Independent API services require their own credentials.

Provider search supports the configured Responses/Chat Completions route where available, DeepSeek's independent Search API, native Gemini API-key search and supported relays such as CPA/Antigravity. Search is added alongside file and image tools; turning search off removes only search capability. File and image reads always check the current session’s authorization for the requested path. Search is selected manually; a failure does not silently switch services. See [provider search setup](native-search.md) for endpoint and credential details. Availability, streaming and structured source information depend on the selected service. Each connection offers **Mixed call** (default) or **Independent search**. Mixed call combines native search and read tools; independent search sends only the query in a separate provider request and returns its evidence to the main model, adding usage. Changes apply to the next question, including existing conversations on that connection. Compatibility errors suggest switching manually; there is no automatic probe or fallback.

## Accounts, costs and network use

Opening release notes fetches the installed tag’s public GitHub Release description without sending notes or conversation content. A local update notice can also point you to optional preview releases.

Quick Ask is free and requires no Quick Ask account. Your AI/search provider may require an account, API key or paid credits. Its fees apply separately; an AI chat subscription does not necessarily include API access.

Submitting a question sends prompts, selected passages, referenced file content and effective conversation context to your configured service. Follow-up model/tool calls may send updated or complete contents of previously included files. Counting or compacting model context may also contact that service. When search is enabled, requests can also reach the selected search service. Each selection-exploration request sends the selected text and the full note it came from; from a sidebar message, it sends the selected text and the conversation's questions, the passages attached to them and the answers instead. Model discovery sends an authenticated model-list request without note content. Recovery/deletion of older provider-stored responses may contact their configured endpoint.

Opening or enabling the sidebar alone does not submit note content. The plugin has no telemetry, analytics, ads or developer-operated backend, and does not install updates or executable dependencies at runtime. Provider retention and privacy policies apply to data you send.

## Local data and privacy

- Settings store **references to named secrets**, not API key values, in `data.json`. Key values come from Obsidian's secret storage.
- Conversations and included text context are readable, append-only JSONL files under the plugin directory's `quick-ask/` subdirectory. This plugin does not encrypt local history.
- Selection explorations stay in memory and are never written to disk; quitting Obsidian or disabling Quick Ask clears them.
- **Data and backups** provides conversation export/import, data removal and optional plaintext preserved copies in a Vault folder you choose. Conversation exports exclude secret values and retain image paths rather than image bytes.
- The file picker enumerates Vault paths, excluding the configuration directory. This does not read or send every file's contents; file contents are read for explicitly added context and files already tracked by the conversation.
- Clipboard access is user-initiated: pasting images reads the paste event, importing reads clipboard text, and copy/export actions write the chosen output. The plugin does not poll or monitor the clipboard. Imported conversations are not submitted to a provider until you send a question.
- External image drops read only the files you explicitly provide and copy them into the plugin cache; they do not scan outside folders. Images are sent when you submit their question.
- Vault sync and backup tools may copy plugin data according to their own configuration.

## Development

This repository is the standalone distribution generated from Scholar Workbench. Feature and documentation changes are maintained in that upstream source project and synchronized here. Contributions are welcome; see the [contributing guide](../CONTRIBUTING.md) and the [maintainer workflow](maintaining.md).

To build and check a local copy, use **Node.js 22.12+**:

```sh
npm ci
npm run build
npm test
npm run check
```

When switching from the bundled Scholar Workbench feature, export/import conversations, configure your model connection and secrets, and disable the built-in Quick Ask. The two plugins keep separate session stores.

## License

Copyright 2026 **FRANK-SMITH**. Quick Ask is licensed under [Apache License 2.0](../LICENSE); see [NOTICE](../NOTICE). Bundled dependencies retain their original MIT/BSD licenses, reproduced in `main.js` and [THIRD_PARTY_NOTICES.md](../THIRD_PARTY_NOTICES.md).
