// quick-ask-suite: portable
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { EditorState } = require("@codemirror/state");
const { captureFromState } = require("../src/quick-ask/drag-source");
const { createSelectionHistory } = require("../src/quick-ask/selection-state");
const { newExplorationSessionConfig, captureExploration, prepareExploration } = require("../src/quick-ask/selection-transfer");
const { createPendingContext, addExploration, removeExplorations } = require("../src/quick-ask/pending-context");
const { createConversation } = require("../src/quick-ask/conversation");
const { createContextTracker } = require("../src/quick-ask/tracking");
const { conversationFromRecords } = require("../src/quick-ask/conversation-messages");
const { QuickAskSessionStore } = require("../src/quick-ask/sessions");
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
  return { history, root, third, snapshotPosition, capture: () => captureExploration(PATH, history.ancestors(third.id), snapshotPosition) };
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
  assert.match(prepared.text, /^Selection Exploration.*get-full-file if you need it\.\n\n<quick_ask_context>/s);
  assert.match(prepared.text, /<context_file_reference path="Notes\/Context &amp; decay.md" \/>/);
  assert.match(prepared.text, /<context_selection .*start_line="3" start_unit="2" line_origin="current">\n3 \| relaxation time/);
  assert.match(prepared.text, /<answer_quote turn="1">relaxation rate<\/answer_quote>\nWhy does that rate matter\?/);
  assert.match(prepared.text, /<answer_quote turn="2">equilibrium<\/answer_quote>\nExplain the selected text\./);
  assert.doesNotMatch(prepared.text, /Other note details|hidden|Not on this branch|<context_file /);
});

test("only a failed empty tip is omitted; stopped and failed partial answers keep their text with a marker", () => {
  const f = explore();
  assert.equal(f.capture(), null);
  Object.assign(f.third, { status: "failed", answer: "" });
  assert.equal(f.capture().turns.length, 2);
  Object.assign(f.third, { status: "stopped", answer: "Partial" });
  assert.equal(f.capture().turns.at(-1).answer, "Partial\n\n[answer interrupted]");
  Object.assign(f.third, { status: "failed", answer: "Partial" });
  assert.equal(f.capture().turns.at(-1).answer, "Partial\n\n[answer incomplete]");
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
  if (protocol === "chat-completions") {
    const choices = call ? [{ index: 0, delta: { tool_calls: [{
      index: 0, id: "read", type: "function", function: { name: "get-full-file", arguments: JSON.stringify({ path: PATH }) },
    }] }, finish_reason: "tool_calls" }] : [{ index: 0, delta: { role: "assistant", content: text }, finish_reason: "stop" }];
    return { status: 200, body: [`data: ${JSON.stringify({ id: "chat", choices })}\n\n`, "data: [DONE]\n\n"] };
  }
  const output = call
    ? { type: "function_call", id: "fc_read", call_id: "read", name: "get-full-file", arguments: JSON.stringify({ path: PATH }), status: "completed" }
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
  const adapter = {
    exists: async path => files.has(path), mkdir: async () => {},
    read: async path => files.get(path), write: async (path, text) => files.set(path, text),
    append: async (path, text) => {
      if (failInput && JSON.parse(text).kind === "item/input") throw new Error("Could not save accepted input");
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
  function open(sessionId) {
    const tracker = createContextTracker({ vault, onEvent: ({ kind, ...payload }) => void store.append(sessionId, kind, payload) });
    const runtime = createConversation({ sessionStore: store, tracker, getSettings: () => ({ quickAsk: config }),
      onSessionChange: (_id, projection) => projections.push(projection),
      environment: { vault, scheduler, secrets: { resolve: () => "fixture-key" },
        network: { async fetch(url, options) { requests.push(JSON.parse(options.body)); return await respond(url); } } } });
    return { runtime, tracker };
  }
  const live = open(id);
  await live.runtime.load(id);
  return { ...live, open, id, store, requests, projections, reads, notes,
    respond: value => { respond = value; }, failInput: value => { failInput = value; } };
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
    const staged = transfer();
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
    const input = records.find(record => record.kind === "item/input");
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
}

test("a transfer that exceeds context capacity does not become canonical", async () => {
  const h = await setup("chat-completions", 40000);
  const staged = transfer();
  staged.text += " A unique context phrase that is still expensive.".repeat(30000);
  const result = await h.runtime.send(h.id, "Continue", { explorations: [staged] });
  assert.equal(result.blocked, true);
  assert.equal(h.requests.length, 0);
  assert.deepEqual(h.tracker.allowlist(), []);
  assert.equal((await h.store.readLog(h.id)).records.some(record => record.kind === "item/input"), false);
});

test("a failed accepted-input write grants no access and leaves the transfer retryable", async () => {
  const h = await setup("responses");
  const staged = transfer();
  h.failInput(true);
  h.respond(() => response("responses", true));
  const result = await h.runtime.send(h.id, "Continue", { explorations: [staged] });
  assert.equal(result.status, "failed");
  assert.equal(result.accepted, false);
  assert.equal(result.error.message, "Could not save accepted input");
  assert.deepEqual(h.runtime.snapshot(h.id).items, []);
  assert.deepEqual(h.tracker.allowlist(), []);
  assert.deepEqual(h.reads, []);
  h.failInput(false);
  h.respond(() => response("responses"));
  assert.equal((await h.runtime.send(h.id, "Continue", { explorations: [staged] })).status, "complete");
  assert.deepEqual(h.tracker.allowlist(), [PATH]);
  assert.equal(inputMessages("responses", h.requests.at(-1)).filter(text => text === staged.text).length, 1);
});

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
