// quick-ask-suite: portable
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { EditorState } = require("@codemirror/state");
const { captureFromState, validateDrop } = require("../src/quick-ask/drag-source");
const { createSelectionExploration } = require("../src/quick-ask/selection-exploration");
const { usageTotals } = require("../src/quick-ask/usage-pill");
const { createSelectionStore, createSelectionHistory, measureBytes, createByteMeter, utf8Length, countUtf8Bytes, SELECTION_TREE_BYTES, SELECTION_TOTAL_BYTES } = require("../src/quick-ask/selection-state");
const { highlightSlot } = require("../src/quick-ask/selection-popup");
const { ANSWER_INSTRUCTIONS, SUGGESTION_INSTRUCTIONS } = require("../src/quick-ask/selection-prompts");
const { buildInstructions, renderContextEnvelope, RENDERER_VERSION } = require("../src/quick-ask/prompt-renderer");
const { CONVERSATION_INSTRUCTIONS } = require("../src/quick-ask/selection-conversation-prompts");
const { withSelectionUnits } = require("../src/quick-ask/selection-position");
const { applyQuickAskPatch, normalizeQuickAskSettings } = require("../src/quick-ask/settings");
const { createContextTracker } = require("../src/quick-ask/tracking");
const { MAX_ATTEMPTS } = require("../src/quick-ask/transport");

const BASE = "https://example.invalid/v1";
const PATH = "Notes/脉冲.md";
const NOTE = "# A note\n\nFull note with the original selection.\n";
const PRIVATE = "private reasoning content";
const MARKER = "<!--QA_SUGGESTIONS-->";
const QUESTIONS = ["What sets the width?", "What is measured?", "What changes with time?"];
const ROOT = { kind: "selection", text: "original selection" };
const scheduler = { delay: () => 1, cancelDelay() {} };
const sse = value => `data: ${typeof value === "string" ? value : JSON.stringify(value)}\n\n`;
const context = mutation => ["user", renderContextEnvelope([mutation], { rendererVersion: RENDERER_VERSION })];
const noteContext = context({ kind: "file", path: PATH, text: NOTE });
const rootContext = context({ kind: "selection", path: PATH, text: ROOT.text });
const rootQuestion = ["user", "Explain the selected text."];

function captureSelection(doc = NOTE) {
  const from = doc.indexOf(ROOT.text);
  const state = EditorState.create({ doc }).update({
    selection: { anchor: from + ROOT.text.length, head: from },
  }).state;
  return captureFromState({ state, info: { file: { path: PATH } } });
}

function stream(protocol, parts) {
  if (protocol === "responses") {
    return [
      sse({ type: "response.reasoning_text.delta", delta: PRIVATE }),
      ...parts.map(delta => sse({ type: "response.output_text.delta", delta })),
      sse({ type: "response.completed", response: { id: "test", output: [] } }),
    ];
  }
  const choice = (delta, finish_reason = null) => sse({ choices: [{ index: 0, delta, finish_reason }] });
  return [choice({ reasoning_content: PRIVATE }), ...parts.map(content => choice({ content })), choice({}, "stop"), sse("[DONE]")];
}

function setup(protocol, fetch, readNote, snapshot, request = () => assert.fail("Unexpected resubmission via requestUrl"),
  timers = scheduler) {
  return createSelectionExploration({
    path: PATH,
    readNote,
    settings: { protocol, baseUrl: BASE, model: "preview-model", secretId: "saved-key" },
    secrets: { resolve(id) { assert.equal(id, "saved-key"); return "secret-value"; } },
    network: { fetch, request },
    scheduler: timers, snapshot,
  });
}

for (const protocol of ["responses", "chat-completions"]) {
  test(`exploration pins each request and restores its independent model and effort with ${protocol}`, async () => {
    const other = protocol === "responses" ? "chat-completions" : "responses";
    const profile = (id, hidden) => ({ id, name: id, baseUrl: BASE + "/" + id, secretId: id,
      hiddenReasoningEfforts: hidden, selectedModelId: "shared",
      models: [{ id: "shared", protocol }, { id: "wrong", protocol: other }] });
    const settings = { activeProviderProfileId: "A", providerProfiles: [profile("A", []), profile("B", ["high"])] };
    let release;
    const note = new Promise(resolve => { release = resolve; });
    const sent = [];
    const open = snapshot => createSelectionExploration({ path: PATH, readNote: () => note, getSettings: () => settings,
      secrets: { resolve: id => "key-" + id }, snapshot, scheduler: retryTimers(),
      network: {
        async fetch(url, options) {
          const body = JSON.parse(options.body);
          sent.push({ url, key: options.headers.Authorization, body });
          if (sent.length === 1) throw new TypeError("Failed to fetch");
          return { status: 200, body: stream(protocol, ["Answer"]) };
        },
        async request(options) {
          sent.push({ url: options.url, key: options.headers.Authorization, body: JSON.parse(options.body) });
          return { status: 200, json: completed(protocol, "Answer") };
        },
      } });
    const runtime = open();
    const independent = open();
    const options = runtime.modelOptions("Default");
    assert.deepEqual(options.models.map(x => [x.profileId, x.label, x.current]), [
      ["A", "A · shared", true], ["B", "B · shared", false],
    ]);
    assert.equal(options.effort, null);
    const first = runtime.answer(ROOT);
    assert.equal(runtime.selectModel("B", "shared"), true);
    assert.equal(runtime.setReasoningEffort("high"), false);
    assert.equal(runtime.setReasoningEffort("low"), true);
    release(NOTE);
    assert.equal((await first).status, "completed");
    assert.equal((await runtime.answer({ kind: "question", text: "Next?" })).status, "completed");
    const field = protocol === "responses" ? "reasoning" : "reasoning_effort";
    assert.deepEqual(sent.map(req => req.key), ["Bearer key-A", "Bearer key-A", "Bearer key-B"]);
    assert.ok(sent[0].url.includes("/A/") && sent[1].url.includes("/A/") && sent[2].url.includes("/B/"));
    assert.equal(Object.hasOwn(sent[0].body, field), false);
    assert.equal(Object.hasOwn(sent[1].body, field), false);
    assert.deepEqual(sent[2].body[field], protocol === "responses" ? { effort: "low", summary: "auto" } : "low");
    assert.equal(sent[2].body.stream, true);
    await runtime.suggest(ROOT);
    assert.equal(sent.at(-1).key, "Bearer key-A");
    assert.equal(Object.hasOwn(sent.at(-1).body, field), false);
    assert.equal(independent.selection().connection.providerProfileId, "A");
    const stored = JSON.stringify(runtime.snapshot());
    assert.ok(!stored.includes("key-B"));
    const restored = open(JSON.parse(stored));
    assert.deepEqual(restored.selection(), runtime.selection());
    assert.equal(restored.setReasoningEffort("none"), true);
    assert.equal((await restored.answer(ROOT)).status, "completed");
    assert.deepEqual(sent.at(-1).body[field], protocol === "responses" ? { effort: "none" } : "none");
    assert.equal(restored.setReasoningEffort(null), true);
    assert.equal((await restored.answer(ROOT)).status, "completed");
    assert.equal(Object.hasOwn(sent.at(-1).body, field), false);
    assert.equal(restored.selectModel("A", "wrong"), false);
    assert.equal(restored.selectModel("A", "shared"), true);
    assert.equal(restored.setReasoningEffort("high"), true);
    assert.equal(restored.selectModel("B", "shared"), true);
    assert.equal(restored.selection().reasoningEffort, null);
    settings.providerProfiles.pop();
    assert.equal(restored.selectModel("B", "shared"), false);
    assert.equal(restored.selection().connection.providerProfileId, "B");
    const legacy = independent.snapshot();
    delete legacy.connection.providerProfileId;
    delete legacy.reasoningEffort;
    settings.providerProfiles.push({ ...settings.providerProfiles[0], id: "alias" });
    const old = open(legacy);
    assert.equal(old.selection().reasoningEffort, null);
    assert.equal(old.modelOptions().models.some(option => option.current), false);
    for (const exploration of [runtime, restored, independent, old]) exploration.close();
  });
}

function messages(protocol, body, instructions) {
  if (protocol === "responses") {
    assert.deepEqual(body.input[0], { type: "message", role: "system", content: [{ type: "input_text", text: instructions }] });
    assert.equal(body.store, false);
    assert.equal(body.previous_response_id, undefined);
    return body.input.slice(1).map(item => [item.role, item.content.map(block => block.text).join("")]);
  }
  assert.deepEqual(body.messages[0], { role: "system", content: instructions });
  return body.messages.slice(1).map(item => [item.role, item.content]);
}

for (const protocol of ["responses", "chat-completions"]) {
  test(`selection exploration sends the note and only the selected branch with ${protocol}`, async () => {
    const captured = [];
    const streams = [
      stream(protocol, ["<thi", `nk>${PRIVATE}</think>\n\n# Root`, "\n<!--QA", "_SUGGESTIONS-->", JSON.stringify(QUESTIONS)]),
      stream(protocol, ["First branch"]),
      stream(protocol, [JSON.stringify(QUESTIONS)]),
      stream(protocol, ["Second branch"]),
      stream(protocol, ["Nested answer"]),
    ];
    // The normal request entry has no session store or draft capabilities.
    // Keep the originating source and an existing sidebar state in the fixture.
    const files = new Map([[PATH, NOTE], ["sessions/index.json", '{"activeSessionId":"sidebar"}'],
      ["sessions/sidebar.jsonl", '{"kind":"session"}\n']]);
    const original = [...files];
    let reads = 0;
    const exploration = setup(protocol, async (url, request) => {
      const body = JSON.parse(request.body);
      assert.equal(url, `${BASE}/${protocol === "responses" ? "responses" : "chat/completions"}`);
      assert.equal(request.headers.Authorization, "Bearer secret-value");
      assert.equal(body.model, "preview-model");
      assert.equal(body.stream, true);
      assert.equal(body.tools, undefined);
      assert.equal(body.web_search_options, undefined);
      captured.push(body);
      return { status: 200, body: streams.shift() };
    }, () => { reads += 1; return files.get(PATH); });

    const selection = captureSelection();
    assert.equal(selection.text, ROOT.text);
    assert.equal(selection.path, PATH);
    const { from, to, startLine, startColumn } = selection;
    const history = createSelectionHistory(selection.text, null, { from, to, startLine, startColumn });
    const rootTurn = history.active;
    const send = (turn, onText, onReasoning) => exploration.answer(turn, history.ancestors(turn.parentId), onText, onReasoning);
    const deltas = [];
    const reasoning = [];
    const root = await send(rootTurn, text => deltas.push(text),
      text => reasoning.push(text));
    assert.equal(root.status, "completed");
    assert.equal(root.text, "# Root");
    assert.equal(root.reasoning, PRIVATE);
    assert.deepEqual(reasoning, [PRIVATE]);
    assert.deepEqual(root.suggestions, QUESTIONS);
    assert.ok(deltas.includes("# Root"));
    assert.ok(deltas.every(text => !text.includes(PRIVATE) && !text.includes("<!--")));
    Object.assign(rootTurn, { answer: root.text, status: root.status, reasoning: root.reasoning, suggestions: root.suggestions });
    const first = history.followUp(rootTurn.id, "question", "First branch question", { text: "Root", offset: 2 });
    const sibling = history.followUp(rootTurn.id, "question", "Second branch question");
    const firstAnswer = await send(first);
    Object.assign(first, { answer: firstAnswer.text, status: firstAnswer.status, reasoning: firstAnswer.reasoning });
    assert.deepEqual(firstAnswer.suggestions, []);
    first.suggestions = await exploration.suggest(first);
    assert.deepEqual(first.suggestions, QUESTIONS);
    await send(sibling);
    const nested = history.followUp(first.id, "selection", "First branch", { text: "First branch", offset: 0 });
    await send(nested);
    exploration.close();

    const vault = { readText: async path => files.get(path), resolveRole: () => "markdown" };
    const tracker = createContextTracker({ vault });
    const dropped = await validateDrop({ capture: selection, vault });
    assert.equal(dropped.accepted, true);
    assert.equal(tracker.stageSelection(dropped.selection).staged, true);
    const [sidebarNote, sidebarSelection] = withSelectionUnits(await tracker.mutationsForSend());
    assert.equal(sidebarNote.kind, "file");
    assert.equal(sidebarSelection.kind, "selection");
    assert.match(context(sidebarSelection)[1], /start_line="3" start_unit="5" line_origin="current"/);
    const rootMessages = messages(protocol, captured[0], ANSWER_INSTRUCTIONS);
    assert.deepEqual(rootMessages, [noteContext, context(sidebarSelection), rootQuestion]);
    assert.deepEqual(rootMessages[0], context(sidebarNote));
    const firstMessages = messages(protocol, captured[1], ANSWER_INSTRUCTIONS);
    assert.deepEqual(firstMessages, [
      ...rootMessages, ["assistant", "# Root"],
      ["user", "Answer this follow-up question:\n\nFirst branch question\n\nQuoted passage from your answer immediately before this question:\n\nRoot"],
    ]);
    assert.deepEqual(messages(protocol, captured[2], SUGGESTION_INSTRUCTIONS), [
      ["user", first.text], ["assistant", "First branch"],
    ]);
    assert.deepEqual(messages(protocol, captured[3], ANSWER_INSTRUCTIONS), [
      ...rootMessages, ["assistant", "# Root"], ["user", "Answer this follow-up question:\n\nSecond branch question"],
    ]);
    assert.deepEqual(messages(protocol, captured[4], ANSWER_INSTRUCTIONS), [
      ...firstMessages, ["assistant", "First branch"],
      ["user", "Explain this passage from your answer immediately before this question:\n\nFirst branch"],
    ]);
    const input = captured.map(body => body.input ?? body.messages);
    for (const [child, parent] of [[1, 0], [4, 1]]) {
      assert.equal(JSON.stringify(input[child].slice(0, -2)), JSON.stringify(input[parent]));
      assert.ok(!JSON.stringify(input[child]).includes(PRIVATE));
      assert.ok(QUESTIONS.every(question => !JSON.stringify(input[child]).includes(question)));
    }
    assert.match(ANSWER_INSTRUCTIONS, /your answer immediately before that question/);
    assert.match(ANSWER_INSTRUCTIONS, /<quick_ask_context>.*"N \| ".*start_line.*start_unit.*line_origin/);
    assert.match(ANSWER_INSTRUCTIONS, /Unless explicitly requested by the user, you must not include any line-number-related information in your responses\./);
    assert.doesNotMatch(ANSWER_INSTRUCTIONS, /get-full-file|\bdiffs?\b/i);
    // Explorations carry the sidebar's format and read-only sentences word for word.
    const sidebar = buildInstructions({ rendererVersion: RENDERER_VERSION });
    const shared = [
      'Use Obsidian math syntax: `$...$` inline, `$$...$$` on separate lines for display equations. Use code formatting only for LaTeX source.',
      'When a diagram would help explain your answer, use a fenced code block with the language identifier `mermaid` and valid Mermaid syntax. Keep the diagram definition self-contained. Do not introduce diagrams when they are unnecessary.',
      'In Mermaid, use `$$...$$` for math; quote flowchart labels containing math.',
      'Quick Ask is read-only: it cannot create, modify, rename, or delete Vault files, and you must never claim to have changed anything in the Vault.',
    ];
    for (const sentence of shared) {
      assert.ok(sidebar.includes(sentence));
      for (const instructions of [ANSWER_INSTRUCTIONS, CONVERSATION_INSTRUCTIONS]) assert.ok(instructions.includes(sentence));
    }
    assert.equal(reads, 1);
    assert.deepEqual([...files], original);
  });

  // Tree a → b → {c → e, d}, then f from b after the deeper branches exist.
  // Every request from b must repeat the same bytes up to b's answer, so a
  // provider prompt cache can reuse the a-b prefix.
  test(`asking again from a middle answer repeats its branch prefix byte for byte with ${protocol}`, async () => {
    const bodies = [];
    const exploration = setup(protocol, async (_url, request) => {
      bodies.push(JSON.parse(request.body));
      return { status: 200, body: stream(protocol, [`answer ${bodies.length}`]) };
    }, () => NOTE);
    const { from, to, startLine, startColumn } = captureSelection();
    const history = createSelectionHistory(ROOT.text, null, { from, to, startLine, startColumn });
    const ask = async turn => {
      const result = await exploration.answer(turn, history.ancestors(turn.parentId));
      assert.equal(result.status, "completed");
      Object.assign(turn, { answer: result.text, status: result.status });
      const body = bodies.at(-1);
      messages(protocol, body, ANSWER_INSTRUCTIONS);
      return body.input ?? body.messages;
    };
    const a = history.active;
    await ask(a);
    const b = history.followUp(a.id, "question", "Question b");
    await ask(b);
    const c = history.followUp(b.id, "question", "Question c", { text: "answer", offset: 0 });
    const C = await ask(c);
    const e = history.followUp(c.id, "selection", "answer", { text: "answer", offset: 0 });
    const E = await ask(e);
    const d = history.followUp(b.id, "question", "Question d");
    const D = await ask(d);
    const f = history.followUp(b.id, "question", "Question f");
    const F = await ask(f);
    exploration.close();

    const bytes = items => JSON.stringify(items);
    const prefix = F.slice(0, -1);
    assert.equal(bytes(C.slice(0, -1)), bytes(prefix));
    assert.equal(bytes(D.slice(0, -1)), bytes(prefix));
    assert.equal(bytes(E.slice(0, prefix.length)), bytes(prefix));
    assert.equal(E.length, prefix.length + 3);
    // The shared prefix ends with b and its answer, before f's question.
    assert.deepEqual(messages(protocol, bodies.at(-1), ANSWER_INSTRUCTIONS).slice(-3), [
      ["user", "Answer this follow-up question:\n\nQuestion b"], ["assistant", "answer 2"],
      ["user", "Answer this follow-up question:\n\nQuestion f"],
    ]);
  });
}

test("root location is recomputed against the note snapshot when the captured offsets still match", async () => {
  const { from, to, startLine, startColumn } = captureSelection();
  const note = NOTE.slice(0, from).replaceAll("\n", " ") + NOTE.slice(from);
  const exploration = setup("responses", async () => ({ status: 200, body: stream("responses", ["Answer"]) }), () => note);
  const result = await exploration.answer({ ...ROOT, source: { from, to, startLine, startColumn } });
  assert.equal(result.status, "completed");
  assert.deepEqual(exploration.snapshot().rootPosition, { startLine: 1, startColumn: from, startUnit: 7, lineOrigin: "current" });
});

test("a stale root range keeps its captured line and column; Reading View has no position", async () => {
  const { from, to, startLine, startColumn } = captureSelection();
  const note = NOTE.replace(ROOT.text, "changed selection") + ROOT.text;
  const inputs = [];
  const fetch = async (_url, { body }) => {
    inputs.push(messages("chat-completions", JSON.parse(body), ANSWER_INSTRUCTIONS));
    return { status: 200, body: stream("chat-completions", ["Answer"]) };
  };
  const live = setup("chat-completions", fetch, () => note);
  assert.equal((await live.answer({ ...ROOT, source: { from, to, startLine, startColumn } })).status, "completed");
  assert.deepEqual(live.snapshot().rootPosition, { startLine, startColumn, startUnit: null, lineOrigin: "capture" });
  assert.match(inputs[0][1][1], /start_line="3" start_unit="unknown" line_origin="capture">\n3 \| original selection\n/);

  const reading = setup("chat-completions", fetch, () => note);
  assert.equal((await reading.answer(ROOT)).status, "completed");
  assert.deepEqual(inputs[1][1], rootContext);
  assert.match(inputs[1][1][1], /start_line="unknown" start_unit="unknown" line_origin="capture">\noriginal selection\n/);
});

for (const protocol of ["responses", "chat-completions"]) {
  test(`provider context errors retain HTTP status and provider text with ${protocol}`, async () => {
    let attempts = 0;
    const message = "This model's maximum context length is 100 tokens.";
    const exploration = setup(protocol, async () => {
      attempts++;
      return { status: 400, text: async () => JSON.stringify({ error: { code: "context_length_exceeded", message } }) };
    }, () => NOTE);
    const result = await exploration.answer(ROOT);
    assert.equal(result.status, "failed");
    assert.equal(result.error, "request");
    assert.equal(result.detail, `HTTP 400: ${message}`);
    assert.equal(attempts, 1);
  });
}

test("unexpected request errors reach the popup result with their original message", async () => {
  const timers = { ...scheduler, delay() { throw new Error("Could not schedule the request"); } };
  const exploration = setup("responses", () => assert.fail("Unexpected request"), () => NOTE, undefined, undefined, timers);
  const result = await exploration.answer(ROOT);
  assert.equal(result.status, "failed");
  assert.equal(result.error, "request");
  assert.equal(result.detail, "Could not schedule the request");
});

test("a note read failure retains its original message and can be retried", async () => {
  let reads = 0;
  let sends = 0;
  const exploration = setup("responses", async () => {
    sends++;
    return { status: 200, body: stream("responses", ["Answer"]) };
  }, () => {
    if (++reads === 1) throw new Error("Permission denied reading the note");
    return NOTE;
  });
  assert.deepEqual(await exploration.answer(ROOT), {
    status: "failed", error: "note", detail: "Permission denied reading the note",
  });
  assert.equal(sends, 0);
  assert.equal((await exploration.answer(ROOT)).status, "completed");
  assert.deepEqual([reads, sends], [2, 1]);
});

test("closing aborts every active answer and suggestion request and blocks further sends", async () => {
  const signals = [];
  let resolveStarted;
  const started = new Promise(resolve => { resolveStarted = resolve; });
  const exploration = setup("responses", (_url, { signal }) => {
    signals.push(signal);
    if (signals.length === 2) resolveStarted();
    return new Promise((_, reject) => {
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    });
  }, () => NOTE);
  const turn = exploration.answer(ROOT, [], () => assert.fail("Unexpected text"));
  const suggestions = exploration.suggest({ ...ROOT, answer: "An answer" });
  await started;
  exploration.close();
  assert.equal((await turn).status, "aborted");
  assert.deepEqual(await suggestions, []);
  assert.ok(signals.every(signal => signal.aborted));
  assert.equal((await exploration.answer(ROOT)).status, "aborted");
  assert.equal(signals.length, 2);
});

test("suspending cancels the old stream and restoring keeps its note snapshot", async () => {
  const requests = [];
  const painted = [];
  let signalPartial;
  const hasPartial = new Promise(resolve => { signalPartial = resolve; });
  let releaseLate;
  const late = new Promise(resolve => { releaseLate = resolve; });
  let reads = 0;
  let source = NOTE;

  const fetch = (_url, { body, signal }) => {
    requests.push({ body: JSON.parse(body), signal });
    if (requests.length === 2) {
      return { status: 200, body: (async function* () {
        yield sse({ type: "response.output_text.delta", delta: "A partial answer" });
        signalPartial();
        await late;
        yield sse({ type: "response.output_text.delta", delta: " that arrived after the old panel closed" });
      })() };
    }
    return { status: 200, body: stream("responses", [requests.length === 1 ? "Root answer" : "New answer"]) };
  };
  const read = () => { reads += 1; return source; };
  const exploration = setup("responses", fetch, read);

  const { from, to, startLine, startColumn } = captureSelection();
  const history = createSelectionHistory(ROOT.text, null, { from, to, startLine, startColumn });
  const root = await exploration.answer(history.active);
  const parent = Object.assign(history.active, { answer: root.text, status: root.status });
  const old = exploration.answer({ kind: "question", text: "Old follow-up" }, [parent], text => painted.push(text));
  await hasPartial;

  source = "Edited after opening the popup";
  const store = createSelectionStore();
  store.save(1, PATH, "Root", { request: exploration.snapshot(), history: history.suspend() });
  exploration.close();
  assert.equal(requests[1].signal.aborted, true);
  const { snapshot } = store.take(1);
  assert.equal(Object.hasOwn(snapshot.request.connection, "apiKey"), false);
  assert.deepEqual(snapshot.request.rootPosition, { startLine: 3, startColumn, startUnit: 5, lineOrigin: "current" });
  const resumed = setup("chat-completions", fetch, read, snapshot.request);
  const restoredHistory = createSelectionHistory(null, snapshot.history);
  assert.deepEqual(restoredHistory.active.source, { from, to, startLine, startColumn });
  const current = await resumed.answer({ kind: "question", text: "New follow-up" }, [restoredHistory.active]);
  releaseLate();
  assert.deepEqual(await old, { status: "aborted" });
  assert.deepEqual(painted, ["A partial answer"]);
  assert.equal(current.text, "New answer");
  assert.equal(requests[2].signal.aborted, false);
  assert.equal(reads, 1);
  assert.deepEqual(resumed.snapshot().rootPosition, snapshot.request.rootPosition);
  assert.deepEqual(messages("responses", requests[2].body, ANSWER_INSTRUCTIONS), [
    ...messages("responses", requests[0].body, ANSWER_INSTRUCTIONS),
    ["assistant", "Root answer"],
    ["user", "Answer this follow-up question:\n\nNew follow-up"],
  ]);
  resumed.close();
});

test("stopping one answer keeps its text and leaves the exploration usable", async () => {
  let release;
  const held = new Promise(resolve => { release = resolve; });
  let signalPartial;
  const hasPartial = new Promise(resolve => { signalPartial = resolve; });
  const signals = [];
  const exploration = setup("responses", (_url, { signal }) => {
    signals.push(signal);
    if (signals.length === 1) {
      return { status: 200, body: (async function* () {
        yield sse({ type: "response.output_text.delta", delta: "Partial" });
        signalPartial();
        await held;
        yield sse({ type: "response.output_text.delta", delta: " late text" });
      })() };
    }
    if (signals.length === 2) return { status: 200, body: stream("responses", ["Next answer"]) };
    return new Promise((_, reject) => { signal.addEventListener("abort", () => reject(signal.reason), { once: true }); });
  }, () => NOTE);
  const stop = new AbortController();
  const painted = [];
  const stopped = exploration.answer(ROOT, [], text => painted.push(text), null, stop.signal);
  await hasPartial;
  stop.abort();
  release();
  assert.deepEqual(await stopped, { status: "aborted" });
  assert.equal(signals[0].aborted, true);
  assert.deepEqual(painted, ["Partial"]);
  const next = await exploration.answer(ROOT, [], null, null, new AbortController().signal);
  assert.equal(next.status, "completed");
  assert.equal(next.text, "Next answer");
  assert.equal(signals[1].aborted, false);
  // Closing still reaches a request that has its own stop signal.
  const pending = exploration.answer(ROOT, [], null, null, new AbortController().signal);
  while (signals.length < 3) await new Promise(resolve => setImmediate(resolve));
  exploration.close();
  assert.deepEqual(await pending, { status: "aborted" });
  assert.equal(signals[2].aborted, true);
});

test("closing while the first note read is pending prevents the request", async () => {
  let finishRead;
  const exploration = setup("responses", () => assert.fail("Unexpected request"), () =>
    new Promise(resolve => { finishRead = resolve; }));
  const answer = exploration.answer(ROOT);
  await Promise.resolve();
  exploration.close();
  finishRead(NOTE);
  assert.equal((await answer).status, "aborted");
});

// Fires the short pre-retry backoff at once; stream idle timers never fire.
function retryTimers() {
  const delays = [];
  return { delays, cancelDelay() {}, delay(milliseconds, callback) {
    if (milliseconds <= 10_000) { delays.push(milliseconds); queueMicrotask(callback); }
    return delays.length;
  } };
}

// A complete non-streaming payload for one answer with its suggestions.
function completed(protocol, text) {
  if (protocol === "responses") {
    return { id: "plain", status: "completed",
      output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text }] }] };
  }
  return { choices: [{ index: 0, message: { role: "assistant", content: text }, finish_reason: "stop" }] };
}

test("Responses exploration shows terminal text once and leaves streamed text alone", async () => {
  for (const delta of ["", "Partial"]) {
    const body = delta ? [sse({ type: "response.output_text.delta", delta })] : [];
    body.push(sse({ type: "response.completed", response: completed("responses", "Full answer") }));
    const exploration = setup("responses", async () => ({ status: 200, body }), () => NOTE);
    const seen = [];
    const result = await exploration.answer(ROOT, [], text => seen.push(text));
    assert.deepEqual(seen, [delta || "Full answer"]);
    assert.equal(result.text, delta || "Full answer");
    exploration.close();
  }
});

const failedFetch = counter => () => {
  counter.streams += 1;
  throw new TypeError("Failed to fetch");
};

for (const protocol of ["responses", "chat-completions"]) {
  test(`a pre-event transport failure switches the exploration to non-streaming with ${protocol}`, async () => {
    const count = { streams: 0 };
    const requests = [];
    const timers = retryTimers();
    const exploration = setup(protocol, failedFetch(count), () => NOTE, undefined, async options => {
      requests.push(JSON.parse(options.body));
      const text = requests.length === 3 ? JSON.stringify(QUESTIONS) : `Plain answer ${requests.length}\n${MARKER}${JSON.stringify(QUESTIONS)}`;
      return { status: 200, json: completed(protocol, text) };
    }, timers);
    const first = await exploration.answer(ROOT);
    assert.equal(first.status, "completed");
    assert.equal(first.text, "Plain answer 1");
    assert.deepEqual(first.suggestions, QUESTIONS);
    assert.deepEqual([count.streams, requests.length, timers.delays.length], [1, 1, 1]);
    assert.equal(requests[0].stream, undefined);
    assert.deepEqual(messages(protocol, requests[0], ANSWER_INSTRUCTIONS),
      [noteContext, rootContext, rootQuestion]);
    assert.equal(exploration.snapshot().nonStreaming, true);
    // Later answers and suggestion requests skip the failing stream.
    const followUp = { kind: "question", text: "Why?" };
    const second = await exploration.answer(followUp, [{ ...ROOT, answer: first.text }]);
    assert.equal(second.text, "Plain answer 2");
    assert.deepEqual(await exploration.suggest({ ...followUp, answer: second.text }), QUESTIONS);
    assert.deepEqual(messages(protocol, requests[2], SUGGESTION_INSTRUCTIONS), [["user", "Why?"], ["assistant", "Plain answer 2"]]);
    assert.deepEqual([count.streams, requests.length, timers.delays.length], [1, 3, 1]);
  });
}

test("restoring an exploration keeps non-streaming mode; a new exploration streams again", async () => {
  const count = { streams: 0 };
  let requests = 0;
  const plain = async () => { requests += 1; return { status: 200, json: completed("responses", "Plain") }; };
  const switched = setup("responses", failedFetch(count), () => NOTE, undefined, plain, retryTimers());
  assert.equal((await switched.answer(ROOT)).status, "completed");
  const saved = JSON.parse(JSON.stringify(switched.snapshot()));
  switched.close();
  assert.equal(saved.nonStreaming, true);
  // A stream attempt here would fail and fall back, so the count catches it.
  const restored = setup("responses", failedFetch(count), () => assert.fail("The snapshot keeps the note"), saved, plain,
    retryTimers());
  assert.equal((await restored.answer({ kind: "question", text: "Again?" }, [{ ...ROOT, answer: "Plain" }])).status, "completed");
  assert.deepEqual([count.streams, requests], [1, 2]);
  const fresh = setup("responses", async () => ({ status: 200, body: stream("responses", ["Streamed"]) }), () => NOTE);
  assert.equal((await fresh.answer(ROOT)).text, "Streamed");
  assert.equal(fresh.snapshot().nonStreaming, false);
});

test("a pre-event 503 follows the sidebar retry budget on the streaming transport", async () => {
  const unavailable = { status: 503, headers: {}, text: async () => "Service Unavailable" };
  let attempts = 0;
  const timers = retryTimers();
  const recovered = setup("chat-completions", async () => (++attempts === 1 ? unavailable
    : { status: 200, body: stream("chat-completions", ["Recovered"]) }), () => NOTE, undefined, undefined, timers);
  const answer = await recovered.answer(ROOT);
  assert.equal(answer.text, "Recovered");
  assert.deepEqual([attempts, timers.delays.length], [2, 1]);
  assert.equal(recovered.snapshot().nonStreaming, false);

  attempts = 0;
  const exhausted = setup("chat-completions", async () => { attempts += 1; return unavailable; },
    () => NOTE, undefined, undefined, retryTimers());
  assert.equal((await exhausted.answer(ROOT)).error, "request");
  assert.equal(attempts, MAX_ATTEMPTS);
});

test("a stream interrupted after its first SSE event is never resent", async () => {
  let attempts = 0;
  const timers = retryTimers();
  const exploration = setup("responses", async () => {
    attempts += 1;
    return { status: 200, body: (async function* () {
      yield sse({ type: "response.output_text.delta", delta: "Partial" });
      throw new TypeError("network error");
    })() };
  }, () => NOTE, undefined, undefined, timers);
  const answer = await exploration.answer(ROOT);
  assert.equal(answer.status, "failed");
  assert.deepEqual([attempts, timers.delays.length], [1, 0]);
  assert.equal(exploration.snapshot().nonStreaming, false);
});

test("the note selection button is opt-in and can be toggled back off", () => {
  const settings = normalizeQuickAskSettings({});
  assert.equal(settings.selectionAskButton, false);
  applyQuickAskPatch(settings, { selectionAskButton: true });
  assert.equal(normalizeQuickAskSettings(settings).selectionAskButton, true);
  applyQuickAskPatch(settings, { selectionAskButton: false });
  assert.equal(normalizeQuickAskSettings(settings).selectionAskButton, false);
});

test("closing an exploration stays in place unless return-to-note is turned on", () => {
  const settings = normalizeQuickAskSettings({});
  assert.equal(settings.selectionCloseReturnsToNote, false);
  assert.equal(normalizeQuickAskSettings({ selectionCloseReturnsToNote: "yes" }).selectionCloseReturnsToNote, false);
  assert.equal(applyQuickAskPatch(settings, { selectionCloseReturnsToNote: true }), 1);
  assert.equal(normalizeQuickAskSettings(settings).selectionCloseReturnsToNote, true);
  applyQuickAskPatch(settings, { selectionCloseReturnsToNote: false });
  assert.equal(normalizeQuickAskSettings(settings).selectionCloseReturnsToNote, false);
});


test("branch navigation restores the active answer, parent lineage, draft and stopped turn", () => {
  const history = createSelectionHistory("Original passage");
  const root = history.active;
  assert.equal(history.followUp(root.id, "question", "Too early"), null);
  Object.assign(root, { status: "completed", answer: "The same passage", reasoning: PRIVATE });
  const quote = { text: "same passage", offset: 4 };

  const first = history.followUp(root.id, "question", "First question", quote);
  Object.assign(first, { status: "completed", answer: "First answer", draft: "Draft", draftQuote: quote });
  const second = history.followUp(root.id, "question", "Second question", quote);
  Object.assign(second, { status: "running", answer: "Partial" });
  history.select(first.id);
  const nested = history.followUp(first.id, "selection", "First answer");
  nested.status = "completed";
  assert.deepEqual(history.ancestors(nested.id).map(turn => turn.id), [root.id, first.id, nested.id]);
  assert.deepEqual(history.children(root.id).map(turn => turn.id), [first.id, second.id]);
  const typed = history.followUp(root.id, "question", "Typed without a quote");
  const other = history.followUp(root.id, "selection", "The", { text: "The", offset: 0 });
  assert.deepEqual(history.groups(root.id).map(group => [group.quote, group.turns.map(turn => turn.id)]), [
    [quote, [first.id, second.id]], [null, [typed.id]], [other.quote, [other.id]],
  ]);
  history.select(nested.id);

  const store = createSelectionStore();
  store.save(1, PATH, "Root", history.suspend());
  const restored = createSelectionHistory(null, store.take(1).snapshot);
  assert.equal(restored.active.id, nested.id);
  assert.equal(restored.select(root.id).reasoning, PRIVATE);
  assert.equal(restored.select(second.id).status, "stopped");
  assert.equal(restored.active.answer, "Partial");
  assert.equal(restored.select(first.id).draft, "Draft");
  assert.deepEqual(restored.active.draftQuote, quote);
});

test("exploration sizes count UTF-8 bytes of every kept string", () => {
  assert.equal(SELECTION_TREE_BYTES, 8 * 1024 * 1024);
  assert.equal(SELECTION_TOTAL_BYTES, 32 * 1024 * 1024);
  for (const text of ["a", "é", "选区", "😀", "\ud800x", "x\udc00", "mixed 选区 😀"]) {
    assert.equal(utf8Length(text), Buffer.byteLength(text, "utf8"));
    assert.equal(countUtf8Bytes(text), Buffer.byteLength(text, "utf8"));
  }
  assert.equal(measureBytes({ note: "选区", turns: [{ answer: "ab", status: "done", scroll: 4 }, null] }), 6 + 2 + 4);
});

test("a tree meter reuses sizes of unchanged strings and follows changes", () => {
  const meter = createByteMeter();
  const turns = [{ answer: "选区", draft: "" }];
  const tree = { request: { noteText: "x".repeat(1000) }, history: { turns } };
  assert.equal(meter(tree), 1000 + 6);
  assert.equal(meter(tree), 1006);
  turns[0].answer = "选区 more";
  assert.equal(meter(tree), 1000 + 11);
  turns.push({ answer: "ab" });
  assert.equal(meter(tree), 1013);
  turns.pop();
  assert.equal(meter(tree), 1011);
});

test("a tree meter measures drafts fresh on every check", () => {
  const meter = createByteMeter();
  const turn = { answer: "a", draft: "é".repeat(4), draftQuote: { text: "选", offset: 0 } };
  const tree = { history: { turns: [turn] } };
  assert.equal(meter(tree), 1 + 8 + 3);
  turn.draft = "";
  turn.draftQuote = null;
  assert.equal(meter(tree), 1);
  turn.draft = "ab";
  assert.equal(meter(tree), 3);
});

test("popups share each highlight and remove only their own ranges", () => {
  class FakeHighlight extends Set {}
  const registry = new Map();
  const win = { CSS: { highlights: registry }, Highlight: FakeHighlight };
  const first = highlightSlot(win, "branch");
  const second = highlightSlot(win, "branch");
  first(["a", "b"]);
  second(["c"]);
  assert.deepEqual([...registry.get("branch")], ["a", "b", "c"]);
  first(["d"]);
  assert.deepEqual([...registry.get("branch")].sort(), ["c", "d"]);
  first([]);
  assert.deepEqual([...registry.get("branch")], ["c"]);
  second([]);
  assert.equal(registry.has("branch"), false);
  second([]);
  assert.equal(registry.has("branch"), false);
});

test("one note keeps several explorations, and saving never drops a tree", () => {
  const store = createSelectionStore({ treeLimit: 10, totalLimit: 30 });
  store.save(1, "note.md", "First", { text: "x".repeat(40) });
  store.save(2, "note.md", "Second", { text: "y" });
  store.save(3, "other.md", "Other", { text: "z" });
  assert.deepEqual(store.savedFor("note.md"), [{ id: 1, title: "First" }, { id: 2, title: "Second" }]);
  assert.equal(store.take(1).snapshot.text.length, 40);
  assert.deepEqual(store.savedFor("note.md"), [{ id: 2, title: "Second" }]);
  store.delete(2);
  assert.deepEqual(store.savedFor("note.md"), []);
  store.clear();
  assert.equal(store.totalBytes(), 0);
});

test("a session owns its saved explorations separately from note paths", () => {
  const store = createSelectionStore({ treeLimit: 10, totalLimit: 100 });
  store.save(1, "note.md", "Note", { text: "a" });
  store.save(2, { sessionId: "s1" }, "Sidebar", { text: "b" });
  store.save(3, { sessionId: "note.md" }, "Lookalike", { text: "c" });
  assert.deepEqual(store.savedFor("note.md"), [{ id: 1, title: "Note" }]);
  assert.deepEqual(store.savedForSession("s1"), [{ id: 2, title: "Sidebar" }]);
  assert.deepEqual(store.savedForSession("note.md"), [{ id: 3, title: "Lookalike" }]);
  assert.deepEqual(store.listSaved().map(({ id, path, sessionId }) => [id, path, sessionId]),
    [[1, "note.md", undefined], [2, null, "s1"], [3, null, "note.md"]]);
  assert.equal(store.take(2).sessionId, "s1");
  assert.deepEqual(store.savedForSession("s1"), []);
});

test("limits gate only new requests: a tree under its limit may grow past it", () => {
  const store = createSelectionStore({ treeLimit: 64, totalLimit: 256 });
  let size = 63;
  const untrack = store.track(1, () => size);
  assert.equal(store.admit(1), null);
  size = 90;
  assert.equal(store.treeBytes(1), 90);
  assert.equal(store.admit(1), "tree");
  assert.equal(store.admit(2), null);
  assert.equal(store.full(), false);
  store.save(2, "note.md", "Saved", { text: "s".repeat(170) });
  assert.equal(store.totalBytes(), 90 + JSON.stringify({ text: "s".repeat(170) }).length);
  assert.equal(store.full(), true);
  assert.equal(store.admit(), "total");
  assert.equal(store.admit(3), "total");
  untrack();
  assert.equal(store.totalBytes(), JSON.stringify({ text: "s".repeat(170) }).length);
  assert.equal(store.admit(), null);
});

test("inline reasoning stays separate even if the opening and closing tags are split", async () => {
  const exploration = setup("responses", () => ({ status: 200,
    body: stream("responses", ["<thi", "nk>Some", " reasoning</thi", "nk>Answer"]).slice(1),
  }), () => NOTE);
  const snippets = [];
  const result = await exploration.answer(ROOT, [], null, text => snippets.push(text));
  assert.deepEqual(snippets, ["Some", "Some reasoning"]);
  assert.equal(result.reasoning, "Some reasoning");
  assert.equal(result.text, "Answer");
  exploration.close();
});

test("exploration answers and fallback suggestions report their usage per request", async () => {
  const usage = (input, output) => ({ input_tokens: input, output_tokens: output, total_tokens: input + output });
  let call = 0;
  const runtime = setup("responses", async () => {
    call += 1;
    const text = call === 1 ? "An answer without suggestions" : JSON.stringify(QUESTIONS);
    return { status: 200, body: [
      sse({ type: "response.output_text.delta", delta: text }),
      sse({ type: "response.completed", response: { id: "r" + call, output: [], usage: call === 1 ? usage(100, 20) : usage(30, 5) } }),
    ] };
  }, async () => NOTE);
  const answer = await runtime.answer(ROOT);
  assert.equal(answer.status, "completed");
  assert.equal(answer.usage.model, "preview-model");
  assert.deepEqual(answer.usage.samples.map(sample => [sample.source, sample.usage.total_tokens]), [["terminal", 120]]);
  const reported = [];
  assert.deepEqual(await runtime.suggest({ ...ROOT, answer: answer.text }, usage => reported.push(usage)), QUESTIONS);
  assert.equal(reported.length, 1);
  assert.equal(reported[0].samples[0].usage.total_tokens, 35);
  // Each request is its own attempt, so the two never replace each other.
  assert.notEqual(reported[0].samples[0].attemptId, answer.usage.samples[0].attemptId);
});

test("stopping an answer keeps reported usage and a retry adds only its final sample", async () => {
  const stop = new AbortController();
  const partial = sse({ type: "response.output_text.delta", delta: "Partial", usage: { total_tokens: 500 } });
  const retry = sse({ type: "response.completed", response: { output: [], usage: { total_tokens: 800 } } });
  const runtime = setup("responses", () => ({
    status: 200, body: stop.signal.aborted ? [partial, retry] : [partial],
  }), () => NOTE);
  const stopped = await runtime.answer(ROOT, [], () => stop.abort(), null, stop.signal);
  assert.equal(stopped.status, "aborted");
  assert.equal(stopped.usage.model, "preview-model");
  assert.equal(usageTotals(stopped.usage.samples).total, 500);
  const answer = await runtime.answer(ROOT);
  assert.equal(answer.status, "completed");
  assert.equal(usageTotals([...stopped.usage.samples, ...answer.usage.samples]).total, 1300);
  runtime.close();
});

test("restored explorations count retries and suggestions separately from retained requests", async () => {
  const store = createSelectionStore();
  const history = createSelectionHistory(ROOT.text);
  const open = (text, total, snapshot, type = "response.completed") => setup("responses", () => ({ status: 200, body: [
    sse({ type: "response.output_text.delta", delta: text }),
    sse({ type, response: { output: [], usage: { total_tokens: total } } }),
  ] }), () => NOTE, snapshot);
  const runtime = open("Partial", 120, null, "response.incomplete");
  const answer = await runtime.answer(history.active);
  assert.equal(answer.status, "failed");
  Object.assign(history.active, { answer: answer.text, status: answer.status, usageSamples: answer.usage.samples });
  store.save(1, PATH, "Root", { request: runtime.snapshot(), history: history.suspend() });
  runtime.close();

  const { snapshot } = store.take(1);
  const turn = createSelectionHistory(null, snapshot.history).active;
  const restored = open("Retry", 80, snapshot.request);
  const retry = await restored.answer(turn);
  Object.assign(turn, { answer: retry.text, status: retry.status });
  turn.usageSamples.push(...retry.usage.samples);
  assert.equal(usageTotals(turn.usageSamples).total, 200);
  const resumed = open(JSON.stringify(QUESTIONS), 35, restored.snapshot());
  restored.close();
  await resumed.suggest(turn, usage => turn.usageSamples.push(...usage.samples));
  assert.equal(usageTotals(turn.usageSamples).total, 235);
  resumed.close();
});
