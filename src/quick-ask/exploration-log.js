const { parseLog, isSupportedSession, sessionSchemaVersion, logRevision } = require("./sessions");
const { NEUTRAL_HISTORY, ANTHROPIC_MESSAGES, MIXED_PROTOCOLS, declaration, declaresNeutral,
  declaresMixed, sessionConfig, sessionViews } = require("./session-format");
const { changedConnection } = require("./session-editing");
const { protocolFor, messageText } = require("./protocol");

const TREE = "exploration-tree-v1";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const now = () => new Date().toISOString();
const line = record => JSON.stringify(record) + "\n";

function check(ok) {
  if (!ok) throw new Error("Invalid Quick Ask exploration");
}

function quoteOf(quote) {
  if (!quote) return null;
  const { offset, text, before = "", after = "" } = quote;
  check(Number.isSafeInteger(offset) && offset >= 0 && typeof text === "string");
  return { offset, text, before: before.slice(-80), after: after.slice(0, 80) };
}

function configOf({ connection, reasoningEffort }) {
  check(connection && sessionSchemaVersion(connection));
  return sessionConfig({ ...connection, ...(reasoningEffort != null && { reasoningEffort }) });
}

function sidebarSource({ sessionId, messageKey, messageNumber, frozen, text, before, after }) {
  check(typeof sessionId === "string" && sessionId && typeof messageKey === "string" && messageKey);
  const source = { kind: "sidebar", sessionId, messageKey };
  check(typeof before === "string" && typeof after === "string");
  if (frozen === false) {
    check(typeof text === "string");
    return { ...source, frozen, text, before, after };
  }
  check(Number.isSafeInteger(messageNumber) && messageNumber > 0);
  return { ...source, messageNumber, before, after };
}

function question(turnId, turn, request) {
  check(["selection", "question"].includes(turn.kind));
  return { turnId, nodeId: turn.id, parentId: turn.parentId, kind: turn.kind,
    question: turn.text, quote: quoteOf(turn.quote), config: configOf(request) };
}

function usageFields(usage) {
  if (!usage?.samples?.length) return {};
  return { usageSamples: usage.samples.map(({ source, usage, attemptId }) => ({ source, usage, attemptId })) };
}

function additions(path, turn, { noteText, rootPosition }) {
  const { from = null, to = null, startLine, startColumn, startUnit, lineOrigin } = { ...turn.source, ...rootPosition };
  return [...(noteText == null ? [] : [{ kind: "file", path, text: noteText }]),
    { kind: "selection", path, text: turn.text, from, to, startLine, startColumn, startUnit, lineOrigin }];
}

function viewOf({ history, geometry, treeOpen, selectedIds, sourcePosition, request }) {
  const nodes = history.turns.map(({ scroll, draft, draftQuote }) => ({ scroll, draft, draftQuote: quoteOf(draftQuote) }));
  return { activeId: history.activeId, nodes, treeOpen: !!treeOpen, selectedIds: selectedIds ?? [],
    geometry: geometry && { left: geometry.left, top: geometry.top, width: geometry.width, height: geometry.height },
    sourcePosition: sourcePosition && { mode: sourcePosition.mode, top: sourcePosition.top, left: sourcePosition.left, line: sourcePosition.line },
    ...(request && { config: configOf(request) }) };
}

function applyUsage(turn, samples, model) {
  if (!samples?.length) return;
  check(Array.isArray(samples));
  turn.usageSamples = [...(turn.usageSamples ?? []), ...samples];
  turn.usageModel = model ?? turn.usageModel ?? null;
}

// Node order is question order. Completion order only determines the physical
// order of the neutral batches. A marker stays retryable until its own finish.
function replay(log, future = false) {
  const { header, records } = log;
  const turns = [], attempts = new Map();
  let source, pendingSidebar, sessionTitle, view, open, activeId = 0, config = header.config;
  let noteText = null, rootPosition = null, readOnly = false;
  function asked(p, at) {
    const { turnId, nodeId, parentId, kind, question, quote } = p;
    check(typeof turnId === "string" && turnId && !attempts.has(turnId) && p.config && Number.isFinite(Date.parse(at)) &&
      Number.isSafeInteger(nodeId) && nodeId >= 0 && nodeId <= turns.length &&
      typeof question === "string");
    if (!["question", "selection"].includes(kind)) readOnly = true;
    const previous = turns[nodeId];
    if (previous) {
      check(previous.status !== "completed" && previous.parentId === parentId &&
        previous.kind === kind && previous.text === question);
    } else {
      check(nodeId === 0 ? parentId === null && kind !== "question" :
        Number.isSafeInteger(parentId) && turns[parentId]?.status === "completed");
    }
    const turn = { scroll: 0, draft: "", draftQuote: null, ...previous,
      id: nodeId, turnId, parentId, kind, text: question, quote: quoteOf(quote), askedAt: previous?.askedAt ?? Date.parse(at),
      status: "stopped", answer: "", reasoning: "", suggestions: [], error: null, detail: "" };
    delete turn.refusalExplanation;
    delete turn.incompleteReason;
    if (p.additions) {
      check(nodeId === 0 && noteText === null);
      const file = p.additions.find(item => item.kind === "file");
      const selection = p.additions.find(item => item.kind === "selection");
      if (!selection) readOnly = true;
      else {
        const { from, to, startLine, startColumn, startUnit, lineOrigin } = selection;
        if (file) rootPosition = { startLine, startColumn, startUnit, lineOrigin };
        if (source?.kind === "sidebar") {
          check(file && typeof file.path === "string" && file.path === selection.path);
          sessionTitle = file.path;
          Object.assign(rootPosition, { from, to });
        } else turn.source = { from, to, startLine, startColumn };
      }
      if (file) {
        check(typeof file.text === "string");
        noteText = file.text;
      }
    }
    turns[nodeId] = turn;
    activeId = nodeId;
    config = p.config;
    const { additions, ...start } = p;
    attempts.set(turnId, { turn, start, at });
  }

  function apply({ kind, payload: p, at }) {
    switch (kind) {
      case "exploration/source":
        if (!["note", "sidebar"].includes(p.kind)) readOnly = true;
        if (p.kind === "note") check(typeof p.path === "string" && p.path);
        if (p.kind === "sidebar") {
          sidebarSource(p);
          if (p.frozen === false) pendingSidebar = p;
        }
        source = p;
        break;
      case "exploration/view": {
        check(Array.isArray(p.nodes) && p.nodes.length <= turns.length && turns[p.activeId]);
        const nodes = p.nodes.map(({ scroll, draft, draftQuote }) => ({ scroll, draft, draftQuote: quoteOf(draftQuote) }));
        nodes.forEach((node, id) => Object.assign(turns[id], node));
        view = p;
        activeId = p.activeId;
        if (p.config) config = p.config;
        break;
      }
      case "exploration/asked":
        asked(p, at);
        break;
      case "turn/started": {
        check(!open && p.config);
        if (!["question", "selection"].includes(p.kind)) readOnly = true;
        const attempt = attempts.get(p.turnId);
        check(attempt && !attempt.finished && turns[p.nodeId] === attempt.turn &&
          p.question === attempt.turn.text && p.parentId === attempt.turn.parentId && (readOnly || p.kind === attempt.turn.kind) &&
          !changedConnection(p.config, attempt.start.config));
        open = { ...attempt, count: 1 };
        break;
      }
      case "history/input":
      case "history/output":
        check(open && open.start.turnId === p.turnId &&
          open.count === (kind === "history/input" ? 1 : 2));
        open.count++;
        break;
      case "turn/finished": {
        check(open?.count === 3 && open.start.turnId === p.turnId && typeof p.text === "string"
          && ["complete", "failed", "incomplete", "stopped"].includes(p.state));
        const { turn, start } = open;
        turn.status = p.state === "complete" ? "completed" : p.state === "incomplete" ? "failed" : p.state;
        turn.answer = p.text;
        turn.reasoning = p.reasoning ?? "";
        turn.error = p.error?.code ?? null;
        turn.detail = p.error?.message ?? "";
        if (p.incompleteReason) turn.incompleteReason = p.incompleteReason;
        if (p.refusalExplanation) turn.refusalExplanation = p.refusalExplanation;
        turn.suggestions = p.suggestions ?? [];
        applyUsage(turn, p.usageSamples, start.config.model);
        attempts.get(p.turnId).finished = true;
        open = null;
        break;
      }
      case "exploration/suggestions": {
        const attempt = attempts.get(p.turnId);
        check(attempt?.finished && Array.isArray(p.suggestions));
        const turn = turns[attempt.turn.id];
        if (turn === attempt.turn) turn.suggestions = p.suggestions;
        applyUsage(turn, p.usageSamples, p.model);
        break;
      }
    }
  }
  try {
    for (const record of records) apply(record);
    if (open?.count === 3) {
      const { replay } = sessionViews(header, records);
      open.turn.answer = messageText(replay.findLast(r => r.kind === "item/output" && r.payload.turnId === open.start.turnId)?.payload.item);
    }
  } catch (error) {
    // A required feature may change batch structure. Only expose the prefix we understood.
    if (!future) throw error;
  }
  const { reasoningEffort = null, ...connection } = config;
  const request = { connection, reasoningEffort, noteText, rootPosition };
  // A torn retry can end between the new source and the ask carrying its file.
  if (source?.kind === "sidebar" && pendingSidebar && noteText === null) source = pendingSidebar;
  if (source?.kind === "sidebar") {
    const { kind, ...sidebar } = source;
    request.sidebar = sidebar;
    if (sessionTitle != null) request.sessionTitle = sessionTitle;
  }
  const snapshot = turns.length ? { explorationId: header.sessionId, request, history: { turns, activeId },
    geometry: view?.geometry, treeOpen: view?.treeOpen ?? false, selectedIds: view?.selectedIds ?? [],
    sourcePosition: view?.sourcePosition } : null;
  return { source, snapshot, open, attempts, readOnly: readOnly || !snapshot ||
    (source?.kind === "note" ? !turns[0]?.source : source?.kind !== "sidebar") };
}

function decode(id, raw) {
  const log = parseLog(raw);
  if (log.damaged) return log;
  const unknownFeatures = log.unknownFeatures.filter(feature => feature.name !== TREE);
  if (!isSupportedSession(log)) return { readOnly: true, unknownFeatures };
  const readOnly = !!unknownFeatures.length;
  try {
    check(log.header.kind === "header" && log.header.sessionId === id && log.records.length === log.nextSeq);
    if (log.records.length) {
      check(declaresNeutral(log.records[0]) && log.records[0].payload.features.includes(TREE));
      if (!readOnly) sessionViews(log.header, log.records, { validateOnly: true });
    }
    const state = replay(log, readOnly);
    return { log, ...state, unknownFeatures, readOnly: readOnly || state.readOnly };
  } catch {
    return readOnly ? { readOnly, unknownFeatures } : { damaged: true, reason: "history" };
  }
}

function resultOf(turnId, turn, usage) {
  const incomplete = turn.status === "failed" && turn.error === "incomplete";
  const state = turn.status === "completed" ? "complete" : incomplete ? "incomplete" : turn.status;
  return { turnId, state, text: turn.answer ?? "", ...(turn.reasoning && { reasoning: turn.reasoning }),
    ...(turn.status === "failed" && { error: { code: turn.error ?? "request", message: turn.detail ?? "" } }),
    ...(state === "incomplete" && turn.incompleteReason === "refusal" &&
      { incompleteReason: "refusal", refusalExplanation: turn.refusalExplanation }),
    ...(turn.suggestions?.length && { suggestions: turn.suggestions }),
    ...usageFields(usage) };
}

function initialLog(id, start, at) {
  const { config } = start;
  const header = { kind: "header", sessionId: id, schemaVersion: sessionSchemaVersion(config),
    createdAt: at, config };
  const features = [NEUTRAL_HISTORY, TREE];
  if (config.protocol === "anthropic-messages") features.push(ANTHROPIC_MESSAGES);
  return { header, records: [declaration(0, at, features)], validText: line(header) };
}

// A branch can use a different root attempt than the one that froze the note.
// A sidebar title must never become a file path in ordinary session tracking.
function branchRecords(records, ancestors) {
  const ids = new Set(ancestors.map(turn => turn.turnId));
  const source = records.findLast(r => r.kind === "exploration/source");
  const material = source?.payload.kind === "note" &&
    records.findLast(r => r.kind === "exploration/asked" && r.payload.nodeId === 0 && r.payload.additions);
  return records.filter(r => r.kind.startsWith("session/") ||
    (!r.kind.startsWith("exploration/") && ids.has(r.payload.turnId))).map(r =>
    material && r.kind === "turn/started" && r.payload.nodeId === 0
      ? { ...r, payload: { ...r.payload, additions: material.payload.additions } } : r);
}

function update(state, op) {
  const { log, open, attempts } = state;
  const { header, records } = log;
  let prefix = log.validText;
  const add = (kind, payload, at = op.at) => records.push({ seq: records.length, at, kind, payload });

  function startBatch(start, at) {
    const { config } = start;
    const previous = records.findLast(r => r.kind === "session/configured")?.payload.config ?? header.config;
    const switchProtocol = previous.protocol !== config.protocol;
    const mixed = records.some(declaresMixed);
    if (switchProtocol && !mixed) {
      header.schemaVersion = sessionSchemaVersion(header.config, true);
      prefix = line(header) + prefix.slice(prefix.indexOf("\n") + 1);
      records.push(declaration(records.length, at, MIXED_PROTOCOLS));
    }
    if (switchProtocol || (mixed && changedConnection(previous, config))) {
      add("session/configured", { config, portable: true }, at);
    }
    add("turn/started", { ...start, reasoningEffort: config.reasoningEffort }, at);
  }

  function finishBatch(start, result, count = 1) {
    const { turnId, config } = start;
    const protocol = protocolFor(config);
    if (count < 2) add("item/input", { turnId, items: [protocol.userMessage(start.question)] });
    if (count < 3) add("item/output", { turnId, item: protocol.assistantMessage(result.text) });
    add("turn/finished", result);
  }

  // Only a crash can leave an open batch. Close its suffix before any new record.
  if (open) finishBatch(open.start, resultOf(open.start.turnId, open.turn), open.count);
  if (op.source) add("exploration/source", { ...state.source, ...op.source });
  if (op.start) {
    const start = { ...op.start };
    // The first attempt may have failed before the source could be read.
    if (op.material?.noteText != null && state.snapshot.request.noteText === null) {
      const { sidebar, sessionTitle } = op.material;
      if (state.source.frozen === false) add("exploration/source", sidebar);
      start.additions = additions(sidebar ? sessionTitle : state.source.path, state.snapshot.history.turns[0], op.material);
    }
    add("exploration/asked", start, op.askedAt != null && !state.snapshot?.history.turns[start.nodeId]
      ? new Date(op.askedAt).toISOString() : op.at);
  }
  if (op.result) {
    const attempt = attempts.get(op.result.turnId);
    check(attempt && !attempt.finished && attempt.start.turnId !== open?.start.turnId);
    if (!attempt.turn.id && op.result.state === "complete") {
      check(state.snapshot.request.noteText !== null && state.source.frozen !== false);
    }
    startBatch(attempt.start, attempt.at);
    finishBatch(attempt.start, op.result);
  }
  if (op.view) {
    const { config, ...view } = op.view;
    if (config && JSON.stringify(config) !== JSON.stringify(configOf(state.snapshot.request))) view.config = config;
    add("exploration/view", view);
  }
  if (op.suggestions) add("exploration/suggestions", op.suggestions);

  // The same encoder that writes sidebar history validates every origin.
  const { neutral } = sessionViews(header, records);
  check(!replay({ header, records: neutral }).readOnly);
  return prefix + neutral.slice(log.nextSeq ?? 0).map(line).join("");
}

function createExplorationLog({ pluginData }) {
  const adapter = pluginData.dataAdapter;
  const base = (pluginData.pluginDirectory ? pluginData.pluginDirectory + "/" : "") + "quick-ask";
  const directory = base + "/explorations";
  const queues = new Map(), revisions = new Map();
  const deleted = new Set();

  function pathFor(id) {
    check(typeof id === "string" && UUID.test(id));
    return directory + "/" + id + ".jsonl";
  }

  async function commit(id, job, next) {
    const path = pathFor(id), { op } = job;
    const exists = await adapter.exists(path);
    if (op.remove) {
      if (exists) await adapter.remove(path);
      revisions.delete(id);
      return;
    }
    const raw = exists ? await adapter.read(path) : null;
    const expected = revisions.get(id), retry = !!job.data;
    const changed = expected ? !exists || await logRevision(raw) !== expected : retry && exists;
    if (op.view && next?.op.view && !changed) return;
    if (!retry) {
      if (changed) conflict();
      let state;
      if (op.create) {
        if (raw !== null) {
          job.invalid = true;
          throw new Error("Quick Ask exploration already exists");
        }
        for (const dir of [base, directory]) {
          if (await adapter.exists(dir)) continue;
          try { await adapter.mkdir(dir); }
          catch (error) { if (!await adapter.exists(dir)) throw error; }
        }
        state = { log: initialLog(id, op.start, op.at) };
      } else {
        if (raw === null) {
          job.invalid = true;
          throw new Error("Missing Quick Ask exploration");
        }
        state = decode(id, raw);
        if (state.damaged) throw new Error("Damaged Quick Ask exploration");
        if (state.readOnly) throw new Error("Quick Ask exploration is read-only");
        if (!expected) revisions.set(id, await logRevision(raw));
      }
      try {
        if (op.rename) check(state.source.kind === "note");
        job.data = update(state, op);
      } catch (error) {
        job.invalid = true;
        throw error;
      }
    }
    // Once a write fails, any changed file is treated as our interrupted write.
    // Retrying can therefore overwrite a sync edit made since that failure.
    const data = job.data;
    if (!exists) await adapter.write(path, data);
    else if (!changed && data.startsWith(raw)) await adapter.append(path, data.slice(raw.length));
    else await adapter.process(path, current => {
      if (!retry && current !== raw) {
        delete job.data;
        conflict();
      }
      return data;
    });
    revisions.set(id, await logRevision(data));
  }

  function conflict() {
    throw Object.assign(new Error("Quick Ask exploration changed on disk"), { code: "EXPLORATION_CONFLICT" });
  }

  function enqueue(id, op) {
    const path = pathFor(id);
    if (op?.remove) deleted.add(id);
    else if (op && !op.read && deleted.has(id)) return Promise.reject(new Error("Deleted Quick Ask exploration"));
    const captured = op && structuredClone({ at: now(), ...op });
    const queue = queues.get(id) ?? { tail: Promise.resolve(), pending: [], writes: 0 };
    queues.set(id, queue);
    if (captured?.view && queue.view) {
      queue.view.op = captured;
      return queue.view.result;
    }
    if (!captured?.read) queue.writes++;
    const job = { op: captured };
    queue.view = captured?.view ? job : null;
    const attempt = queue.tail.then(async () => {
      if (queue.view === job) queue.view = null;
      // Reads are ordered with writes, but never drain or rebase failed jobs.
      if (captured?.read) {
        const exists = await adapter.exists(path);
        if (captured.read === "verify") {
          if (!exists || await logRevision(await adapter.read(path)) !== revisions.get(id)) conflict();
          return;
        }
        if (!exists) return { missing: true };
        const raw = await adapter.read(path);
        const { log, open, attempts, ...result } = decode(id, raw);
        // Rebuilding the index must not advance an open body's write baseline.
        if (!queue.pending.length && (captured.read === "body" || !revisions.has(id))) {
          revisions.set(id, await logRevision(raw));
        }
        return { id, title: result.snapshot?.history.turns[0].text, ...result };
      }
      if (captured?.remove) queue.pending.length = 0;
      const last = queue.pending.at(-1);
      if (captured?.view && last?.op.view && !last.data) queue.pending.pop();
      if (captured) queue.pending.push(job);
      while (queue.pending.length) {
        const job = queue.pending[0];
        try { await commit(id, job, queue.pending[1]); }
        catch (error) {
          if (job.invalid) queue.pending.shift();
          throw error;
        }
        queue.pending.shift();
      }
    });
    const result = attempt.finally(() => {
      if (!captured?.read) queue.writes--;
      if (queue.tail === tail && !queue.pending.length) queues.delete(id);
    });
    const tail = result.catch(() => {});
    queue.tail = tail;
    job.result = result;
    return result;
  }

  return {
    directory, pathFor,
    isDeleted: id => deleted.has(id),
    async listIds(files) {
      if (!files) {
        if (!await adapter.exists(directory)) return [];
        ({ files } = await adapter.list(directory));
      }
      return files.filter(path => path.endsWith(".jsonl"))
        .map(path => path.slice(path.lastIndexOf("/") + 1, -".jsonl".length)).filter(id => UUID.test(id));
    },
    async read(id) { return enqueue(id, { read: "body" }); },
    readSummary: id => enqueue(id, { read: "summary" }),
    verify: id => enqueue(id, { read: "verify" }),
    async create(id, turnId, turn, request, path) {
      const start = question(turnId, turn, request);
      const source = request.sidebar ? sidebarSource(request.sidebar) : { kind: "note", path };
      if (source.frozen !== false) {
        const label = request.sidebar ? request.sessionTitle : path;
        check(typeof label === "string" && label);
        start.additions = additions(label, turn, request);
      }
      return enqueue(id, { create: true, at: new Date(turn.askedAt ?? Date.now()).toISOString(), source, start });
    },
    async ask(id, turnId, turn, request) {
      const material = turn.id === 0 ? { noteText: request.noteText, rootPosition: request.rootPosition,
        sessionTitle: request.sessionTitle, sidebar: request.sidebar && sidebarSource(request.sidebar) } : undefined;
      return enqueue(id, { start: question(turnId, turn, request), material, askedAt: turn.askedAt });
    },
    // Usage is the delta returned by this request, never the node's total.
    finish(id, turnId, turn, usage) {
      return enqueue(id, { result: resultOf(turnId, turn, usage) });
    },
    suggestions(id, turnId, suggestions, usage) {
      return enqueue(id, { suggestions: { turnId, suggestions,
        ...(usage?.samples?.length && { ...usageFields(usage), model: usage.model }) } });
    },
    saveView(id, snapshot) { return enqueue(id, { view: viewOf(snapshot) }); },
    rename(id, path) {
      check(typeof path === "string" && path);
      return enqueue(id, { rename: true, source: { kind: "note", path } });
    },
    flush: id => enqueue(id),
    hasPending: id => !!(queues.get(id)?.writes || queues.get(id)?.pending.length),
    delete: id => enqueue(id, { remove: true }),
  };
}

module.exports = { createExplorationLog, branchRecords, viewOf };
