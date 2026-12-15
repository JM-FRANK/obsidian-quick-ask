// Internal links in rendered Markdown behave like those in Reading view.
// MarkdownRenderer.render only draws `a.internal-link`; Reading view wires
// opening, page preview, the link menu and dragging itself, so every
// rendered root here delegates the same events to this module.
//
// One deliberate difference: clicking a link to a file that does not exist
// only shows a notice, because models can cite wrong paths. The link menu and
// dragging stay native, as the user decided (QA-078).
//
// Host objects arrive injected; this module does not require Obsidian.

const OPEN_ITEMS = [
  ["links.openTab", "file-plus", "tab"],
  ["links.openRight", "separator-vertical", "split"],
];

// Native embeds and Bases views inside an answer handle their own links,
// relative to their own file, as in Reading view.
const NATIVE_VIEWS = ".markdown-embed, .markdown-preview-view, .bases-view";

function createInternalLinks({ app, Keymap, Menu, parseLinktext, translate, notice, hoverSource }) {
  const { workspace } = app;

  function resolve(linktext, sourcePath) {
    const { path } = parseLinktext(linktext);
    if (!path) return sourcePath ? app.vault.getFileByPath(sourcePath) : null;
    return app.metadataCache.getFirstLinkpathDest(path, sourcePath);
  }

  function missing(linktext) {
    notice(translate("links.missing", { link: linktext }));
  }

  function open(linktext, sourcePath, paneType) {
    if (!resolve(linktext, sourcePath)) return missing(linktext);
    void workspace.openLinkText(linktext, sourcePath, paneType);
  }

  // Whether a modifier is needed follows the user's Page preview setting for
  // the registered Quick Ask source.
  function hover(event, targetEl, linktext, sourcePath, hoverParent) {
    if (!resolve(linktext, sourcePath)) return;
    workspace.trigger("hover-link", { event, source: hoverSource, hoverParent, targetEl, linktext, sourcePath });
  }

  // The host's file-menu listener adds "Open in new window" itself. A missing
  // file gets Reading view's single "Create this file", which honors the
  // modifier held when it is chosen.
  function showMenu(event, linktext, sourcePath) {
    const file = resolve(linktext, sourcePath);
    const menu = new Menu();
    if (!file) {
      menu.addItem(item => item.setSection("open").setTitle(translate("links.create")).setIcon("file")
        .onClick(choice => void workspace.openLinkText(linktext, sourcePath, Keymap.isModEvent(choice))));
      menu.showAtMouseEvent(event);
      return;
    }
    for (const [key, icon, paneType] of OPEN_ITEMS) {
      menu.addItem(item => item.setSection("open").setTitle(translate(key)).setIcon(icon)
        .onClick(() => void workspace.openLinkText(linktext, sourcePath, paneType)));
    }
    // Core and community plugins add their link items here, as in Reading view.
    workspace.trigger("file-menu", menu, file, "link-context-menu");
    menu.showAtMouseEvent(event);
  }

  // The drag manager is not public API. It inserts the link in the user's
  // link format on drop; without it, drop a plain wikilink.
  function drag(event, linktext, sourcePath) {
    const manager = app.dragManager;
    try {
      if (typeof manager?.dragLink === "function" && typeof manager.onDragStart === "function") {
        manager.onDragStart(event, manager.dragLink(event, linktext, sourcePath));
        return;
      }
    } catch (error) {
      console.error("Quick Ask link drag fell back to plain text", error);
    }
    event.dataTransfer?.clearData();
    event.dataTransfer?.setData("text/plain", `[[${linktext}]]`);
  }

  function linkText(anchor) {
    return anchor.getAttribute("data-href") || anchor.getAttribute("href") || null;
  }

  // A text selection that covers the link and reaches beyond it is dragged
  // as text. A selection elsewhere does not matter.
  function selectionOutside(anchor) {
    const selection = anchor.ownerDocument?.getSelection?.();
    if (!selection || selection.isCollapsed || !selection.containsNode?.(anchor, true)) return false;
    return !anchor.contains(selection.anchorNode) || !anchor.contains(selection.focusNode);
  }

  // HoverPopover.hide() detaches the popover and its listeners; unload() alone
  // can leave an open preview on screen. hide() is not in the public typings.
  function dismissHover(hoverParent) {
    const popover = hoverParent?.hoverPopover;
    if (!popover) return;
    if (typeof popover.hide === "function") popover.hide();
    else popover.unload?.();
  }

  // Links inside a nested rendered root belong to that root.
  function owns(root, anchor) {
    if (anchor.closest("[data-quick-ask-markdown-root]") !== root) return false;
    const native = anchor.closest(NATIVE_VIEWS);
    return !(native && native !== root && root.contains(native));
  }

  // Reading view marks links to missing files `is-unresolved`, which the
  // theme styles; MarkdownRenderer.render does not. Run again whenever the
  // root's content or the vault's links change. Returns whether the root has
  // links of its own to watch.
  function markUnresolved(root, sourcePath = "") {
    let owned = false;
    for (const anchor of root.querySelectorAll("a.internal-link")) {
      if (!owns(root, anchor)) continue;
      const linktext = linkText(anchor);
      if (!linktext) continue;
      owned = true;
      anchor.classList.toggle("is-unresolved", !resolve(linktext, sourcePath));
    }
    return owned;
  }

  // `on(type, handler)` registers on `root` for the lifetime of its owner.
  function bind(root, { sourcePath = "", on, hoverParent }) {
    const linkAt = target => {
      const anchor = target?.closest?.("a.internal-link");
      if (!anchor || !owns(root, anchor)) return null;
      const linktext = linkText(anchor);
      return linktext ? { anchor, linktext } : null;
    };
    on("click", event => {
      if (event.button !== 0) return;
      const link = linkAt(event.target);
      if (!link) return;
      event.preventDefault();
      open(link.linktext, sourcePath, Keymap.isModEvent(event));
    });
    on("auxclick", event => {
      if (event.button !== 1) return;
      const link = linkAt(event.target);
      if (!link) return;
      event.preventDefault();
      open(link.linktext, sourcePath, Keymap.isModEvent(event) || "tab");
    });
    on("contextmenu", event => {
      const link = linkAt(event.target);
      if (!link) return;
      event.preventDefault();
      showMenu(event, link.linktext, sourcePath);
    });
    on("dragstart", event => {
      const link = linkAt(event.target);
      if (!link || selectionOutside(link.anchor)) return;
      drag(event, link.linktext, sourcePath);
    });
    on("mouseover", event => {
      const link = linkAt(event.target);
      if (!link || link.anchor.contains(event.relatedTarget)) return;
      hover(event, link.anchor, link.linktext, sourcePath, hoverParent);
    });
  }

  return { resolve, open, hover, showMenu, drag, bind, markUnresolved, dismissHover };
}

module.exports = { createInternalLinks };
