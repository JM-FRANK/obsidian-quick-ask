const { labelWithHiddenText } = require("./hidden-label");
const { locateSource } = require("./selection-source-position");

// How far below the top the passage rests, so what leads up to it shows too.
const LEAD_IN = 130;

// The page before an exploration's first answer: the text the question was
// asked about, as saved then. It covers the answer, which keeps its scroll
// position and keeps streaming underneath. It is drawn only while open.
function createSourcePage({ parent, ui, translate, mark, passageRange }) {
  const root = ui.createEl(parent, "div", { cls: "scholar-quick-ask-source-page" });
  const win = root.ownerDocument.defaultView;
  root.hidden = true;
  let notice = null;
  let release = null;

  function open({ markdown, path, rootPosition, passage, sidebar }) {
    root.hidden = false;
    notice = ui.createEl(root, "div", { cls: "scholar-quick-ask-source-page-notice" });
    const scroller = ui.createEl(root, "div", { cls: "scholar-quick-ask-source-page-scroll",
      attributes: { role: "region", tabindex: "0" } });
    labelWithHiddenText(ui, scroller, translate("explore.source.saved"), root);
    const body = ui.createEl(scroller, "div", { cls: "scholar-quick-ask-message-body scholar-quick-ask-source-page-body" });
    let closed = false;
    let readerMoved = false;
    let found = null;
    let searched = null;
    const moved = () => { readerMoved = true; };
    for (const type of ["wheel", "pointerdown", "keydown"]) scroller.addEventListener(type, moved, { once: true, passive: true });

    // Math, images and embeds change the height after rendering, and some
    // blocks are drawn anew. The glyphs of a formula are text, so the passage
    // is looked for again when the text changes. It stays in place until the
    // reader scrolls.
    function settle() {
      const place = found?.place;
      const text = body.textContent;
      if (text !== searched || (place && (place.collapsed ?? !place.isConnected))) {
        searched = text;
        found = locateSource(body, { noteText: markdown, rootPosition, passage, sidebar }, passageRange);
        mark(found.passage ? [found.passage] : []);
      }
      if (readerMoved || !found.place) return;
      const lead = Math.min(scroller.clientHeight / 3, LEAD_IN);
      scroller.scrollTop += visibleTop(found.place) - scroller.getBoundingClientRect().top - lead;
    }
    const observer = new win.ResizeObserver(settle);
    // A short formula can appear without changing any size. Many appear one
    // after another, so they are handled together once per frame.
    let pendingText = null;
    const textObserver = new win.MutationObserver(() => {
      pendingText ??= win.requestAnimationFrame(() => { pendingText = null; settle(); });
    });

    function render() {
      void ui.renderMarkdown(body, markdown, path, { previewImages: true }).catch(() => {
        if (closed) return;
        ui.clear(body);
        body.textContent = markdown;
        body.classList.add("scholar-quick-ask-stream-text");
      }).then(() => {
        if (closed) return;
        settle();
        observer.observe(scroller);
        observer.observe(body);
        textObserver.observe(body, { childList: true, characterData: true, subtree: true });
      });
    }
    // A long note takes a while to draw, so the page itself is painted first.
    let frame = win.requestAnimationFrame(() => { frame = win.requestAnimationFrame(render); });

    release = () => {
      closed = true;
      win.cancelAnimationFrame(frame);
      observer.disconnect();
      textObserver.disconnect();
      if (pendingText !== null) win.cancelAnimationFrame(pendingText);
      mark([]);
      ui.clear(body);
      ui.clear(root);
    };
    scroller.focus({ preventScroll: true });
  }

  return {
    root,
    get shown() { return release !== null; },
    open,
    // What the page is, and the way to the original while it still exists.
    describe({ text, missing, action, run }) {
      ui.clear(notice);
      notice.classList.toggle("is-missing", missing);
      ui.createEl(notice, "span", { text });
      if (missing) return;
      ui.createEl(notice, "button", { text: action, attributes: { type: "button" } }).addEventListener("click", run);
    },
    close() {
      release?.();
      release = notice = null;
      root.hidden = true;
    },
  };
}

// A passage inside a folded callout has no box of its own, so its closest
// visible container stands in for it.
function visibleTop(place) {
  let shown = place;
  while (!shown.getClientRects().length) shown = shown.startContainer?.parentElement ?? shown.parentElement;
  return shown.getBoundingClientRect().top;
}

module.exports = { createSourcePage };
