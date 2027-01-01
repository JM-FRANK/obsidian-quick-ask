const { updateStreamText } = require("./stream-presentation");
const { renderImages } = require("./image-ui");
const { createProcessView } = require("./process-view");
const { createReasoningView } = require("./reasoning-view");
const { formatTokens } = require("./tokens");
const { createUsagePill, buildUsageDetail } = require("./usage-pill");
const { createAnswerTimes } = require("./answer-time");
const { createToolHistoryView } = require("./tool-history-view");
const { processParts } = require("./turn-process");
const { withRefusalExplanation, needsIncompleteNotice } = require("./conversation-messages");
const { safeSourceUrl } = require("./web-search");
const { explorationTitle, explorationTurnCount, hasExplorationBranches } = require("./selection-transfer");
const { REASONING_LEVELS } = require("./reasoning");
const { STUDY_PROFILE_ID } = require("./profiles");
const { PROTOCOL_NAMES } = require("./provider-profiles");
const { renderPdfNotes, renderRemovedPages } = require("./pdf-sources");
const { selectionPages } = require("./pdf-pages");
const { selectionNote } = require("./history-selections");

let messageLabelId = 0;

// Lucide's chevrons-right-left-offset (ISC; see release/quick-ask/notices),
// which Obsidian does not bundle yet. Drawn with setIcon's own attributes so
// the theme sizes and strokes it like the built-in icons.
const MODEL_SWITCH_ICON = Object.freeze(["m17 13-5-5 5-5", "m7 21 5-5-5-5"]);
function appendLucideIcon(parent, name, paths) {
  const NS = "http://www.w3.org/2000/svg";
  const svg = parent.ownerDocument.createElementNS(NS, "svg");
  for (const [key, value] of Object.entries({ width: "24", height: "24", viewBox: "0 0 24 24", fill: "none", stroke: "currentColor",
    "stroke-width": "2", "stroke-linecap": "round", "stroke-linejoin": "round", class: `svg-icon lucide-${name}` })) svg.setAttribute(key, value);
  for (const d of paths) {
    const path = parent.ownerDocument.createElementNS(NS, "path");
    path.setAttribute("d", d);
    svg.appendChild(path);
  }
  parent.appendChild(svg);
}

function createConversationRenderer({
  environment, translate, language, onLayout, onToggle, onRetry, onRetryFailed,
}) {
  const ui = environment.ui;
  const toolHistoryViews = new Map();
  const processViews = new Map();
  // Rendered bubbles by entry, so a message that learns its turn after it was
  // painted (a just-sent question) becomes explorable without a repaint.
  const bubbles = new WeakMap();
  // Each message's body and the end of its painting, for the session search.
  const bodies = new WeakMap();
  const reasoningViews = new Set();
  let historyGeneration = 0;
  // Answers' usage panels, forgotten when history resets so discarded bubbles
  // are not kept alive.
  const usagePanels = new Set();
  const imageCards = new Set();
  const answerTimes = createAnswerTimes({ ui, scheduler: environment.scheduler, translate, language });
  let liveParts = null;
  let settlingReasoning = null;

  function renderHistoryEntries(area, entries) {
    const generation = historyGeneration;
    const paints = [];
    // A transfer is context for the question that carried it, so its card
    // joins that question's user turn, above any quoted selections.
    let transfers = [];
    const flushTransfers = () => {
      if (!transfers.length) return;
      renderTransferCards(ui.createEl(area, "div", { cls: "scholar-quick-ask-user-turn" }), transfers, generation);
      transfers = [];
    };
    for (const entry of entries) {
      if (entry.kind === "exploration") { transfers.push(entry); continue; }
      if (entry.role !== "user") flushTransfers();
      if (entry.kind === "process") {
        const view = createProcessView(area, { ui, translate, onLayout, onToggle });
        processViews.set(entry.id, view);
        view.update(entry);
        continue;
      }
      if (entry.kind === "pdf-removed") { renderRemovedPages(area, entry.count, { ui, translate }); continue; }
      if (entry.kind === "compaction") { renderCompactionDivider(area, entry); continue; }
      if (entry.kind === "switch") { renderSwitchDivider(area, entry); continue; }
      if (entry.kind === "tools") {
        const view = createToolHistoryView(area, { ui, translate, onLayout, onToggle });
        toolHistoryViews.set(entry.id, view);
        view.update(entry);
        continue;
      }
      let parent = area;
      if (entry.role === "user" && (entry.selections?.length || transfers.length)) {
        parent = ui.createEl(area, "div", { cls: "scholar-quick-ask-user-turn" });
        renderTransferCards(parent, transfers, generation);
        transfers = [];
        if (entry.selections?.length) renderHistorySelections(area, parent, entry.selections);
      }
      // A settled message names its turn so a selection in its body can be
      // explored against the session log.
      const explorable = entry.messageKey && entry.settled !== false;
      const bubble = ui.createEl(parent, "div", { cls: `scholar-quick-ask-message scholar-quick-ask-message-${entry.label ? "notice" : entry.role}`,
        ...(explorable ? { attributes: { "data-quick-ask-message-key": entry.messageKey } } : {}) });
      bubbles.set(entry, bubble);
      labelMessageRole(bubble, entry.role);
      if (entry.role === "assistant" && entry.reasoning) {
        const reasoning = settlingReasoning ?? makeReasoning(bubble);
        settlingReasoning = null;
        bubble.appendChild(reasoning.element);
        reasoning.update(entry.reasoning, false);
      }
      const body = ui.createEl(bubble, "div", { cls: "scholar-quick-ask-message-body" });
      bodies.set(entry, { body, painted: null });
      let actions = null;
      if (entry.role === "assistant" && entry.settled !== false) {
        const text = withRefusalExplanation(entry.text, entry.refusalExplanation);
        // Selection exploration reads the text around a selection. Keep the
        // provider's explanation outside the selectable answer context.
        const answer = entry.refusalExplanation ? ui.createEl(body, "div", { cls: "scholar-quick-ask-answer-text" }) : body;
        if (entry.refusalExplanation) {
          if (entry.text) ui.createEl(body, "span", { text: "\n\n" });
          ui.createEl(body, "p", { cls: "scholar-quick-ask-stream-text", text: entry.refusalExplanation });
        }
        paints.push(ui.renderMarkdown(answer, entry.displayText ?? entry.text, entry.sourcePath ?? "", { previewImages: true }).catch(() => {
          if (generation !== historyGeneration) return;
          answer.style.whiteSpace = "pre-wrap"; ui.setText(answer, entry.text);
        }).then(() => {
          if (generation === historyGeneration) onLayout();
        }));
        bodies.get(entry).painted = paints.at(-1);
        renderPdfNotes(bubble, entry, { ui, translate, previewOwner: area });
        // Copy, the usage pill and the finish time share one quiet row.
        if (text || entry.usage?.total) actions = ui.createEl(bubble, "div", { cls: "scholar-quick-ask-message-actions" });
        if (text) renderCopyButton(actions, text);
        if (entry.usage?.total) renderUsagePill(bubble, actions, entry);
        if (actions && entry.finishedAt) answerTimes.render(actions, entry);
      } else ui.setText(body, entry.label ? translate(entry.label) : entry.text);
      if (entry.images?.length) for (const card of renderImages({ parent: body, paths: entry.images, environment, translate,
        slotAt: index => entry.imageSlots?.[index] })) imageCards.add(card);
      if (entry.retry) {
        const retry = ui.createEl(bubble, "button", { text: translate("submission.retry"), attributes: { type: "button" } });
        retry.addEventListener("click", () => { void onRetry(entry.retry); });
      }
      if (entry.role === "assistant") for (const html of entry.searchSuggestions ?? []) ui.renderSearchSuggestions?.(bubble, html);
      if (entry.role === "assistant" && entry.sources?.length) renderSearchSources(bubble, entry.sources);
      if (entry.role === "assistant" && entry.searchStatuses?.some(status => status.status === "failed"))
        ui.createEl(bubble, "small", { cls: "scholar-quick-ask-search-status", text: translate("search.failed") });
    }
    flushTransfers();
    return paints;
  }

  // Collapsed, a transfer reads like the quoted-selection chips beside it.
  // Render the stored turns in message order only on first open.
  function renderTransferCards(turn, entries, generation) {
    for (const entry of entries) {
      const card = ui.createEl(turn, "details", { cls: "scholar-quick-ask-transfer-card" });
      const summary = ui.createEl(card, "summary", { cls: "scholar-quick-ask-transfer-summary" });
      ui.setIcon(ui.createEl(summary, "span", { cls: "scholar-quick-ask-transfer-icon", attributes: { "aria-hidden": "true" } }), "corner-down-right");
      const title = ui.createEl(summary, "span", { cls: "scholar-quick-ask-transfer-title" });
      const name = explorationTitle(entry);
      ui.createEl(title, "span", { cls: "scholar-quick-ask-transfer-name", text: name });
      ui.createEl(title, "span", { cls: "scholar-quick-ask-transfer-meta",
        text: translate("explore.transfer.meta", { count: explorationTurnCount(entry.turns) }) });
      ui.setIcon(ui.createEl(summary, "span", { cls: "scholar-quick-ask-transfer-chevron", attributes: { "aria-hidden": "true" } }), "chevron-right");
      summary.setAttribute("aria-label", translate("explore.transfer.title", { name: entry.path ?? name }));
      ui.setTooltip?.(summary, entry.path ?? name);
      let painted = false;
      card.addEventListener("toggle", () => {
        // A toggle queued before history was replaced must not paint the discarded card.
        if (generation !== historyGeneration) return;
        // An open card needs the turn's full width; a closed one follows the question.
        turn.classList.toggle("has-open-transfer", Boolean(turn.querySelector(".scholar-quick-ask-transfer-card[open]")));
        if (card.open && !painted) {
          painted = true;
          paintTransferThread(card, entry, generation);
        }
        onLayout();
      });
    }
  }

  let locateTimer = null;
  let locatedStep = null;
  function locateTransferStep(item) {
    if (!item) return;
    const win = item.ownerDocument?.defaultView ?? globalThis;
    const reduced = win.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches;
    item.scrollIntoView?.({ block: "nearest", behavior: reduced ? "auto" : "smooth" });
    if (locateTimer !== null) win.clearTimeout(locateTimer);
    locatedStep?.classList.remove("is-located");
    locatedStep = item;
    item.classList.add("is-located");
    locateTimer = win.setTimeout(() => { item.classList.remove("is-located"); locateTimer = null; }, 1600);
  }

  function paintTransferThread(card, entry, generation) {
    const branched = hasExplorationBranches(entry.turns);
    const thread = ui.createEl(card, "ol", { cls: branched ? "scholar-quick-ask-transfer-thread is-branched" : "scholar-quick-ask-transfer-thread" });
    const items = [];
    for (const [index, step] of entry.turns.entries()) {
      const item = ui.createEl(thread, "li", { cls: "scholar-quick-ask-transfer-step" });
      items.push(item);
      const user = ui.createEl(item, "div", { cls: "scholar-quick-ask-transfer-user" });
      labelMessageRole(user, "user");
      if (branched) {
        ui.createEl(item, "span", { cls: "scholar-quick-ask-transfer-index", text: String(index + 1),
          attributes: { "aria-label": translate("explore.transfer.turn", { index: index + 1 }) } });
        // The rail already shows a parent directly above; only a jump needs a chip.
        if (step.parent != null && step.parent !== index) {
          const chip = ui.createEl(user, "button", { cls: "scholar-quick-ask-transfer-ref", text: `\u21b3 ${step.parent}`,
            attributes: { type: "button", "aria-label": translate("explore.transfer.goTo", { index: step.parent }) } });
          chip.addEventListener("click", () => locateTransferStep(items[step.parent - 1]));
        }
      }
      if (step.quote != null) {
        const quote = ui.createEl(user, "div", { cls: "scholar-quick-ask-transfer-quote" });
        ui.setIcon(ui.createEl(quote, "span", { cls: "scholar-quick-ask-history-selection-icon", attributes: { "aria-hidden": "true" } }), "quote");
        ui.createEl(quote, "span", { text: step.quote.replace(/\s+/g, " ").trim() });
      }
      if (step.question != null) ui.createEl(user, "div", { cls: "scholar-quick-ask-transfer-question", text: step.question });
      if (step.skeleton === true) {
        item.classList.add("is-skeleton");
        continue;
      }
      const answer = ui.createEl(item, "div", { cls: "scholar-quick-ask-transfer-answer" });
      labelMessageRole(answer, "assistant");
      const body = ui.createEl(answer, "div", { cls: "scholar-quick-ask-message-body" });
      void ui.renderMarkdown(body, step.answer, entry.path ?? "", { previewImages: true })
        .catch(() => { body.style.whiteSpace = "pre-wrap"; ui.setText(body, step.answer); })
        .then(() => { if (generation === historyGeneration) onLayout(); });
    }
  }

  function renderHistorySelections(area, parent, selections) {
    const group = ui.createEl(parent, "div", { cls: "scholar-quick-ask-history-selections" });
    for (const selection of selections) {
      const pages = selectionPages(selection, translate);
      const row = ui.createEl(group, "div", { cls: "scholar-quick-ask-history-selection", attributes: { tabindex: "0" } });
      const icon = ui.createEl(row, "span", { cls: "scholar-quick-ask-history-selection-icon", attributes: { "aria-hidden": "true" } });
      ui.setIcon(icon, "quote");
      ui.createEl(row, "span", { cls: "scholar-quick-ask-history-selection-preview", text: selection.text.replace(/\s+/g, " ").trim() });
      ui.selectionPreview(row, selection, area, pages);
      if (!pages) continue;
      ui.createEl(row, "span", { cls: "scholar-quick-ask-selection-pages", text: selectionNote(selection, translate) });
      group.classList.add("has-pages");
      row.classList.add("is-link");
      row.setAttribute("role", "button");
      const open = event => environment.pdfSelections.open(selection, event);
      row.addEventListener("click", open);
      row.addEventListener("keydown", event => {
        if (event.key === "Enter" || event.key === " ") { event.preventDefault(); open(event); }
      });
    }
  }

  function renderSearchSources(parent, sources) {
    const details = ui.createEl(parent, "details", { cls: "scholar-quick-ask-search-sources" });
    ui.createEl(details, "summary", { text: translate("search.sources") });
    for (const source of sources) {
      const url = safeSourceUrl(source.url);
      if (!url) continue;
      ui.createEl(details, "a", { text: source.title || url,
        attributes: { href: url, target: "_blank", rel: "noopener noreferrer", title: url } });
    }
  }

  function makeReasoning(parent) {
    const view = createReasoningView(parent, {
      ui, label: translate("composer.reasoning"), onLayout,
      labels: { copy: translate("reasoning.copy"), copyFailed: translate("composer.copyFailed") },
      onToggle,
    });
    reasoningViews.add(view);
    return view;
  }

  function labelMessageRole(parent, role) {
    if (role === "assistant" || role === "user") {
      const id = `scholar-quick-ask-role-${++messageLabelId}`;
      ui.createEl(parent, "span", {
        cls: "scholar-quick-ask-sr-only", text: translate(`message.${role}`),
        attributes: { id },
      });
      parent.setAttribute("role", "group");
      // Obsidian turns aria-label into a tooltip on pointerover. A group name
      // labels the whole message for assistive technology, not a hover target.
      parent.removeAttribute("aria-label");
      parent.setAttribute("aria-labelledby", id);
    }
  }

  function resetLive(live) {
    const reasoning = liveParts?.reasoning;
    if (reasoning && live.contains(reasoning.element)) {
      reasoning.destroy();
      reasoningViews.delete(reasoning);
    }
    ui.clear(live);
    liveParts = null;
  }

  function renderCompacting(live) {
    resetLive(live);
    live.hidden = false;
    ui.createEl(live, "div", { cls: "scholar-quick-ask-compaction-running", text: translate("compaction.running") });
  }

  function pdfFailure(error) {
    const reason = error.selection ? selectionNote(error.selection, translate)
      : error.invalid ? translate("pdf.invalidPages") : translate("pdf.error." + error.error, error);
    return error.path + " · " + reason;
  }

  function renderLive(live, { stream, compacting, showReasoning, hasRetry }) {
    if (compacting) {
      renderCompacting(live);
      return;
    }
    live.hidden = !stream;
    if (!stream) { resetLive(live); return; }
    if (!liveParts) {
      const bubble = ui.createEl(live, "div", { cls: "scholar-quick-ask-message scholar-quick-ask-message-assistant is-streaming" });
      labelMessageRole(bubble, "assistant");
      const reasoning = makeReasoning(bubble);
      const answer = ui.createEl(bubble, "div", { cls: "scholar-quick-ask-stream-text" });
      const textNode = answer.ownerDocument.createTextNode("");
      answer.appendChild(textNode);
      const thinking = ui.createEl(bubble, "div", { text: translate("composer.thinking") });
      const notice = ui.createEl(live, "div", { cls: "scholar-quick-ask-message scholar-quick-ask-message-notice" });
      ui.createEl(notice, "div", { cls: "scholar-quick-ask-message-body" });
      const error = ui.createEl(live, "div", { cls: "scholar-quick-ask-error" });
      const errorText = ui.createEl(error, "span");
      const retry = ui.createEl(error, "button", { text: translate("common.retry"), attributes: { type: "button" } });
      retry.addEventListener("click", () => { void onRetryFailed(); });
      liveParts = { bubble, reasoning, textNode, thinking, notice, error, errorText, retry, errorLabel: null };
    }
    const parts = liveParts;
    const ordered = stream.processVersion === 1;
    const visibleProcess = ordered && processParts(stream.process).steps.some(step => step.kind !== "reasoning" || showReasoning);
    parts.reasoning.update(ordered ? "" : stream.reasoning ?? "", stream.status === "running" && !stream.text);
    const text = withRefusalExplanation(stream.text ?? "", stream.refusalExplanation);
    const textId = ordered ? stream.process?.at(-1)?.id : null;
    updateStreamText(parts.textNode, text, parts.textId !== textId);
    parts.textId = textId;
    parts.thinking.hidden = Boolean(visibleProcess || text || (stream.reasoning && showReasoning) || stream.status !== "running");
    parts.bubble.classList.toggle("is-streaming", stream.status === "running");
    parts.bubble.hidden = !text && (ordered ? visibleProcess || stream.status !== "running" : stream.status !== "running" && !stream.reasoning);
    // A view opened during the turn never receives its result, only this state.
    parts.notice.hidden = !stream.notice || !needsIncompleteNotice(stream.notice, ordered ? processParts(stream.process).steps : []);
    if (!parts.notice.hidden) ui.setText(parts.notice.firstChild, translate(stream.notice.label));
    parts.retry.hidden = hasRetry;
    parts.error.hidden = !["failed", "interrupted"].includes(stream.status);
    if (!parts.error.hidden) {
      const message = stream.error?.code === "PDF_CAPACITY" ? translate("pdf.capacity")
        : stream.error?.code === "PDF_BLOCKED" ? pdfFailure(stream.error)
        : stream.error?.code === "CAPACITY" ? translate("composer.capacityFailed")
        : stream.error?.code === "COMPACTION" ? translate("compaction.failed")
          : stream.error?.message ?? translate("composer.failed");
      const display = stream.error?.hint === "search.switchIndependent" ? `${message} ${translate("search.switchIndependent")}` : message;
      if (parts.errorLabel !== display) {
        ui.setText(parts.errorText, display);
        parts.errorLabel = display;
      }
    }
  }

  function renderCopyButton(parent, text) {
    const button = ui.createEl(parent, "button", {
      cls: "scholar-quick-ask-copy", attributes: { type: "button", "aria-label": translate("composer.copySource") },
    });
    ui.setIcon(button, "copy");
    ui.setTooltip(button, translate("composer.copySource"));
    button.addEventListener("click", async () => {
      try {
        await ui.writeClipboard(text, button);
        ui.notice(translate("composer.copied"));
      } catch { ui.notice(translate("composer.copyFailed")); }
    });
  }

  // A small database icon in the answer's actions opens this turn's detail
  // panel just below the row.
  function renderUsagePill(bubble, actions, entry) {
    const { pill, setTotal } = createUsagePill(ui, actions, translate);
    setTotal(entry.usage.total);
    // The actions row is the bubble's last child here, so the panel follows it.
    const panel = ui.createEl(bubble, "div", { cls: "scholar-quick-ask-token-panel scholar-quick-ask-message-usage" });
    panel.hidden = true;
    buildUsageDetail(ui, panel, translate, entry.usage, entry.model);
    pill.addEventListener("click", () => {
      panel.hidden = !panel.hidden;
    });
    usagePanels.add(panel);
  }

  // The divider displays a durable compaction boundary in the conversation.
  function renderCompactionDivider(area, entry) {
    const divider = ui.createEl(area, "div", { cls: "scholar-quick-ask-compaction-divider" });
    ui.setIcon(divider, "minimize-2");
    ui.createEl(divider, "span", { text: translate(entry.manual ? "compaction.manualDivider" : "compaction.divider") });
    const freed = Math.max(0, (entry.before ?? 0) - (entry.after ?? 0));
    ui.setTooltip(divider, translate("compaction.tooltip", {
      items: entry.items ?? 0, freed: `~${formatTokens(freed)}`,
    }));
  }

  // A model or role change that the next question used, styled as the
  // compaction divider. The name truncates first, with the shared fade; the
  // surrounding words and the effort stay whole.
  function renderSwitchDivider(area, entry) {
    const divider = ui.createEl(area, "div", { cls: "scholar-quick-ask-compaction-divider scholar-quick-ask-switch-divider" });
    const content = ui.createEl(divider, "div", { cls: "scholar-quick-ask-switch-content" });
    const role = entry.change === "role";
    if (role) ui.setIcon(content, "arrow-left-right");
    else appendLucideIcon(content, "chevrons-right-left-offset", MODEL_SWITCH_ICON);
    const name = role ? entry.profileName ?? (entry.profileId === STUDY_PROFILE_ID ? translate("profiles.studyQuiz")
      : entry.profileId ? translate("profiles.default") : translate("editing.savedRole")) : entry.model;
    const effort = role ? null : REASONING_LEVELS[entry.effort];
    // Split the translated sentence around its name so each language keeps its word order.
    const marker = "\u0000";
    const [before, after = ""] = translate(role ? "switch.role" : "switch.model", role ? { role: marker } : { model: marker }).split(marker);
    const suffix = `${after}${effort ? ` · ${effort}` : ""}`;
    const line = ui.createEl(content, "span", { cls: "scholar-quick-ask-switch-text" });
    if (before) ui.createEl(line, "span", { cls: "scholar-quick-ask-switch-fixed", text: before });
    observeTruncation(ui.createEl(line, "span", { cls: "scholar-quick-ask-switch-name", text: name }));
    if (suffix) ui.createEl(line, "span", { cls: "scholar-quick-ask-switch-fixed", text: suffix });
    // The tooltip keeps the whole line, and the connection for a model.
    const text = `${before}${name}${suffix}`;
    const source = role ? "" : [entry.connection && translate("switch.connection", { connection: entry.connection }),
      PROTOCOL_NAMES[entry.protocol]].filter(Boolean).join(" · ");
    ui.setTooltip(divider, source ? `${text}\n${source}` : text);
  }

  // The fade marks only a name that is actually cut, and follows sidebar resizes.
  let truncation = null;
  function observeTruncation(element) {
    const Observer = element.ownerDocument?.defaultView?.ResizeObserver;
    if (!Observer) return;
    truncation ??= new Observer(entries => {
      for (const { target } of entries) target.classList.toggle("is-truncated", target.scrollWidth > target.clientWidth);
    });
    truncation.observe(element);
  }

  function resetHistory() {
    for (const view of processViews.values()) view.destroy();
    processViews.clear();
    for (const view of reasoningViews) view.destroy();
    reasoningViews.clear();
    toolHistoryViews.clear();
    usagePanels.clear();
    imageCards.clear();
    answerTimes.reset();
    truncation?.disconnect();
    historyGeneration += 1;
  }

  function markExplorable(entry) {
    if (entry?.messageKey && entry.settled !== false) bubbles.get(entry)?.setAttribute("data-quick-ask-message-key", entry.messageKey);
  }

  return {
    get historyGeneration() { return historyGeneration; },
    markExplorable,
    bubbleOf: entry => bubbles.get(entry) ?? null,
    bodyOf: entry => bodies.get(entry)?.body ?? null,
    paintedOf: entry => bodies.get(entry)?.painted ?? null,
    renderHistoryEntries,
    resetHistory,
    refreshImages(change) { for (const card of imageCards) if (card.affectedBy(change)) card.refresh(); },
    closeUsagePanels() { for (const panel of usagePanels) panel.hidden = true; },
    renderLive,
    resetLive,
    renderCompacting,
    settleReasoning(reuseLiveReasoning) {
      settlingReasoning = reuseLiveReasoning ? liveParts?.reasoning ?? null : null;
    },
    updateProcess(entry) { processViews.get(entry.id)?.update(entry); },
    updateTools(group) { toolHistoryViews.get(group.id)?.update(group); },
  };
}

module.exports = { createConversationRenderer };
