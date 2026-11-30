const { updateStreamText } = require("./stream-presentation");
const { renderImages } = require("./image-ui");
const { createProcessView } = require("./process-view");
const { createReasoningView } = require("./reasoning-view");
const { formatTokens } = require("./tokens");
const { createToolHistoryView } = require("./tool-history-view");
const { processParts } = require("./turn-process");
const { safeSourceUrl } = require("./web-search");

let messageLabelId = 0;

function createConversationRenderer({
  environment, translate, onLayout, onToggle, onUserContextMenu, onRetry, onRetryFailed, registerTokenPanel,
}) {
  const ui = environment.ui;
  const toolHistoryViews = new Map();
  const processViews = new Map();
  const reasoningViews = new Set();
  let historyGeneration = 0;
  let liveParts = null;
  let settlingReasoning = null;

  function renderHistoryEntries(area, entries) {
    const generation = historyGeneration;
    const paints = [];
    for (const entry of entries) {
      if (entry.kind === "process") {
        const view = createProcessView(area, { ui, translate, onLayout, onToggle });
        processViews.set(entry.id, view);
        view.update(entry);
        continue;
      }
      if (entry.kind === "compaction") { renderCompactionDivider(area, entry); continue; }
      if (entry.kind === "tools") {
        const view = createToolHistoryView(area, { ui, translate, onLayout, onToggle });
        toolHistoryViews.set(entry.id, view);
        view.update(entry);
        continue;
      }
      let parent = area;
      if (entry.role === "user" && entry.selections?.length) {
        parent = ui.createEl(area, "div", { cls: "scholar-quick-ask-user-turn" });
        renderHistorySelections(area, parent, entry.selections);
      }
      const bubble = ui.createEl(parent, "div", { cls: `scholar-quick-ask-message scholar-quick-ask-message-${entry.role}` });
      labelMessageRole(bubble, entry.role);
      if (entry.role === "user") bubble.addEventListener("contextmenu", event => onUserContextMenu(event, bubble, entry));
      if (entry.role === "assistant" && entry.reasoning) {
        const reasoning = settlingReasoning ?? makeReasoning(bubble);
        settlingReasoning = null;
        bubble.appendChild(reasoning.element);
        reasoning.update(entry.reasoning, false);
      }
      const body = ui.createEl(bubble, "div", { cls: "scholar-quick-ask-message-body" });
      if (entry.role === "assistant" && entry.settled !== false) {
        paints.push(ui.renderMarkdown(body, entry.displayText ?? entry.text, entry.sourcePath ?? "", { previewImages: true }).catch(() => {
          if (generation !== historyGeneration) return;
          body.style.whiteSpace = "pre-wrap"; ui.setText(body, entry.text);
        }).then(() => {
          if (generation === historyGeneration) onLayout();
        }));
        if (entry.text) renderCopyButton(bubble, entry.text);
      } else ui.setText(body, entry.text);
      if (entry.images?.length) renderImages({ parent: body, paths: entry.images, environment, translate });
      if (entry.retry) {
        const retry = ui.createEl(bubble, "button", { text: translate("submission.retry"), attributes: { type: "button" } });
        retry.addEventListener("click", () => { void onRetry(entry.retry); });
      }
      if (entry.role === "assistant") for (const html of entry.searchSuggestions ?? []) ui.renderSearchSuggestions?.(bubble, html);
      if (entry.role === "assistant" && entry.sources?.length) renderSearchSources(bubble, entry.sources);
      if (entry.role === "assistant" && entry.searchStatuses?.some(status => status.status === "failed"))
        ui.createEl(bubble, "small", { cls: "scholar-quick-ask-search-status", text: translate("search.failed") });
      if (entry.role === "assistant" && entry.usage?.total) renderUsagePill(area, entry);
    }
    return paints;
  }

  function renderHistorySelections(area, parent, selections) {
    const group = ui.createEl(parent, "div", { cls: "scholar-quick-ask-history-selections" });
    for (const selection of selections) {
      const row = ui.createEl(group, "div", { cls: "scholar-quick-ask-history-selection", attributes: { tabindex: "0" } });
      const icon = ui.createEl(row, "span", { cls: "scholar-quick-ask-history-selection-icon", attributes: { "aria-hidden": "true" } });
      ui.setIcon(icon, "quote");
      ui.createEl(row, "span", { cls: "scholar-quick-ask-history-selection-preview", text: selection.text.replace(/\s+/g, " ").trim() });
      ui.selectionPreview(row, selection, area);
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
      const error = ui.createEl(live, "div", { cls: "scholar-quick-ask-error" });
      const errorText = ui.createEl(error, "span");
      const retry = ui.createEl(error, "button", { text: translate("common.retry"), attributes: { type: "button" } });
      retry.addEventListener("click", () => { void onRetryFailed(); });
      liveParts = { bubble, reasoning, textNode, thinking, error, errorText, retry, errorLabel: null };
    }
    const parts = liveParts;
    const ordered = stream.processVersion === 1;
    const visibleProcess = ordered && processParts(stream.process).steps.some(step => step.kind !== "reasoning" || showReasoning);
    parts.reasoning.update(ordered ? "" : stream.reasoning ?? "", stream.status === "running" && !stream.text);
    const text = stream.text ?? "";
    const textId = ordered ? stream.process?.at(-1)?.id : null;
    updateStreamText(parts.textNode, text, parts.textId !== textId);
    parts.textId = textId;
    parts.thinking.hidden = Boolean(visibleProcess || text || (stream.reasoning && showReasoning) || stream.status !== "running");
    parts.bubble.classList.toggle("is-streaming", stream.status === "running");
    parts.bubble.hidden = !text && (ordered ? visibleProcess || stream.status !== "running" : stream.status !== "running" && !stream.reasoning);
    parts.retry.hidden = hasRetry;
    parts.error.hidden = !["failed", "interrupted"].includes(stream.status);
    if (!parts.error.hidden) {
      const message = stream.error?.code === "CAPACITY" ? translate("composer.capacityFailed")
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

  // A small database icon opens the detail panel for this turn.
  function renderUsagePill(area, entry) {
    const pill = ui.createEl(area, "button", {
      cls: "scholar-quick-ask-token-pill",
      attributes: { type: "button", "aria-label": translate("token.turnUsage") },
    });
    ui.setIcon(pill, "database");
    ui.createEl(pill, "span", { text: formatTokens(entry.usage.total) });
    const panel = ui.createEl(area, "div", { cls: "scholar-quick-ask-token-panel" });
    panel.hidden = true;
    panel.appendChild(buildUsageDetail(panel, entry.usage, entry.model));
    pill.addEventListener("click", () => {
      panel.hidden = !panel.hidden;
    });
    registerTokenPanel(panel);
  }

  function buildUsageDetail(parent, usage, model) {
    const list = ui.createEl(parent, "dl", { cls: "scholar-quick-ask-token-detail" });
    const rows = [
      ["token.model", model ?? translate("token.unknownModel")],
      ["token.input", usage.input],
      ["token.cachedInput", usage.cachedInput],
      ["token.output", usage.output],
      ["token.reasoning", usage.reasoning],
      ["token.total", usage.total],
    ];
    for (const [key, value] of rows) {
      // A missing fact is omitted rather than rendered as zero.
      if (value === undefined || value === null) continue;
      ui.createEl(list, "dt", { text: translate(key) });
      ui.createEl(list, "dd", { text: typeof value === "number" ? String(value) : value });
    }
    return list;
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

  function resetHistory() {
    for (const view of processViews.values()) view.destroy();
    processViews.clear();
    for (const view of reasoningViews) view.destroy();
    reasoningViews.clear();
    toolHistoryViews.clear();
    historyGeneration += 1;
  }

  return {
    get historyGeneration() { return historyGeneration; },
    renderHistoryEntries,
    resetHistory,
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
