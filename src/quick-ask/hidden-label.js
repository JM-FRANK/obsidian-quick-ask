// Obsidian shows any element's aria-label as a hover tooltip. A container or
// field that only needs an accessible name takes it from visually hidden text
// instead, so hovering it shows nothing. The hidden text lives in `parent`,
// which defaults to the element itself; pass another parent when the element
// cannot hold children or replaces its children.
let sequence = 0;

function labelWithHiddenText(ui, element, text, parent = element) {
  const id = `scholar-quick-ask-hidden-label-${++sequence}`;
  ui.createEl(parent, "span", { cls: "scholar-quick-ask-sr-only", text, attributes: { id } });
  element.removeAttribute("aria-label");
  element.setAttribute("aria-labelledby", id);
  return id;
}

// Hidden text read before a control's visible text, for a hint that sighted
// readers get from its icon and placement.
function hiddenHint(ui, element, text) {
  const hint = ui.createEl(element, "span", { cls: "scholar-quick-ask-sr-only", text: `${text}: ` });
  element.prepend(hint);
  return hint;
}

module.exports = { labelWithHiddenText, hiddenHint };
