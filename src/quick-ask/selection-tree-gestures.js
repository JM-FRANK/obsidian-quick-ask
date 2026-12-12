// Pointer gestures on the exploration tree canvas. The selection gestures
// follow the community fork by MoonL (Vuiora/obsidian-quick-ask-selection-ver,
// commits 7bfdab1 and 4c2483a):
//
// - The left button on empty canvas draws a marquee; nodes it touches are
//   selected live while it grows. With Ctrl, Cmd or Shift held it adds to the
//   selection; a press without movement clears the selection.
// - The right or middle button pans the tree like a map, starting on a node
//   or on empty canvas. The tree opens no context menu.
// - Touch keeps the browser's native scrolling; scrollbars keep their drag.
//
// Box coordinates are in the pane's scrolled content space, the space the
// marquee element is positioned in.

const DRAG_THRESHOLD = 3;

function createTreeGestures({ pane, ui, onMarquee, onMarqueeEnd, onClear }) {
  let drag = null;
  let marquee = null;

  function point(event) {
    const rect = pane.getBoundingClientRect();
    const x = event.clientX - rect.left - pane.clientLeft;
    const y = event.clientY - rect.top - pane.clientTop;
    return {
      x: pane.scrollLeft + Math.max(0, Math.min(x, pane.clientWidth)),
      y: pane.scrollTop + Math.max(0, Math.min(y, pane.clientHeight)),
    };
  }

  function boxTo(end) {
    return {
      left: Math.min(drag.start.x, end.x), top: Math.min(drag.start.y, end.y),
      right: Math.max(drag.start.x, end.x), bottom: Math.max(drag.start.y, end.y),
    };
  }

  function reset() {
    // A marquee that ends any way, released or cancelled, closes its gesture.
    if (drag && !drag.pan && drag.moved) onMarqueeEnd();
    drag = null;
    marquee?.remove();
    marquee = null;
    pane.classList.remove("is-panning", "is-marquee");
  }

  pane.addEventListener("pointerdown", event => {
    if (event.pointerType === "touch" || drag || event.button > 2) return;
    const pan = event.button !== 0;
    if (!pan && event.target.closest?.("button, input, select, textarea")) return;
    // A press on a scrollbar lands outside the client box: leave it alone.
    const rect = pane.getBoundingClientRect();
    if (event.clientX - rect.left - pane.clientLeft >= pane.clientWidth
      || event.clientY - rect.top - pane.clientTop >= pane.clientHeight) return;
    drag = { id: event.pointerId, pan, moved: false,
      add: event.ctrlKey || event.metaKey || event.shiftKey,
      start: point(event), x: event.clientX, y: event.clientY, left: pane.scrollLeft, top: pane.scrollTop };
    pane.setPointerCapture(event.pointerId);
    if (pan) pane.classList.add("is-panning");
    // No text selection, focus change or autoscroll while dragging.
    event.preventDefault();
  });

  pane.addEventListener("pointermove", event => {
    if (drag?.id !== event.pointerId) return;
    if (!drag.moved && Math.hypot(event.clientX - drag.x, event.clientY - drag.y) < DRAG_THRESHOLD) return;
    drag.moved = true;
    if (drag.pan) {
      pane.scrollLeft = drag.left - (event.clientX - drag.x);
      pane.scrollTop = drag.top - (event.clientY - drag.y);
      return;
    }
    const box = boxTo(point(event));
    if (!marquee) {
      marquee = ui.createEl(pane, "div", { cls: "scholar-quick-ask-exploration-tree-marquee", attributes: { "aria-hidden": "true" } });
      pane.classList.add("is-marquee");
    }
    Object.assign(marquee.style, {
      left: `${box.left}px`, top: `${box.top}px`,
      width: `${box.right - box.left}px`, height: `${box.bottom - box.top}px`,
    });
    onMarquee(box, drag.add);
  });

  pane.addEventListener("pointerup", event => {
    if (drag?.id !== event.pointerId) return;
    if (!drag.pan && !drag.moved && !drag.add) onClear();
    reset();
  });
  pane.addEventListener("pointercancel", reset);
  pane.addEventListener("lostpointercapture", reset);
  // The right button pans. On Linux and macOS the context menu event comes
  // with the press, before a drag can be told from a click, and the tree has
  // no menu of its own, so it never opens one.
  pane.addEventListener("contextmenu", event => {
    event.preventDefault();
    event.stopPropagation();
  });

  return { cancel: reset };
}

// Nodes whose box intersects the marquee. `nodes` yields [id, left, top] in
// canvas space; `offset` moves canvas space into pane content space.
function nodesInBox(nodes, offset, box, width, height) {
  const hits = [];
  for (const [id, left, top] of nodes) {
    const x = offset.left + left;
    const y = offset.top + top;
    if (x <= box.right && x + width >= box.left && y <= box.bottom && y + height >= box.top) hits.push(id);
  }
  return hits;
}

module.exports = { createTreeGestures, nodesInBox };
