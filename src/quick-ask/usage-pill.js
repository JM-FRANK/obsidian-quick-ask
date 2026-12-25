// The turn usage pill and its detail list. The sidebar shows one under each
// answer; the exploration popup shows one in each answer's actions.

const { createTurnUsage, formatTokens } = require("./tokens");

// A small database icon and the total; the caller owns where its panel opens.
function createUsagePill(ui, parent, translate) {
  const pill = ui.createEl(parent, "button", {
    cls: "scholar-quick-ask-token-pill",
    attributes: { type: "button", "aria-label": translate("token.turnUsage") },
  });
  ui.setIcon(pill, "database");
  const label = ui.createEl(pill, "span", { text: "" });
  return { pill, setTotal: total => { label.textContent = formatTokens(total); } };
}

// `extra` rows follow the turn's own figures, such as a running total.
function buildUsageDetail(ui, parent, translate, usage, model, extra = []) {
  const list = ui.createEl(parent, "dl", { cls: "scholar-quick-ask-token-detail" });
  const rows = [
    ["token.model", model ?? translate("token.unknownModel")],
    ["token.input", usage.input],
    ["token.cachedInput", usage.cachedInput],
    ["token.cacheWrite", usage.cacheWrite],
    ["token.output", usage.output],
    ["token.reasoning", usage.reasoning],
    ["token.total", usage.total],
    ...extra,
  ];
  for (const [key, value] of rows) {
    // A missing fact is omitted rather than rendered as zero.
    if (value === undefined || value === null) continue;
    ui.createEl(list, "dt", { text: translate(key) });
    ui.createEl(list, "dd", { text: typeof value === "number" ? String(value) : value });
  }
  return list;
}

// Totals for usage samples grouped by request, the way a sidebar turn folds
// its attempts: one request's stream sample is replaced by its terminal one.
function usageTotals(samples = []) {
  const usage = createTurnUsage();
  for (const sample of samples) usage.record(sample, { attemptId: sample.attemptId });
  return usage.totals();
}

module.exports = { createUsagePill, buildUsageDetail, usageTotals };
