// quick-ask-suite: portable
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { createExplorationLog, branchRecords } = require("../src/quick-ask/exploration-log");
const { createSelectionHistory } = require("../src/quick-ask/selection-state");
const { createSelectionExploration } = require("../src/quick-ask/selection-exploration");
const { parseLog, isWritableSession } = require("../src/quick-ask/sessions");
const { sessionViews, declaration } = require("../src/quick-ask/session-format");
const { conversationFromRecords } = require("../src/quick-ask/conversation-messages");
const { usageTotals } = require("../src/quick-ask/usage-pill");

const id = crypto.randomUUID();
const path = "papers/p.md";
const file = "plugin/quick-ask/explorations/" + id + ".jsonl";
const connection = { protocol: "responses", baseUrl: "https://example.test/v1", model: "m", secretId: "key-ref" };
const noteText = "The frozen note. Never reread.";
const source = { from: 4, to: 10, startLine: 1, startColumn: 4 };
const rootPosition = { startLine: 1, startColumn: 4, startUnit: 2, lineOrigin: "current" };
const note = { connection, reasoningEffort: null, noteText, rootPosition };
const sidebar = { sessionId: "session", messageKey: "k:assistant", messageNumber: 2, before: "A ", after: " answer" };
const conversation = { connection, sidebar, sessionTitle: 'Discussion: "A" & B',
  noteText: "> [!question] Why?\n> A frozen answer\n\n^qa-261228-153012-x7k",
  rootPosition: { from: 23, to: 29, startLine: 2, startColumn: 4, startUnit: 2, lineOrigin: "current" } };
const quote = { text: "word", offset: 9, before: "The same ", after: " word" };
const questions = ["What?", "Why?", "How?"];
const usage = (n, model = "m") => ({ model, samples: [{ source: "terminal", usage: { total_tokens: n }, attemptId: crypto.randomUUID() }] });
const complete = answer => ({ status: "completed", answer, reasoning: "Thought", error: null, detail: "" });
const root = () => createSelectionHistory("frozen", null, source).active;

function setup(raw) {
  const files = new Map(raw ? [[file, raw]] : []);
  const dirs = new Set(raw ? ["plugin/quick-ask/explorations"] : []);
  const adapter = {
    exists: async path => files.has(path) || dirs.has(path),
    mkdir: async path => dirs.add(path),
    list: async dir => ({ files: [...files.keys()].filter(p => p.startsWith(dir + "/")) }),
    async read(path) {
      if (!files.has(path)) throw Object.assign(new Error("Missing file"), { code: "ENOENT" });
      return files.get(path);
    },
    append: async (path, data) => files.set(path, (files.get(path) ?? "") + data),
    write: async (path, text) => files.set(path, text),
    process: async (path, update) => files.set(path, update(await adapter.read(path))),
    remove: async path => files.delete(path),
  };
  const reopen = () => createExplorationLog({ pluginData: { pluginDirectory: "plugin", dataAdapter: adapter } });
  return { store: reopen(), files, adapter, reopen, raw: () => files.get(file) };
}

function checkBranches(raw, history) {
  const log = parseLog(raw);
  assert.equal(isWritableSession(log), false);
  assert.equal(log.unknownFeatures[0].name, "exploration-tree-v1");
  assert.equal(log.unknownFeatures[0].minVersion, "1.2.0");
  const batches = log.records.filter(r => r.kind === "turn/started");
  for (const { seq } of batches) {
    const batch = log.records.slice(seq, seq + 4);
    assert.deepEqual(batch.map(r => r.kind), ["turn/started", "history/input", "history/output", "turn/finished"]);
    assert.ok(batch.every(r => r.payload.turnId === batch[0].payload.turnId));
  }
  for (const turn of history.view().turns) {
    const branch = history.ancestors(turn.id);
    const records = branchRecords(log.records, branch);
    const { replay } = sessionViews(log.header, records);
    const messages = conversationFromRecords(replay).filter(m => m.role);
    assert.deepEqual(messages.map(m => m.text), branch.flatMap(t => [t.text, t.answer]));
    assert.deepEqual(messages.filter(m => m.role === "assistant").map(m => m.reasoning), branch.map(t => t.reasoning));
  }
}

for (const kind of ["note", "sidebar"]) test(kind + " restores the tree, frozen source, view, and late usage", async () => {
  const { store, files, raw, reopen } = setup();
  const request = { ...(kind === "note" ? note : conversation), connection: { ...connection, apiKey: "secret-value", credentials: { token: "secret-value" } },
    reasoningEffort: null, requests: 999, nonStreaming: true, ...(kind === "sidebar" &&
      { sidebar: { ...sidebar, apiKey: "secret-value" } }) };
  const history = createSelectionHistory("frozen", null, kind === "note" ? source : undefined);
  const first = history.active;
  await store.create(id, "root", first, request, path);
  assert.deepEqual(await store.listIds(), [id]);
  assert.deepEqual([...files.keys()], [file]);
  const initial = (await reopen().read(id)).snapshot;
  assert.equal(initial.history.turns[0].status, "stopped");
  if (kind === "note") {
    assert.equal(initial.request.noteText, noteText);
    await store.rename(id, "moved.md");
  } else assert.deepEqual(initial.request.sidebar, sidebar);
  await store.saveView(id, { history: history.view() });
  const answerUsage = usage(12), lateUsage = usage(7, "fallback");
  Object.assign(first, complete("The same word word"), { turnId: "root", suggesting: true });
  await store.finish(id, first.turnId, first, answerUsage);
  const a = history.followUp(0, "selection", "word", quote);
  const b = history.followUp(0, "question", "What does it mean?", quote);
  await Promise.all([store.ask(id, "a", a, request), store.ask(id, "b", b, request)]);
  Object.assign(b, complete("B"), { turnId: "b", suggestions: questions });
  Object.assign(a, complete("A"), { turnId: "a" });
  await Promise.all([store.finish(id, "b", b), store.finish(id, "a", a)]);
  const child = history.followUp(a.id, "question", "Again?");
  await store.ask(id, "child", child, request);
  Object.assign(child, complete("C"), { turnId: "child" });
  await store.finish(id, "child", child);
  await store.suggestions(id, "root", questions, lateUsage);
  delete first.suggesting;
  Object.assign(first, { suggestions: questions, usageSamples: [...answerUsage.samples, ...lateUsage.samples], usageModel: "fallback" });
  Object.assign(a, { draft: "A draft", draftQuote: quote, scroll: 35 });
  Object.assign(b, { draft: "B draft", scroll: 4.5 });
  const view = { geometry: { left: 3, top: 4, width: 500, height: 400 }, selectedIds: [1, 3], treeOpen: true,
    sourcePosition: { mode: "source", line: 7, top: 50, left: 2 } };
  await store.saveView(id, { history: history.view(), treeOpen: false });
  history.select(a.id);
  const saving = store.saveView(id, { ...view, history: history.view(), request });
  a.draft = "changed after enqueue";
  await saving;
  a.draft = "A draft";
  const restored = await reopen().read(id);
  assert.equal(restored.readOnly, false);
  assert.equal(restored.title, first.text);
  assert.deepEqual(restored.source, kind === "note" ? { kind, path: "moved.md" } : { kind, ...sidebar });
  const { snapshot } = restored;
  assert.equal(snapshot.explorationId, id);
  assert.deepEqual(snapshot.history, history.view());
  for (const [key, value] of Object.entries(view)) assert.deepEqual(snapshot[key], value);
  const runtime = createSelectionExploration({ path, snapshot: snapshot.request, settings: {}, secrets: { resolve: () => "secret-value" },
    network: { createAbortController: () => new AbortController() } });
  assert.equal(runtime.snapshot().connection.model, "m");
  if (kind === "sidebar") {
    assert.deepEqual(runtime.snapshot().sidebar, sidebar);
    assert.equal(snapshot.request.sessionTitle, conversation.sessionTitle);
    assert.equal(snapshot.request.noteText, conversation.noteText);
    assert.deepEqual(snapshot.request.rootPosition, conversation.rootPosition);
    const additions = parseLog(raw()).records.flatMap(r => r.payload.additions ?? []);
    assert.deepEqual(additions, [
      { kind: "file", path: conversation.sessionTitle, text: conversation.noteText },
      { kind: "selection", path: conversation.sessionTitle, text: first.text, ...conversation.rootPosition },
    ]);
    assert.equal(raw().split("A frozen answer").length, 2);
  } else {
    assert.equal(runtime.snapshot().noteText, noteText);
    assert.deepEqual(runtime.snapshot().rootPosition, rootPosition);
    assert.equal(raw().split(noteText).length, 2);
  }
  runtime.close();
  assert.doesNotMatch(raw(), /secret-value|apiKey|requests|nonStreaming|suggesting/);
  assert.match(raw(), /key-ref/);
  checkBranches(raw(), createSelectionHistory(null, snapshot.history));
});

test("simultaneous branches finish in either order across model and protocol changes", async () => {
  for (const order of [[1, 2, 3], [3, 2, 1], [2, 1, 3]]) {
    const { store, raw } = setup();
    const configs = [connection, { ...connection, model: "other" },
      { ...connection, protocol: "chat-completions" }, { ...connection, protocol: "anthropic-messages" }];
    await store.create(id, "0", root(), note, path);
    await store.finish(id, "0", complete("Root"));
    const history = createSelectionHistory(null, (await store.read(id)).snapshot.history);
    const asks = configs.slice(1).map((connection, i) =>
      store.ask(id, String(i + 1), history.followUp(0, "question", "Q" + i), { connection }));
    await Promise.all([...asks, ...order.map(n => store.finish(id, String(n), complete("answer " + n)))]);
    const starts = parseLog(raw()).records.filter(r => r.kind === "turn/started");
    assert.deepEqual(starts.map(r => r.payload.nodeId), [0, ...order]);
    assert.deepEqual(starts.map(r => r.payload.config.model), [0, ...order].map(n => configs[n].model));
    const snapshot = (await store.read(id)).snapshot;
    assert.equal(snapshot.request.connection.protocol, "anthropic-messages");
    checkBranches(raw(), createSelectionHistory(null, snapshot.history));
  }
});

test("retry replaces the displayed attempt, retaining all billed requests and inline suggestions", async () => {
  const { store, raw, reopen } = setup();
  const request = { ...conversation, connection: { ...connection, protocol: "anthropic-messages" } };
  const turn = root();
  await store.create(id, "0", turn, request);
  const samples = [];
  const attempts = [{ status: "stopped" }, { status: "failed", error: "request", detail: "HTTP 500" },
    { status: "failed", error: "incomplete", incompleteReason: "refusal", refusalExplanation: "Declined" }, { status: "completed", suggestions: questions }];
  for (const [i, result] of attempts.entries()) {
    if (i) await store.ask(id, String(i), turn, request);
    const billed = usage(10);
    samples.push(...billed.samples);
    await store.finish(id, String(i), { ...result, answer: "partial " + i, reasoning: "thinking " + i }, billed);
    const restored = (await reopen().read(id)).snapshot.history.turns;
    assert.equal(restored.length, 1);
    assert.equal(restored[0].id, 0);
    assert.equal(restored[0].turnId, String(i));
    assert.equal(restored[0].answer, "partial " + i);
    assert.equal(restored[0].reasoning, "thinking " + i);
    assert.equal(restored[0].refusalExplanation, result.refusalExplanation);
    assert.equal(restored[0].status, result.status);
    assert.equal(restored[0].error, result.error ?? null);
    assert.equal(restored[0].detail, result.detail ?? "");
    assert.deepEqual(restored[0].suggestions, result.suggestions ?? []);
    assert.deepEqual(restored[0].usageSamples, samples);
    assert.equal(usageTotals(restored[0].usageSamples).total, 10 * (i + 1));
  }
  checkBranches(raw(), createSelectionHistory(null, (await store.read(id)).snapshot.history));
});

test("every record boundary and torn next line preserves completed branches and permits retry", async () => {
  const { store, raw } = setup();
  await store.create(id, "root", root(), note, path);
  await store.finish(id, "root", complete("Root"));
  const history = createSelectionHistory(null, (await store.read(id)).snapshot.history);
  await store.ask(id, "a", history.followUp(0, "question", "A?"), note);
  await store.ask(id, "b", history.followUp(0, "question", "B?"), note);
  await store.finish(id, "b", complete("B!"));
  await store.finish(id, "a", complete("A!"));
  await store.suggestions(id, "a", questions, usage(3));
  const lines = raw().trimEnd().split("\n");
  const expected = [];
  for (const [i, line] of lines.entries()) {
    const { kind, payload } = JSON.parse(line);
    if (kind === "exploration/asked") expected.push(["stopped", ""]);
    if (kind === "history/output") expected[["root", "a", "b"].indexOf(payload.turnId)][1] = payload.event.blocks[0].parts[0].text;
    if (kind === "turn/finished") expected[["root", "a", "b"].indexOf(payload.turnId)][0] = "completed";
    const prefix = lines.slice(0, i + 1).join("\n") + "\n";
    for (const tail of ["", (lines[i + 1] ?? '{"seq":').slice(0, 7)]) {
      const crash = setup(prefix + tail);
      const { snapshot, damaged } = await crash.store.read(id);
      assert.ok(!damaged);
      assert.deepEqual(snapshot?.history.turns.map(t => [t.status, t.answer]) ?? [], expected);
      assert.equal(crash.raw(), prefix + tail);
      if (!snapshot) continue;
      assert.equal(snapshot.request.noteText, noteText);
      for (const turn of snapshot.history.turns.filter(t => t.status === "stopped")) {
        const retry = "retry" + turn.id;
        await crash.store.ask(id, retry, turn, note);
        await crash.store.finish(id, retry, complete("retried"));
      }
      const after = (await crash.reopen().read(id)).snapshot.history.turns;
      assert.deepEqual(after.map(t => [t.status, t.answer]),
        expected.map(([s, a]) => ["completed", s === "completed" ? a : "retried"]));
      assert.equal(crash.raw().split(noteText).length, 2);
    }
  }
});

test("malformed middle, invalid sequence, mismatched owner, and future features block writes", async () => {
  const { store, raw } = setup();
  await store.create(id, "root", root(), note, path);
  await store.finish(id, "root", complete("Answer"));
  for (const damaged of [raw().replace('"seq":1', '"seq":8'), raw().replace('"seq":1', 'broken'),
    raw().replace('"kind":"history/input","payload":{"turnId":"root"', '"kind":"history/input","payload":{"turnId":"bad"')]) {
    const broken = setup(damaged);
    assert.equal((await broken.store.read(id)).damaged, true);
    await assert.rejects(broken.store.rename(id, "new.md"), /Damaged/);
    assert.equal(broken.raw(), damaged);
  }
  const data = raw() + JSON.stringify(declaration(parseLog(raw()).nextSeq, null, "future-v2")) + "\n";
  const future = setup(data);
  const read = await future.store.read(id);
  assert.equal(read.readOnly, true);
  assert.equal(read.snapshot.history.turns[0].answer, "Answer");
  assert.deepEqual(read.unknownFeatures.map(f => f.name), ["future-v2"]);
  await assert.rejects(future.store.rename(id, "other.md"), /read-only/);
  assert.equal(future.raw(), data);
  await future.store.delete(id);
  assert.deepEqual(await future.store.read(id), { missing: true });
  await assert.rejects(store.read("../bad"), /Invalid/);
});

test("failed writes retry in order, including a rejected acknowledgement, without double billing", async () => {
  const { store, adapter, raw } = setup();
  const write = adapter.write, append = adapter.append;
  adapter.write = async () => { throw new Error("disk full"); };
  await assert.rejects(store.create(id, "root", root(), note, path), /disk full/);
  assert.equal(store.hasPending(id), true);
  const turn = complete("first");
  const failed = store.finish(id, "root", turn, usage(10));
  turn.answer = "later";
  await assert.rejects(failed, /disk full/);
  adapter.write = write;
  await store.flush(id);
  assert.equal(store.hasPending(id), false);
  adapter.append = async (...args) => {
    adapter.append = append;
    await append(...args);
    throw new Error("lost acknowledgement");
  };
  const late = store.suggestions(id, "root", questions, usage(20));
  const rename = store.rename(id, "new.md");
  await assert.rejects(late, /acknowledgement/);
  await rename;
  const { snapshot, source } = await store.read(id);
  assert.equal(source.path, "new.md");
  assert.equal(snapshot.history.turns[0].answer, "first");
  assert.equal(usageTotals(snapshot.history.turns[0].usageSamples).total, 30);
  assert.equal(parseLog(raw()).records.filter(r => r.kind === "exploration/suggestions").length, 1);
});

test("blocked files are independent and queued or late writes cannot resurrect a deleted file", async () => {
  const { store, adapter, files } = setup();
  const gate = Promise.withResolvers();
  const write = adapter.write;
  adapter.write = async (p, data) => {
    if (p === file) await gate.promise;
    await write(p, data);
  };
  const creation = store.create(id, "root", root(), note, path);
  const finishing = store.finish(id, "root", complete("Done"));
  const remove = store.delete(id);
  const other = crypto.randomUUID();
  await store.create(other, "other", root(), note, path);
  await assert.rejects(store.rename(id, "late.md"), /Deleted/);
  gate.resolve();
  await Promise.all([creation, finishing, remove]);
  assert.equal(files.has(file), false);
  assert.deepEqual(await store.listIds(), [other]);
  await assert.rejects(store.create(id, "again", root(), note, path), /Deleted/);
});

test("first successful retry freezes material unavailable during initial failure", async () => {
  for (const request of [note, conversation]) {
    const { store } = setup();
    const pending = request.sidebar ? { connection, sidebar: { sessionId: sidebar.sessionId, messageKey: sidebar.messageKey,
      frozen: false, text: "frozen", before: "", after: "" } } : { connection };
    await store.create(id, "first", root(), pending, path);
    await assert.rejects(store.finish(id, "first", complete("too early")), /Invalid/);
    assert.equal(store.hasPending(id), false);
    await store.finish(id, "first", { status: "failed", error: "config" });
    await store.ask(id, "retry", root(), request);
    await store.finish(id, "retry", complete("ok"));
    const { snapshot } = await store.read(id);
    if (request.sidebar) {
      assert.deepEqual(snapshot.request.sidebar, sidebar);
      assert.equal(snapshot.request.sessionTitle, conversation.sessionTitle);
    }
    assert.equal(snapshot.request.noteText, request.noteText);
    assert.deepEqual(snapshot.request.rootPosition, request.rootPosition);
  }
});

test("a partial creation can resume, while a duplicate creation or invalid finish cannot block the queue", async () => {
  const { store, adapter, files, raw } = setup();
  adapter.write = async (p, data) => {
    files.set(p, data.slice(0, -10));
    throw new Error("short write");
  };
  await assert.rejects(store.create(id, "root", root(), note, path), /short write/);
  await store.flush(id);
  const initial = raw();
  await assert.rejects(store.create(id, "duplicate", root(), note, path), /already exists/);
  await assert.rejects(store.finish(id, "absent", complete("wrong")), /Invalid/);
  assert.equal(raw(), initial);
  await store.finish(id, "root", complete("right"));
  assert.equal((await store.read(id)).snapshot.history.turns[0].answer, "right");
});

test("bounded rendered context and an idle model choice survive later view saves", async () => {
  const { store, reopen } = setup();
  await store.create(id, "root", root(), note, path);
  await store.finish(id, "root", complete("Answer"));
  const history = createSelectionHistory(null, (await store.read(id)).snapshot.history);
  const long = { ...quote, before: "a".repeat(81) + "b", after: "c" + "d".repeat(81) };
  history.active.draftQuote = long;
  const child = history.followUp(0, "question", "Explain", long);
  await store.ask(id, "child", child, note);
  const request = { connection: { ...connection, model: "next" }, reasoningEffort: "high" };
  await store.saveView(id, { history: history.view(), request });
  await store.finish(id, "child", complete("Answer"));
  await store.saveView(id, { history: history.view(), request });
  const { snapshot } = await reopen().read(id);
  assert.deepEqual(snapshot.request.connection, request.connection);
  assert.equal(snapshot.request.reasoningEffort, "high");
  const [first, second] = snapshot.history.turns;
  assert.deepEqual(first.draftQuote, second.quote);
  assert.equal(second.quote.before, long.before.slice(-80));
  assert.equal(second.quote.after, long.after.slice(0, 80));
});

test("200 KiB note, 50 sequential answer commits on an in-memory adapter", async t => {
  const { store } = setup();
  const request = { ...note, noteText: noteText.padEnd(200 * 1024, ".") };
  const history = createSelectionHistory("frozen", null, source);
  const times = [];
  for (let i = 0; i < 50; i++) {
    const turn = i ? history.followUp(i - 1, "question", "Question " + i) : history.active;
    if (!i) await store.create(id, String(i), turn, request, path);
    else await store.ask(id, String(i), turn, request);
    Object.assign(turn, complete("Answer " + i));
    const start = performance.now();
    await store.finish(id, String(i), turn);
    const ms = performance.now() - start;
    times.push(ms.toFixed(2));
    assert.ok(ms <= 100, "turn " + (i + 1) + " took " + ms + " ms");
  }
  t.diagnostic("finish ms: " + times.join(", "));
  assert.equal((await store.read(id)).snapshot.history.turns.length, 50);
});

test("every question precedes its batch, and a branch takes the frozen note from any root attempt", async () => {
  for (const ready of [true, false]) {
    const { store, raw } = setup();
    await store.create(id, "first", root(), ready ? note : { connection }, path);
    assert.equal(parseLog(raw()).records.at(-1).kind, "exploration/asked");
    await store.rename(id, "changed.md");
    await store.saveView(id, { history: { turns: [root()], activeId: 0 } });
    const before = raw();
    await store.finish(id, "first", { status: "stopped" });
    assert.ok(raw().startsWith(before));
    await store.ask(id, "retry", root(), { ...note, reasoningEffort: "high" });
    await store.finish(id, "retry", complete("yes"));
    const { records } = parseLog(raw());
    assert.deepEqual(records.filter(r => r.payload.additions?.some(a => a.kind === "file")).map(r => r.payload.turnId),
      [ready ? "first" : "retry"]);
    assert.equal(records.filter(r => r.kind === "exploration/asked").length, 2);
    assert.ok(records.every(r => !r.payload.additions || r.kind === "exploration/asked"));
    const { snapshot } = await store.read(id);
    const branch = branchRecords(records, snapshot.history.turns);
    const start = branch.find(r => r.kind === "turn/started");
    assert.equal(start.payload.reasoningEffort, "high");
    assert.equal(start.payload.additions[0].text, noteText);
    checkBranches(raw(), createSelectionHistory(null, snapshot.history));
  }
});

test("settled batches append once, only a torn tail or first protocol change replaces the file", async () => {
  const { store, adapter, raw, reopen, files } = setup();
  const calls = [];
  for (const key of ["append", "process"]) {
    const original = adapter[key];
    adapter[key] = (...args) => { calls.push(key); return original(...args); };
  }
  await store.create(id, "a", root(), note, path);
  await store.finish(id, "a", { status: "stopped" });
  await store.ask(id, "b", root(), { connection: { ...connection, protocol: "chat-completions" } });
  await store.finish(id, "b", { status: "stopped" });
  await store.ask(id, "c", root(), note);
  await store.finish(id, "c", complete("complete"));
  assert.deepEqual(calls, ["append", "append", "process", "append", "append"]);
  files.set(file, raw() + '{"torn"');
  await reopen().rename(id, "moved.md");
  assert.equal(calls.at(-1), "process");
  assert.ok(!parseLog(raw()).tornTail);
});

test("a short append followed by a short replacement recovers the entire intended log", async () => {
  const { store, adapter, raw, files, reopen } = setup();
  await store.create(id, "root", root(), note, path);
  await store.finish(id, "root", complete("Saved root"));
  const history = createSelectionHistory(null, (await store.read(id)).snapshot.history);
  await store.ask(id, "child", history.followUp(0, "question", "Next?"), note);
  const { append, process } = adapter;
  let intended;
  adapter.append = async (path, suffix) => {
    intended = raw() + suffix;
    const bytes = Buffer.from(intended);
    files.set(path, bytes.subarray(0, bytes.indexOf("文") + 1).toString());
    throw new Error("short append");
  };
  await assert.rejects(store.finish(id, "child", complete("文字")), /short append/);
  adapter.append = append;
  adapter.process = async (path, update) => {
    assert.equal(update(raw()), intended);
    files.set(path, intended.slice(0, 100));
    throw new Error("short replacement");
  };
  await assert.rejects(store.flush(id), /short replacement/);
  assert.equal(store.hasPending(id), true);
  adapter.process = process;
  await store.flush(id);
  assert.equal(raw(), intended);
  assert.equal(store.hasPending(id), false);
  assert.deepEqual((await reopen().read(id)).snapshot.history.turns.map(t => t.answer), ["Saved root", "文字"]);
});

test("a changed or missing file after a failed write is replaced with the retained result", async () => {
  for (const missing of [false, true]) {
    const { store, files, raw, adapter } = setup();
    await store.create(id, "root", root(), note, path);
    const append = adapter.append;
    let intended;
    adapter.append = async (p, suffix) => {
      intended = raw() + suffix;
      await append(p, suffix);
      throw new Error("lost acknowledgement");
    };
    await assert.rejects(store.rename(id, "mine.md"), /lost/);
    adapter.append = append;
    if (missing) files.delete(file);
    else files.set(file, intended.replace("mine.md", "theirs.md"));
    await store.flush(id);
    assert.equal(raw(), intended);
  }
});

test("delete discards pending writes without checking the damaged file and can itself retry", async () => {
  const { store, adapter, files } = setup();
  await store.create(id, "root", root(), note, path);
  adapter.append = async p => { files.set(p, "partial"); throw new Error("short"); };
  await assert.rejects(store.finish(id, "root", complete("Answer")), /short/);
  adapter.read = async () => assert.fail("deletion must not read the file");
  const remove = adapter.remove;
  adapter.remove = async () => { throw new Error("busy"); };
  await assert.rejects(store.delete(id), /busy/);
  assert.equal(store.hasPending(id), true);
  adapter.remove = remove;
  await store.flush(id);
  assert.equal(files.has(file), false);
  assert.equal(store.hasPending(id), false);
  await assert.rejects(store.rename(id, "late.md"), /Deleted/);
});

test("a delayed read is ordered before later writes and never retries a failed job", async () => {
  const { store, adapter } = setup();
  await store.create(id, "root", root(), note, path);
  const captured = Promise.withResolvers(), release = Promise.withResolvers();
  const { read, append } = adapter;
  let reads = 0;
  adapter.read = async p => {
    const text = await read(p);
    if (++reads === 1) {
      captured.resolve();
      await release.promise;
    }
    return text;
  };
  const before = store.read(id);
  await captured.promise;
  assert.equal(store.hasPending(id), false);
  const finish = store.finish(id, "root", complete("Answer"));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(reads, 1);
  release.resolve();
  assert.equal((await before).snapshot.history.turns[0].status, "stopped");
  await finish;
  await store.rename(id, "moved.md");
  let attempts = 0;
  adapter.append = async () => { attempts++; throw new Error("full"); };
  await assert.rejects(store.rename(id, "pending.md"), /full/);
  assert.equal((await store.read(id)).source.path, "moved.md");
  assert.equal(attempts, 1);
  assert.equal(store.hasPending(id), true);
  adapter.append = append;
  await store.flush(id);
  assert.equal((await store.read(id)).source.path, "pending.md");
});

test("a different tree with the same node numbers conflicts before the first write", async () => {
  const { store, files, raw } = setup();
  await store.create(id, "root", root(), note, path);
  await store.finish(id, "root", complete("root"));
  const base = raw();
  const other = setup(base);
  for (const [owner, word] of [[other.store, "other"], [store, "local"]]) {
    const { snapshot } = await owner.read(id);
    const history = createSelectionHistory(null, snapshot.history);
    await owner.ask(id, word, history.followUp(0, "question", word), note);
    await owner.finish(id, word, complete(word));
  }
  const local = raw();
  const reader = setup(local);
  const { snapshot } = await reader.store.read(id);
  snapshot.history.turns[1].draft = "my draft";
  for (const copy of [reader.files, files]) copy.set(file, other.raw());
  for (const owner of [reader.store, store]) {
    await assert.rejects(owner.saveView(id, snapshot), { code: "EXPLORATION_CONFLICT" });
    assert.equal(owner.hasPending(id), true);
  }
  assert.equal(raw(), other.raw());
  assert.equal(reader.raw(), other.raw());
  files.set(file, local);
  await store.flush(id);
  assert.equal((await store.read(id)).snapshot.history.turns[1].draft, "my draft");
});

test("missing before creation is invalid, transient missing, damaged or read-only history keeps pending work", async () => {
  const { store, files, raw } = setup();
  await assert.rejects(store.rename(id, "missing.md"));
  assert.equal(store.hasPending(id), false);
  await store.create(id, "a", root(), note, path);
  const original = raw();
  const extra = JSON.stringify(declaration(parseLog(original).nextSeq, null, "future")) + "\n";
  for (const bad of [null, "broken\n", original + extra]) {
    if (bad === null) files.delete(file);
    else files.set(file, bad);
    await assert.rejects(store.flush(id).then(() => store.rename(id, "queued.md")));
    assert.equal(store.hasPending(id), true);
    assert.equal(raw(), bad ?? undefined);
  }
  files.set(file, original);
  await store.finish(id, "a", complete("ok"));
  assert.equal((await store.read(id)).source.path, "queued.md");
  for (const data of ["broken\n", original + extra]) {
    const fresh = setup(data);
    await assert.rejects(fresh.store.finish(id, "a", complete("recovered")));
    assert.equal(fresh.store.hasPending(id), true);
    fresh.files.set(file, original);
    await fresh.store.flush(id);
    assert.equal((await fresh.store.read(id)).snapshot.history.turns[0].answer, "recovered");
  }
});

test("consecutive pending views collapse without crossing a rename", async () => {
  const { store, adapter, raw } = setup();
  await store.create(id, "a", root(), note, path);
  const save = scroll => store.saveView(id, { history: { activeId: 0, turns: [{ ...root(), scroll }] } });
  const append = adapter.append;
  adapter.append = async () => { throw new Error("full"); };
  for (let i = 0; i < 5; i++) await assert.rejects(save(i), /full/);
  await assert.rejects(store.rename(id, "new.md"), /full/);
  await assert.rejects(save(5), /full/);
  adapter.append = append;
  await Promise.all([save(6), save(7)]);
  assert.deepEqual(parseLog(raw()).records.filter(r => r.kind === "exploration/view").map(r => r.payload.nodes[0].scroll), [4, 7]);
});

test("new kinds and missing selections preserve readable history, unknown schemas block opening", async () => {
  const { store, raw } = setup();
  await store.create(id, "a", root(), note, path);
  await store.finish(id, "a", complete("Answer"));
  const history = createSelectionHistory(null, (await store.read(id)).snapshot.history);
  await store.ask(id, "b", history.followUp(0, "question", "More?"), note);
  await store.finish(id, "b", complete("B"));
  for (const feature of [false, true]) for (const variant of ["kind", "selection", "source"]) {
    const { header, records } = parseLog(raw());
    if (feature) records.push(declaration(records.length, null, "future"));
    if (variant === "kind") {
      for (const { payload } of records) if (payload.nodeId === 1) payload.kind = "translate";
    } else if (variant === "source") records[1].payload.kind = "pdf";
    else records[2].payload.additions.pop();
    const future = setup([header, ...records].map(r => JSON.stringify(r) + "\n").join(""));
    const read = await future.store.read(id);
    assert.ok(read.readOnly && !read.damaged);
    assert.equal(read.title, "frozen");
    assert.equal(read.source.path, path);
    assert.equal(read.snapshot.history.turns[0].answer, "Answer");
    await assert.rejects(future.store.rename(id, "reject.md"), /read-only/);
    assert.equal(future.store.hasPending(id), true);
  }
  const unknown = await setup(raw().replace('"schemaVersion":1', '"schemaVersion":99')).store.read(id);
  assert.ok(unknown.readOnly && !unknown.snapshot);
  const next = setup(raw().replace('"kind":"note"', '"kind":"note","fileId":"stable"'));
  await next.store.rename(id, "new.md");
  assert.equal((await next.store.read(id)).source.fileId, "stable");
});

test("unknown features preserve the readable prefix at incompatible records, known logs stay strict", async () => {
  const { store, raw } = setup();
  await store.create(id, "a", root(), note, path);
  await store.finish(id, "a", complete("Preserved"));
  const history = createSelectionHistory(null, (await store.read(id)).snapshot.history);
  await store.ask(id, "b", history.followUp(0, "question", "Future?"), note);
  await store.finish(id, "b", complete("Future answer"));
  await store.rename(id, "after.md");
  for (const variant of ["second output", "new additions", "new view"]) {
    const { header, records } = parseLog(raw());
    const second = records.findIndex(r => r.kind === "exploration/asked" && r.payload.turnId === "b");
    if (variant === "second output") {
      const output = records.find(r => r.kind === "history/output" && r.payload.turnId === "b");
      records.splice(records.indexOf(output), 0, structuredClone(output));
    } else if (variant === "new additions") {
      Object.assign(records[second].payload, { kind: "translate", additions: [{ kind: "document" }] });
    } else records.splice(second, 0, { kind: "exploration/view", payload: { nodes: "future" } });
    const encode = () => [header, ...records.map((r, seq) => ({ ...r, seq }))].map(r => JSON.stringify(r) + "\n").join("");
    assert.equal((await setup(encode()).store.read(id)).damaged, true);
    records.splice(second, 0, declaration(second, null, "future-v1"));
    const next = setup(encode());
    const result = await next.store.read(id);
    assert.ok(result.readOnly && !result.damaged);
    assert.equal(result.source.path, path);
    assert.equal(result.title, "frozen");
    assert.equal(result.snapshot.history.turns[0].answer, "Preserved");
    assert.ok(!result.snapshot.history.turns.some(turn => turn.answer === "Future answer"));
    await assert.rejects(next.store.rename(id, "reject.md"), /read-only/);
    assert.equal(next.raw(), encode());
  }
});

test("invalid create and ask return rejected promises", async () => {
  const { store } = setup();
  await assert.rejects(store.create(id, "a", root(), note), /Invalid/);
  await assert.rejects(store.ask(id, "a", root(), {}), /Invalid/);
});

test("runtime, popup snapshot and log retain a refusal without an explanation", async t => {
  const { createSelectionPopup } = require("../src/quick-ask/selection-popup");
  const dom = require("./dom-shim.cjs").installDom();
  t.after(dom.restore);
  const doc = dom.document;
  doc.body.ownerDocument = doc;
  doc.createElementNS = (_, tag) => doc.createElement(tag);
  const ui = { createEl: (parent, tag, options) => parent.createEl(tag, options), clear: el => el.empty(),
    setText: (el, text) => el.setText(text), setIcon() {}, setTooltip() {}, async renderMarkdown() {} };
  for (const stop_reason of ["refusal", "max_tokens"]) {
    const events = [{ type: "message_start", message: { id: "msg" } },
      { type: "content_block_start", index: 0, content_block: { type: "text", text: "partial" } },
      { type: "content_block_stop", index: 0 }, { type: "message_delta", delta: { stop_reason } }, { type: "message_stop" }];
    const request = { ...note, connection: { ...connection, protocol: "anthropic-messages" } };
    const { store, raw } = setup();
    await store.create(id, "root", root(), request, path);
    const done = Promise.withResolvers();
    const environment = { ui, secrets: { resolve: () => "offline" }, scheduler: { delay: () => 1, cancelDelay() {} },
      network: { fetch: async () => ({ status: 200, body: events.map(e => "event: " + e.type + "\ndata: " + JSON.stringify(e) + "\n\n") }) } };
    const popup = createSelectionPopup({ doc, environment, path, original: { exists: () => true }, anchor: doc.body.getBoundingClientRect(),
      translate: key => key, settings: () => ({ quickAsk: {} }), explorationDrag: { get: () => null },
      saved: { request, explorationId: id }, text: "frozen", onChange(turn) { if (turn) done.resolve(); } });
    await done.promise;
    const turn = popup.suspend().history.turns[0];
    assert.equal(turn.error, "incomplete");
    await store.finish(id, "root", turn);
    const read = await store.read(id);
    const expected = stop_reason === "refusal" ? "refusal" : undefined;
    assert.equal(parseLog(raw()).records.at(-1).payload.incompleteReason, expected);
    assert.equal(read.snapshot.history.turns[0].incompleteReason, expected);
    assert.equal(read.snapshot.history.turns[0].answer, "partial");
  }
});

test("a torn retry between sidebar source and ask keeps the pending selection retryable", async () => {
  const { store, raw } = setup();
  const { sessionId, messageKey, before, after } = sidebar;
  const pending = { frozen: false, text: "frozen", sessionId, messageKey, before, after };
  await store.create(id, "first", root(), { connection, sidebar: pending });
  await store.finish(id, "first", { status: "failed", error: "conversation" });
  await store.ask(id, "second", root(), conversation);
  const crash = setup(raw().trimEnd().split("\n").slice(0, -1).join("\n") + "\n");
  assert.deepEqual((await crash.store.read(id)).snapshot.request.sidebar, pending);
  await crash.store.ask(id, "retry", root(), conversation);
  await crash.store.finish(id, "retry", complete("Recovered"));
  const { snapshot } = await crash.reopen().read(id);
  assert.equal(snapshot.request.noteText, conversation.noteText);
  assert.deepEqual(snapshot.request.sidebar, sidebar);
  checkBranches(crash.raw(), createSelectionHistory(null, snapshot.history));
});

test("a summary sets the first write baseline for an unopened exploration", async () => {
  const { store, reopen, raw } = setup();
  await store.create(id, "root", root(), note, path);
  const local = reopen();
  assert.equal((await local.readSummary(id)).source.path, path);
  await store.rename(id, "Remote/B.md");
  const synced = raw();
  await assert.rejects(local.rename(id, "Local/C.md"), { code: "EXPLORATION_CONFLICT" });
  assert.equal(local.hasPending(id), true);
  assert.equal(raw(), synced);
});

test("a projected sidebar branch never stages the session title as a tracked file", async () => {
  const { createContextTracker } = require("../src/quick-ask/tracking");
  const { store, raw } = setup();
  await store.create(id, "root", root(), { ...conversation, sessionTitle: "Folder/A.md" });
  await store.finish(id, "root", complete("Answer"));
  const { header, records } = parseLog(raw());
  const branch = branchRecords(records, [{ turnId: "root" }]);
  const { replay } = sessionViews(header, branch);
  const tracker = createContextTracker({ vault: { normalizePath: path => path, resolveRole: () => "markdown" } });
  tracker.restore(replay);
  assert.deepEqual(tracker.trackedFiles(), []);
  assert.equal(branch.find(r => r.kind === "turn/started").payload.additions, undefined);
  assert.equal(records.find(r => r.kind === "exploration/asked").payload.additions[0].path, "Folder/A.md");
});
