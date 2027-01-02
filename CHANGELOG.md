# Changelog

## 1.2.0 — Anthropic Messages, protocol switching and a new conversation format

**Includes everything in 1.1.4**, such as conversation appearance settings that also apply to explorations, answer finish times, a button back to the latest message, context windows that follow the model, and fixes for conversations that would not open after a model switch.

### Added

- **PDF input.** Add a PDF with `[[` or by dragging it from the file explorer, or drag selected text from an open or embedded PDF: the selection shows its page and brings the PDF along. If the same words occur more than once on the page, the text around them goes along. A short PDF is sent whole, without the reference list of a paper. A long one sends its outline, and a page field picks the pages that go with your question. The model can read further pages of, and search, the PDFs already added to the conversation, and no others. A line below the answer lists the pages sent or read.
- **Formulas, tables and figures of a PDF as images.** Display formulas and tables go along as images, up to 50 with a question. The model opens the others, and figures, when it needs them, and can view any other part of a page. A selection brings the images of the formulas, tables and figures it touches. If an image cannot be made, the question is not sent, and the PDF or selection says why. Inline formulas of many papers are sent as LaTeX, and in other PDFs they can still arrive garbled. The model is told which paragraphs are full of garbled formulas and can view them as images. Quick Ask can miss a display formula, cut off one that spans two columns or take one for a figure.
- **Anthropic Messages** is a third request protocol, for Claude models on Anthropic's API or a relay that offers the same protocol. It streams reasoning, keeps file and image tools and uses prompt caching. A refusal without any text says that the model declined. There is a new **Anthropic** address preset.
- **Switch protocols within a conversation.** The model menu lists the models of all your connections, and an idle conversation can move between Responses, Chat Completions and Anthropic Messages and back. The new model keeps your questions, answers, images, tool results and readable summaries. Reasoning and provider search records stay with the connection that produced them. If an earlier question cannot be carried over, the switch is refused and nothing changes.
- **Supports images**, a switch for each model in **Model connections**. Official OpenAI, Claude, Gemini and DeepSeek models that Quick Ask recognizes by name have a default. Other models start with it off. With the switch off, you cannot add images, the model cannot read images itself, PDF pages without text are left out, and formulas and tables of a PDF are sent as extracted text. Images already in the conversation are still sent. A conversation that contains images cannot switch to a model with the switch off.
- With web search set to the model provider's search, Claude models on this protocol search in a separate request.
- If the provider rejects earlier Claude reasoning after the conversation changed, Quick Ask drops that reasoning and sends the request once more.
- Token usage lists **Cache writes** when the provider reports them.
- **Selection explorations survive a restart.** They are saved automatically, and quitting Obsidian or disabling Quick Ask no longer clears them. Open the note again and its explorations are back as cards. Click one to continue from the same branch, position and draft. They follow a renamed or moved note, and stay available when the note is gone. **×** also deletes the saved exploration, and deleting a conversation deletes the explorations started from it. Each one stores a copy of the whole note, unencrypted like conversations.
- **One drawer for conversations and explorations.** Click the conversation title or the round handle at the top of the sidebar. The drawer lists all conversations and all saved explorations, wherever they started, with search, and replaces the menu under the title. Explorations whose note was deleted or renamed outside Obsidian can be opened from there and continued.
- **Search a conversation.** Press Ctrl+F (Cmd+F on macOS) in the sidebar to search the questions and answers of the current conversation, including older messages that are not loaded yet. Click a result to go there and highlight it.
- **Go back to the source of an exploration.** The line above the first answer shows the note or conversation as it was when you asked, in the same popup, and marks your passage when it can tell where it is.
- **Drag a sidebar exploration into a conversation.** Explorations started from a sidebar message can now be dropped on any conversation, as note explorations could. They wait as a card above the input and go with your next question.
- **Extend prompt cache**, a switch for each official OpenAI connection, keeps the cache of GPT-5.6 and later models on Responses for at least 12 hours instead of 30 minutes. Writing to the cache costs twice as much and reading costs the same. It is off by default.

### Changed

- New attachments and `get-image` results stay in the conversation for follow-ups. Requests allow up to 100 images and 45 MB of base64 image data. Changed, missing or excess older images leave permanent text notes, and their thumbnails show why.
- The model sees the Vault path of each image you attach, so you can ask about `b.png` by name.
- The built-in instructions for the model were reviewed as a whole. Answers follow your line of thought and explain the points you are likely to find unclear, in conversations and in explorations. In conversations, the model points out where your materials contradict what it knows. An unedited Study Quiz role now speaks of study materials instead of notes, since PDFs can be added too.
- A compaction summary written by the model is organized by questions and conclusions with their sources, and is asked to keep your instructions and corrections in your own words.
- Selection explorations no longer have a size limit. The 8 MiB and 32 MiB limits on asking are gone.
- **Clear all Quick Ask data** also deletes saved explorations.
- Removed **Keep cached images**. If you had it off, restarting Obsidian now keeps your images. Deleting or clearing conversations removes unused cached images and preserves draft images.
- Conversations are saved in a new format that does not depend on the provider or request protocol. New conversations use it from the start. Older conversations are not rewritten when you open them, though Quick Ask may append recovery records after an interruption. A conversation upgrades when you send its first new question in 1.2, once the question passes the initial checks and is recorded, even if the provider then rejects it. Switching to another protocol also upgrades it.
- Exporting Quick Ask data normally writes conversations in the new format without changing your local conversations. Logs with unknown features and mixed logs with a 1.1.0 compaction that cannot be mapped safely keep their original layout. Import accepts the old format, the new format and conversations that mix both.
- Conversation requests always use streaming (SSE). When Quick Ask falls back to Obsidian's network service, it now asks for a streamed answer there too and shows the answer once the whole stream has arrived. Stop ends the wait, but the service may still finish the request. Native Gemini search still runs without streaming.
- When the provider rejects a question because the context is too long, Quick Ask shows the provider’s message and keeps your question and Context for manual retry. Leaving the context window blank disables automatic compaction. Compact the context manually before retrying.
- Token usage recognizes cache hits and cache reads reported by more providers and relays, including Gemini. Quick Ask keeps usage figures as reported for Responses and Chat Completions. Native Gemini search converts its usage fields to the Chat Completions format.
- Generation requests to the official OpenAI API now share a prompt cache routing key per connection when its profile ID is available.
- Changing the reasoning effort on supported GPT-6 models over the Responses protocol of the official OpenAI API now always keeps the cached prefix. The setting **Keep the cache when changing GPT-6 effort** is gone.

### Fixed

- On Responses connections, a tool call that the model finished but that never ran, for example because you stopped the answer, the request failed or was cut off, or the model asked for a tool Quick Ask does not offer, is now kept with its outcome marked as unknown, so the model can call it again. If the tool has a step in the conversation, it shows as interrupted. Previously Responses could drop these calls or leave them without a matching result. Chat Completions already kept them.
- On Responses connections, reasoning and refusals that a provider sends only in the final stream event are now kept, as long as the stream identifies the output they belong to.
- **Clear all Quick Ask data** now updates an open sidebar and the conversation count in settings right away, and stops answers that are still running.
- Exploration popups are no longer covered by the cards of minimized explorations or by the **Explain selection** button of a selection in a note or sidebar message.

### Compatibility

- **After upgrading, check models you added yourself.** A model that Quick Ask does not recognize by name can no longer take images until you turn on **Supports images** for it in **Model connections**.
- 1.2.0-beta.1 opens conversations with retained images read-only.
- 1.2.0-beta.1 and 1.2.0-beta.2 open conversations with a PDF read-only.
- 1.2.0-beta.2 shows a card from a sidebar exploration as an ordinary message, and withdrawing its question there loses the card. Do not go back to it with such a conversation.
- Quick Ask 1.1.x and 1.2.0-beta.1 cannot open or continue conversations that started on Anthropic Messages.
- Quick Ask 1.1.1 to 1.1.4 and 1.2.0-beta.1 open a conversation that has switched protocols read-only. Do not use 1.1.0 with one.
- Quick Ask 1.1.x does not show explorations saved by 1.2 and leaves their files alone. They are back when you return to 1.2.
- Requires desktop Obsidian 1.13.7 or later.
- Once you continue a conversation in 1.2, Quick Ask 1.1.1 to 1.1.4 open it read-only. They may show only part of the conversation. Deleting and exporting still work. Conversations you have not changed in 1.2 keep working normally in 1.1.x.
- Quick Ask 1.1.1 to 1.1.4 open conversations exported in the new format read-only.
- Quick Ask 1.1.0 cannot protect upgraded conversations and can still add to them. 1.2 reads what 1.1.0 adds without damage, but may ignore a compaction that 1.1.0 made there and use the full history instead. Avoid using 1.1.0 with upgraded conversations.
- The first request after a conversation upgrades may not reuse the provider's prompt cache.

## 1.1.4 — Provider error and compaction fixes

### Fixed

- If a provider or relay repeats your full API key in an error message, Quick Ask now saves `[API key]` instead. Previously the key was written to the conversation file and included in exports. Conversations saved earlier are not changed: if you saw your key in an error, replace that key with your provider.
- Compaction no longer takes a remark such as "Let me read the note first" for a summary when the model asks for a tool instead of summarizing. Previously the model lost sight of the compacted part of the conversation. Such a compaction now fails and leaves the conversation as it was.
- An answer that stops before it is finished, for example at the output limit, now says **Answer incomplete**. Previously an answer without thinking or tool steps looked finished.
- Answers from relays that send the text only in the last event of a Responses stream now appear right away. Previously the answer stayed blank until you reopened the conversation.
- With relays that leave out the `response.created` event, your question is now kept in the conversation history. Previously the model did not see it in later questions, and after you reopened the conversation only the answer was left.
- A provider error about a per-minute token limit is no longer mistaken for a conversation that is too long, which could compact it and send the question again for nothing.
- In Obsidian 1.16, jumping from an exploration to its original passage highlights the passage again.

## 1.1.3 — Conversation appearance, context windows and session fixes

### Added

- GPT-6.3 Astra can use the model provider's web search. On the official OpenAI address, its menu no longer offers **Off**, which the model does not accept.
- When you scroll up in a sidebar conversation, a round arrow button appears above the input. Click it to return to the latest message and follow new content again. A small dot on it means an answer is still arriving.
- Each sidebar answer shows when it finished, at the right end of the row with its copy button. Hover over the time to see how long the answer took. Existing conversations show it too.
- **Space around formula blocks** in **Conversation appearance** sets the gap between display formulas and the text around them, in the sidebar and in explorations. The default, 0.25 em, is tighter than before.
- The sidebar and selection exploration model menus show each model's context window and mark the 200K default. A cleared window has no label.

### Changed

- Changing a model's context window updates the sidebar ring immediately. Existing conversations on that connection use the new window from the next question. A question already in progress keeps its original window.
- The context usage panel opened from the ring in the input area now closes when you click elsewhere or press Esc. Previously only the ring closed it.
- Selection explorations now use the text size, line height and paragraph spacing from **Conversation appearance** instead of Obsidian's text size. They follow the sidebar's values unless you turn on **Adjust separately** there. The page is now divided into groups.
- Refreshing the model list updates provider-supplied windows and preserves values you entered or cleared. Manually added models start at 200K instead of inheriting the previous model's window.
- Quick Ask now prompts the model to use clickable wikilinks when mentioning notes or headings from your context in sidebar answers and explorations.

### Fixed

- After you switched models in a conversation, questions could fail and the conversation could stop opening if the provider or relay reused the same tool call IDs. Affected conversations open and continue again. They still cannot switch models, because Quick Ask 1.1.2 and earlier could not open them afterwards.
- A tool call that never ran, for example because the answer was cut off, the model asked for an unknown tool or Obsidian closed at that moment, no longer stops a conversation in which you switched models from opening. Text written after a tool call no longer does either. Affected conversations open and continue again.
- After you change a conversation's role or model, it keeps following its connection's search mode. Previously it stayed on the mode it had at the time of the change.
- A formula followed by text on the next line no longer leaves an empty line between them.
- Compaction no longer skips a conversation because an answer made several tool calls at once.
- **Keep the cache when changing GPT-6 effort** now appears only on official OpenAI connections, where it works.
- Preserved copies no longer try to create folders that already exist, and they report a folder that really cannot be created.
- When selected exploration nodes include lighter ancestors, the hint below the tree now explains that only their questions are exported.
- The model menu marks only one model as current when two connections share the same address, key and model.

## 1.1.2 — Exploration transfers and note links

### Added

- Each exploration answer shows its token usage next to its copy button. Click it for details and the exploration's total; it follows **Show turn usage**.

### Changed

- A sidebar answer's token usage now sits next to its copy button instead of below the answer.
- Sidebar answers, moved exploration cards and reasoning now use Obsidian's reading-view styles, as explorations already did: inline code, quotes, lists, tables and links to missing notes look as they do in your notes and follow your theme.

- Dropping a note exploration on a sidebar conversation now uses the same scope as Markdown export at drag start. Move the current answer path, selected tree nodes or the whole tree. Expanded cards show how branches connect and mark question-only ancestors. The preview and card count only completed answers.
- New transfers skip unfinished answers, including partial answers from stopped or failed requests. They no longer add `[answer interrupted]` or `[answer incomplete]`. Previously saved transfers keep their original text.
- Explorations now follow the sidebar's formatting rules for math and Mermaid diagrams, including the invitation to draw a diagram when it helps. Like the sidebar, they never claim to have changed your notes.

### Fixed

- Editing a model's context window in Quick Ask settings now saves. Since connection profiles were added, the field showed the new value but kept the old one. Existing conversations keep the capacity they started with; new conversations use the new value.
- Links to notes in answers, explorations and moved exploration cards now work like links in Obsidian's reading view: click or middle-click to open, Ctrl/Cmd-hover for a page preview, right-click for the link menu, or drag into a note. A link to a note that does not exist looks as it does in reading view, and clicking it shows a notice instead of creating the note.
- Answers keep showing their token usage after you reopen Obsidian. Previously only answers finished since opening showed it.
- In explorations, the copy, zoom and source buttons on code, tables, formulas and diagrams now look like the sidebar's, and images show the zoom cursor, as do images in moved exploration cards.
- After withdrawing a question that carried a moved exploration, the restored exploration above the input can be removed with its × button again.
- A collapsed transfer card under a short question no longer overlaps the note name with the turn count. The card widens to fit its label, and a long note name ends in an ellipsis.

### Compatibility

- Quick Ask 1.1.1 can read and resend these transfers. It displays branches as a single thread and counts question-only ancestors as turns with empty answers. The model still receives the saved text, and note access and withdrawal still work.

## 1.1.1 — Sidebar explorations, note export and model switching

### Added

- Select text in a finished sidebar question or answer to explore it in a popup. The exploration reads the conversation without adding to it and uses that conversation's model. Minimized sidebar explorations wait in a drawer behind a small handle in the sidebar header.
- Export an exploration to a note. Drag the icon at the end of the path row into a note or the sidebar input, or click it to copy. The answer view exports the current branch; the tree exports the selected nodes or the whole tree. Thanks to MoonL (@Vuiora) for the tree selection gestures: box select, Ctrl/Cmd-click, Shift-click and right-drag to pan.
- Drop a note exploration's icon on the sidebar conversation to move the current branch into it. Explorations started from the sidebar can't be moved.
- Pin an exploration to keep it on screen in other notes.
- Choose the model and reasoning effort for each exploration.
- Mark where a conversation's model or role changed with a divider.
- Group the selection settings under "Selection exploration", with a new export order setting.
- Read the full changelog offline from the "View release notes" command or the bottom of Quick Ask settings. The update window now opens only when an upgrade crosses a minor version, and lists every change since the version this device last used.
- On official OpenAI connections, an optional setting keeps the cached prefix when you change the reasoning effort of supported GPT-6 models. It asks before turning on, stays on, and limits going back to 1.1.0 (see Compatibility).

### Changed

- Each exploration follow-up now sends the whole branch, from the first question to the answer it continues, instead of only that answer.
- Open Quick Ask in one panel at a time. Opening another switches to the existing one.
- Keep request prefixes stable so providers can reuse their cache. Switching models no longer rewrites the conversation; switching back sends the original history again when nothing else changed in between. Summary requests reuse the conversation's prefix; the summary still replaces the older history afterwards.
- Official OpenAI and DeepSeek addresses compact with a summary directly. Other Responses endpoints still try the official compaction endpoint first.
- Offer only the effort levels that supported official DeepSeek models accept.
- Skip layout for off-screen answers in long conversation histories.

### Fixed

- Show Obsidian's Mermaid trust prompt in answers.
- Hold a conversation while its question is sent, so switching sessions, sending twice or stopping during file staging no longer mixes up questions or models.
- Keep compaction ranges, effort and usage consistent across connections, including conversations compacted after a model switch in 1.1.0.
- Explain an unavailable conversation connection in a sidebar exploration instead of pointing to the default settings.
- Hide the exploration tree's gesture hint when you return to an answer.
- Explain what "Clear all Quick Ask data" deletes and keeps; its confirmation showed no text.

### Compatibility

- Requires desktop Obsidian 1.13.7 or later.
- You can go back to 1.1.0 at any time. There, web search status notes and exploration branches moved into a conversation appear as ordinary questions, retrying a failed 1.1.1 question is refused (send it again instead), and settings 1.1.0 does not know are dropped when it saves settings.
- With the GPT-6 cache-keeping setting on, a conversation where you changed the effort cannot switch models in 1.1.0; if you also switched models in it, 1.1.0 cannot open it until you reinstall 1.1.1.
- From this version on, conversations from newer Quick Ask versions that use features this version does not know open read-only, with a note naming the version to update to, and saving settings keeps settings that only a newer version knows.
- Selecting a rendered formula leaves it out of the selected text, and formulas in suggested questions are not rendered. Explorations do not follow the Quick Ask panel to another window.

## 1.1.0 — Selection exploration and conversation editing

**Upgrading from 1.0.x.** Existing conversations remain readable and writable in their original format. The first successful withdrawal or switch of the saved role or model upgrades that conversation. Quick Ask 1.0.x cannot open upgraded conversations. Back up your conversation data before using those actions if you may need to downgrade.

If you installed a 1.1.0 beta manually, replace `main.js`, `manifest.json`, and `styles.css` in the existing Quick Ask folder with the stable release files, then reload the plugin. The beta and stable builds report the same version number.

### Added

- Explain selected Markdown in a popup next to the note. Highlight a passage in an answer or type a follow-up, then use the exploration tree to jump back to any branch. The popup sends the full current note to your selected model. Minimize an exploration to revisit it during the same Obsidian session, or close it to clear it. Thanks to MoonL for the interaction design in [obsidian-quick-ask-selection-ver](https://github.com/Vuiora/obsidian-quick-ask-selection-ver).
- Send `/undo` or `/rewind` to withdraw the last turn and restore the original question, selections and images for editing. Failed and stopped turns are eligible. Clear the recovered draft before withdrawing an earlier turn.
- Choose an existing saved role for the current conversation from the header. New conversations inherit that role, while their model still uses the global default.
- Choose another saved model/provider with the same request protocol. Clicking the existing effort label opens model and effort lists; the label continues to show only effort. Duplicate model IDs include the connection name.

### Changed

- Selecting a slash command completes it in the input. Press Enter or click Send to run it. This also applies to `/compact` and `/web_search`.
- Persist concrete session configuration and use current selections for manual retries. Automatic retries, tools and compaction retain their in-flight configuration.
- Validate portable history before switching models/providers; incompatible history rejects the switch. Rebuilding from the complete local prefix may require compaction on the next send.
- Keep cumulative reported turn and compaction usage when withdrawing history; recalculate only the effective context occupancy and permissions.
- Choose which reasoning levels appear for each model connection. Use the OpenAI or DeepSeek Base URL preset when setting up a connection.

### Fixed

- Align process/tool disclosures with the assistant answer's outer edges without narrowing nested rows.
- Display a legacy session's role name when its saved prompt uniquely matches an existing profile. Matching is cached on load and never changes saved prompts or model requests.
- Resolve the community CSS warning for hidden Pele zoom buttons in Quick Ask Mermaid diagrams. Quick Ask's viewer button remains available.

Requires desktop Obsidian 1.13.7 or later. Withdrawal requires the original draft metadata, which older turns may lack.

## 1.0.8 — Release notes and Obsidian 1.15 diagram previews

### Added

- Open the installed version’s release notes from the command palette. Quick Ask also shows the notes once when it detects an upgrade and links to the preview releases.

### Fixed

- Preserve Pele theme colors and MathJax formulas when opening a Mermaid diagram in the viewer on Obsidian 1.15. The viewer opens the full diagram and supports zoom and drag.
- Hide the duplicate in-diagram zoom buttons in Quick Ask and keep its existing viewer button.

### Compatibility

- Requires desktop Obsidian 1.13.7 or later. Existing conversations remain readable.

## 1.0.7 — Context occupancy and answer image previews

### Added

- Click a loaded image in an assistant answer to open the existing image viewer, with zoom, pan and window-local closing behavior. Historical answers and delayed image embeds use the same behavior; image links and stored answer text remain unchanged.

### Changed

- Prefer provider-reported input tokens tied to the exact request baseline; estimate only later additions/removals instead of taking the larger whole-context heuristic.
- Display committed context independently of unsent drafts; check the full prospective request separately before sending.
- Include retained tool-image input through applicable provider totals without separately extracting, storing or displaying image-token subtotals. Fall back to local text estimates when a previous request's total no longer applies; never count image bytes as text or double-count cached input.
- Keep old session logs unchanged and readable; unavailable legacy calibration falls back to local estimates until a new response supplies usage.
- Improve context-occupancy panel layout in narrow sidebars.
- Clarify fixed output instructions: use double-dollar math delimiters inside Mermaid and quote flowchart labels containing math. Existing answers are not rewritten.

### Stable-line scope

- This release does not include preview-only turn withdrawal or in-conversation role/model switching. Stable session formats remain schema 1/2; preview-edited schema 3/4 sessions require the preview line. No existing session logs are migrated.
- Requires desktop Obsidian 1.13.7 or later. Existing 1.0.6 and 1.1.0-beta.1 releases are unchanged.
- Automated logic/build/export checks do not replace user-owned UI or live-provider acceptance.

## 1.0.6 — Image tools, ordered process views and faster history

### Added

- Let the model request authorized images with `get-image`, including exact image paths and image links from Markdown documents already sent to the conversation. Tool results remain available for active-history replay; session logs retain paths rather than image bytes.
- Show reasoning and individual tool calls in an ordered, collapsible process view, with expandable call details, lazy Markdown rendering and a shared scroll area. Successful turns collapse the process while keeping the final answer visible; older session logs remain readable.
- Add image-viewer zoom and bounded panning, with finer wheel and keyboard adjustments and a 20% minimum scale.
- Add formula and Mermaid source views, diagram previews, and shared code/table copy controls.

### Changed

- Initially render the latest eight conversation turns and load earlier history on demand. Batch formula measurements to reduce long-history rendering work; deleting a session selects the remaining session with the most recent content activity.
- Run local tools concurrently with one queue shared across sessions. The concurrency setting defaults to 3 and supports 1–10; remove per-question call and continuation limits. Tool failures remain independent, and results return in model-call order.
- Keep local read tools available alongside provider search. Choose mixed or independent provider search per connection; independent mode sends only the query to a search-only child request and returns its evidence to the conversation, without automatically switching services or modes.
- Describe historical selection positions in words and Han characters, and refine answer-format instructions for new requests.
- Keep generated installation bundles out of source control. Release builds continue to provide the three Obsidian installation files with embedded license notices and source provenance.

### Fixed

- Address CSS review warnings by replacing `!important` with scoped selector specificity and styling MathJax containers through their generated class.
- Resolve document image links to exact paths without substituting a same-named image when the target is missing, and reject unreadable image contents.
- Handle empty session configuration before an existing conversation has loaded.
- Account independent provider-search usage without treating its input tokens as the main conversation's context occupancy.

### Validation and upgrade notes

- The synchronized feature snapshot passed 47 upstream core test files, 9 distribution checks and 693 standalone tests, with matching standalone build output. Release metadata and artifacts are checked again during release preparation. User-owned UI and provider acceptance remain tracked separately where still open.
- Version 1.0.6 requires Obsidian 1.13.7 or later on desktop. Existing session logs are not rewritten. Image inputs still send once by default; later image retrieval requires a model tool call within the authorized image/document scope.

## 1.0.5 — Model connections, provider search and selection history

### Added

- Save multiple model connections with their own Base URL and named API secret. Each connection remembers its selected model, and each model can use its own protocol and context window. Discover models after editing connection details or with an explicit refresh; model discovery sends no note content. Manual model IDs remain available.
- Show submitted text selections above their user message, including replayed history. Previews use a single fading line and the user's bubble tint; hovering for 0.75 seconds shows a source filename and the full original quote in a readable, scrollable card. Selection references have no click or navigation action.
- Add an initial study-quiz system profile with three questions, including upgrade seeding with a unique name that preserves existing profiles.

### Changed

- Organize settings into General, Model connections, System roles, Web search, Appearance, and Data and backups. Existing single-connection settings migrate to a default connection; connection/model changes apply to new sessions, while existing sessions retain their saved configuration.
- Support DeepSeek's independent Search API across DeepSeek models and both request protocols, native Gemini API-key search, and compatible relay endpoints, including CPA/Antigravity Gemini Responses and Chat Completions search. Search remains manually selected, with DuckDuckGo as the default. Google search turns retain explicit Context without local file tools.
- Reduce session-index write amplification while keeping canonical session records append-only and immediately persisted.

### Fixed

- Resolve file-reference aliases and heading/block suffixes to Vault paths while respecting code and other literal syntax. Preserve Composer code whitespace.
- Preserve full native Gemini search history and grounding metadata for native replay, and project the ordinary fields for plain Chat Completions history.
- Keep release attachments limited to the three Obsidian installation files, with license notices embedded in the bundle and checksums in release notes.

### Validation and upgrade notes

- The latest upstream change passed 36 core test files and 8 distribution checks; the standalone snapshot passed 549 tests and build/source consistency checks. Historical selection display and UI refinements were accepted by the user. Remaining unrelated acceptance items stay tracked separately.
- Version 1.0.5 requires Obsidian 1.13.7 or later on desktop. API access is supplied by your chosen provider; discovering a model does not verify its generation or search compatibility. Existing session logs and accepted model inputs are not rewritten.

## 1.0.4 — Image attachments and context-window improvements

### Added

- Send explicitly added PNG/JPEG/WebP images through Responses or Chat Completions, including image-only questions. Add them with the Vault picker, Vault/external drag and drop, or clipboard paste; Markdown embeds are not attached automatically.
- Send original bytes without resizing or compression. Limits are 20 MiB per image, 20 images and 200 MiB combined per question; oversized or unsupported input receives a clear error.
- Show removable previews above the context-file collapse bar and image previews in user-message history. Missing sources display a theme-aware, borderless placeholder.
- Open previews in a window-sized viewer that keeps the image's aspect ratio, with an 85%-opacity dark mask and a body-sized title at the window top. Escape, the backdrop or the close button dismisses it; pop-out windows use their own viewer.
- Add **Keep cached images**, enabled by default. External and pasted images stay in the plugin cache. Turning it off clears those images on the next Obsidian reopen; disabling/re-enabling or reloading the plugin does not clear them. Original Vault images are unaffected.

### Changed

- Image bytes appear only in the first model request of a submitted question. Tool continuations, later questions and compaction do not resend them. Session logs, exports and preserved copies retain image paths only, not image files; moving/deleting a source can make its history preview unavailable.
- Explicit image retries reread the current source and refuse missing or unreadable images. Local token estimates exclude image cost and say so; provider usage remains the billing authority.
- Default the context window to **200,000 tokens (200K)** and display/edit it in decimal K with a fixed suffix. Decimal values such as `262.144K` save exact whole tokens; the capacity must exceed 16.384K. Clearing the field retains its previous behavior. Existing settings and session capacity snapshots are not migrated.
- Append to the built-in role: “Unless explicitly requested by the user, you must not include any line-number-related information in your responses.” Renderer 4 uses the new rule; custom roles and historical renderer 1–3 retries retain their existing behavior. Source line metadata remains available.

### Fixed

- Preserve original image proportions in thumbnails and remove the fixed-height dark letterboxing, borders and button shadows. Align missing-image placeholders with the same borderless presentation.
- Allow image-only questions to complete read-only tool calls without resending images.
- Keep asynchronous image acquisition in its owning session, prevent deleted-draft recreation and check concurrent attachment limits at commit time.
- Share pending startup cleanup across plugin reloads and check actual cumulative bytes before encoding changed source files.
- Avoid floating-point loss when parsing and displaying decimal K capacities, and preserve the mounted capacity input while typing.
- Remove the dedicated footer image button; existing picker, drag-and-drop and paste inputs remain available.

### Validation and upgrade notes

- Verified 32 upstream core test files and 27 standalone test files, plus source provenance and matching build outputs. The user accepted the recent Quick Ask additions and fixes; remaining backlog items are tracked separately.
- Version 1.0.4 requires Obsidian 1.13.7 or later on desktop. Source synchronization does not publish a GitHub Release; installation assets must be released separately.

## 1.0.3 — Compaction replay, file references and system profiles

- After compaction, reintroduce tracked files as path references instead of repeating their full bodies. Preserve the recent tail, local history and existing full-file retrieval limits.
- Restore post-compaction occupancy and its composition after session switching or reload, entirely offline, without reusing pre-compaction usage or triggering redundant compaction on the next send.
- Use tokenx for all local token estimates, retaining the approximate marker and exact provider usage.
- Remove the inner compaction retry; retain the final send-time capacity check and existing historical dividers.
- Preserve profile-control subscriptions during page construction and clean them up after an observed detach.
- Prevent programmatic profile-control refresh from saving the displayed default as custom text; preserve exact default request bytes on settings open and Reset.
- Keep profile actions and legacy prompt updates atomic, with explicit normalization for older settings writers.
- Fix Scholar Workbench host packaging to discover new Quick Ask modules and reject missing local dependencies, preserving historical factory order and excluding already-inlined Composer state.
- Show the editable default role on fresh installs and add Restore default without changing default request bytes or existing session roles.
- Add named system profiles, settings management and a command-palette switcher. Show the selected profile in the sidebar header; switches apply to new sessions only.
- Focus the Quick Ask input after an accepted editor-selection drop inside it; keep pending-area, rejected and file-explorer drop behavior unchanged.
- Renderer 3 replaces the entire default literature-reading paragraph with a nonblank custom prompt after the fixed safety, format and tool rules. Empty prompts preserve renderer 2 bytes.
- Fresh questions in existing sessions adopt renderer 3 using the saved custom prompt, which can break prompt-cache continuity. Historical retries retain renderer 1/2 instructions exactly; setting changes still affect new sessions only.

## 1.0.2 — Chat Completions, reasoning controls and numbered context

- Add explicit Chat Completions protocol selection with native streaming/tool history, local replay and structured-summary compaction. Existing sessions retain their protocol; no automatic protocol fallback.
- Protect Chat Completions logs from older plugin writers with a separate format version, preserve refusal text and retain reported usage on interrupted streams.
- Display readable Chat Completions reasoning and add five shared effort levels through the command palette and a plain Composer label.
- Number outgoing file context and selection lines without changing source files or tracking baselines.
- Commit search/effort state with valid sends instead of writing session logs for each toggle.

## 1.0.1 — Community review fixes

- Upgrade diff to 8.0.3, fixing GHSA-73rr-hh4g-fpgx in the bundled dependency.
- Replace clip-path bubble tails with CSS border triangles and use traditional clipping for screen-reader-only labels.
- Preserve the 1.13.7 minimum Obsidian version and accessible role labels.

## 1.0.0 — First standalone release

- Ask AI about explicitly selected Markdown text and referenced files in a dedicated sidebar.
- Stream answers and supported reasoning summaries, track context changes, and compact long conversations.
- Keep local per-session conversation history with export/import and optional plaintext backup copies.
- Configure a Responses-compatible endpoint, model, named API secret and display preferences.
- Offer English and Simplified Chinese settings and core interface text; some interface text remains English.
- Publish Quick Ask independently from the same source maintained in Scholar Workbench, with separate view identity and session storage.
- Use Apache License 2.0 for Quick Ask; preserve third-party dependency licenses.

**Switching from Scholar Workbench:** export/import sessions, reconfigure the endpoint/model/secret, and disable the built-in Quick Ask. Existing Scholar sessions are retained. Desktop only; requires Obsidian 1.13.7 or later.
