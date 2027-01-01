const { runProviderSearch, mixedSearchErrorHint } = require("./provider-search");
const { PROCESS_VERSION } = require("./turn-process");
const { geminiSearchWire } = require("./gemini-search");
const { protocolFor, isToolOutput, toolOutputId, callsFromItem, responsesCallId } = require("./protocol");
const { toolSummary, parameters: toolParameters, updateToolGroups, sourceSummary } = require('./tool-history');
const { responseSources, responseSuggestions, normalizeSources, citedAnswer } = require("./web-search");
const { createSearchClient } = require("./search-client");
const { missingToolResults, rememberImages, appendCanonicalItem, recordUsage, effortAnchorFor } = require("./history-replay");
const { canonicalItem, imageRef } = require("./session-format");
const { normalizeError, isResponsesFunctionCall, isResponsesWebSearchCall, parseToolArguments } = require("./transport");
const { acceptedExplorations } = require("./selection-transfer");
const { RENDERER_VERSION } = require("./prompt-renderer");
const { normalizeQuickAskSettings } = require("./settings");
const { providerExtendedCache } = require("./provider-profiles");
const { createToolLoop, TOOL_NAMES } = require("./tool-loop");

// Runs streamed attempts and tool continuations, records accepted input and
// output, and publishes progress and final results for each turn.
function createConversationTurn({
  sessionStore, trackerFor, isEnabled, environment, getSettings, policy, idleTimeoutMs,
  toolExecutor, getContextBudget, pushProjection,
  requestCapacity, renderTurnInput, currentSurface, imageFailure, streamHistory, buildModelBody, resolveApiKey,
}) {
  const searchClient = createSearchClient(environment);

  async function runAttempt(state, turn, signal) {
    if (!isEnabled() || signal?.aborted) return await finishTurn(state, turn, "stopped", { text: turn.text });
    let body;
    try {
      const projected = await buildModelBody(state, turn, signal);
      body = projected.body;
      turn.requestMeasurement = projected.measurement;
    }
    catch (error) { return await finishTurn(state, turn, signal?.aborted ? "stopped" : "failed", { error: imageFailure(error) }); }
    if (signal?.aborted || !isEnabled()) return await finishTurn(state, turn, 'stopped', { text: turn.text });
    // Capture before acceptance/output changes canonical history. A sample
    // from this attempt can only calibrate this exact request surface.
    const start = turn.process?.steps.length;
    const previousText = turn.text, previousReasoning = turn.reasoning;
    let recovery;
    const result = await streamHistory(state, {
      protocol: state.requestSearch?.native ? geminiSearchWire : protocolFor(state.config),
      network: environment.network,
      scheduler: environment.scheduler,
      baseUrl: (state.config?.baseUrl ?? normalizeQuickAskSettings(getSettings()?.quickAsk).baseUrl),
      providerProfileId: state.config?.providerProfileId,
      extendedCache: providerExtendedCache(state.config, getSettings()?.quickAsk),
      body,
      apiKey: resolveApiKey(state),
      signal,
      idleTimeoutMs,
      policy,
      nonStreaming: state.requestSearch?.native || state.nonStreaming,
      onEvent(event) {
        if (event.type === "terminal") {
          turn.incompleteReason = event.incompleteReason;
          turn.refusalExplanation = event.refusalExplanation;
        }
        if (event.recovery) recovery = event.recovery;
        else handleStreamEvent(state, turn, event);
      },
    });
    // Some Responses relays omit response.created. Only a completed or
    // incomplete result confirms the input in its absence.
    if (result.ok && !turn.accepted) {
      turn.responseId = result.responseId;
      void acceptAccepted(state, turn);
    }
    if (result.functionCalls?.length) result.functionCalls = result.functionCalls.filter(call => call.complete !== false);

    if (recovery) {
      turn.process?.recover(start, recovery);
      turn.text = previousText + result.text;
      turn.reasoning = previousReasoning + result.reasoning;
      turn.attemptHadText = turn.attemptHadReasoning = true;
    }
    // Some non-streaming adapters expose readable content only on completion.
    if (turn.process && !turn.attemptHadReasoning && result.reasoning) {
      turn.process.append("reasoning", result.reasoning); turn.reasoning += result.reasoning;
    }
    if (turn.process && !turn.attemptHadText && result.text) {
      turn.process.append("text", result.text); turn.text += result.text;
    }
    turn.process?.boundary();
    saveProcess(state, turn, true);
    turn.attemptHadReasoning = false; turn.attemptHadText = false;

    if (result.output) {
      turn.searchSources = normalizeSources([...turn.searchSources, ...responseSources(result.output)]);
      turn.searchSuggestions = [...new Set([...(turn.searchSuggestions ?? []), ...responseSuggestions(result.output)])];
      const queries = result.output.filter(isResponsesWebSearchCall).flatMap(item => item.action?.queries ?? (item.action?.query ? [item.action.query] : []));
      turn.serverSearchQueries = [...new Set([...(turn.serverSearchQueries ?? []), ...queries].filter(query => typeof query === 'string'))];
    }

    // Keep using buffered SSE after a fetch failure on this connection.
    if (result.nonStreaming && !state.requestSearch?.native) {
      state.nonStreaming = true;
    }
    if ((turn.explorations?.length || turn.imagePaths?.length || turn.pdfs?.length) && turn.accepted) {
      await acceptQueue;
      if (turn.transferCommitError) {
        turn.accepted = false;
        return await finishTurn(state, turn, "failed", { reasoning: "", error: turn.transferCommitError, usage: result.usageSamples });
      }
    }
    if (result.status === "aborted") {
      return await finishTurn(state, turn, "stopped", { text: result.text || turn.text, error: result.error, usage: result.usageSamples, reasoning: turn.reasoning || result.reasoning || "", output: result.output, functionCalls: result.functionCalls });
    }
    if (result.status === "completed" || result.status === "incomplete") {
      if (result.status === "completed" && Array.isArray(result.functionCalls) && result.functionCalls.length > 0) {
        const continued = await runToolContinuation(state, turn, result, signal);
        if (continued) return continued;
      }
      return await finishTurn(state, turn, result.status === "completed" ? "complete" : "incomplete", {
        text: result.text ?? turn.text,
        reasoning: turn.reasoning || result.reasoning || "",
        output: result.output,
        functionCalls: result.functionCalls,
        usage: result.usageSamples,
      });
    }

    const error = result.error ?? normalizeError({ kind: "transport", message: "attempt failed" });
    if (!result.accepted) {
      // Never accepted by the endpoint: the prior observed/transmitted state
      // stands and the turn stays explicitly retryable.
      return await finishTurn(state, turn, "failed", { text: turn.text, error, retryable: true });
    }
    // An accepted attempt that did not finish keeps its partial output and
    // never resubmits, so Context is not accepted twice.
    return await finishTurn(state, turn, "failed", { text: result.text || turn.text, error, retryable: true, usage: result.usageSamples, reasoning: turn.reasoning || result.reasoning || "", output: result.output, functionCalls: result.functionCalls });
  }

  // A sparse or lost terminal frame can omit confirmed Responses calls.
  // Preserve them before selecting which tools Quick Ask can execute.
  function mergeConfirmedCalls(protocol, output, functionCalls) {
    if (protocol.answersEveryToolCall || !functionCalls.length) return output;
    const present = new Set(output.filter(isResponsesFunctionCall).map(responsesCallId));
    const calls = functionCalls.filter(call => call.callId && call.name && !present.has(call.callId));
    return [...output, ...protocol.toolContinuationItems({ calls }).filter(isResponsesFunctionCall)];
  }

  // Execute the requested read-only calls, append their canonical items, and
  // continue the same turn. Tool calls, outputs, and the refreshed baselines
  // are append-only additions; nothing earlier is rewritten.
  async function runToolContinuation(state, turn, result, signal) {
    if ((!turn.question && !turn.imagePaths?.length && !turn.pdfs?.length) || !isEnabled()) return null;
    await acceptQueue;
    const tracker = trackerFor(state.sessionId);
    const ownToolLoop = createToolLoop({ executor: toolExecutor, tracker, config: { ...state.config, rendererVersion: turn.rendererVersion ?? RENDERER_VERSION } });
    const question = turn.toolQuestion ?? (turn.toolQuestion = ownToolLoop.beginQuestion({
      allowlist: tracker.allowlist?.() ?? [],
      documentAllowlist: tracker.contentAllowlist?.(),
      imageAllowlist: [...state.authorizedImagePaths],
      pdfAllowlist: tracker.pdfAllowlist?.(), model: state.config.model, includeImages: state.requestSupportsImages,
      pdfPageKeys: () => state.imageHistory.pageKeys(currentSurface(state)),
    }));
    question.state.imageTurn = state.imageTurn;
    question.state.pdfRegion = tracker.pdfRegion;
    question.state.pdfPageRegions = tracker.pdfPageRegions;
    question.state.pdfAvailable = tracker.pdfAvailable;
    // The transport reports completed calls on the attempt result; each one
    // carries its raw argument JSON so the canonical item stays byte-faithful.
    const protocol = protocolFor(state.config);
    const providerOutput = mergeConfirmedCalls(protocol, result.output ?? [], result.functionCalls);
    const calls = result.functionCalls
      .filter((call) => protocol.answersEveryToolCall || TOOL_NAMES.includes(call?.name))
      .map((call) => ({
        id: call.id ?? null,
        callId: call.callId ?? null,
        name: call.name,
        arguments: parseToolArguments(call.arguments),
        rawArguments: typeof call.arguments === "string" ? call.arguments : JSON.stringify(call.arguments ?? {}),
      }));
    if (calls.length === 0) return null;
    const batchId = `local-${turn.toolRounds ?? 0}`;
    const activity = (call, index) => ({ turnId: turn.turnId, batchId,
      callId: call.callId ?? `${batchId}-${index}`, name: call.name, arguments: toolParameters(call.arguments),
      ...(call.name === 'web_search' ? { provider: state.requestSearch?.provider } : {}) });
    const { items, results } = await ownToolLoop.runBatch(calls, question, {
      onCallQueued: (call, index) => TOOL_NAMES.includes(call.name) ? recordToolActivity(state, { ...activity(call, index), status: 'queued' }) : undefined,
      onCallStart: (call, index) => TOOL_NAMES.includes(call.name) ? recordToolActivity(state, { ...activity(call, index), status: 'running' }) : undefined,
      onCallEnd: (call, index, value) => TOOL_NAMES.includes(call.name) ? recordToolActivity(state, { ...activity(call, index),
        status: value.ok ? 'complete' : signal?.aborted ? 'cancelled' : 'failed', summary: toolSummary(call.name, value) }) : undefined,
      normalizePath: (path) => environment.vault.normalizePath(path),
      fitsInContext: (path, tokens) => getContextBudget(path, state.sessionId, requestCapacity(state), tokens) !== false,
      signal,
      search: turn.searchEnabled && state.requestSearch?.kind !== "off" ? async query => {
        let route = state.requestSearch;
        pushProjection(state, { kind: "search-status", status: "running", provider: route.provider });
        let result;
        if (route.kind === 'provider-search') {
          const child = await runProviderSearch(query, { environment, config: state.config, route, apiKey: resolveApiKey(state),
            extendedCache: providerExtendedCache(state.config, getSettings()?.quickAsk), signal, policy, idleTimeoutMs });
          const { usageSamples = [], ...evidence } = child;
          result = evidence;
          const attemptId = `attempt-${state.usage.attempts() + 1}`;
          const samples = usageSamples.map(sample => ({ ...sample, attemptId: sample.attemptId ?? attemptId, scope: 'search' }));
          recordUsage(state, samples);
          for (const sample of samples) await sessionStore.append(state.sessionId, 'turn/usage', sample);
        } else result = await searchClient.search(query, route, { signal, config: state.config });
        turn.searchSources = normalizeSources([...turn.searchSources, ...(result.sources ?? [])]);
        const status = { status: result.ok ? "complete" : "failed", provider: route.provider, code: result.code ?? null };
        turn.searchStatuses.push(status);
        await sessionStore.append(state.sessionId, "search/result", { turnId: turn.turnId, query, ...status, sources: result.sources ?? [] });
        pushProjection(state, { kind: "search-status", ...status });
        return result;
      } : null,
    });
    const tools = calls.map((call, index) => ({ call, ...results[index] }));
    const canonical = [...providerOutput, ...items.filter(isToolOutput)];
    await persistGeneration(state, turn, canonical, true, tools);
    recordUsage(state, result.usageSamples);
    for (const status of question.statuses) {
      pushProjection(state, { kind: "tool-status", turnId: turn.turnId, status });
    }
    if (signal?.aborted) return await finishTurn(state, turn, "stopped", { text: turn.text });
    turn.toolRounds = (turn.toolRounds ?? 0) + 1;
    turn.continuation = true;
    return await runAttempt(state, turn, signal);
  }

  function saveProcess(state, turn, final = false) {
    const steps = turn.process?.drain(final) ?? [];
    if (!steps.length) return;
    state.toolDisplayQueue = (state.toolDisplayQueue ?? Promise.resolve()).then(async () => {
      await acceptQueue;
      await sessionStore.append(state.sessionId, 'turn/process', { turnId: turn.turnId, version: PROCESS_VERSION, steps },
        { upgradeGuard: state.upgradeGuard });
    }).catch(() => { console.warn('Quick Ask could not save process presentation metadata.'); });
  }

  function processProjection(turn) {
    return turn.process ? { process: turn.process.steps, processVersion: PROCESS_VERSION } : {};
  }

  // Display metadata cannot change tool output, permission or model replay.
  function recordToolActivity(state, activity) {
    const turn = state.turn;
    if (turn?.process && activity.turnId === turn.turnId) {
      turn.process.tool(`${activity.turnId}:${activity.batchId}`, activity.callId);
      saveProcess(state, turn);
    }
    const updated = updateToolGroups(state.toolGroups ?? [], activity);
    state.toolGroups = updated.groups;
    pushProjection(state, { kind: 'tool-activity', group: updated.group, turnId: turn?.turnId, ...processProjection(turn ?? {}) });
    state.toolDisplayQueue = (state.toolDisplayQueue ?? Promise.resolve()).then(async () => {
      await acceptQueue;
      await sessionStore.append(state.sessionId, ['queued', 'running'].includes(activity.status) ? 'turn/tool-started' : 'turn/tool-finished', activity,
        { upgradeGuard: state.upgradeGuard });
    }).catch(() => { console.warn('Quick Ask could not save tool presentation metadata.'); });
    return state.toolDisplayQueue;
  }

  async function settleToolActivities(state, turn, status) {
    for (const group of state.toolGroups ?? []) {
      if (group.turnId !== turn.turnId) continue;
      for (const call of group.calls) if (['queued', 'running'].includes(call.status)) {
        await recordToolActivity(state, { ...call, turnId: turn.turnId,
          batchId: group.id.slice(`${turn.turnId}:`.length), status });
      }
    }
  }

  function handleStreamEvent(state, turn, event) {
    if (!event || typeof event !== "object") return;
    switch (event.type) {
      case "search-progress":
        if (!turn.serverSearchStarted) {
          turn.serverSearchStarted = true;
          void recordToolActivity(state, { turnId: turn.turnId, batchId: 'server', callId: 'server-search',
            name: 'web_search', server: true, provider: state.requestSearch?.provider, arguments: {}, status: 'running' });
        }
        pushProjection(state, { kind: "search-status", status: "running", provider: state.requestSearch?.provider });
        break;
      case "created":
        turn.responseId = event.responseId ?? turn.responseId;
        // `response.created` is the acceptance checkpoint: it is what moves
        // staged Context into canonical Context and starts tracking.
        void acceptAccepted(state, turn);
        break;
      case "text-delta":
        turn.attemptHadText = true;
        if (turn.process?.append("text", event.delta ?? "")) saveProcess(state, turn);
        turn.text += event.delta ?? "";
        pushProjection(state, { kind: "text", turnId: turn.turnId, text: turn.text, ...processProjection(turn) });
        break;
      case "reasoning-summary-delta":
      case "reasoning-text-delta":
        turn.attemptHadReasoning = true;
        if (turn.process?.append("reasoning", event.delta ?? "")) saveProcess(state, turn);
        turn.reasoning += event.delta ?? "";
        pushProjection(state, { kind: "reasoning", turnId: turn.turnId, text: turn.reasoning, ...processProjection(turn) });
        break;
      default:
        pushProjection(state, { kind: "stream", turnId: turn.turnId, event });
        break;
    }
  }

  let acceptQueue = Promise.resolve();
  function acceptAccepted(state, turn) {
    if (turn.accepted) return acceptQueue;
    turn.accepted = true;
    // Render before any output of this turn joins the history, so the search
    // state message matches the request that was sent.
    const { items, explorations, pdfIndex } = renderTurnInput(state, turn);
    const pdfs = turn.pdfs?.length ? state.imageHistory.recordPdfs(currentSurface(state), turn.pdfs) : undefined;
    const rendered = items.map(item => {
      const normalized = canonicalItem(item, turn.config);
      if (state.searchStates.has(item)) state.searchStates.set(normalized, state.searchStates.get(item));
      return normalized;
    });
    state.effortAnchor = effortAnchorFor(turn);
    acceptQueue = acceptQueue.then(async () => {
      await sessionStore.append(state.sessionId, "turn/response-created", {
        turnId: turn.turnId, responseId: turn.responseId ?? null, stored: false,
      });
      // The endpoint accepted this turn, so the exact mutations it carried
      // become canonical Context and tracking begins.
      trackerFor(state.sessionId).acceptTurn(state.pendingMutations ?? undefined);
      await sessionStore.append(state.sessionId, "turn/accepted", { turnId: turn.turnId });
      const refs = (turn.images ?? []).map(imageRef);
      const waitForCommit = explorations.length || refs.length || pdfs;
      const appendInput = () => {
        if (pdfs) {
          state.contextProjection.bindPdfs(rendered[pdfIndex], pdfs, turn.additions, turn.rendererVersion);
          trackerFor(state.sessionId).acceptPdfs?.(pdfs);
        }
        state.imageHistory.rememberInput(rendered, turn.imagePaths, turn.turnId, refs, pdfs, pdfIndex);
        for (const item of rendered) appendCanonicalItem(state, item);
      };
      // Accepted input precedes every assistant output, including after a
      // restart. An ordinary turn keeps its input in memory even if the write
      // below fails, so its answer never appears without the question. A
      // transfer or attachment waits for durable input. A failed write fails the
      // turn and keeps the pending label, so the transfer must not also stay
      // in memory, and its note is authorized only after the write.
      if (!waitForCommit) appendInput();
      const searchIndex = rendered.findIndex(item => state.searchStates.has(item));
      await sessionStore.append(state.sessionId, "item/input", { items: rendered,
        ...(searchIndex >= 0 ? { searchState: { index: searchIndex, enabled: state.searchStates.get(rendered[searchIndex]) } } : {}),
        ...(explorations.length ? { explorations } : {}),
        ...(pdfs && { pdfs, pdfIndex }),
        ...(refs.length ? { images: turn.imagePaths, retainedImages: refs } : {}) }, { expectedConfig: turn.config });
      if (waitForCommit) appendInput();
      for (const transfer of acceptedExplorations({ items: rendered, explorations })) {
        if (transfer.path) trackerFor(state.sessionId).authorizeExploration?.(transfer.path);
      }
      rememberImages(state, turn.imagePaths);
      pushProjection(state, { kind: "accepted", turnId: turn.turnId,
        ...(explorations.length ? { explorations: turn.explorations, question: turn.question, images: turn.imagePaths } : {}),
        ...(refs.length ? { retainedImages: refs } : {}) });
    }).catch(error => {
      if (explorations.length || turn.imagePaths?.length || pdfs) turn.transferCommitError = normalizeError(error);
    });
    return acceptQueue;
  }

  // Commit the assembled answer before its separate tool results. Retain
  // native object identity across the image, origin and context projections.
  async function persistGeneration(state, turn, output, tool = false, tools = []) {
    const config = turn.config ?? state.config;
    const start = state.items.length;
    const answer = output.filter(item => !isToolOutput(item));
    const results = output.filter(isToolOutput);
    const commit = async (items, result, intermediate = tool) => {
      const image = result?.image && state.imageTurn.current.get(result.call);
      const pdfs = result?.pdf && state.imageHistory.recordPdfs(currentSurface(state), [result.pdf]);
      const images = image && [image.path];
      const refs = image && [imageRef(image)];
      const payload = { ...(items.length === 1 ? { item: items[0] } : { items }),
        ...(pdfs && { pdfs, ...(result.unreadTo && { unreadTo: result.unreadTo }),
          ...(result.unreadReason && { unreadReason: result.unreadReason }) }),
        ...(intermediate && { tool: true }), ...(image && { imagePaths: images, retainedImages: refs }) };
      const saved = await sessionStore.append(state.sessionId, "item/output", payload,
        { expectedConfig: config, project: true, upgradeGuard: state.upgradeGuard });
      const projected = Array.isArray(saved) ? saved.map(r => r.payload.item) : items.map(item => canonicalItem(item, config));
      for (const item of projected) {
        if (image) {
          const target = state.imageHistory.remember(item, images, turn.turnId, refs);
          state.imageTurn.bindResult(result.call, target);
          rememberImages(state, images);
        }
        if (pdfs) {
          trackerFor(state.sessionId).acceptPdfResult?.(pdfs[0]);
          state.contextProjection.bindPdfResult(item, payload);
          state.imageHistory.bindPages(item, pdfs, turn.turnId);
        }
        appendCanonicalItem(state, item, false, config);
        pushProjection(state, { kind: intermediate ? "tool" : "output", item, turnId: turn.turnId });
      }
    };
    // Retrieval can finish a turn before the first upgrade. Legacy readers
    // consume one output item per physical record.
    if (state.upgradeGuard) {
      for (const item of answer) await commit([item]);
    } else if (answer.length) await commit(answer);
    for (const [index, result] of results.entries()) await commit([result], tools[index]);
    // A Responses generation can end with filtered or unexecuted calls,
    // including alongside an executed batch. Pair them before continuing.
    if (!protocolFor(config).answersEveryToolCall && answer.some(isResponsesFunctionCall)) {
      const records = state.items.slice(start).map(item => ({ kind: "item/output", payload: { item } }));
      for (const missing of missingToolResults(records, config)) {
        await commit([missing.item], null, true);
        const callId = toolOutputId(missing.item);
        const call = answer.find(item => isResponsesFunctionCall(item) && responsesCallId(item) === callId);
        if (TOOL_NAMES.includes(call?.name)) {
          // Replay groups calls without a start activity under legacy-local.
          await recordToolActivity(state, { turnId: turn.turnId, batchId: 'legacy-local', callId,
            name: call.name, arguments: toolParameters(call.arguments), status: 'interrupted' });
        }
      }
    }
  }

  async function finishTurn(state, turn, status, { text = "", reasoning = turn.reasoning ?? "", error = null, output = null, functionCalls = [], usage = null } = {}) {
    await acceptQueue;
    const hint = mixedSearchErrorHint(error, state.requestSearch);
    if (hint) error = { ...error, hint };
    if (turn.serverSearchStarted || output?.some(isResponsesWebSearchCall)) {
      const searchStatus = { status: status === "complete" ? "complete" : "failed", provider: state.requestSearch?.provider, code: status === "complete" ? null : status };
      turn.searchStatuses ??= []; turn.searchStatuses.push(searchStatus);
      pushProjection(state, { kind: "search-status", ...searchStatus });
      const queries = turn.serverSearchQueries ?? [];
      const nativeCalls = (output ?? []).filter(isResponsesWebSearchCall);
      const searchState = nativeCalls.some(call => call.status === 'failed') ? 'failed'
        : ((nativeCalls.length && nativeCalls.every(call => call.status === 'completed')) || status === 'complete') ? 'complete'
          : status === 'stopped' ? 'cancelled' : 'interrupted';
      await recordToolActivity(state, { turnId: turn.turnId, batchId: 'server', callId: 'server-search',
        name: 'web_search', server: true, provider: state.requestSearch?.provider,
        arguments: queries.length ? { query: queries.join('\n') } : {},
        status: searchState,
        summary: { sources: sourceSummary(turn.searchSources ?? []) } });
    }
    await settleToolActivities(state, turn, status === 'stopped' ? 'cancelled' : 'interrupted');
    saveProcess(state, turn, true);
    await state.toolDisplayQueue;
    const protocol = protocolFor(turn.config);
    const canonical = Array.isArray(output) && output.length ? output : [];
    // Display text can include an earlier tool round already in the log.
    if (!canonical.length && !protocol.replayStreamOutputOnly && (text || reasoning)) {
      canonical.push(protocol.assistantMessage(text));
    }
    if (protocol.answersEveryToolCall) {
      // Keep every native call in the log, with an explicit non-execution result
      // if the model did not finish a usable tool batch. This also keeps the
      // next local replay valid after a length/content-filter termination.
      const unfinishedCalls = canonical.flatMap(callsFromItem);
      canonical.push(...protocol.toolContinuationItems({
        calls: unfinishedCalls,
        outputs: unfinishedCalls.map(() => "Tool call not executed because the response did not complete a tool request."),
      }));
    }
    await persistGeneration(state, turn, mergeConfirmedCalls(protocol, canonical, functionCalls));
    if (Array.isArray(usage)) {
      recordUsage(state, usage);
    }
    const turnTotals = state.usage.totals();
    state.sessionUsage.addTurn(turnTotals);
    pushProjection(state, { kind: "usage", turnId: turn.turnId, turn: turnTotals, session: state.sessionUsage.total() });
    if (!turn.accepted) trackerFor(state.sessionId).rejectTurn();
    const refusal = status === "incomplete" && turn.incompleteReason === "refusal"
      ? { incompleteReason: "refusal", refusalExplanation: turn.refusalExplanation } : {};
    const finished = await sessionStore.append(state.sessionId, "turn/finished", {
      turnId: turn.turnId,
      config: turn.config ?? state.config,
      state: status,
      ...refusal,
      usageSamples: state.usageSamples ?? [],
      occupancyAnchor: state.occupancyAnchor,
      text,
      reasoning,
      error: error ? { code: error.code, message: error.message, status: error.status ?? null, ...(error.hint ? { hint: error.hint } : {}) } : null,
      sources: turn.searchSources ?? [], searchSuggestions: turn.searchSuggestions ?? [], searchStatuses: turn.searchStatuses ?? [], displayText: citedAnswer(text, output ?? []),
    });
    turn.status = status;
    turn.text = text;
    turn.reasoning = reasoning;
    turn.error = error;
    turn.controller = null;
    turn.images = [];
    delete turn.pdfs;
    const final = { status, turnId: turn.turnId, error, ...refusal, ...processProjection(turn) };
    if (refusal.incompleteReason) final.baseUrl = turn.config.baseUrl;
    pushProjection(state, { kind: "turn", answerText: text, ...final });
    return { ...final, text, reasoning, startedAt: turn.startedAt, finishedAt: finished?.at, sources: turn.searchSources ?? [], searchSuggestions: turn.searchSuggestions ?? [], searchStatuses: turn.searchStatuses ?? [], displayText: citedAnswer(text, output ?? []), accepted: turn.accepted === true, responseId: turn.responseId, retryable: Boolean(error) };
  }

  return { runAttempt, processProjection, settleToolActivities, finishTurn };
}

module.exports = { createConversationTurn };
