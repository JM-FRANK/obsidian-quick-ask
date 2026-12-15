// The export icon of a Selection Exploration popup. Dragging it carries the
// exported Markdown as text/plain, so a note editor or the sidebar input
// inserts it at the drop point as one undoable edit; the popup also offers the
// drag to the sidebar conversation, which moves the exploration there.
// Clicking copies the same Markdown. The plugin writes no file either way.
//
// Only a note exploration offers a transfer alongside its Markdown. Keep the
// capture for the drag only, including when the popup closes before dragend.

function createExportButton({ parent, ui, translate, exportNote, explorationDrag, onTransfer }) {
  const doc = parent.ownerDocument;
  const button = ui.createEl(parent, "button", { cls: "clickable-icon scholar-quick-ask-exploration-export",
    attributes: { type: "button", draggable: "true" } });
  ui.setIcon(button, "file-input");
  let ghost = null;
  let captured = null;
  const dragOffer = {
    get blocked() { return !captured; },
    transfer(sessionId) {
      if (captured) void onTransfer(captured, sessionId);
    },
  };

  function removeGhost() {
    ghost?.remove();
    ghost = null;
  }

  function endDrag() {
    captured = null;
    if (explorationDrag.get() === dragOffer) explorationDrag.clear();
    removeGhost();
    button.classList.remove("is-dragging");
  }

  button.addEventListener("dragstart", event => {
    const { markdown, count, captured: transfer } = exportNote({ drag: true });
    if (!markdown || !event.dataTransfer) {
      event.preventDefault();
      return;
    }
    event.dataTransfer.clearData();
    // A drop can land after text on a line; the leading newline keeps the
    // opening callout marker at the start of its own line.
    event.dataTransfer.setData("text/plain", `\n${markdown}`);
    event.dataTransfer.effectAllowed = "copy";
    // A small card instead of the icon's snapshot, so the reader sees what
    // will land. It has to be in the document while the browser captures it.
    removeGhost();
    ghost = ui.createEl(doc.body, "div", { cls: "scholar-quick-ask-exploration-export-ghost",
      text: translate("explore.export.drag", { count }), attributes: { "aria-hidden": "true" } });
    event.dataTransfer.setDragImage(ghost, 12, 12);
    doc.defaultView.requestAnimationFrame(removeGhost);
    button.classList.add("is-dragging");
    if (onTransfer && !event.defaultPrevented) {
      captured = transfer;
      explorationDrag.set(dragOffer);
    }
  });
  button.addEventListener("dragend", endDrag);

  button.addEventListener("click", () => {
    const { markdown } = exportNote({ drag: false });
    if (!markdown) return;
    void ui.writeClipboard(markdown, button).then(() => ui.notice(translate("explore.export.copied")))
      .catch(() => ui.notice(translate("composer.copyFailed")));
  });

  return {
    el: button,
    // `scope` is "path", "tree" or "selection"; `count` is the selection size.
    // Only a note exploration can be dropped on the sidebar conversation.
    describe(scope, count = 0) {
      const label = `${translate(`explore.export.${scope}`, { count })}\n${translate(onTransfer ? "explore.export.hintTransfer" : "explore.export.hint")}`;
      button.setAttribute("aria-label", label);
      ui.setTooltip(button, label);
    },
    dispose: endDrag,
  };
}

module.exports = { createExportButton };
