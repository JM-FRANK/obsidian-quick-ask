const COMMANDS = [
  ["/web_search"],
  ["/compact"],
  ["/undo", "/rewind"],
];

function commandFromDraft(text) {
  const path = text.trim();
  return COMMANDS.find(names => names.includes(path))?.[0].slice(1) ?? null;
}

function slashQuery(text, caret) {
  const match = /^(\s*)\/([a-z_]*)\s*$/.exec(text);
  // A complete command leaves Enter available for submission.
  if (!match || commandFromDraft(text)) return null;
  const from = match[1].length;
  const to = from + 1 + match[2].length;
  if (caret <= from || caret > to) return null;
  const prefix = text.slice(from, caret);
  const options = COMMANDS.flatMap(names => {
    const path = names.find(name => name.startsWith(prefix));
    if (!path) return [];
    const [main, alias] = names;
    return [{ path, command: main.slice(1), label: alias ? `${main} (${alias.slice(1)})` : main }];
  });
  return options.length ? { kind: "command", query: prefix.slice(1), from, to, options } : null;
}

function completeSlashCommand(query, path) {
  if (query.kind !== "command" || !query.options.some(option => option.path === path)) return null;
  return {
    changes: { from: query.from, to: query.to, insert: path },
    selection: { anchor: query.from + path.length },
    userEvent: "input.complete",
  };
}

module.exports = { commandFromDraft, slashQuery, completeSlashCommand };
