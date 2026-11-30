// Tracks every document the plugin observes: the main window now, existing
// leaves at layout time, and popout windows opened later. Registration and
// cleanup stay idempotent, and nothing reattaches after disposal.
function observeWindowDocuments(plugin, mainDocument, onDocument) {
  const documents = new Map(); // doc -> disposer
  let disposed = false;

  const detach = (doc) => {
    const entry = documents.get(doc);
    if (!entry) return;
    documents.delete(doc);
    entry.disposer();
    doc.defaultView?.removeEventListener("unload", entry.onUnload);
  };

  const attach = (doc) => {
    if (disposed || !doc || documents.has(doc)) return;
    const onUnload = () => detach(doc);
    documents.set(doc, { disposer: onDocument(doc), onUnload });
    doc.defaultView?.addEventListener("unload", onUnload, { once: true });
  };

  plugin.register(() => {
    disposed = true;
    for (const doc of [...documents.keys()]) detach(doc);
  });
  attach(mainDocument);
  plugin.app.workspace.onLayoutReady(() => {
    if (disposed) return;
    plugin.app.workspace.iterateAllLeaves((leaf) => attach(leaf.view.containerEl.ownerDocument));
  });
  plugin.registerEvent(plugin.app.workspace.on("window-open", (_workspaceWindow, win) => attach(win.document)));
  plugin.registerEvent(plugin.app.workspace.on("window-close", (_workspaceWindow, win) => detach(win.document)));
}

module.exports = { observeWindowDocuments };
