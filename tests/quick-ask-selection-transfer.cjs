// quick-ask-suite: portable
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { EditorState } = require("@codemirror/state");
const { captureFromState } = require("../src/quick-ask/drag-source");
const { freezeConversation } = require("../src/quick-ask/selection-conversation-source");
const { restoredDraft } = require("../src/quick-ask/session-editing");
const { resolveExportScope } = require("../src/quick-ask/selection-note-export");
const { createSelectionHistory } = require("../src/quick-ask/selection-state");
const { newExplorationSessionConfig, explorationSessionPlan, adoptionFallback, captureExploration, prepareExploration, explorationTurnCount } = require("../src/quick-ask/selection-transfer");
const { createPendingContext, addExploration, removeExplorations } = require("../src/quick-ask/pending-context");
const { createConversation } = require("../src/quick-ask/conversation");
const { createContextTracker } = require("../src/quick-ask/tracking");
const { conversationFromRecords } = require("../src/quick-ask/conversation-messages");
const { QuickAskSessionStore, replayRecords } = require("../src/quick-ask/sessions");
const { buildExport, parseExport } = require("../src/quick-ask/portability");
const { messageText } = require("../src/quick-ask/protocol");
const { recoverSubmittedDraft } = require("../src/quick-ask/submission-state");

const PATH = "Notes/Context & decay.md";
const PASSAGE = "relaxation time";
const NOTE = "# Model\nOther note details.\nThe relaxation time controls decay.";

function explore() {
  const from = NOTE.indexOf(PASSAGE);
  const state = EditorState.create({ doc: NOTE }).update({ selection: { anchor: from + PASSAGE.length, head: from } }).state;
  const { to, startLine, startColumn } = captureFromState({ state, info: { file: { path: PATH } } });
  const history = createSelectionHistory(PASSAGE, null, { from, to, startLine, startColumn });
  const root = Object.assign(history.active, { status: "completed", answer: "It sets the relaxation rate.", reasoning: "hidden reasoning",
    suggestions: ["hidden suggestion"], draft: "hidden draft" });
  const sibling = history.followUp(root.id, "question", "Not on this branch");
  sibling.status = "running";
  const second = Object.assign(history.followUp(root.id, "question", "Why does that rate matter?", { text: "relaxation rate" }),
    { status: "completed", answer: "It controls approach to equilibrium." });
  const third = history.followUp(second.id, "selection", "equilibrium", { text: "equilibrium" });
  const snapshotPosition = { startLine, startColumn, startUnit: 2, lineOrigin: "current" };
  function capture(request = { view: "answer", activeId: third.id }) {
    const { turns } = history.view();
    return captureExploration(PATH, turns, resolveExportScope(turns, request), snapshotPosition);
  }
  return { history, root, second, third, capture };
}

function transfer() {
  const fixture = explore();
  Object.assign(fixture.third, { status: "completed", answer: "The stationary state." });
  return prepareExploration(fixture.capture(), NOTE);
}

test("transfers only the selected branch and identifies the answer supplying each quote", () => {
  const prepared = transfer();
  assert.equal(prepared.turns.length, 3);
  assert.deepEqual(prepared.turns.map(turn => turn.question), [null, "Why does that rate matter?", null]);
  assert.match(prepared.text, /^Selection Exploration.*read-text-file if you need it\.\n\n<quick_ask_context>/s);
  assert.match(prepared.text, /<context_file_reference path="Notes\/Context &amp; decay.md" \/>/);
  assert.match(prepared.text, /<context_selection .*start_line="3" start_unit="2" line_origin="current">\n3 \| relaxation time/);
  assert.match(prepared.text, /<answer_quote turn="1">relaxation rate<\/answer_quote>\nWhy does that rate matter\?/);
  assert.match(prepared.text, /<answer_quote turn="2">equilibrium<\/answer_quote>\nExplain the selected text\./);
  assert.doesNotMatch(prepared.text, /Other note details|hidden|Not on this branch|<context_file /);
});

test("unfinished tips never block completed ancestors or contribute partial answers", () => {
  const f = explore();
  for (const status of ["new", "running", "stopped", "failed"]) {
    for (const answer of ["", "Partial"]) {
      Object.assign(f.third, { status, answer });
      const prepared = prepareExploration(f.capture(), NOTE);
      assert.equal(prepared.turns.length, 2);
      assert.doesNotMatch(JSON.stringify(prepared), /Partial|answer interrupted|answer incomplete|parent=|skeleton/);
      assert.equal(f.capture({ view: "tree", selected: [f.third.id] }), null);
    }
  }
});

function branches() {
  const f = explore();
  Object.assign(f.third, { status: "completed", answer: "Left answer" });
  const other = f.history.followUp(0, "question", "Other branch");
  Object.assign(other, { status: "completed", answer: "Other answer" });
  const right = f.history.followUp(f.second.id, "question", "What about <rates>?", { text: "approach & decay" });
  Object.assign(right, { status: "completed", answer: "Right answer" });
  f.history.select(0);
  return { ...f, right, captureTree: selected => f.capture({ view: "tree", selected }) };
}

function treeTransfer() {
  return prepareExploration(branches().captureTree([5, 4]), NOTE);
}

test("tree scopes include only completed answers, even with a running sibling or a different active turn", () => {
  const f = branches();
  const whole = f.captureTree([]);
  assert.equal(explorationTurnCount(whole.turns), 5);
  assert.deepEqual(whole.turns.map(turn => turn.parent), [undefined, 1, 2, 1, 2]);
  assert.ok(whole.turns.every(turn => !turn.skeleton));
  assert.match(prepareExploration(whole, NOTE).text, /<turn index="4" parent="1">\n<user>\nOther branch/);
  const deep = f.captureTree([f.third.id]);
  assert.deepEqual(deep.turns.map(turn => turn.skeleton), [true, true, undefined]);
  assert.equal(explorationTurnCount(deep.turns), 1);
  const gap = f.captureTree([f.third.id, f.root.id]);
  assert.deepEqual(gap.turns.map(turn => turn.parent), [undefined, 1, 2]);
  assert.equal(explorationTurnCount(gap.turns), 2);
  assert.match(prepareExploration(gap, NOTE).text, /parent attribute/);
  const full = f.captureTree([f.third.id, f.root.id, f.second.id]);
  assert.deepEqual(prepareExploration(full, NOTE), prepareExploration(f.capture(), NOTE));
  assert.doesNotMatch(JSON.stringify(full), /parent|skeleton/);
});

test("sparse selections remap nonadjacent parents, including quotes from question-only ancestors", () => {
  const f = branches();
  // Supply the sibling of turn 2 as a second full node and keep 2 as a skeleton.
  const other = f.history.get(4);
  other.quote = { text: "sets" };
  const captured = f.captureTree([5, 4]);
  const prepared = prepareExploration(captured, NOTE);
  assert.deepEqual(prepared.turns, [
    { quote: PASSAGE, question: null, answer: "", skeleton: true },
    { quote: "relaxation rate", question: "Why does that rate matter?", answer: "", parent: 1, skeleton: true },
    { quote: "sets", question: "Other branch", answer: "Other answer", parent: 1 },
    { quote: "approach & decay", question: "What about <rates>?", answer: "Right answer", parent: 2 },
  ]);
  assert.equal(explorationTurnCount(prepared.turns), 2);
  assert.doesNotMatch(JSON.stringify(prepared), /hidden|sets the relaxation rate|controls approach|Left answer|Not on this branch|Other note details/);
  const intro = transfer().text.split("\n\n")[0].replace(
    "This is one branch of that tree, from the first question to the point where the user moved it here.",
    "This is what the user moved here from that tree. Each non-root turn's parent attribute identifies its parent by that turn's `turn index`. A turn without an answer is a node the user did not select, included only to show the path.");
  assert.equal(prepared.text, `${intro}

<quick_ask_context>
<context_file_reference path="Notes/Context &amp; decay.md" />
<context_exploration path="Notes/Context &amp; decay.md">
<turn index="1">
<user>
<context_selection path="Notes/Context &amp; decay.md" start_line="3" start_unit="2" line_origin="current">
3 | relaxation time
</context_selection>
Explain the selected text.
</user>
</turn>
<turn index="2" parent="1">
<user>
<answer_quote turn="1">relaxation rate</answer_quote>
Why does that rate matter?
</user>
</turn>
<turn index="3" parent="1">
<user>
<answer_quote turn="1">sets</answer_quote>
Other branch
</user>
<assistant>
Other answer
</assistant>
</turn>
<turn index="4" parent="2">
<user>
<answer_quote turn="2">approach & decay</answer_quote>
What about <rates>?
</user>
<assistant>
Right answer
</assistant>
</turn>
</context_exploration>
</quick_ask_context>`);
  assert.match(prepareExploration(captured, "").text, /line_origin="capture"/);
  f.right.kind = "selection";
  assert.match(prepareExploration(f.captureTree([4, 5]), NOTE).text,
    /<answer_quote turn="2">What about <rates>\?<\/answer_quote>\nExplain the selected text\./);
  f.second.kind = "selection";
  assert.match(prepareExploration(f.captureTree([4, 5]), NOTE).text,
    /<answer_quote turn="1">Why does that rate matter\?<\/answer_quote>\nExplain the selected text\.\n<\/user>\n<\/turn>/);
});

test("transfer recomputes a matching range and falls back to captured or unknown positions", () => {
  const f = explore();
  f.third.status = "failed";
  const branch = f.capture();
  const offset = branch.source.from;
  const edited = NOTE.slice(0, offset).replaceAll("\n", " ") + NOTE.slice(offset);
  assert.match(prepareExploration(branch, edited).text, /start_line="1" start_unit="6" line_origin="current"/);
  assert.match(prepareExploration(branch, NOTE.replace(PASSAGE, "different range") + PASSAGE).text,
    /start_line="3" start_unit="2" line_origin="capture"/);
  delete f.root.source;
  assert.match(prepareExploration(f.capture(), NOTE).text,
    /start_line="unknown" start_unit="unknown" line_origin="capture">\nrelaxation time\n/);

  // Questions always go out with the current renderer, so a transfer into an
  // older session uses the current selection attributes as well.
  const current = prepareExploration(branch, NOTE).text;
  assert.match(current, /start_line="3" start_unit="\d+" line_origin="current"/);
  assert.doesNotMatch(current, /start_column=/);
});

const sse = (event, data) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;

function response(protocol, call = false) {
  const text = "Continued answer";
  if (protocol === "anthropic-messages") {
    const events = [{ type: "message_start", message: { id: "msg" } },
      { type: "content_block_start", index: 0, content_block: { type: "text", text } },
      { type: "content_block_stop", index: 0 }, { type: "message_delta", delta: { stop_reason: "end_turn" } },
      { type: "message_stop" }];
    return { status: 200, body: events.map(event => sse(event.type, event)) };
  }
  if (protocol === "chat-completions") {
    const choices = call ? [{ index: 0, delta: { tool_calls: [{
      index: 0, id: "read", type: "function", function: { name: "read-text-file", arguments: JSON.stringify({ path: PATH }) },
    }] }, finish_reason: "tool_calls" }] : [{ index: 0, delta: { role: "assistant", content: text }, finish_reason: "stop" }];
    return { status: 200, body: [`data: ${JSON.stringify({ id: "chat", choices })}\n\n`, "data: [DONE]\n\n"] };
  }
  const output = call
    ? { type: "function_call", id: "fc_read", call_id: "read", name: "read-text-file", arguments: JSON.stringify({ path: PATH }), status: "completed" }
    : { type: "message", role: "assistant", content: [{ type: "output_text", text }] };
  return { status: 200, body: [
    sse("response.created", { response: { id: "response" } }),
    sse("response.output_item.done", { output_index: 0, item: output }),
    sse("response.completed", { response: { id: "response", output: [output] } }),
  ] };
}

async function setup(protocol, contextWindowTokens = 100000) {
  const files = new Map();
  let failInput = false;
  let enabled = true;
  const adapter = {
    remove: async path => files.delete(path), exists: async path => files.has(path), mkdir: async () => {},
    read: async path => files.get(path), write: async (path, text) => files.set(path, text),
    append: async (path, text) => {
      if (failInput && JSON.parse(text).kind === "history/input") throw new Error("Could not save accepted input");
      files.set(path, files.get(path) + text);
    },
    process: async (path, update) => files.set(path, update(files.get(path))),
    list: async () => ({ files: [...files.keys()].filter(path => path.endsWith(".jsonl")), folders: [] }),
  };
  const config = { baseUrl: "https://example.invalid/v1", secretId: "key", model: "model", protocol, contextWindowTokens };
  const scheduler = { now: () => Date.now(), delay: (ms, callback) => setTimeout(callback, ms), cancelDelay: clearTimeout,
    frame: callback => setTimeout(callback, 0), cancelFrame: clearTimeout };
  const store = new QuickAskSessionStore({ pluginData: { pluginDirectory: "plugin", dataAdapter: adapter }, scheduler });
  const { id } = await store.createSession({ config });
  const reads = [];
  const notes = new Map([[PATH, NOTE]]);
  const requests = [];
  const projections = [];
  const vault = { normalizePath: path => path, resolveRole: () => "markdown",
    async readText(path) { reads.push(path); return notes.get(path) ?? null; } };
  let respond = () => response(protocol);
  const network = { async fetch(url, options) { requests.push(JSON.parse(options.body)); return await respond(url); } };
  function open(sessionId) {
    const tracker = createContextTracker({ vault, onEvent: ({ kind, ...payload }) => void store.append(sessionId, kind, payload) });
    const runtime = createConversation({ sessionStore: store, tracker, isEnabled: () => enabled, getSettings: () => ({ quickAsk: config }),
      onSessionChange: (_id, projection) => projections.push(projection),
      environment: { vault, scheduler, secrets: { resolve: () => "fixture-key" }, network } });
    return { runtime, tracker };
  }
  const live = open(id);
  await live.runtime.load(id);
  return { ...live, open, id, store, network, requests, projections, reads, notes,
    setEnabled: value => { enabled = value; }, respond: value => { respond = value; }, failInput: value => { failInput = value; } };
}

test("new sidebar sessions inherit exploration connection and explicit effort through reload and export", async () => {
  const h = await setup("responses");
  h.respond(() => response("chat-completions"));
  const current = { systemProfileId: "role", systemProfileName: "Saved role", systemPrompt: "Existing prompt" };
  const connection = { protocol: "chat-completions", providerProfileId: "other", baseUrl: "https://other.invalid",
    model: "selected", secretId: "other-key", contextWindowTokens: 140000 };
  for (const reasoningEffort of ["none", "low", null]) {
    const config = newExplorationSessionConfig({}, current, { connection, reasoningEffort });
    assert.equal(config.model, "selected");
    assert.equal(config.systemPrompt, current.systemPrompt);
    const { id } = await h.store.createSession({ config });
    const parsed = await h.store.readLog(id);
    const backup = buildExport({ settings: {}, index: await h.store.loadIndex(), sessions: [{ id, ...parsed }] });
    const exported = backup.sessions[0].header.config;
    assert.equal(exported.reasoningEffort, reasoningEffort ?? undefined);
    const { runtime } = h.open(id);
    await runtime.load(id);
    assert.equal(runtime.reasoningEffort(id), reasoningEffort ?? "high");
    assert.equal((await runtime.send(id, "Continue")).status, "complete");
    assert.equal(h.requests.at(-1).model, connection.model);
    assert.equal(h.requests.at(-1).reasoning_effort, reasoningEffort ?? "high");
  }
  assert.equal(h.runtime.reasoningEffort(h.id), "high");
});

function inputMessages(protocol, body) {
  return (protocol === "responses" ? body.input : body.messages).filter(item => item.role === "user").map(messageText);
}

for (const protocol of ["responses", "chat-completions"]) {
  test(`${protocol}: only accepted transfers are saved, authorize the note, and survive replay and export`, async () => {
    const h = await setup(protocol);
    const staged = treeTransfer();
    const before = (await h.store.readLog(h.id)).records;
    const pending = addExploration(createPendingContext(), staged);
    const editDraft = { version: 1, composer: "Continue", pending, images: [] };
    assert.deepEqual((await h.store.readLog(h.id)).records, before);
    assert.deepEqual(h.tracker.allowlist(), []);

    h.respond(async () => {
      const log = await h.store.readLog(h.id);
      assert.doesNotMatch(JSON.stringify(log.records), /context_exploration|explorations/);
      assert.deepEqual(h.tracker.allowlist(), []);
      return { status: 400, text: async () => "Rejected before acceptance" };
    });
    const rejected = await h.runtime.send(h.id, "Continue", { explorations: pending.explorations, editDraft });
    assert.equal(rejected.status, "failed");
    assert.equal(rejected.accepted, false);
    const recovered = recoverSubmittedDraft({ composer: "", pending }, { draft: "Continue", pending });
    assert.deepEqual(recovered.pending.explorations, [staged]);
    assert.deepEqual(removeExplorations(recovered.pending, [staged]).explorations, []);
    assert.deepEqual(h.tracker.allowlist(), []);

    h.respond(() => response(protocol));
    const result = await h.runtime.send(h.id, "Continue", { explorations: recovered.pending.explorations, editDraft });
    assert.equal(result.status, "complete");
    assert.equal(result.accepted, true);
    assert.deepEqual(h.tracker.allowlist(), [PATH]);
    assert.deepEqual(h.tracker.contentAllowlist(), []);
    assert.deepEqual(h.tracker.trackedFiles(), []);
    assert.deepEqual(h.reads, []);
    assert.deepEqual(h.projections.findLast(value => value.kind === "accepted").explorations, [staged]);
    assert.deepEqual(inputMessages(protocol, h.requests.at(-1)).slice(-2), [staged.text, "Continue"]);
    const parsed = await h.store.readLog(h.id);
    assert.equal(parsed.version, protocol === "responses" ? 1 : 2);
    const records = parsed.records;
    const input = replayRecords(parsed).find(record => record.kind === "item/input");
    assert.ok(input.seq > records.find(record => record.kind === "turn/response-created").seq);
    assert.equal(messageText(input.payload.items[input.payload.explorations[0].index]), staged.text);
    const backup = parseExport(JSON.stringify(buildExport({
      settings: {}, index: await h.store.loadIndex(), sessions: [{ id: h.id, header: parsed.header, records }],
    })));
    assert.equal(backup.ok, true);
    const exported = backup.export.sessions[0];
    const copiedId = "imported";
    await h.store.importSession({ id: copiedId, header: exported.header, records: exported.records, title: parsed.title });
    const copy = h.open(copiedId);
    const replay = await copy.runtime.load(copiedId);
    const messages = conversationFromRecords(replay.parsed.records);
    const at = messages.findIndex(entry => entry.kind === "exploration");
    assert.deepEqual(messages[at].turns, staged.turns);
    assert.equal(messages[at + 1].text, "Continue");
    assert.deepEqual(copy.tracker.allowlist(), [PATH]);
    assert.deepEqual(copy.tracker.contentAllowlist(), []);
    assert.deepEqual(copy.tracker.trackedFiles(), []);
    await copy.runtime.send(copiedId, "Next question");
    assert.equal(inputMessages(protocol, h.requests.at(-1)).filter(text => text === staged.text).length, 1);

    const withdrawn = await h.runtime.withdraw(h.id);
    assert.equal(withdrawn.status, "committed");
    assert.deepEqual(withdrawn.draft.pending.explorations, [staged]);
    assert.deepEqual(h.tracker.allowlist(), []);
    assert.ok(!conversationFromRecords((await h.store.readLog(h.id)).records).some(entry => entry.kind === "exploration"));
  });

  test(`${protocol}: reading a transferred note creates a visible baseline and later a diff`, async () => {
    const h = await setup(protocol);
    let first = true;
    h.respond(() => {
      if (!first) return response(protocol);
      first = false;
      return response(protocol, true);
    });
    assert.equal((await h.runtime.send(h.id, "Read the note", { explorations: [transfer()] })).status, "complete");
    assert.deepEqual(h.reads, [PATH]);
    assert.deepEqual(h.tracker.contentAllowlist(), [PATH]);
    assert.equal(h.tracker.trackedFiles()[0].observedRawText, NOTE);
    const replay = h.open(h.id);
    await replay.runtime.load(h.id);
    assert.equal(replay.tracker.trackedFiles()[0].observedRawText, NOTE);
    h.notes.set(PATH, NOTE + "\nA real edit.");
    replay.tracker.modifiedFile(PATH);
    assert.equal((await replay.runtime.send(h.id, "See the edit")).status, "complete");
    assert.ok(inputMessages(protocol, h.requests.at(-1)).some(text => /<context_diff .*>[\s\S]*\+A real edit\./.test(text)));

    replay.tracker.removedFile(PATH);
    await h.store.tails.get(h.id);
    replay.tracker.authorizeExploration(PATH);
    assert.equal(replay.tracker.applyFullFileResult(PATH, NOTE).tracked, false);
    assert.deepEqual(replay.tracker.trackedFiles(), []);
  });

  test(`${protocol}: a transfer that exceeds context capacity does not become canonical`, async () => {
    const h = await setup(protocol, 40000);
    const staged = treeTransfer();
    staged.text += " A unique context phrase that is still expensive.".repeat(30000);
    const result = await h.runtime.send(h.id, "Continue", { explorations: [staged] });
    assert.equal(result.blocked, true);
    assert.equal(h.requests.length, 0);
    assert.deepEqual(h.tracker.allowlist(), []);
    assert.equal((await h.store.readLog(h.id)).records.some(record => record.kind === "history/input" || record.kind === "item/input"), false);
  });

  test(`${protocol}: a failed accepted-input write grants no access and leaves the transfer retryable`, async () => {
    const h = await setup(protocol);
    const staged = treeTransfer();
    h.failInput(true);
    h.respond(() => response(protocol, true));
    const result = await h.runtime.send(h.id, "Continue", { explorations: [staged] });
    assert.equal(result.status, "failed");
    assert.equal(result.accepted, false);
    assert.equal(result.error.message, "Could not save accepted input");
    assert.deepEqual(h.runtime.snapshot(h.id).items, []);
    assert.deepEqual(h.tracker.allowlist(), []);
    assert.deepEqual(h.reads, []);
    h.failInput(false);
    h.respond(() => response(protocol));
    assert.equal((await h.runtime.send(h.id, "Continue", { explorations: [staged] })).status, "complete");
    assert.deepEqual(h.tracker.allowlist(), [PATH]);
    assert.equal(inputMessages(protocol, h.requests.at(-1)).filter(text => text === staged.text).length, 1);
  });

  test(`${protocol}: multiple transfers survive withdrawal, resend and a model switch exactly once`, async () => {
    const h = await setup(protocol);
    const explorations = [treeTransfer(), transfer()];
    const pending = explorations.reduce(addExploration, createPendingContext());
    const editDraft = { version: 1, composer: "Continue", pending, images: [] };
    assert.equal((await h.runtime.send(h.id, "Continue", { explorations, editDraft })).status, "complete");
    const withdrawn = await h.runtime.withdraw(h.id);
    assert.deepEqual(withdrawn.draft.pending.explorations, explorations);
    assert.deepEqual(h.tracker.allowlist(), []);
    const copy = h.open(h.id);
    await copy.runtime.load(h.id);
    assert.equal((await copy.runtime.send(h.id, "Again", { explorations: withdrawn.draft.pending.explorations })).status, "complete");
    assert.deepEqual(copy.tracker.allowlist(), [PATH]);
    assert.equal((await copy.runtime.configure(h.id, { model: "other" })).status, "committed");
    assert.equal((await copy.runtime.send(h.id, "Next")).status, "complete");
    assert.equal(h.requests.at(-1).model, "other");
    assert.deepEqual(inputMessages(protocol, h.requests.at(-1)).filter(text => text.includes("<context_exploration")),
      explorations.map(entry => entry.text));
  });
}

test("an ordinary turn keeps its accepted input in memory when the input write fails", async () => {
  const h = await setup("responses");
  h.failInput(true);
  const result = await h.runtime.send(h.id, "Plain question");
  assert.equal(result.status, "complete");
  const items = h.runtime.snapshot(h.id).items;
  const question = items.findIndex(item => item.role === "user" && messageText(item) === "Plain question");
  assert.ok(question >= 0);
  assert.ok(items.findIndex(item => item.role === "assistant") > question);
});

test("a dropped exploration adopts its connection and effort only in a session without questions", () => {
  const connection = { providerProfileId: "p2", providerProfileName: "Second", providerSearchMode: "mixed",
    baseUrl: "https://b.example", secretId: "key-b", protocol: "responses", model: "m2", contextWindowTokens: 100000,
    systemPrompt: "exploration default role", systemProfileId: "reader", language: "en", createdAt: null };
  const blank = { records: [
    { kind: "session/configured", payload: { config: {} } },
    { kind: "session/renamed", payload: { title: "Renamed" } },
  ] };
  const plan = explorationSessionPlan(blank, { connection, reasoningEffort: "low" });
  assert.equal(plan.adopt, true);
  // Only connection fields move over: the session keeps its role and language.
  assert.deepEqual(plan.patch, { providerProfileId: "p2", providerProfileName: "Second", providerSearchMode: "mixed",
    baseUrl: "https://b.example", secretId: "key-b", protocol: "responses", model: "m2", contextWindowTokens: 100000, reasoningEffort: "low" });
  // The provider default resets a manual effort to the sidebar's default, as in a new session.
  assert.equal(explorationSessionPlan(blank, { connection, reasoningEffort: null }).patch.reasoningEffort, "high");
  // A session with a question keeps its own model.
  const used = { records: [...blank.records, { kind: "turn/started", payload: {} }] };
  assert.deepEqual(explorationSessionPlan(used, { connection, reasoningEffort: "low" }), { adopt: false });
  assert.deepEqual(explorationSessionPlan(blank, undefined), { adopt: false });
});

test("a busy session keeps its connection and an incompatible one gives way to a new session", () => {
  assert.equal(adoptionFallback({ status: "committed" }), "adopted");
  // Busy means a question is being prepared or answered: the branch joins as is.
  assert.equal(adoptionFallback({ status: "busy" }), "append");
  assert.equal(adoptionFallback({ status: "failed", error: { code: "HISTORY_INCOMPATIBLE" } }), "new-session");
  for (const code of ["SESSION_EDIT", "SESSION_RELOAD"]) assert.equal(adoptionFallback({ status: "failed", error: { code } }), "failed");
  assert.equal(adoptionFallback(undefined), "failed");
});

test("a reserved send blocks edits and other sends until the reservation is released", async () => {
  const h = await setup("responses");
  const patch = { model: "other-model" };
  const reservation = h.runtime.reserveSend(h.id);
  // One send per session: a second sidebar is refused before it stages anything.
  assert.equal(h.runtime.reserveSend(h.id), null);
  assert.equal(h.runtime.canEdit(h.id), false);
  assert.equal((await h.runtime.configure(h.id, patch)).status, "busy");
  assert.equal((await h.runtime.send(h.id, "Another question")).status, "busy");
  assert.equal((await h.runtime.compactNow(h.id)).status, "busy");
  // The reserved send goes out with the connection it was asked with.
  assert.equal((await h.runtime.send(h.id, "Question", { reservation })).status, "complete");
  assert.equal(h.requests.length, 1);
  assert.equal(h.requests.at(-1).model, "model");
  reservation.release();
  reservation.release();
  assert.equal(h.runtime.canEdit(h.id), true);
  assert.equal((await h.runtime.configure(h.id, patch)).status, "committed");
});

test("Stop while a send is staging keeps the request from going out", async () => {
  const h = await setup("responses");
  const reservation = h.runtime.reserveSend(h.id);
  assert.equal(await h.runtime.stop(h.id), true);
  assert.deepEqual(await h.runtime.send(h.id, "Question", { reservation }), { status: "stopped", accepted: false });
  assert.equal(h.requests.length, 0);
  reservation.release();
  assert.notEqual(h.runtime.reserveSend(h.id), null);
});

test("suspension cancels a staged send even when file preparation finishes after re-enabling", async () => {
  const h = await setup("responses");
  const reservation = h.runtime.reserveSend(h.id);
  h.setEnabled(false);
  h.runtime.suspend();
  h.setEnabled(true);
  assert.equal(reservation.controller.signal.aborted, true);
  assert.deepEqual(await h.runtime.send(h.id, "Old question", { reservation }), { status: "stopped", accepted: false });
  assert.equal(h.requests.length, 0);
  reservation.release();
  assert.equal((await h.runtime.send(h.id, "New question")).status, "complete");
});

test("waiting for a stopped staging send includes the owner's draft cleanup and release", async () => {
  const h = await setup("responses");
  const reservation = h.runtime.reserveSend(h.id);
  await h.runtime.stop(h.id);
  let finished = false;
  const waiting = h.runtime.waitForTurn(h.id).then(() => { finished = true; });
  await h.runtime.send(h.id, "Question", { reservation });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(finished, false);
  reservation.release();
  await waiting;
  assert.equal(finished, true);
});

test("a reservation exposes the current staged entry without masking a finished turn", async () => {
  const h = await setup("responses");
  const snapshot = () => h.runtime.snapshot(h.id);
  assert.equal(snapshot().stagedEntry, null);
  const reservation = h.runtime.reserveSend(h.id);
  assert.equal(snapshot().status, "running");
  const entry = { role: "user", text: "Question" };
  reservation.stagedEntry = entry;
  assert.equal(snapshot().stagedEntry, entry);
  const refreshed = { ...entry, selections: [{ path: PATH, text: PASSAGE }] };
  reservation.stagedEntry = refreshed;
  h.respond(() => {
    assert.equal(snapshot().status, "running");
    assert.equal(snapshot().stagedEntry, refreshed);
    return response("responses");
  });
  assert.equal((await h.runtime.send(h.id, entry.text, { reservation })).status, "complete");
  assert.equal(snapshot().status, "complete");
  assert.equal(snapshot().stagedEntry, refreshed);
  reservation.release();
  assert.equal(snapshot().stagedEntry, null);
  assert.equal(snapshot().status, "complete");
  const next = h.runtime.reserveSend(h.id);
  assert.equal(snapshot().status, "running");
  next.release();
  assert.equal(snapshot().status, "complete");
});

test("adopted connection and effort are replayed together in a fresh runtime", async () => {
  const h = await setup("responses");
  for (const effort of ["none", null]) {
    const config = { ...h.runtime.snapshot(h.id).config, reasoningEffort: "low" };
    const { id } = await h.store.createSession({ config });
    const { runtime } = h.open(id);
    await runtime.load(id);
    const plan = explorationSessionPlan(await h.store.readLog(id), { connection: { ...config, model: "adopted" }, reasoningEffort: effort });
    assert.equal((await runtime.configure(id, plan.patch)).status, "committed");
    const fresh = h.open(id).runtime;
    await fresh.load(id);
    assert.equal(fresh.reasoningEffort(id), effort ?? "high");
    assert.equal((await fresh.send(id, "Question")).status, "complete");
    assert.equal(h.requests.at(-1).model, "adopted");
    assert.equal(h.requests.at(-1).reasoning.effort, effort ?? "high");
  }
});

// Exercise send ownership with plain draft data. No renderer or editor is mounted.
function submissionView(h) {
  const { QuickAskView } = require("../src/quick-ask/view");
  const noop = () => {};
  const view = new QuickAskView(null, {
    environment: { ui: { notice: noop } }, getSettings: () => ({}), t: (_settings, key) => key, conversation: h.runtime,
  });
  return Object.assign(view, {
    activeSessionId: h.id, loadingSessions: false, mounted: true,
    composer: { text: "Question", getDraft() { return this.text; }, setDraft(value) { this.text = value; } },
    conversationRenderer: { resetLive: noop, settleReasoning: noop },
    renderPending: noop, renderConversation: noop, renderSendButton: noop, scheduleFollow: noop,
    refreshPendingFiles: noop, refreshTokenFacts: noop, stagedMutations: async () => [],
  });
}

test("an exception after the composer is cleared restores the draft and releases the session", async () => {
  const h = await setup("responses");
  const view = submissionView(h);
  view.renderPending = () => {
    view.renderPending = () => {};
    throw new Error("Staging failed");
  };
  assert.equal((await view.send()).status, "failed");
  assert.equal(view.sending, false);
  assert.equal(view.streaming, null);
  assert.equal(view.composer.text, "Question");
  assert.equal(view.drafts.get(h.id).composer, "Question");
  assert.deepEqual(view.messages, []);
  assert.equal(h.runtime.canEdit(h.id), true);
  assert.equal(h.requests.length, 0);
});

test("a staging cancellation restores an untouched draft and creates no retry", async () => {
  const h = await setup("responses");
  const view = submissionView(h);
  for (const newer of ["", "Next draft"]) {
    view.composer.setDraft("Question");
    let finishRead;
    view.stagedMutations = () => new Promise(resolve => { finishRead = resolve; });
    const sending = view.send();
    const entry = view.messages.at(-1);
    assert.equal(h.runtime.snapshot(h.id).stagedEntry, entry);
    view.composer.setDraft(newer);
    await h.runtime.stop(h.id);
    finishRead([{ kind: "selection", path: PATH, text: PASSAGE }]);
    const result = await sending;
    assert.deepEqual(result, { status: "stopped", accepted: false });
    assert.equal(view.composer.text, newer || "Question");
    assert.equal(view.drafts.get(h.id).failedSubmission, null);
    assert.equal(view.streaming, null);
    assert.equal(view.lastSubmission, null);
    assert.deepEqual(view.messages, []);
  }
});

test("finishing a send away from its session leaves the displayed reservation alone", async () => {
  const h = await setup("responses");
  const view = submissionView(h);
  const { id: other } = await h.store.createSession({ config: h.runtime.snapshot(h.id).config });
  await h.runtime.load(other);
  const reads = [];
  view.stagedMutations = () => new Promise(resolve => reads.push(resolve));
  const first = view.send();
  const original = h.runtime.snapshot(h.id).stagedEntry;
  view.activeSessionId = other;
  view.messages = [];
  view.composer.setDraft("Other question");
  assert.equal(view.sending, false);
  const second = view.send();
  assert.equal(view.sending, true);
  h.respond(() => {
    const refreshed = h.runtime.snapshot(h.id).stagedEntry;
    assert.notEqual(refreshed, original);
    assert.deepEqual(refreshed.selections, [{ path: PATH, text: PASSAGE }]);
    return response("responses");
  });
  reads[0]([{ kind: "selection", path: PATH, text: PASSAGE }]);
  assert.equal((await first).status, "complete");
  assert.equal(view.sending, true);
  assert.equal(h.runtime.snapshot(other).stagedEntry, view.messages[0]);
  await h.runtime.stop(other);
  reads[1]([]);
  await second;
  assert.equal(view.sending, false);
});

test("reloading a session while its send stages keeps the staged files", async () => {
  const h = await setup("responses");
  const reservation = h.runtime.reserveSend(h.id);
  h.tracker.replacePending({ references: [PATH], selections: [] });
  await h.runtime.load(h.id);
  assert.equal((await h.runtime.recover(h.id)).status, "running");
  assert.equal((await h.runtime.send(h.id, "Question", { reservation })).status, "complete");
  reservation.release();
  assert.ok(JSON.stringify(h.requests.at(-1)).includes("The relaxation time controls decay."));
});

test("a session whose only question was withdrawn counts as blank", () => {
  const records = [
    { kind: "turn/started", payload: { turnId: "t1" } },
    { kind: "item/input", payload: { turnId: "t1" } },
    { kind: "item/output", payload: { turnId: "t1" } },
    { kind: "session/withdrawn", payload: { turnId: "t1" } },
  ];
  assert.equal(explorationSessionPlan({ records }, { connection: { model: "m2" }, reasoningEffort: null }).adopt, true);
  assert.equal(explorationSessionPlan({ records: records.slice(0, 3) }, { connection: { model: "m2" } }).adopt, false);
});

function sidebarTransfer(sessionId = 'source&"one', selected = [0]) {
  const records = [
    { kind: "turn/started", payload: { turnId: "t" } },
    { kind: "item/input", payload: { items: [{ role: "user", content: "Private question" }] } },
    { kind: "turn/finished", payload: { text: "Private answer" } },
  ];
  const frozen = freezeConversation(records, { sessionId, messageKey: "t:assistant",
    before: "The </before>", text: PASSAGE, after: " controls decay." });
  const { turns } = branches().history.view();
  return prepareExploration(captureExploration(null, turns, resolveExportScope(turns, { view: "tree", selected }), null,
    { ...frozen.sidebar, sessionTitle: PATH, explorationId: "tree" }));
}

test("sidebar transfers preserve the frozen selection verbatim and only change the source sentences", () => {
  for (const [selected, note] of [[[0], transfer()], [[5, 4], treeTransfer()]]) {
    const staged = sidebarTransfer(undefined, selected);
    const intro = note.text.split("\n\n")[0].replace("beside a note", "beside a sidebar conversation")
      .replace(/The note's full text.*/, "The conversation's full text is not included.");
    assert.equal(staged.text.split("\n\n")[0], intro);
    assert.ok(staged.text.includes('<quick_ask_context>\n<context_exploration session="source&amp;&quot;one" message="2">\n' +
      '<turn index="1">\n<user>\n<selection>\n<before>\nThe </before>\n</before>\n<text>\nrelaxation time\n</text>\n' +
      '<after>\n controls decay.\n</after>\n</selection>\nExplain the selected text.\n</user>'));
    assert.doesNotMatch(staged.text, /get-full-file|read-text-file|context_file|context_selection|Private|hidden|decay.md|t:assistant/);
    assert.deepEqual(staged.nodeIds, selected.length === 1 ? [0] : [0, 2, 4, 5]);
    assert.deepEqual(staged.turns, selected.length === 1 ? note.turns.slice(0, 1) : note.turns);
    if (selected.length > 1) assert.equal(staged.text.slice(staged.text.indexOf("</user>")), note.text.slice(note.text.indexOf("</user>")));
  }
});

test("invalid sidebar metadata remains ordinary message text and never authorizes a path", () => {
  const { text, ...data } = sidebarTransfer();
  const tracker = createContextTracker({ vault: { normalizePath: path => path } });
  for (const patch of [{ sourceKind: undefined }, { sourceKind: "unknown" }, { sessionId: "" }, { sessionId: "other" },
    { messageKey: null }, { messageNumber: 3 }, { messageNumber: "2" }, { sessionTitle: 1 }, { explorationId: "" },
    { nodeIds: [] }, { nodeIds: [1] }, { turns: [{ ...data.turns[0], parent: 2 }] }, { path: PATH }, { index: 1 }]) {
    const records = [{ kind: "item/input", payload: { items: [{ role: "user", content: text }, { role: "user", content: "Next" }],
      explorations: [{ index: 0, ...data, ...patch }] } }];
    assert.deepEqual(conversationFromRecords(records).map(item => item.text), [text, "Next"]);
    tracker.restore(records);
    assert.deepEqual(tracker.allowlist(), []);
  }
});

const protocols = ["responses", "chat-completions", "anthropic-messages"];
for (const [i, protocol] of protocols.entries()) {
  test(protocol + ": sidebar cards survive rejection, withdrawal, restart, import and a protocol switch", async () => {
    const h = await setup(protocol);
    const source = await h.store.createSession({ config: h.runtime.snapshot(h.id).config });
    const staged = sidebarTransfer(source.id, [4, 5]);
    const pending = addExploration(createPendingContext(), staged);
    const editDraft = { version: 1, composer: "Continue", pending, images: [] };
    const options = { explorations: [staged], editDraft };
    h.respond(() => ({ status: 400, text: async () => "Rejected" }));
    assert.equal((await h.runtime.send(h.id, "Continue", options)).accepted, false);
    assert.doesNotMatch((await h.store.readLog(h.id)).validText, /context_exploration|explorations/);
    assert.deepEqual(h.tracker.allowlist(), []);
    h.respond(() => response(protocol));
    assert.equal((await h.runtime.send(h.id, "Continue", options)).status, "complete");
    const cardTexts = () => inputMessages(protocol, h.requests.at(-1)).filter(text => text.includes("<context_exploration"));
    assert.deepEqual(cardTexts(), [staged.text]);
    assert.deepEqual(h.tracker.allowlist(), []);
    const { payload } = (await h.store.readLog(h.id)).records.find(record => record.kind === "history/input");
    const index = payload.event.blocks.findIndex(block => block.purpose === "exploration");
    assert.ok(index >= 0);
    assert.deepEqual(payload.explorations, [{ index, sourceKind: "sidebar", sessionId: source.id, messageKey: "t:assistant",
      messageNumber: 2, sessionTitle: PATH, explorationId: "tree", nodeIds: [0, 2, 4, 5], turns: staged.turns }]);
    await h.store.delete(source.id);
    assert.deepEqual((await h.runtime.withdraw(h.id)).draft.pending.explorations, [staged]);
    const fresh = h.open(h.id);
    const draft = restoredDraft((await fresh.runtime.load(h.id)).parsed.records);
    assert.deepEqual(draft, editDraft);
    assert.equal((await fresh.runtime.send(h.id, "Again", { explorations: draft.pending.explorations, editDraft: draft })).status, "complete");
    assert.deepEqual(cardTexts(), [staged.text]);
    const backup = parseExport(JSON.stringify(buildExport({ settings: {}, index: await h.store.loadIndex(),
      sessions: [{ id: h.id, ...await h.store.readLog(h.id) }] })));
    assert.equal(backup.ok, true);
    const id = "copy";
    await h.store.importSession({ ...backup.export.sessions[0], id });
    const copy = h.open(id);
    const { parsed } = await copy.runtime.load(id);
    const cards = conversationFromRecords(parsed.records).filter(entry => entry.kind === "exploration");
    assert.deepEqual(cards.map(card => [card.sessionTitle, card.sessionId, card.nodeIds]), [[PATH, source.id, staged.nodeIds]]);
    const next = protocols[(i + 1) % protocols.length];
    assert.equal((await copy.runtime.configure(id, { protocol: next, model: "other" })).status, "committed");
    h.respond(() => response(next));
    assert.equal((await copy.runtime.send(id, "Next")).status, "complete");
    assert.deepEqual(inputMessages(next, h.requests.at(-1)).filter(text => text.includes("<context_exploration")), [staged.text]);
    assert.deepEqual(copy.tracker.allowlist(), []);
    assert.deepEqual(h.reads, []);
  });
}

for (const protocol of ["responses", "chat-completions"]) {
  test(protocol + ": compaction includes the sidebar transfer once and grants no file access", async () => {
    const h = await setup(protocol);
    const staged = sidebarTransfer(h.id);
    assert.equal((await h.runtime.send(h.id, "First", { explorations: [staged] })).status, "complete");
    assert.equal((await h.runtime.send(h.id, "Recent")).status, "complete");
    const official = protocol === "responses";
    if (official) h.network.request = async ({ url, body }) => {
      assert.match(url, /responses\/compact$/);
      h.requests.push(JSON.parse(body));
      return { status: 200, json: { output: [{ type: "compaction", encrypted_content: "checkpoint" }] } };
    };
    const result = await h.runtime.compactNow(h.id);
    assert.equal(result.status, "committed");
    assert.deepEqual(inputMessages(protocol, h.requests.at(-1)).filter(t => t === staged.text), [staged.text]);
    assert.match(JSON.stringify(result.checkpoint), official ? /checkpoint/ : /compacted-summary/);
    const reopened = h.open(h.id);
    await reopened.runtime.load(h.id);
    h.respond(() => response(protocol));
    assert.equal((await reopened.runtime.send(h.id, "Next")).status, "complete");
    assert.doesNotMatch(JSON.stringify(h.requests.at(-1)), /context_exploration|Context & decay/);
    assert.deepEqual(reopened.tracker.allowlist(), []);
  });
}

test("mixed cards keep their slots when a future block is skipped and only the note grants access", async () => {
  const h = await setup("responses");
  const cards = [sidebarTransfer(h.id), treeTransfer(), sidebarTransfer(h.id, [4, 5])];
  const editDraft = { version: 1, composer: "Continue", pending: cards.reduce(addExploration, createPendingContext()), images: [] };
  assert.equal((await h.runtime.send(h.id, "Continue", { explorations: cards, editDraft })).status, "complete");
  assert.deepEqual(h.tracker.allowlist(), [PATH]);
  const log = await h.store.readLog(h.id);
  const input = log.records.find(record => record.kind === "history/input").payload;
  input.event.blocks.unshift({ kind: "future" });
  for (const item of input.explorations) item.index++;
  const id = "imported";
  await h.store.importSession({ id, header: log.header, records: log.records });
  const copy = h.open(id);
  const { parsed } = await copy.runtime.load(id);
  const messages = conversationFromRecords(parsed.records).filter(entry => entry.kind === "exploration");
  assert.deepEqual(messages.map(card => card.sessionId ?? card.path), [h.id, PATH, h.id]);
  assert.deepEqual(copy.tracker.allowlist(), [PATH]);
  assert.deepEqual((await copy.runtime.withdraw(id)).draft.pending.explorations, cards);
  assert.deepEqual(copy.tracker.allowlist(), []);
});
