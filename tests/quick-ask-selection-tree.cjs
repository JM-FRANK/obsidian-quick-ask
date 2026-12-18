// quick-ask-suite: portable
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { createSelectionHistory } = require("../src/quick-ask/selection-state");
const { layoutExplorationTree, layoutHistory, treeGeometry, NODE_WIDTH, NODE_HEIGHT } = require("../src/quick-ask/selection-tree");

const byId = layout => new Map(layout.nodes.map(node => [node.id, node]));

function complete(history, id) {
  history.get(id).status = "completed";
}

test("a single explanation is one node in one slot", () => {
  const layout = layoutExplorationTree(0, () => []);
  assert.deepEqual(layout, { nodes: [{ id: 0, parentId: null, depth: 0, slot: 0 }], slots: 1, depth: 1 });
});

test("leaves take consecutive slots and parents center over their children", () => {
  const children = { 0: [1, 2], 1: [3, 4, 5], 2: [], 3: [], 4: [], 5: [] };
  const layout = layoutExplorationTree(0, id => children[id]);
  const nodes = byId(layout);
  assert.deepEqual(layout.nodes.map(node => node.id), [0, 1, 3, 4, 5, 2], "pre-order is the keyboard order");
  assert.deepEqual([3, 4, 5, 2].map(id => nodes.get(id).slot), [0, 1, 2, 3]);
  assert.equal(nodes.get(1).slot, 1);
  assert.equal(nodes.get(0).slot, 2);
  assert.equal(layout.slots, 4);
  assert.equal(layout.depth, 3);
  assert.equal(nodes.get(4).parentId, 1);
});

test("a deep chain stays in one column", () => {
  const layout = layoutExplorationTree(0, id => (id < 4 ? [id + 1] : []));
  assert.deepEqual(layout.nodes.map(node => [node.depth, node.slot]), [[0, 0], [1, 0], [2, 0], [3, 0], [4, 0]]);
  assert.equal(layout.slots, 1);
  assert.equal(layout.depth, 5);
});

test("siblings that quote the same passage sit together, in first-explored order", () => {
  const history = createSelectionHistory("Original passage");
  complete(history, 0);
  const first = { text: "alpha", offset: 0 };
  const second = { text: "beta", offset: 10 };
  const a1 = history.followUp(0, "selection", "alpha", first);
  const b1 = history.followUp(0, "question", "Why beta?", second);
  const whole = history.followUp(0, "question", "Summarize", null);
  const a2 = history.followUp(0, "question", "More on alpha?", first);
  const layout = layoutHistory(history);
  assert.equal(history.size(), 5);
  assert.deepEqual(layout.nodes.map(node => node.id), [0, a1.id, a2.id, b1.id, whole.id]);
  assert.deepEqual(layout.nodes.slice(1).map(node => node.slot), [0, 1, 2, 3]);
  assert.equal(byId(layout).get(0).slot, 1.5);
});

test("geometry places levels top-down and sizes the canvas to the tree", () => {
  const layout = layoutExplorationTree(0, id => (id === 0 ? [1, 2] : []));
  const geometry = treeGeometry(layout);
  const [root, left, right] = layout.nodes.map(geometry.position);
  assert.equal(left.top, right.top);
  assert.ok(left.top >= root.top + NODE_HEIGHT, "children sit below their parent");
  assert.ok(right.left >= left.left + NODE_WIDTH, "siblings never overlap");
  assert.equal(root.left, (left.left + right.left) / 2);
  assert.equal(geometry.width, right.left + NODE_WIDTH + left.left);
  assert.equal(geometry.height, left.top + NODE_HEIGHT + root.top);
});

function chain(depth) {
  const history = createSelectionHistory("Original passage");
  for (let id = 0; id < depth; id++) {
    complete(history, id);
    history.followUp(id, "question", `Question ${id + 1}`, null);
  }
  return history;
}

test("a follow-up chain far deeper than the call stack lays out without recursing", () => {
  const layout = layoutExplorationTree(0, id => (id < 99_999 ? [id + 1] : []));
  assert.equal(layout.nodes.length, 100_000);
  assert.equal(layout.depth, 100_000);
  assert.equal(layout.slots, 1);
  assert.ok(layout.nodes.every(node => node.slot === 0));
});

test("a 3,000-answer history chain lays out and reads its path from the root", () => {
  const history = chain(3_000);
  const layout = layoutHistory(history);
  assert.equal(layout.nodes.length, 3_001);
  assert.equal(layout.depth, 3_001);
  const path = history.ancestors(3_000);
  assert.equal(path.length, 3_001);
  assert.deepEqual([path[0].id, path[1].id, path.at(-1).id], [0, 1, 3_000]);
});

test("the one-pass child index orders children exactly like the branch lists", () => {
  const history = createSelectionHistory("Original passage");
  const passages = [{ text: "a", offset: 0 }, { text: "b", offset: 4 }, null];
  let seed = 7;
  const next = () => (seed = (seed * 48271) % 2147483647);
  for (let count = 0; count < 200; count++) {
    const parentId = next() % history.size();
    complete(history, parentId);
    const quote = passages[next() % passages.length];
    history.followUp(parentId, quote ? "selection" : "question", `Turn ${count}`, quote);
  }
  const expected = [];
  const stack = [0];
  while (stack.length) {
    const id = stack.pop();
    expected.push(id);
    const children = history.groups(id).flatMap(group => group.turns.map(turn => turn.id));
    for (let index = children.length - 1; index >= 0; index--) stack.push(children[index]);
  }
  assert.deepEqual(layoutHistory(history).nodes.map(node => node.id), expected);
});

test("a follow-up asked before is found by parent, kind, text and quoted passage", () => {
  const history = createSelectionHistory("Original passage");
  complete(history, 0);
  const quote = { text: "alpha", offset: 0 };
  const whole = history.followUp(0, "question", "What does it mean?", null);
  const quoted = history.followUp(0, "question", "What does it mean?", quote);
  const explained = history.followUp(0, "selection", "alpha", quote);
  complete(history, whole.id);
  const nested = history.followUp(whole.id, "question", "What does it mean?", null);

  assert.equal(history.askedFollowUp(0, "question", "What does it mean?"), whole);
  assert.equal(history.askedFollowUp(0, "question", "  What does it mean?\n"), whole, "surrounding whitespace is ignored");
  assert.equal(history.askedFollowUp(0, "question", "What does it mean?", { ...quote }), quoted, "the quoted passage must match");
  assert.equal(history.askedFollowUp(0, "selection", "alpha", quote), explained);
  assert.equal(history.askedFollowUp(0, "question", "alpha", quote), null, "the kind must match");
  assert.equal(history.askedFollowUp(0, "question", "What does it mean?", { text: "alpha", offset: 9 }), null);
  assert.equal(history.askedFollowUp(whole.id, "question", "What does it mean?"), nested, "only the given parent's children count");
  assert.equal(history.askedFollowUp(nested.id, "question", "What does it mean?"), null);
  assert.equal(history.askedFollowUp(0, "question", "Something else?"), null);
});

test("a repeated follow-up opens its most useful attempt, the latest among equals", () => {
  const history = createSelectionHistory("Original passage");
  complete(history, 0);
  const ask = () => history.followUp(0, "question", "Why?", null);
  const failed = ask();
  failed.status = "failed";
  assert.equal(history.askedFollowUp(0, "question", "Why?"), failed, "a lone failed attempt still opens, where it can be retried");
  const stopped = ask();
  stopped.status = "stopped";
  assert.equal(history.askedFollowUp(0, "question", "Why?"), stopped);
  const running = ask();
  assert.equal(running.status, "new");
  assert.equal(history.askedFollowUp(0, "question", "Why?"), running);
  const completed = ask();
  completed.status = "completed";
  const failedAgain = ask();
  failedAgain.status = "failed";
  assert.equal(history.askedFollowUp(0, "question", "Why?"), completed, "a later failure never hides a completed answer");
  const completedAgain = ask();
  completedAgain.status = "completed";
  assert.equal(history.askedFollowUp(0, "question", "Why?"), completedAgain, "the latest of equal attempts wins");
});

test("the tree hint explains lighter ancestors only once some are implied", () => {
  const { t } = require("../src/quick-ask/i18n");
  const { treeHint } = require("../src/quick-ask/selection-tree");
  const en = (key, variables) => t("en", key, variables);
  assert.equal(treeHint(en, { selected: 0, implied: 0, mac: false }), t("en", "explore.tree.hint"));
  assert.equal(treeHint(en, { selected: 0, implied: 0, mac: true }), t("en", "explore.tree.hintMac"));
  assert.equal(treeHint(en, { selected: 2, implied: 0 }), "2 selected · Esc to clear");
  assert.equal(treeHint(en, { selected: 3, implied: 2 }), "3 selected · 2 light: question only · Esc to clear");
  assert.equal(treeHint((key, variables) => t("zh-CN", key, variables), { selected: 3, implied: 2 }),
    "已选 3 个 · 浅色 2 个只导出问题 · Esc 清除");
});
