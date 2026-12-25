# Quick Ask

**English** · [简体中文](README_zh.md)

### Ask about the passage, right where you read it.

A focused AI companion for Obsidian. Select a sentence and get an explanation beside your note, or drag papers, notes and images into the sidebar. You decide exactly what the model sees.

[▶ Watch the video](https://youtu.be/TnbsEHwKNUg) · [Get started](#get-started) · [User guide](docs/user-guide.md) · [Releases](https://github.com/JM-FRANK/obsidian-quick-ask/releases) · [Help & feedback](https://github.com/JM-FRANK/obsidian-quick-ask/issues)

<p align="center">
  <a href="https://youtu.be/TnbsEHwKNUg"><img src="assets/video-cover.jpg" width="720" alt="Watch the Quick Ask 1.1 introduction on YouTube" /></a>
  <br />
  <sub>▶ Watch the 80-second tour on YouTube</sub>
</p>

> **New in 1.1:** explore a selection in a popup and branch your follow-ups, withdraw a turn with `/undo`, and switch the role or model within a conversation. [See the changelog →](CHANGELOG.md)

## Why Quick Ask?

### Explore a selection in place

Select a passage and choose **Quick Ask: Explain selection** from the right-click menu. The answer opens in a popup beside your note, with the whole note as context, so you keep reading where you are. Highlight a phrase in the answer to dig deeper, try a suggested follow-up, and use the exploration tree to jump back to any branch. [How selection exploration works →](docs/user-guide.md#selection-exploration)

<p align="center">
  <img src="assets/selection-exploration.gif" width="720" alt="Selecting a sentence in a paper, opening an explanation popup, then following up on a phrase from the answer and viewing the exploration tree." />
</p>

### You decide the context

Drag a passage or a file into the sidebar, or type `[[` to pick a note. The sidebar sends only what you add; Quick Ask never indexes your whole Vault. Added files are tracked, so later questions see your latest edits.

<p align="center">
  <img src="assets/context-control.gif" width="720" alt="Dragging a paragraph and a note into the sidebar, then asking a question about both." />
</p>

### Every answer keeps its quote

Conversations are saved locally. The passage you asked about stays above your question, with the full quote on hover, so returning to a conversation days later still makes sense.

<p align="center">
  <a href="ui-showcase.png"><img src="ui-showcase.png" width="480" alt="Quick Ask explains a selected term in context, with the original quote above the question." /></a>
</p>

### Your models, your way of asking

Save several connections, using the Responses, Chat Completions or Anthropic Messages protocol. Pick a role, such as **Literature Reading**, **Study Quiz** or your own prompt. You can then switch role, model and reasoning effort from the conversation header.

<p align="center">
  <img src="assets/model-and-role.png" width="720" alt="The conversation header menus for choosing a saved role, a model and a reasoning effort." />
</p>

### Change your mind, not your notes

Send `/undo` to withdraw the last turn. Your original question, selections and images come back to the input, ready to edit and resend.

### More than plain text

- **Images:** drop in a figure or paste a screenshot.
- **Web search:** turn it on when you need online sources.
- **Formulas, Mermaid and tables:** answers render them with Obsidian's own renderer and include copy buttons.
- **Long sessions:** compaction shrinks the model context and keeps your full local history.
- **At home in Obsidian:** theme-aware bubbles, readable reasoning and adjustable text size.

<p align="center">
  <img src="assets/rich-answers.png" width="720" alt="An answer with a rendered formula and a Mermaid diagram, next to a question that includes an image." />
</p>

**Lightweight and private:** under 500 KiB gzipped. No telemetry and no developer-operated backend. Your questions go only to the services you configure.

## Get started

Requires **Obsidian 1.13.7+ on desktop**.

1. In **Settings → Community plugins → Browse**, search for **Quick Ask**, install and enable it.
2. Open **Quick Ask → Model connections**. Add your Base URL and named API secret, then choose a model and its protocol.
3. Select some text and choose **Quick Ask: Explain selection**, or open the sidebar and drag in a passage.

Bring your own provider API access. Model and search fees are separate from this free plugin. Mobile and PDF input are not supported.

[Manual installation and full setup →](docs/user-guide.md#manual-installation)

## Learn more

- [User guide](docs/user-guide.md) — selection exploration, model connections, roles, reasoning, images, search, compaction and backups.
- [Provider search setup](docs/native-search.md) — supported endpoints and credentials.
- [Context and cache](docs/context-and-cache.md) — what each request sends, and what affects usage and cached input.
- [Architecture overview](docs/architecture.md) — how a question becomes a request, and where to start when changing the code.
- [Architecture decisions](https://github.com/JM-FRANK/obsidian-quick-ask/tree/main/docs/adr) — why Quick Ask stores conversations locally, how it switches models and how tools access files.
- [Changelog](CHANGELOG.md) — changes included in each version.

## Your data

History is stored locally. Submitting a question sends its selected context to your configured provider; model discovery and enabled search also make network requests. There is no background polling, and the plugin cannot edit notes or search arbitrary Vault files.

Read the [network, costs and privacy details](docs/user-guide.md#network-costs-and-privacy), including what image exports contain and how cached files are retained.

## Help & contribute

Questions, bugs or ideas? [Open an issue](https://github.com/JM-FRANK/obsidian-quick-ask/issues). Include versions and reproduction steps; for layout issues, add your theme and a screenshot. Keep API keys and private notes out of reports.

Pull requests are welcome; read the [contributing guide](CONTRIBUTING.md) first. For local builds, see the [development guide](docs/user-guide.md#development-and-license).

If Quick Ask helps your reading, you can support its development on [Ko-fi](https://ko-fi.com/smithfrank) or [爱发电](https://ifdian.net/a/jmfrank).

## Acknowledgments

Thanks to MoonL ([@Vuiora](https://github.com/Vuiora)) for the interaction design that inspired Selection Exploration.

## License

Copyright 2026 **FRANK-SMITH** · [Apache License 2.0](LICENSE) · [NOTICE](NOTICE). Dependency licenses are included in `main.js` and [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
