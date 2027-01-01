# Quick Ask user guide

**English** · [简体中文](user-guide_zh.md) · [Project overview](../README.md)

**Quick start** gets you to your first answer in a few minutes. The **Reference** that follows covers every feature in detail, for when you need it.

## Quick start

### 1. Install

Requires **Obsidian 1.13.7+ on desktop**. Mobile is not supported.

1. Open **Settings → Community plugins → Browse**.
2. Search for **Quick Ask**, select **Install**, and enable it.

### 2. Connect a model

Quick Ask is free, but it includes no model access. You need an API key from a model provider.

1. Open **Settings → Quick Ask → Model connections**.
2. Use **Base URL preset** to pick OpenAI, DeepSeek or Anthropic, or enter the address your provider gives you.
3. Select or create an **API secret**, choose a model, and set the request protocol your provider documents: **Responses**, **Chat Completions** or **Anthropic Messages**.

### 3. Ask about your notes

1. Click the Quick Ask ribbon icon, or run the **Quick Ask: Open sidebar** command.
2. Drag selected text from a note or a PDF into the sidebar, or type `[[` to add a whole note.
3. Type your question and press Enter.

### 4. Explain a passage

1. Select text in a note, right-click and choose **Quick Ask: Explain selection**.
2. The answer appears in a popup beside the selection and ends with suggested follow-up questions.
3. To go deeper, select a phrase in the answer and choose **Explain this passage** or **Quote in follow-up**.

### Next steps

- To change models or reasoning effort, see [Models and reasoning effort](#models-and-reasoning-effort).
- To keep what you explored, see [Export and move into a conversation](#export-and-move-into-a-conversation).
- To see what is sent where, see [Network, costs and privacy](#network-costs-and-privacy).
- If something goes wrong, see [Getting help](#getting-help).

## Reference

### Installation and help

#### Manual installation

Download `main.js`, `manifest.json` and `styles.css` from a [published release](https://github.com/JM-FRANK/obsidian-quick-ask/releases). Copy them into your Vault's `.obsidian/plugins/quick-ask/` directory, then enable Quick Ask. Use the actual Vault configuration directory if you have customized it.

#### Getting help

For questions, bugs or feature requests, [open a GitHub issue](https://github.com/JM-FRANK/obsidian-quick-ask/issues). Include your Obsidian and plugin versions, operating system, request protocol and steps to reproduce. For layout problems, include the theme name and a screenshot. Leave out API keys and private note content.

### Model connections and settings

A **model connection** is a Base URL, an API secret and the models behind them. You can keep several connections; each remembers the model you last selected.

- **Base URL preset** fills the official OpenAI, DeepSeek or Anthropic address. If a preset changes the address, select the API secret again.
- **Request protocol** must be chosen explicitly to match your service. For a compatible `/v1` endpoint, enter the Base URL without `/responses`, `/chat/completions` or `/messages`. Quick Ask never switches protocols on its own after an error.
- DeepSeek has a separate address for **Anthropic Messages**, `https://api.deepseek.com/anthropic`. The preset address is for the other two protocols, so add a second connection to use both.
- **Anthropic Messages** is how to use Claude models with their reasoning and prompt caching, on Anthropic's API or on a relay that offers the same protocol. On the official address, a new connection and fetched models start with this protocol. Check the protocol of models you had already added.
- **Context window** is stored per model. Quick Ask uses the value you enter, then the provider's value if available, then **200K tokens**. Manually added models start at 200K. Refreshing the list preserves any value you entered, including 200K. Clearing the field disables automatic compaction and keeps the field blank on refresh. If your provider says the context is too long, use `/compact` before retrying.
- **Supports images** is a switch for each model, below the context window. The official OpenAI, Claude, Gemini and DeepSeek models that Quick Ask recognizes by name have the right default, through a relay too. It is off for any other model, so turn it on yourself if the model can view images. Your choice stays when you refresh the list, and existing conversations use it from the next question. See [Images](#images) for what it changes.
- The sidebar and selection exploration model menus show the window beside each model, such as **1M** or **200K (default)**. Cleared windows have no label.
- Generation requires a streaming (SSE) endpoint. If the initial connection fails and Quick Ask falls back to Obsidian’s network service, you see the answer once the full stream arrives. Stop ends the wait, but the service may still process the request.
- **Model lists**: once both address and secret are set, editing either one requests the model list, and **Refresh models** requests it again. Opening settings, selecting a saved connection or restarting never does. The request sends no note content. A listed model is not guaranteed to work for generation, and you can type a model ID by hand.

Details:

- Settings are organized into **General**, **Selection exploration**, **Model connections**, **System roles**, **Web search**, **Appearance** and **Data and backups**.
- Editing or deleting a connection in settings leaves each conversation's address, secret reference, model and protocol unchanged. Changing the context window updates the sidebar ring immediately. Existing conversations use the new window from the next question, even after a restart. A question in progress keeps its original window. If Quick Ask cannot match a single connection with that model, it uses the window saved in the conversation.
- Single-connection settings from older versions move into a default connection.
- File, image and web-search tools share one concurrency limit across all conversations, set in **General** (default 3, range 1–10). Calls in the same batch can run in parallel, and results return in the model's original order. There is no limit on calls per question.

#### Extend prompt cache

OpenAI reuses input it has cached, which makes the next answer cheaper and faster. By default a cache entry lasts at least 30 minutes. **Extend prompt cache** raises that to at least 12 hours, for conversations you come back to later in the day. Writing to the cache then costs twice as much, and reading from it costs the same.

The switch is off by default and saved per connection, at the end of the connection settings on the **Model connections** page. It appears when the connection uses the official OpenAI address and the selected model is GPT-5.6 or later on the Responses protocol. It applies to all such models on the connection.

Existing conversations follow the switch from the next request. If a conversation is already cached for 30 minutes when you turn it on, OpenAI charges that request for writing the whole cached part again at the 12-hour rate.

### Sidebar conversations

Quick Ask runs in one panel. A second panel, such as a split of its tab, closes and brings the open one forward.

#### Context: selections and files

- Drag selected text from a Markdown editor or a PDF into the sidebar, or add a file with `[[` or by dragging it from the file explorer. With full-width punctuation, `【【` also opens the file picker. Review or remove pending selections and files before sending.
- Added Markdown files become tracked context once the request is accepted. The model can read files already added to that conversation with a read-only full-file tool.
- A conversation keeps its submitted selections alongside the answers. Selection previews keep the text as sent, and hovering shows all of it. Click a selection from a PDF to open that page. Selections from notes do not open the source file.

Details:

- Sent text context includes source line numbers and the selection's character/word positions, without modifying your notes. Internal editor offsets stay local. The default role leaves line-number details out of answers unless you ask.
- To ask about a PDF, see [PDF files](#pdf-files). The interface is available in English and Simplified Chinese, with some English text remaining.

#### PDF files

Add a PDF from your Vault with `[[` or by dragging it from the file explorer. Quick Ask reads it at once and shows it above the input. It is sent with your next question.

- **Short PDF** (up to about 50,000 tokens of text): the row says **whole** and the page count, and the whole file is sent. Only the reference list of a paper is left out; the model knows its pages and can read them. Appendices, author biographies, figures and footnotes among the references are still sent.
- **Long PDF**: the row shows a page field like the one in Obsidian's PDF toolbar, such as `book.pdf ( __ / 1000 )`. Leave it empty to send only the outline, or enter pages such as `5`, `5-8` or `5, 8-10`. Use the number shown in brackets in the PDF toolbar, not the number printed on the page.
- A row turns red and says why if the file needs a password, is damaged, is not a PDF or is missing, or if Quick Ask cannot recognize its pages or make one of the images. Remove it before sending. To try again, add it once more, or click **Retry this question** if you had already sent the question. If the picked pages do not fit, pick fewer; nothing is trimmed for you.
- The row stays after sending. The PDF is not sent again; enter pages in the field to send more of a long one. A line below the answer lists the pages sent with that question and the pages the model read while answering it. Ctrl/Cmd-hover a page number to preview it.
- The model can also read further pages of a PDF already added to the conversation, view a formula, table, figure or any other part of a page, and search it, but no other PDF. One search can look for several words, also in different languages. **Thoughts & tools** shows which pages it read, what it viewed, the regular expression it searched with, such as `扳手|wrench` for either word, and how many pages matched. Pages that only matched a search or where it only viewed an image are not in the line below the answer.

Formulas, tables and figures reach the model as images, because their extracted text is often garbled:

- **Display formulas and tables** go along with the text of their page, up to 50 images for one question, including the pages the model reads while answering. The model knows where the others are and can view them itself.
- **Figures**: normally only the caption is sent. The model views a figure when it needs it.
- **Paragraphs full of garbled inline formulas** are sent as text with a note that the formulas may be garbled. The model can view such a paragraph as an image.
- A page that cannot be recognized is sent as an image of the whole page. If no page with text can be recognized, the question is not sent.
- Preparing the images takes a moment. If you send before they are ready, the question waits for them.

To ask about one passage, select it in a PDF tab or in a PDF embedded in a note, and drag it onto the input or the waiting items above it. The PDF comes along if the conversation does not have it yet; for a long one, the page field starts empty.

- The selection shows its text and page number, the same number you would enter in the page field. A selection across two pages shows both, such as **pages 9–10**. Click it to open the first page, or Ctrl/Cmd-click to open it in a new tab.
- If the same words occur more than once on the page, the text around your selection goes along, so that the model knows which place you mean.
- Obsidian loads a PDF's text page by page. If the text of a selected page has not loaded yet, nothing is added and a notice says so. Drag the selection in smaller parts, a few pages at a time.
- A selection that touches a formula, table or figure, or its caption, brings an image of it. Selected text with inline formulas can bring an image of that passage, one for each column. The selection then shows **with image** beside its page number, also after sending. If the image cannot be made, the selection turns red and says why, and the question is not sent. Remove the selection. To try again, drag it in once more. If these images do not fit into one request, the question is not sent; select less.
- Removing a selection keeps the PDF. Removing a PDF you have not sent yet also removes its selections.

Details:

- Inline formulas are sent as LaTeX when a paper sets its formulas in LaTeX's default fonts, Computer Modern or Latin Modern, as most papers written in LaTeX do. Quick Ask typesets each formula again and compares it with the page; one that does not match is sent as the extracted text, as are inline formulas in other PDFs and in a dragged selection. That text can be garbled.
- Quick Ask can miss a display formula, cut off one that spans two columns or take one for a figure. The image of a figure or a paragraph can show only part of it. Check important formulas and figures against the PDF.
- Pages with little or no text, such as scans and handwriting, are sent as images. Images of whole pages have a ruler along the top and left edges, so that the model can ask for one part of the page. The model needs **Supports images** turned on. Otherwise it only gets a note that the page image is not included, and the page is not in the line below the answer. Formulas and tables are then sent as extracted text. For a short PDF, hover over its row to see which pages these are. After you switch to a model that supports images, such pages are not sent again by themselves: remove the row and add the PDF again, pick the pages again for a long one, or ask the model to read them.
- If an image cannot be made while the model reads pages by itself, the model is told which page failed and can continue from the next one.
- A question is still required: a PDF cannot be sent on its own.
- Each request has a [limit on images](#images). When earlier images from a PDF leave the context to stay within it, a line below that answer says how many.
- Later changes to the file are not tracked. Remove the row and add the file again to send the new version. PDF annotations are not read, and there is no OCR.

#### Roles

In **System roles**, choose, create, rename or edit a role. Literature Reading and Study Quiz come built in with English prompts; Study Quiz starts with three questions. Click the role name beside the session selector to give the current conversation another saved role.

Details:

- A custom prompt replaces the built-in reading role. The fixed tool, read-only and formula/diagram formatting rules still apply.
- Editing a role does not update conversations that already saved it. New conversations take the current conversation's role and the global default model.
- An unedited Study Quiz preset from an older version upgrades to the current English text; edited prompts and existing conversations keep their text.

#### Models and reasoning effort

Click the reasoning-effort label at the lower right of the input to list the saved models of all your connections and the **Off / Low / Medium / High / XHigh / Max** effort levels. A reasoning-effort command does the same. Duplicate model names show as `connection name · model`.

- In **Model connections**, open **Available reasoning levels** and check the levels to show in the menu; changes save to the current connection immediately. If the current level is hidden, the next question uses **High** when visible, otherwise the first visible level. Which levels work depends on the provider. On the official Anthropic address, levels a model does not support are not listed. Some Claude models cannot turn reasoning off.
- When the provider returns readable reasoning, an ordered list of thoughts and tool calls appears above the answer. It opens while the answer generates, with each entry collapsed. Click a thought to read or copy it in full; tool details keep their parameters, paths and result summaries. The list folds once the answer completes.
- The time at the right end of the row below an answer is when it finished, in your device's time zone. Hover over it to see how long the answer took.

#### Commands and compaction

Type `/` in the input to see commands such as `/compact` and `/web_search`. Choosing one completes the text; with only the command in the input, press Enter or click Send to run it.

Automatic or manual **compaction** shortens the context sent to the model without deleting local history. Tracked files stay available to the full-file tool.

Details: search and effort choices you have not sent yet stay in memory and do not survive a plugin restart.

#### Withdraw and edit

Send `/undo` or `/rewind` to withdraw the last turn. Its question, answer, thoughts and tool records leave the conversation history, and the original question, selections, images, PDFs and picked pages return to the input for you to edit and send again. Clear the restored draft to withdraw the turn before it.

Details:

- Failed or stopped turns can be withdrawn too.
- Withdrawing is unavailable while generating or compacting, while the input holds a new draft or pending attachments, and for older turns without the original-draft record.
- Withdrawing keeps the current role, model and total usage. Manual retries use the role and model currently selected.

#### Switching models and protocols

Whenever a conversation is idle, you can switch it to any model in the model menu, including one that uses another request protocol, and switch back later. Quick Ask never changes the protocol by itself. A divider marks the change once you send a question with the new model. When only the protocol differs, hover over the divider to see it.

- The new model receives your earlier questions and answers, images, tool calls and their results, and readable summaries.
- It does not receive earlier reasoning or provider search records from another connection. You can still read the reasoning in the sidebar. When you switch back, the original model gets its own records again.
- A compaction that only the previous connection can use is replaced by the full history, so the next question may compact again.
- The context estimate starts afresh, and total token usage keeps adding up. Your search and effort choices stay, as far as the new model supports them.
- If an earlier question cannot be carried over, for example because a tool call recorded with it is damaged, the switch does not happen. A notice names the question, and nothing changes.
- While the conversation contains images, including those from a PDF, it cannot switch to a model without **Supports images**. The notice names the first question with an image. Withdraw back past it, compact the conversation to move earlier images out, start a new conversation, or turn the switch on if the model can view images.

#### Images

Add **PNG/JPEG/WebP** images with `[[`, by dragging from the Vault or elsewhere, or by pasting. You can send an image without a question.

- Attach up to **20 images** per question, each up to **20 MiB**. Quick Ask resizes only images over 3000 pixels on either side or 7 MB.
- The model needs **Supports images** turned on in **Model connections**. Without it, an image you drop, paste or pick is refused with a notice, and the model cannot read images from your notes. An image link in pasted text stays, marked red. Images already in the draft stay too. Remove them, switch models or turn the switch on before sending. Turning it off for a model in use keeps sending the images already in the conversation.
- The model sees the Vault path of each image you attach, so you can refer to it by name, such as `b.png`. Pasted images have no name.
- New attachments and images read with `get-image` stay in the conversation. Quick Ask resends them on follow-ups and tool calls until compaction removes them. It replaces changed or missing images with a permanent note. Send the image again to show a new or restored version. Thumbnails in the conversation mark such images. A file changed or deleted while Obsidian is open is marked at once, before your next question.
- Each request can include **100 images** and **45 MB after base64 encoding**. Quick Ask replaces the oldest images first. If this question alone exceeds the limit, remove some attachments.
- Quick Ask reuses matching Vault files and caches other pasted or external images. **Keep cached images** has been removed. Even if you turned it off, restarting Obsidian now keeps images. Deleting a conversation or clearing conversations removes unused cached images and keeps draft images.
- Exports omit image files. **1.2.0-beta.1** opens conversations with retained images read-only.
- Context occupancy uses the provider's input count when available, including images, then estimates later changes; image tokens are not shown separately. Unsent drafts are not counted in the displayed occupancy and are checked separately before sending. The provider's reported usage is what you are billed for.

#### Web search

Search is **off by default**, and the default service is **DuckDuckGo**. Click the globe button or send `/web_search` to search for the next question. In **Web search** settings you can change the default and choose **Firecrawl**, **Exa**, **Parallel**, **Perplexity Search** or **Model provider's web search**; independent search services need their own credentials.

Details:

- Provider search supports the Responses/Chat Completions route where available, DeepSeek's independent Search API, native Gemini API-key search, and supported relays such as CPA/Antigravity. See [provider search setup](native-search.md) for endpoints and credentials.
- Each connection offers **Mixed call** (default) or **Independent search**, from the next question on. Independent search sends a separate request, adding requests and usage.
- You choose the search method: a failure never switches services, and there is no automatic probe or fallback. Availability, streaming and structured sources depend on the service.
- Claude models on Anthropic Messages always use **Independent search**, whichever mode the connection has.
- With **Mixed call**, the model can search and read your files in the same answer. **Independent search** sends only the search query, without your conversation or files.

#### Appearance

In **Conversation appearance**, adjust user/assistant bubble colors, text size, paragraph spacing and the space around formula blocks. Selection explorations follow the sidebar's text size and spacing. To give them their own values, turn on **Adjust separately** under **Selection explorations**. Drag the top edge of the input to resize it. Quick Ask leaves room at the bottom when a status bar overlaps its pane, unless the theme already does.

#### Return to the latest message

When you scroll up in a sidebar conversation, a round arrow button appears above the input. Click it to return to the latest message and follow new content again. A small dot on the button means an answer is still arriving below.

#### Searching a conversation

Press Ctrl+F (Cmd+F on macOS) in the sidebar to search the questions and answers of the current conversation, including older messages that are not loaded yet.

- Each result shows the question you asked and the text around the match. Click one, or pick it with the arrow keys and press Enter, and the conversation goes there and highlights it.
- From there, Enter and Shift+Enter (or F3 and Shift+F3) go to the next and previous result. Click the search box to show the results again.
- Esc folds the results, and a second Esc closes the search. The conversation stays where it is.
- Several words separated by spaces find the messages that hold all of them, in any order. Formulas are searched by their LaTeX source. Reasoning, tool records, quoted selections, moved explorations and an answer still being generated are not searched.

#### Links to notes

When an answer mentions a note or heading from your context, Quick Ask prompts the model to use a wikilink with the full path from the Vault root.

Links to notes in answers, explorations and moved exploration cards work like links in Obsidian's reading view. Click to open the note; Ctrl/Cmd-click or middle-click opens it in a new tab. Hover for a page preview (by default with Ctrl/Cmd held; change this under **Page preview** for Quick Ask). Right-click for the link menu, or drag the link into a note to insert it. A link to a note that does not exist looks as it does in reading view; clicking it shows a notice instead of creating the note.

#### Formulas, diagrams and code

Once an answer finishes, formulas and Mermaid code blocks use Obsidian's renderer.

- **Formulas** keep their text size. A thin horizontal scrollbar appears under a formula only when it is wider than the pane. Hover or focus a display formula and click **View source** (`</>`) at its upper right to select and copy the LaTeX; click again to restore it. Inline formulas have no toolbar.
- **Mermaid diagrams** have **Preview image**, **View source** and copy-source buttons at the upper right. Press Esc to close the preview. Rendering depends on your Obsidian version; a diagram that cannot render shows its source and a message.
- **Copy buttons** appear at the upper right of code blocks, Mermaid diagrams and Markdown tables on hover or keyboard focus. Tables copy their original Markdown; code blocks copy their contents without the fences.

### Selection exploration

Selection exploration explains a passage in a popup beside your note. You keep your place in the note, and the exploration does not create a sidebar conversation.

To show a button next to selections as well, turn on **Show Quick Ask button next to selections** in **Settings → Quick Ask → Selection exploration**.

#### Follow-ups and models

- Select a phrase in the answer and choose **Explain this passage**. Choose **Quote in follow-up** to ask your own question about it, or ask about the whole answer in the follow-up box. Press Enter to send and Shift+Enter for a new line.
- The first answer uses your default model connection and leaves the effort to the provider. Use **Choose model and reasoning effort** beside the follow-up box, or beside **Retry** when an answer failed, to pick another saved model with the same protocol or change the effort for this exploration, from the next question or manual retry on.

Details:

- Every request sends the selected text and the full note. A follow-up also sends the whole branch, from the first question to the answer it continues.
- Quick Ask reads the note once, when the exploration starts; later edits do not reach it.
- Reasoning returned by the provider appears in the same process list as in the sidebar. You can't select it, and it is never sent with follow-ups.
- Each answer shows its token usage next to its copy button, as in the sidebar; click it for details and the exploration's total. The figure includes earlier attempts before a retry and the occasional extra request for suggested questions. It follows **Show turn usage**, is kept only while the exploration is open, and does not count toward the sidebar conversation's total.

#### Explore a sidebar message

Select text in a finished question or answer in a sidebar conversation and use the same right-click entry or button. Nothing is added to the conversation unless you [drag the exploration into it](#export-and-move-into-a-conversation). Reasoning, tool steps and answers still generating can't be explored.

- The popup opens beside the sidebar, facing your notes, and you can drag it anywhere in the window.
- The exploration uses the conversation's current model and reasoning effort, explains the passage on its own terms, and may point out mistakes in the original answer.
- Switching to another conversation hides its explorations while their answers continue; they return when you come back. **Pin** keeps one on screen in other conversations.
- Minimized sidebar explorations go into the [drawer](#the-drawer-conversations-and-all-explorations), never into a note's tray. Deleting a conversation also deletes its explorations.

Details: the exploration sends the conversation's questions, the passages attached to them and the final answers, arranged as one note, never its files, images, tool results or reasoning. In a long conversation, the selected question and answer are always included, then the nearest earlier and later turns until a size limit. Quick Ask reads the conversation once, when the exploration starts.

#### Follow the branches

- The popup shows one answer at a time. Use the path at the top to return to any earlier answer; the source bar above a follow-up jumps to the quoted sentence in its parent answer.
- Under each answer, **Follow-ups** groups the questions started there by the sentence they quote. Questions about the whole answer form their own group. Sentences that already have follow-ups are marked in the answer.
- When one sentence has several follow-ups, the **‹ 1 / 3 ›** switcher next to the title moves between them.
- The **Source** line above the first answer goes back to the note or conversation as it was read when you asked, in the same popup, and marks your passage where it can. Use the path or press Esc to return. A formula is not marked, nor is a passage that occurs several times when Quick Ask cannot tell which one you chose.
- Click the tree icon at the left of the path to see the whole exploration as a tree. Click a node to open its answer; drag with the right mouse button to pan. Press Esc or click the icon again to return.
- A suggested question you already asked shows a check mark. Clicking it opens the existing answer instead of asking again.

#### Export and move into a conversation

**Export to note**, at the end of the path row, turns the exploration into Markdown:

- **Drag it into a note or the sidebar's input** to insert it where you drop it; Ctrl+Z undoes the insert.
- **Click it** to copy the Markdown, for example in Reading view, which does not accept drops.
- **Drag it onto the sidebar conversation** to add the same questions and answers to the open conversation. The exploration stays open, so you can continue it. A conversation with no questions yet also takes the exploration's model and reasoning effort, as a new one would. If the two use different protocols, that conversation stays as it is and Quick Ask creates a new one for the exploration. An exploration started from the sidebar can go into any conversation, not only its own. It brings the selected passage and a little of the text around it, not the rest of the original conversation.

Quick Ask never writes the file itself. To export into another note, **Pin** the popup before switching, or open both notes side by side.

The same scope applies to Markdown and sidebar transfers. Dragging fixes the scope when you pick up the icon.

- In the answer view, the current branch, from the first question to the answer you are viewing.
- In the tree view, the nodes you selected, or the whole tree when nothing is selected. Drag on empty space to select the nodes the box touches; Ctrl-click (Cmd-click on macOS) adds or removes one node; Shift-click selects every node between it and the last one you picked; Space selects the focused node and Esc clears the selection.
- Unselected ancestors appear lighter in the tree. They contribute only their question and any passage it quotes. Click a lighter node to include its answer too.
- Only finished answers count in the drag preview and sidebar card. Pending, running, stopped and failed answers are skipped, even if some text has arrived. You can still move other finished answers. If none have finished in this scope, Quick Ask cancels the drag.
- Expand a saved card to read the questions and answers. When you move several branches or skip an ancestor, the card numbers the turns in the order you asked them. When a turn does not follow the one above it, **↳** and a number point to its parent; click to jump there. Turns moved without their answer appear faded.

Details:

- Each answer becomes a `[!question]` callout with the question as its title, the answer unchanged and a link to the callout it continues. The export opens with the passage you started from and, for a note exploration, a link back to its heading. Reasoning, suggested questions you did not ask and unfinished answers are left out.
- **Export order** in **Selection exploration** settings chooses **Chronological** (the order you asked in) or **Depth-first** (one branch to its end before the next).

#### Minimize, stop and close

- **Copy answer** copies the answer you are viewing.
- **Stop** in the title bar stops only the answer you are viewing. Text received so far stays, and you can retry.
- **−** minimizes the popup to a tray in the note's lower-right corner while answers keep generating. Esc does the same when focus is in the popup or outside an editor, so editor shortcuts such as Vim keys still work. A tray card shows a spinner while generating and a marker when an answer finished while hidden. Click the card to restore the popup.
- **×** closes the exploration and deletes it, also from disk, at once and without confirmation. Turn on **Return to the original passage when closing an exploration** in **Selection exploration** settings to scroll the note back to where the exploration started. Minimizing never moves the note.
- You can keep several explorations, including several per note. Switching notes hides a note's popups while answers continue, and they reappear when you return. **Pin** in the title bar keeps a popup on screen in other notes and shows which note it came from; once minimized, a pinned exploration appears in every note's tray. Unpinning it in another note minimizes it to the tray of its own note.

#### The drawer: conversations and all explorations

The top of the sidebar has a drawer with two compartments. Click the conversation title for **Sessions**, or the round handle to the left of the role name for **Selection explorations**. While the drawer is open, clicking the other one slides it across.

- **Sessions**: click one to switch to it. **…** on the right renames or deletes it.
- **Selection explorations**: those of the current conversation come first, then all others, most recently used first. Click one to open it over whatever you are viewing and keep asking. When its note or conversation is not on screen, it is pinned for you and goes back into the drawer when minimized. **Delete exploration** under **…** deletes at once, without confirmation.
- When a note was deleted, or renamed or moved outside Obsidian, its explorations are still here, marked “Note not found”. You can open them and ask follow-ups as usual.
- A search box appears once either compartment holds more than 10 items. The arrow keys move through the list and between the compartments, and Esc closes the drawer; with text in the search box, the first Esc clears it.
- An exploration opened in a secondary Obsidian window belongs to that window. It appears in the main window's drawer once that window is closed.
- A filled handle means that there are saved explorations. It takes the accent color when an exploration of the current conversation has a new answer, and an arc turns around it while one is generating.

#### Data and limits

Explorations are saved automatically. After you restart Obsidian, open the note and its explorations are back as cards. All explorations can be opened from the [drawer](#the-drawer-conversations-and-all-explorations). Click a card to continue where you left off, with the same branch, position, drafts and popup place. Nothing is sent until you ask. An answer that was still generating shows as stopped, and you can retry it. Pins do not survive a restart.

- Each exploration keeps one copy of the whole note as the model first read it, or the conversation it started from. Follow-ups use that copy even after you change the note.
- When you rename or move a note in Obsidian, its explorations follow. When you delete a note, or rename or move it outside Obsidian, they stay saved but no longer appear beside a note; open them from the drawer. They return to a note once one exists at the same path again.
- **×**, **Delete exploration** in the drawer, deleting the conversation an exploration started from, and **Clear all Quick Ask data** also delete the saved files. Disabling Quick Ask keeps them.
- Data exports and preserved copies do not include explorations. To keep an answer outside Quick Ask, export it or copy it into a note.
- Closing a secondary Obsidian window stops the answers still generating there and moves its explorations to the tray, where you can restore them in another window.
- If an exploration cannot be saved, Quick Ask tells you and keeps it in memory. The next change tries again.

A transfer waits above the sidebar input until you send a question. You can remove it there. If it exceeds the conversation’s context window, the full card stays pending. Once the request is accepted and saved, the transfer becomes part of local conversation history. For a note exploration, the model can then also read the original note on demand. Withdrawing that question restores the pending card and removes any access granted by that transfer. A card from a sidebar exploration shows the title its conversation had when you dragged it, and grants no access to files or to that conversation.

There is no limit on the number or size of explorations. Quick Ask keeps the ones you used last in memory and reads the others from disk when you need them.

### Updates and compatibility

#### Read the changelog

Run **View release notes**, or click **View** next to **Changelog** at the bottom of Quick Ask settings, to read the full changelog offline. The window also links to GitHub Releases.

When you upgrade to a new minor version (for example 1.1 → 1.2) or major version, Quick Ask opens this window once with important notices and every change since the version this device last used. Patch upgrades (for example 1.1.0 → 1.1.1) do not open it.

#### Going back to an older version

Quick Ask 1.2 uses a new format for new conversations. Opening an older conversation leaves its format unchanged. It upgrades when the first new question passes the initial checks and is recorded, even if the provider later rejects it. Renaming, changing the role or choosing a model of the same protocol, withdrawing a question and manual compaction alone do not trigger this upgrade. Switching to another protocol does.

Quick Ask 1.1.1 to 1.1.3 open upgraded conversations read-only and may show answers without their questions. Use 1.2 or later to continue. Do not use 1.1.0 with these conversations. It cannot enforce read-only mode and may write incompatible history.

Once a conversation has switched protocols, Quick Ask 1.1.1 to 1.1.3 and 1.2.0-beta.1 open it read-only, even after you switch back. A conversation that started on Anthropic Messages cannot be opened by those versions at all.

Exports use the new format without changing your local conversations. You can import older, newer 1.2 and mixed-format logs. A preserved copy follows the format of the saved conversation, including any earlier entries in the old format.

Patch versions, which change only the last number, can replace each other at any time, and your conversations keep working. There is one exception: 1.1.2 and earlier may be unable to open a conversation in which you switched models and then continued in 1.1.3, if the provider reused a tool call ID, wrote text after a tool call, or an earlier tool call had no result. Nothing is lost; install 1.1.3 again to open it.

Going back to 1.1.0, which predates these rules, has a few more limits:

- Web search status notes and exploration branches moved into a conversation appear as ordinary questions in 1.1.0.
- Retrying a failed or stopped 1.1.1 question is refused; send the question again instead.
- 1.1.0 forgets settings it does not know, such as the export order, when it saves settings.
- If you turned on **Keep the cache when changing GPT-6 effort** in 1.1.1 to 1.1.3, a conversation where you changed the effort there cannot switch models in 1.1.0; if you also switched models in it, 1.1.0 cannot open it. Installing 1.1.1 again opens it.

Minor and major upgrades can change the conversation format. For example, the first withdrawal or role/model switch in 1.1 upgrades that conversation, and 1.0.x can no longer open it.

#### Conversations from a newer version

A conversation created with a newer Quick Ask that uses its new features can only be viewed in an older version. Its history may be incomplete. A note above the input names the version to update to, and sending, withdrawing, compaction and similar actions are unavailable; deleting and exporting still work. If a conversation's format itself is newer than your version can read, Quick Ask asks you to update before opening it.

From 1.1.1 on, an older version keeps settings that only a newer version knows when it saves your settings, instead of erasing them.

If you sync one Vault across several computers, using the same Quick Ask version on each avoids these situations.

### Network, costs and privacy

#### Accounts and costs

Quick Ask is free and requires no Quick Ask account. Model and search providers may require an account, API key or paid credits, billed separately; an AI chat subscription does not necessarily include API access.

#### What is sent

- Submitting a question sends the prompt, selected passages, referenced file content and effective conversation context to your configured service. Later model and tool calls may send newer or complete versions of files already added; counting or compacting context may also contact that service.
- Only generation requests to the official OpenAI API include the connection profile ID, when available, for prompt cache routing.
- With search on, requests can also reach the selected search service.
- Each selection-exploration request sends the selected text and the full note it came from; from a sidebar message, it sends the selected text and the conversation's questions, the passages attached to them and the answers instead.
- Model lists are requested with your credentials and contain no note content. Recovering or deleting older responses stored by a provider may also contact its endpoint.

Opening or enabling the sidebar alone does not submit note content. The plugin has no telemetry, analytics, ads or developer-operated backend, and does not install updates or download executable components at runtime. Provider retention and privacy policies apply to the data you send.

[Context and cache](context-and-cache.md) explains what each request contains and how usage and cached input are counted.

#### Local data

- `data.json` stores preferences and **references to named secrets**, not the API keys themselves; keys come from Obsidian's secret storage.
- Conversations, selection explorations and added text context are readable, append-only JSONL files in the plugin directory's `quick-ask/` subfolder. This plugin does not encrypt local history.
- **Data and backups** offers conversation export/import, data removal and optional plaintext preserved copies in a Vault folder you choose. Exports omit secrets and image files.
- The file picker lists Vault paths outside the configuration directory. Quick Ask may read same-size image files locally to find a moved or duplicate image.
- Clipboard access happens only when you act: pasting images reads the paste, importing reads clipboard text, and copy/export writes what you chose. Quick Ask never watches the clipboard in the background, and imported conversations are not sent to a provider on their own.
- Dragging in an external image checks for matching files in the Vault. Quick Ask never scans external folders.
- Vault sync and backup tools may copy plugin data according to their own settings.

### Development and license

This repository is the standalone distribution generated from Scholar Workbench. Features and documentation are maintained in that upstream source project and synchronized here. Contributions are welcome; see the [contributing guide](../CONTRIBUTING.md) and the [maintainer workflow](maintaining.md).

For how the code is organized, see the [architecture overview](architecture.md) and the [session format](session-format.md). For the design behind local history, model switching and search permissions, see the [architecture decision records](https://github.com/JM-FRANK/obsidian-quick-ask/tree/main/docs/adr).

To build and check a local copy, use **Node.js 22.12+**:

```sh
npm ci
npm run build
npm test
npm run check
```

When switching from the Quick Ask built into Scholar Workbench, export and import your conversations, set up your model connection and secrets, and disable the built-in Quick Ask. The two plugins keep separate conversations.

Copyright 2026 **FRANK-SMITH**. Quick Ask is licensed under [Apache License 2.0](../LICENSE); see [NOTICE](../NOTICE). Bundled dependencies retain their original MIT/BSD licenses, reproduced in `main.js` and [THIRD_PARTY_NOTICES.md](../THIRD_PARTY_NOTICES.md).
