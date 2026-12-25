// The public Obsidian Menu API does not expose a scrollable section. Own this
// popover so the model list can scroll independently of the effort choices.
function showModelMenu(anchor, groups, label) {
  const view = anchor.ownerDocument.defaultView;
  const panel = anchor.parentElement.createDiv({ cls: "scholar-quick-ask-model-menu",
    attr: { popover: "auto", role: "menu", "aria-label": label } });
  const buttons = [];
  const lists = [];
  let initial;
  let closed = false;

  function close(restoreFocus = false) {
    if (closed) return;
    closed = true;
    view.removeEventListener("resize", position);
    if (panel.matches(":popover-open")) panel.hidePopover();
    panel.remove();
    anchor.setAttribute("aria-expanded", "false");
    if (restoreFocus && anchor.isConnected) anchor.focus({ preventScroll: true });
  }

  function position() {
    const rect = anchor.getBoundingClientRect();
    const edge = 8, gap = 6;
    const above = rect.top - edge - gap;
    const below = view.innerHeight - rect.bottom - edge - gap;
    const opensUp = above > below;
    panel.style.maxHeight = `${Math.max(0, opensUp ? above : below)}px`;
    panel.style.top = opensUp ? "auto" : `${rect.bottom + gap}px`;
    panel.style.bottom = opensUp ? `${view.innerHeight - rect.top + gap}px` : "auto";
    panel.style.left = `${Math.max(edge, Math.min(rect.left, view.innerWidth - panel.offsetWidth - edge))}px`;
    for (const updateFade of lists) updateFade();
  }

  for (const [index, group] of groups.entries()) {
    if (!group.entries.length) continue;
    const section = panel.createDiv({ cls: "scholar-quick-ask-model-menu-section",
      attr: { role: "group", "aria-label": group.label } });
    section.createDiv({ cls: "scholar-quick-ask-model-menu-heading", text: group.label, attr: { "aria-hidden": "true" } });
    if (index === 0) section.classList.add("is-model-section");
    const list = section.createDiv({ cls: "scholar-quick-ask-model-menu-list" });
    const updateFade = () => {
      list.classList.toggle("has-more-above", list.scrollTop > 1);
      list.classList.toggle("has-more-below", list.scrollHeight - list.clientHeight - list.scrollTop > 1);
    };
    list.addEventListener("scroll", updateFade, { passive: true });
    lists.push(updateFade);

    for (const entry of group.entries) {
      const button = list.createEl("button", { attr: { type: "button", role: "menuitemradio",
        tabindex: "-1", "aria-checked": String(entry.current) } });
      button.createSpan({ cls: "scholar-quick-ask-model-menu-check", text: "✓", attr: { "aria-hidden": "true" } });
      button.createSpan({ cls: "scholar-quick-ask-model-menu-label", text: entry.label, attr: { title: entry.label } });
      if (entry.detail) {
        button.createSpan({ cls: "scholar-quick-ask-model-menu-detail", text: entry.detail });
        button.setAttribute("aria-label", `${entry.label} ${entry.detail}`);
      }
      button.addEventListener("click", () => { close(true); entry.choose(); });
      if (index === 0 && entry.current) initial = button;
      buttons.push(button);
    }
  }

  function focus(button, center = false) {
    button.focus({ preventScroll: true });
    const list = button.parentElement;
    const top = button.offsetTop;
    const bottom = top + button.offsetHeight;
    if (center) list.scrollTop = (top + bottom - list.clientHeight) / 2;
    else list.scrollTop = Math.min(top - 12, Math.max(list.scrollTop, bottom - list.clientHeight + 12));
  }

  panel.addEventListener("keydown", event => {
    if (event.key === "Escape" || event.key === "Tab") {
      if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); }
      close(true);
      return;
    }
    const index = buttons.indexOf(event.target);
    const target = event.key === "ArrowDown" ? (index + 1) % buttons.length
      : event.key === "ArrowUp" ? (index + buttons.length - 1) % buttons.length
        : event.key === "Home" ? 0 : event.key === "End" ? buttons.length - 1 : null;
    if (target !== null) { event.preventDefault(); event.stopPropagation(); focus(buttons[target]); }
  });
  panel.addEventListener("toggle", event => { if (event.newState === "closed") close(); });
  panel.showPopover();
  anchor.setAttribute("aria-expanded", "true");
  position();
  focus(initial ?? buttons[0], Boolean(initial));
  view.addEventListener("resize", position);
  return close;
}

module.exports = { showModelMenu };
