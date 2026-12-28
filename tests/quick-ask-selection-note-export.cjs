// quick-ask-suite: portable
const { test } = require("node:test");
const assert = require("node:assert/strict");
const {
  resolveExportScope, impliedAncestors, blockIdSuffix, blockId,
  findSourceHeading, offsetOfPosition, rootOffsetFor, askedTime, turnTitle, renderExplorationNote, exportExplorationMarkdown,
} = require("../src/quick-ask/selection-note-export");
const { createSelectionHistory, createSelectionStore } = require("../src/quick-ask/selection-state");
const {
  defaultQuickAskSettings, normalizeQuickAskSettings, redactQuickAskSettings, applyQuickAskPatch,
} = require("../src/quick-ask/settings");
const { t } = require("../src/quick-ask/i18n");

const askedAt = new Date(2026, 11, 12, 15, 30, 12).getTime();
const turn = (id, parentId, fields = {}) => ({
  id, parentId, kind: parentId === null ? "selection" : "question",
  text: `Question ${id}`, answer: `Answer ${id}.`, status: "completed", ...fields,
});
const treeRequest = { view: "tree", selected: [] };
const noteText = "# Transport\r\nWater moves.\r\n";
const fork = [
  turn(0, null, { text: "Water moves.", answer: "Water can cross a membrane.", askedAt }),
  turn(1, 0, { text: "Why does it move?", answer: "A gradient drives it.", askedAt: askedAt + 200 }),
  turn(2, 0, { text: "What is a membrane?", answer: "A selective barrier.", askedAt: askedAt + 1000 }),
  turn(3, 1, { text: "What is a gradient?", answer: "A difference across space.", askedAt: askedAt + 2000 }),
];
const fixture = {
  turns: fork, request: treeRequest, path: "Biology.md", noteText, rootOffset: noteText.indexOf("Water"),
  translate: key => t("en", key), getRandomValues: bytes => bytes.set([33, 7, 20]),
};

test("a full fork in chronological order has flat callouts and local block links", () => {
  assert.equal(exportExplorationMarkdown(fixture), `> [!quote]
> Water moves.
>
> [[Biology#Transport|Source note]]

> [!question] Water moves.
> Water can cross a membrane.

^qa-261212-153012-x7k

> [!question] Why does it move?
> From [[#^qa-261212-153012-x7k|Water moves.]]
>
> A gradient drives it.

^qa-261212-153012-x7k-1

> [!question] What is a membrane?
> From [[#^qa-261212-153012-x7k|Water moves.]]
>
> A selective barrier.

^qa-261212-153013-x7k

> [!question] What is a gradient?
> From [[#^qa-261212-153012-x7k-1|Why does it move?]]
>
> A difference across space.

^qa-261212-153014-x7k

`);
});

test("a full fork in depth-first order follows each branch and keeps the same block IDs", () => {
  assert.equal(exportExplorationMarkdown({ ...fixture, order: "depth-first" }), `> [!quote]
> Water moves.
>
> [[Biology#Transport|Source note]]

> [!question] Water moves.
> Water can cross a membrane.

^qa-261212-153012-x7k

> [!question] Why does it move?
> From [[#^qa-261212-153012-x7k|Water moves.]]
>
> A gradient drives it.

^qa-261212-153012-x7k-1

> [!question] What is a gradient?
> From [[#^qa-261212-153012-x7k-1|Why does it move?]]
>
> A difference across space.

^qa-261212-153014-x7k

> [!question] What is a membrane?
> From [[#^qa-261212-153012-x7k|Water moves.]]
>
> A selective barrier.

^qa-261212-153013-x7k

`);
});

test("answer view exports the active path and both orders agree for a chain", () => {
  const request = { view: "answer", activeId: 3 };
  assert.deepEqual(resolveExportScope(fork, request), { full: new Set([0, 1, 3]), skeleton: new Set() });
  const chronological = exportExplorationMarkdown({ ...fixture, request });
  assert.equal(exportExplorationMarkdown({ ...fixture, request, order: "depth-first" }), chronological);
  assert.match(chronological, /Water moves\.[\s\S]*Why does it move\?[\s\S]*What is a gradient\?/);
  assert.doesNotMatch(chronological, /What is a membrane/);
});

test("tree selection includes only the requested completed turns and the skeleton of their ancestry", () => {
  const turns = [
    turn(0, null), turn(1, 0), turn(2, 1, { status: "stopped" }), turn(3, 2), turn(4, 2),
    turn(5, 1, { status: "failed" }), turn(6, 3), turn(7, 0, { status: "running" }), turn(8, 0, { status: "new" }),
  ];
  const selected = new Set([0, 3, 4, 5, 7, 8]);
  const request = { view: "tree", selected: selected.values() };
  assert.deepEqual(impliedAncestors(turns, selected), new Set([1, 2]));
  assert.deepEqual(impliedAncestors(turns, [2, 7]), new Set([0, 1]));
  assert.deepEqual(impliedAncestors(turns, []), new Set());
  const scope = resolveExportScope(turns, request);
  assert.deepEqual(scope, { full: new Set([0, 3, 4]), skeleton: new Set([1, 2]) });
  assert.deepEqual(resolveExportScope(turns, { view: "tree", selected: [2, 3] }), {
    full: new Set([3]), skeleton: new Set([0, 1, 2]),
  });
  assert.deepEqual(resolveExportScope(turns, { view: "answer", activeId: 7 }), {
    full: new Set([0]), skeleton: new Set(),
  });
  assert.deepEqual(resolveExportScope(turns, { view: "answer", activeId: 3 }), {
    full: new Set([0, 1, 3]), skeleton: new Set([2]),
  });

  const options = { turns, scope, path: "Note.md", translate: key => t("zh-CN", key), suffix: "000" };
  const chronological = renderExplorationNote(options);
  const route = "> 来路：[[#^qa-n0-000|Question 0]] › Question 1 › Question 2";
  assert.equal(chronological.split(route).length - 1, 2);
  assert.doesNotMatch(chronological, /\[!question\] Question [125678]|Answer [125678]/);

  const depthFirst = renderExplorationNote({ ...options, order: "depth-first" });
  for (const id of [1, 2]) assert.equal(depthFirst.split(`> [!question] Question ${id}\n\n^qa-n${id}-000\n\n`).length - 1, 1);
  assert.equal(depthFirst.split("> 接自 [[#^qa-n2-000|Question 2]]").length - 1, 2);
  assert.doesNotMatch(depthFirst, /Answer [125678]|Question [5678]/);
});

test("a chronological route starts with the original passage if no ancestor was exported", () => {
  const markdown = exportExplorationMarkdown({ ...fixture, request: { view: "tree", selected: [3] } });
  assert.match(markdown, /> Via 「Water moves\.」 › Why does it move\?/);
  assert.doesNotMatch(markdown, /\[!question\] Water moves|\[!question\] Why does it move/);
});

test("a sidebar exploration exports the passage without a link back to a note", () => {
  const request = { view: "answer", activeId: 1 };
  const markdown = exportExplorationMarkdown({ ...fixture, request, path: null, noteText: null, rootOffset: null });
  assert.match(markdown, /^> \[!quote\]\n> Water moves\.\n\n> \[!question\]/);
  // Only local block links remain; nothing points at a note.
  assert.doesNotMatch(markdown, /\[\[(?!#)/);
  assert.match(markdown, /A gradient drives it\./);
});

test("an empty export never requests a suffix", () => {
  const turns = [turn(0, null, { status: "failed" })];
  const getRandomValues = () => assert.fail("nothing to export");
  assert.equal(exportExplorationMarkdown({ ...fixture, turns, getRandomValues }), "");
  assert.equal(exportExplorationMarkdown({ ...fixture, turns: [], getRandomValues }), "");
  assert.equal(exportExplorationMarkdown({
    ...fixture, request: { view: "answer", activeId: 99 }, getRandomValues,
  }), "");
});

test("questions and anchors precede verbatim Markdown, with blank quote lines and CRLF normalized", () => {
  const answer = [
    "# Heading", "## Subheading", "", "- item", "", "Paragraph with a hard break.  ", "After the break.",
    " \t ", "| A | B |", "| - | - |", "| C | D |", "", "Text after the table.",
    "", "```js", "  const value = 2;", "", "```",
    "", "```mermaid", "graph TD;", "  A --> B", "```",
    "", "$$", "E = mc^2", "$$", "",
  ].join("\r\n");
  const turns = [
    turn(0, null, { text: "p".repeat(80) + "\nsecond line of selection" }),
    turn(1, 0, {
      text: "Why?\r\nPlease explain.", quote: { text: "First anchor line\r\n\r\nNext line" }, answer,
      reasoning: "private reasoning", suggestions: ["unused suggestion"], draft: "unsent draft",
    }),
    turn(2, 1, { kind: "selection", text: "a passage\nacross lines", quote: { text: "use turn.text" } }),
  ];
  const markdown = exportExplorationMarkdown({ ...fixture, turns, noteText: null });
  const expected = [
    "> [!question] Why?", `> From [[#^qa-n0-x7k|${"p".repeat(69)}…]]`, ">", "> Why?", "> Please explain.", ">",
    "> > First anchor line", "> >", "> > Next line", ">",
    "> # Heading", "> ## Subheading", ">", "> - item", ">", "> Paragraph with a hard break.  ", "> After the break.",
    ">", "> | A | B |", "> | - | - |", "> | C | D |", ">", "> Text after the table.",
    ">", "> ```js", ">   const value = 2;", ">", "> ```",
    ">", "> ```mermaid", "> graph TD;", ">   A --> B", "> ```",
    ">", "> $$", "> E = mc^2", "> $$", ">", "",
  ].join("\n");
  assert.ok(markdown.includes(expected));
  // The root entry is titled like the path row: shortened, its passage is in the opening quote.
  assert.ok(markdown.includes(`> [!question] ${"p".repeat(69)}…\n> Answer 0.`));
  assert.ok(markdown.includes("> [!question] Explain this passage\n> From [[#^qa-n1-x7k|Why?]]\n>\n> > a passage\n> > across lines\n>\n> Answer 2."));
  assert.match(markdown, /> \[\[Biology\]\]/);
  assert.doesNotMatch(markdown, /\r|private reasoning|unused suggestion|unsent draft|use turn\.text/);
  assert.equal(turnTitle(turns[2], key => t("zh-CN", key)), "继续解释");
  assert.equal(turnTitle(turns[1], fixture.translate), "Why?\r\nPlease explain.");
});

test("same-second IDs are assigned by id even when timestamp order differs", () => {
  const turns = [
    turn(2, 1, { askedAt: askedAt + 100 }), turn(0, null), turn(1, 0, { askedAt: askedAt + 900 }),
  ];
  const markdown = exportExplorationMarkdown({ ...fixture, turns });
  assert.equal(blockId(turns[0], "abc"), "qa-261212-153012-abc");
  assert.equal(blockId(turns[1], "abc"), "qa-n0-abc");
  assert.match(blockId(turn(0, null, { askedAt: 0 }), "abc"), /^qa-\d{6}-\d{6}-abc$/);
  assert.deepEqual(markdown.match(/^\^qa-.*$/gm), [
    "^qa-n0-x7k", "^qa-261212-153012-x7k-2", "^qa-261212-153012-x7k",
  ]);
  assert.match(markdown, /From \[\[#\^qa-261212-153012-x7k\|Question 1\]\]/);
});

test("depth-first sorts siblings by timestamp and breaks ties by id", () => {
  const turns = [
    turn(3, 0, { askedAt }), turn(2, 0, { askedAt }), turn(0, null),
    turn(4, 1), turn(1, 0, { askedAt: askedAt + 1000 }),
  ];
  const markdown = exportExplorationMarkdown({ ...fixture, turns, order: "depth-first" });
  assert.deepEqual([...markdown.matchAll(/\[!question\] Question (\d)/g)].map(match => Number(match[1])), [0, 2, 3, 1, 4]);
});

test("the suffix sampler rejects the last four byte values and maps every symbol uniformly", () => {
  const batches = [[252, 253, 254], [255, 0, 71], [251, 1, 2]];
  assert.equal(blockIdSuffix(bytes => bytes.set(batches.shift())), "0zz");
  assert.equal(batches.length, 0);
  let next = 0;
  let distribution = "";
  for (let sample = 0; sample < 84; sample++) {
    distribution += blockIdSuffix(bytes => {
      for (let index = 0; index < bytes.length; index++) bytes[index] = next++;
    });
  }
  assert.equal(distribution, "0123456789abcdefghijklmnopqrstuvwxyz".repeat(7));
  assert.match(blockIdSuffix(), /^[0-9a-z]{3}$/);
});

test("askedAt survives suspend, JSON storage and reopening, while legacy turns stay undated", async ({ mock }) => {
  const clock = mock.method(Date, "now", () => askedAt);
  const history = createSelectionHistory("Passage");
  history.active.status = "completed";
  clock.mock.mockImplementation(() => askedAt + 1250);
  history.followUp(0, "question", "Why?").status = "running";
  const store = createSelectionStore();
  store.save(store.add({ id: 1, path: "Note.md", title: "Passage" }), { history: history.suspend() });
  const saved = (await store.inspect(1)).snapshot.history;
  const reopened = createSelectionHistory("Passage", saved);
  assert.equal(reopened.get(0).askedAt, askedAt);
  assert.equal(reopened.get(1).askedAt, askedAt + 1250);
  assert.equal(reopened.get(1).status, "stopped");
  const legacy = createSelectionHistory("Old", { turns: [turn(0, null)], activeId: 0 });
  assert.equal(legacy.active.askedAt, undefined);
  assert.equal(legacy.followUp(0, "question", "New question").askedAt, askedAt + 1250);
});

test("the source heading uses original offsets and skips frontmatter and fenced code", () => {
  const note = [
    "\uFEFF---", "# inside YAML", "---", "Before any heading", "", "# First ###", "",
    "~~~md", "# inside tildes", "~~~", "", "````md", "# inside backticks", "```",
    "# still fenced", "````", "", "Second", "------", "", "Passage",
    "", "## Next", "More text",
  ].join("\r\n");
  const before = text => findSourceHeading(note, note.indexOf(text));
  assert.equal(before("inside YAML"), null);
  assert.equal(before("Before any"), null);
  assert.equal(before("inside tildes"), "First");
  assert.equal(before("still fenced"), "First");
  assert.equal(before("Passage"), "Second");
  assert.equal(before("More text"), "Next");
  assert.equal(findSourceHeading(note, note.length + 1), null);
  assert.equal(findSourceHeading(note, undefined), null);
});

test("headings and parent aliases cannot introduce wiki link delimiters", () => {
  const noteText = "# A # | ^ : % [ ] \\ B\r\nPassage";
  const turns = [turn(0, null, { text: "See [[Note|label]]." }), turn(1, 0)];
  const markdown = exportExplorationMarkdown({
    ...fixture, turns, noteText, rootOffset: noteText.indexOf("Passage"), translate: key => t("zh-CN", key),
  });
  assert.ok(markdown.includes("[[Biology#A B|原笔记]]"));
  assert.ok(markdown.includes("[[#^qa-n0-x7k|See Note label .]]"));
});

test("the export order defaults, normalizes, and survives settings redaction and patching", () => {
  assert.equal(defaultQuickAskSettings().selectionExportOrder, "chronological");
  for (const value of [undefined, null, "", "chronological", "newest", true]) {
    assert.equal(normalizeQuickAskSettings({ selectionExportOrder: value }).selectionExportOrder, "chronological");
  }
  const imported = defaultQuickAskSettings();
  for (const order of ["depth-first", "chronological"]) {
    const saved = normalizeQuickAskSettings({ selectionExportOrder: order });
    assert.equal(saved.selectionExportOrder, order);
    const exported = redactQuickAskSettings(saved);
    assert.equal(exported.selectionExportOrder, order);
    applyQuickAskPatch(imported, exported);
    assert.equal(imported.selectionExportOrder, order);
  }
  assert.equal(Object.hasOwn(redactQuickAskSettings({}), "selectionExportOrder"), false);
  applyQuickAskPatch(imported, { selectionExportOrder: "depth-first" });
  applyQuickAskPatch(imported, { selectionExportOrder: "invalid" });
  assert.equal(imported.selectionExportOrder, "chronological");
});

test("the root position recorded by the exploration finds the heading in a CRLF note", () => {
  const note = "# One\r\nText\r\n\r\n## Two\r\nThe passage here";
  const position = { startLine: 5, startColumn: 4, lineOrigin: "current" };
  assert.equal(offsetOfPosition(note, position), note.indexOf("passage"));
  assert.equal(offsetOfPosition(note, { startLine: 9, startColumn: 0 }), null);
  assert.equal(offsetOfPosition(null, position), null);
  const markdown = exportExplorationMarkdown({ ...fixture, noteText: note, rootOffset: undefined, rootPosition: position });
  assert.match(markdown, /\[\[Biology#Two\|Source note\]\]/);
});

test("a skipped passage explanation is named by its passage in routes and skeletons", () => {
  const turns = [
    turn(0, null, { text: "Original", askedAt }),
    turn(1, 0, { kind: "selection", text: "osmosis", askedAt: askedAt + 1000 }),
    turn(2, 1, { text: "Why?", askedAt: askedAt + 2000 }),
  ];
  const request = { view: "tree", selected: [2] };
  const chronological = exportExplorationMarkdown({ ...fixture, turns, request });
  assert.match(chronological, /> Via 「Original」 › Explain “osmosis”\n/);
  const depthFirst = exportExplorationMarkdown({ ...fixture, turns, request, order: "depth-first" });
  assert.match(depthFirst, /> \[!question\] Explain “osmosis”\n\n\^qa-261212-153013-x7k\n/);
  assert.match(depthFirst, /> From \[\[#\^qa-261212-153013-x7k\|Explain “osmosis”\]\]/);
  // A fully exported explanation keeps the popup's title and shows its passage as the anchor.
  const full = exportExplorationMarkdown({ ...fixture, turns, request: { view: "answer", activeId: 2 } });
  assert.match(full, /> \[!question\] Explain this passage\n> From \[\[#\^qa-261212-153012-x7k\|Original\]\]\n>\n> > osmosis\n/);
});

test("hand-written ISO timestamps order turns and date their block IDs", () => {
  assert.equal(askedTime({ askedAt: new Date(askedAt).toISOString() }), askedAt);
  assert.equal(askedTime({ askedAt: "not a date" }), null);
  assert.equal(askedTime({}), null);
  assert.equal(blockId({ id: 4, askedAt: new Date(askedAt).toISOString() }, "x7k"), "qa-261212-153012-x7k");
});

test("a heading inside an Obsidian comment is not a link target", () => {
  const note = "# Methods\n%%\n# Draft\n%%\nThe passage";
  assert.equal(findSourceHeading(note, note.indexOf("The passage")), "Methods");
  assert.equal(findSourceHeading("# A\n%% # B %% text", 12), "A");
});

test("the root offset falls back to a unique passage and distrusts a stale line", () => {
  const note = "# One\nAlpha beta\n\n## Two\nGamma delta";
  // Reading view records no line: a passage that occurs once is found by search.
  assert.equal(rootOffsetFor(note, { startLine: null, startColumn: null, lineOrigin: "capture" }, "Gamma delta"), note.indexOf("Gamma"));
  // A captured line that no longer holds the passage is not trusted.
  assert.equal(rootOffsetFor(note, { startLine: 2, startColumn: 0, lineOrigin: "capture" }, "Gamma delta"), note.indexOf("Gamma"));
  // A captured line that still holds it is (a CRLF note never matches capture offsets).
  assert.equal(rootOffsetFor(note, { startLine: 5, startColumn: 0, lineOrigin: "capture" }, "Gamma delta"), note.indexOf("Gamma"));
  assert.equal(rootOffsetFor(note, { startLine: 2, startColumn: 6, lineOrigin: "current" }, "beta"), note.indexOf("beta"));
  // Ambiguous or missing passages give a file-level backlink.
  assert.equal(rootOffsetFor("a x\na x", null, "a x"), null);
  assert.equal(rootOffsetFor(note, null, "absent"), null);
  assert.equal(rootOffsetFor(null, null, "Gamma"), null);
});

test("a multi-line passage is matched whole before its first line", () => {
  const note = "# A\nSame start\nends in A\n\n# B\nSame start\nends in B\n";
  const passage = "Same start\nends in B";
  // A stale line whose first line still matches is not trusted: the whole
  // passage is found once, in B.
  const stale = { startLine: 2, startColumn: 0, lineOrigin: "capture" };
  assert.equal(rootOffsetFor(note, stale, passage), note.indexOf(passage));
  assert.equal(findSourceHeading(note, rootOffsetFor(note, stale, passage)), "B");
  // A first line shared by both sections, with no whole match, cannot pick one.
  assert.equal(rootOffsetFor(note, null, "Same start\nrendered differently"), null);
  // A unique first line still places a passage the editor rendered differently.
  assert.equal(rootOffsetFor(note, null, "ends in B\nrendered differently"), note.indexOf("ends in B"));
});

test("a %% inside code neither opens nor closes a comment", () => {
  const fenced = "# A\n```c\nprintf(\"%%\");\n```\n# B\nThe passage";
  assert.equal(findSourceHeading(fenced, fenced.indexOf("The passage")), "B");
  const inline = "# A\nUse `%%` here.\n# B\nThe passage";
  assert.equal(findSourceHeading(inline, inline.indexOf("The passage")), "B");
  // A real comment around code still hides the heading inside it.
  const around = "# A\n%%\n# Draft\n`%%`\n%%\nThe passage";
  assert.equal(findSourceHeading(around, around.indexOf("The passage")), "A");
});

test("a passage selected with LF breaks is found whole in a CRLF note", () => {
  const note = "# A\r\nSame start\r\nends in A\r\n\r\n# B\r\nSame start\r\nends in B\r\n";
  const offset = rootOffsetFor(note, null, "Same start\nends in B");
  assert.equal(offset, note.indexOf("Same start\r\nends in B"));
  assert.equal(findSourceHeading(note, offset), "B");
  // A recorded line still holding the passage is trusted across break styles.
  assert.equal(rootOffsetFor(note, { startLine: 6, startColumn: 0, lineOrigin: "capture" }, "Same start\nends in B"), offset);
  // Overlapping occurrences count as two, and regex characters are literal.
  assert.equal(rootOffsetFor("aaa", null, "aa"), null);
  assert.equal(rootOffsetFor("a (b) [c]*\nx", null, "(b) [c]*"), 2);
});

test("a CRLF break is one line break, and long passages are searched without limits", () => {
  const note = "# A\r\nsame\r\nnext\r\n\r\n# B\r\nsame\r\n\r\nnext\r\n";
  const passage = "same\n\nnext";
  const inB = note.indexOf("same\r\n\r\nnext");
  assert.equal(rootOffsetFor(note, null, passage), inB);
  // A stale line pointing at A does not hold the passage once breaks count once.
  assert.equal(rootOffsetFor(note, { startLine: 2, startColumn: 0, lineOrigin: "capture" }, passage), inB);
  const long = "中".repeat(40000);
  assert.equal(rootOffsetFor(`# H\n${long}\n`, null, long), 4);
  const many = Array.from({ length: 5000 }, (_, index) => `l${index}`).join("\n");
  assert.equal(rootOffsetFor(`# H\r\n${many.replaceAll("\n", "\r\n")}`, null, many), 5);
});
