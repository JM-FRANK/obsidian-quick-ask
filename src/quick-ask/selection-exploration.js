const { sessionConfigSnapshot, sessionContextWindow, validateQuickAskSettings } = require("./settings");
const { providerForConnection } = require("./provider-profiles");
const { protocolFor, isMessage, messageText } = require("./protocol");
const { createAbortController, createRetryPolicy, normalizeError, streamAttempt } = require("./transport");
const { ANSWER_INSTRUCTIONS, SUGGESTION_INSTRUCTIONS, parseSuggestions, splitSelectionAnswer, selectionPrompt, suggestionPrompt } = require("./selection-prompts");
const { freezeConversation } = require("./selection-conversation-source");
const { CONVERSATION_INSTRUCTIONS, conversationPrompt } = require("./selection-conversation-prompts");
const { resolveSelectionPosition } = require("./selection-position");
const { modelChoices, changedConnection } = require("./session-editing");
const { providerReasoningEfforts } = require("./provider-adapter");

function explorationConnection(config) {
  const { protocol, baseUrl, secretId, model, contextWindowTokens, providerProfileId, providerProfileName, providerSearchMode } = config;
  return { protocol, baseUrl, secretId, model, contextWindowTokens, providerProfileId, providerProfileName, providerSearchMode };
}

function pendingSidebar({ sessionId, messageKey, text, before = "", after = "" }) {
  return { frozen: false, sessionId, messageKey, text, before, after };
}

function errorDetail({ status, message }) {
  return status ? `HTTP ${status}: ${message}` : message;
}

// An exploration owns its source snapshot, connection, and all in-flight
// requests. It needs only the transport and secret capabilities.
function createSelectionExploration({ path, readNote, sidebar, settings, getSettings = () => settings, secrets, network, scheduler, snapshot }) {
  const controller = createAbortController(network);
  let material = snapshot?.sidebar ? { ...snapshot.sidebar } : sidebar ? pendingSidebar(sidebar) : null;
  let materialPromise;
  const fromSidebar = Boolean(material);
  const initial = snapshot?.connection ?? (sidebar ? sidebar.connection : sessionConfigSnapshot(getSettings()));
  let connection = bind(initial, snapshot?.nonStreaming === true);
  if (snapshot?.connection?.providerProfileId && !providerForConnection(initial, getSettings())) {
    connection.protocol = null;
  }
  let effort = (snapshot ? snapshot.reasoningEffort : sidebar?.reasoningEffort) ?? null;
  const policy = createRetryPolicy();
  const suggestionRequests = new WeakMap();

  function bind(source, nonStreaming = false) {
    const config = explorationConnection(source);
    const valid = validateQuickAskSettings(config).valid;
    const apiKey = valid ? secrets.resolve(config.secretId)?.trim() : null;
    return { config, apiKey, protocol: apiKey ? protocolFor(config) : null, nonStreaming };
  }

  function availableEfforts() {
    return providerReasoningEfforts(connection.config, getSettings());
  }

  function currentEffort() {
    return effort !== null && availableEfforts().includes(effort) ? effort : null;
  }

  function selection() {
    return { connection: { ...connection.config, contextWindowTokens: sessionContextWindow(connection.config, getSettings()) }, reasoningEffort: currentEffort() };
  }

  function modelOptions(defaultConnectionLabel, language) {
    const { config } = connection;
    const choices = modelChoices(getSettings(), config.protocol, defaultConnectionLabel, language);
    const matches = choices.filter(choice => !changedConnection(config, choice.config)
      && (!config.providerProfileId || config.providerProfileId === choice.profileId));
    // Older snapshots identify only the endpoint, key reference and model.
    const selected = matches.length === 1 ? matches[0] : null;
    const models = choices.map(choice => ({
      profileId: choice.profileId, model: choice.model, label: choice.label, detail: choice.detail, current: choice === selected,
    }));
    const efforts = availableEfforts();
    return { models, efforts, effort: efforts.includes(effort) ? effort : null };
  }

  function selectModel(profileId, model) {
    const choice = modelChoices(getSettings(), connection.config.protocol)
      .find(option => option.profileId === profileId && option.model === model);
    if (!choice || controller.signal.aborted) return false;
    const next = bind(choice.config, !changedConnection(connection.config, choice.config) && connection.nonStreaming);
    if (!next.apiKey) return false;
    connection = next;
    effort = currentEffort();
    return true;
  }

  function setReasoningEffort(value) {
    if (controller.signal.aborted || (value !== null && !availableEfforts().includes(value))) return false;
    effort = value;
    return true;
  }

  function conversationForRequest(contextWindowTokens) {
    if (material.frozen !== false) return material;
    if (!materialPromise) {
      const source = sidebar;
      materialPromise = Promise.resolve().then(() => source.readRecords()).then(records => {
        if (controller.signal.aborted) return null;
        const frozen = freezeConversation(records, material, contextWindowTokens);
        if (!frozen) return null;
        material = frozen;
        sidebar = null;
        return material;
      }).finally(() => { materialPromise = null; });
    }
    return materialPromise;
  }

  let noteText = snapshot?.noteText ?? null;
  let rootPosition = snapshot?.rootPosition ?? null;
  let notePromise = null;

  async function noteForRequest(root) {
    if (noteText !== null && rootPosition !== null) return { path, text: noteText };
    if (!notePromise) {
      notePromise = Promise.resolve().then(() => noteText ?? readNote()).then(text => {
        if (typeof text !== "string") throw new Error("Missing note");
        if (!controller.signal.aborted) {
          rootPosition = resolveSelectionPosition(text, { ...root.source, text: root.text });
          noteText = text;
        }
        return { path, text };
      }).catch(error => {
        notePromise = null;
        throw error;
      });
    }
    return notePromise;
  }

  // A reader can stop one answer while the exploration keeps running.
  // Closing the exploration still aborts every request it owns.
  function requestSignal(stop) {
    if (!stop) return { signal: controller.signal, release() {} };
    const local = createAbortController(network);
    const abort = () => local.abort();
    if (controller.signal.aborted || stop.aborted) abort();
    controller.signal.addEventListener("abort", abort);
    stop.addEventListener("abort", abort);
    return { signal: local.signal, release() {
      controller.signal.removeEventListener("abort", abort);
      stop.removeEventListener("abort", abort);
    } };
  }

  async function request(bound, reasoningEffort, instructions, input, signal, onText, onReasoning) {
    const { config, apiKey, protocol, nonStreaming } = bound;
    // One request is one attempt, as in a sidebar turn.
    const attemptId = globalThis.crypto.randomUUID();
    let raw = "";
    let incompleteReason, refusalExplanation;
    let reasoning = "";
    let inlineReasoning = "";
    const result = await streamAttempt({
      protocol, network, scheduler, apiKey, baseUrl: config.baseUrl, signal, policy, nonStreaming,
      providerProfileId: config.providerProfileId,
      body: protocol.buildRequestBody({ model: config.model, instructions, input, store: false, reasoningEffort: reasoningEffort ?? undefined }),
      onEvent(event) {
        if (signal.aborted) return;
        if (event.type === "terminal") ({ incompleteReason, refusalExplanation } = event);
        if (event.type === "reasoning-text-delta" || event.type === "reasoning-summary-delta") {
          reasoning += event.delta;
          onReasoning?.(reasoning);
        }
        if (event.type !== "text-delta" || (!onText && !onReasoning)) return;
        raw += event.delta;
        const parts = splitSelectionAnswer(raw, { streaming: true });
        if (!reasoning && parts.reasoning !== inlineReasoning) {
          inlineReasoning = parts.reasoning;
          onReasoning?.(inlineReasoning);
        }
        onText?.(parts.text);
      },
    });
    if (result.nonStreaming) bound.nonStreaming = true;
    const usage = { model: config.model ?? null,
      samples: (result.usageSamples ?? []).map(sample => ({ source: sample.source, usage: sample.usage, attemptId })) };
    if (signal.aborted) return usage.samples.length ? { status: "aborted", usage } : { status: "aborted" };
    const output = result.output?.filter(item => isMessage(item) && item.role === "assistant").map(messageText).join("");
    return { status: result.status, text: result.text || output || raw, incompleteReason, refusalExplanation, detail: result.error && errorDetail(result.error),
      reasoning: result.reasoning || reasoning, usage };
  }

  return {
    modelOptions, selectModel, setReasoningEffort, selection,
    rename(next) { path = next; },
    async answer(turn, ancestors = [], onText, onReasoning, stop, onSource) {
      if (controller.signal.aborted) return { status: "aborted" };
      const bound = connection;
      const selectedEffort = currentEffort();
      suggestionRequests.delete(turn);
      // A sidebar exploration uses its conversation's connection, not the
      // default one in settings, so it points the reader there instead.
      if (!bound.protocol) return { status: "failed", error: fromSidebar ? "session-config" : "config" };
      let release;
      try {
        const scope = requestSignal(stop);
        const { signal } = scope;
        release = scope.release;
        let input;
        if (fromSidebar) {
          if (material.frozen === false && typeof sidebar?.readRecords !== "function") {
            return { status: "failed", error: "sidebar-reader-unavailable" };
          }
          let frozen;
          try { frozen = await conversationForRequest(sessionContextWindow(bound.config, getSettings())); }
          catch (error) {
            return signal.aborted ? { status: "aborted" } : { status: "failed", error: "conversation", detail: errorDetail(normalizeError(error)) };
          }
          if (signal.aborted) return { status: "aborted" };
          if (!frozen) return { status: "failed", error: "message-unavailable" };
          input = conversationPrompt(bound.protocol, frozen, turn, ancestors);
        } else {
          let note;
          try { note = await noteForRequest(ancestors[0] ?? turn); }
          catch (error) {
            return signal.aborted ? { status: "aborted" } : { status: "failed", error: "note", detail: errorDetail(normalizeError(error)) };
          }
          if (signal.aborted) return { status: "aborted" };
          input = selectionPrompt(bound.protocol, note, turn, ancestors, rootPosition);
        }
        onSource?.();
        const instructions = fromSidebar ? CONVERSATION_INSTRUCTIONS : ANSWER_INSTRUCTIONS;
        const result = await request(bound, selectedEffort, instructions, input, signal, onText, onReasoning);
        if (result.status === "aborted") return result;
        const { text, suggestions, reasoning } = splitSelectionAnswer(result.text);
        if (result.status === "completed" && text.trim() && !suggestions.length) {
          suggestionRequests.set(turn, { bound, effort: selectedEffort });
        }
        return { text, suggestions, reasoning: result.reasoning || reasoning, detail: result.detail, usage: result.usage,
          ...(result.status === "incomplete" && result.incompleteReason === "refusal" &&
            { incompleteReason: "refusal", refusalExplanation: result.refusalExplanation }),
          status: result.status === "completed" && text.trim() ? "completed" : "failed",
          error: result.status === "incomplete" ? "incomplete" : "request" };
      } catch (error) {
        if (controller.signal.aborted || stop?.aborted) return { status: "aborted" };
        return { status: "failed", error: "request", detail: errorDetail(normalizeError(error)),
          text: turn.answer, reasoning: turn.reasoning };
      } finally { release?.(); }
    },
    // Suggestions normally arrive inside the answer. This fallback request
    // runs only when they did not, or when the reader retries them; its usage
    // goes to `onUsage` so the answer's figure includes it.
    async suggest(turn, onUsage) {
      const { signal } = controller;
      const followUp = suggestionRequests.get(turn);
      const bound = followUp?.bound ?? connection;
      const selectedEffort = followUp ? followUp.effort : currentEffort();
      suggestionRequests.delete(turn);
      if (signal.aborted || !bound.protocol) return [];
      const input = suggestionPrompt(bound.protocol, turn);
      const result = await request(bound, selectedEffort, SUGGESTION_INSTRUCTIONS, input, signal);
      if (result.usage) onUsage?.(result.usage);
      return result.status === "completed" ? parseSuggestions(splitSelectionAnswer(result.text).text) : [];
    },
    snapshot() {
      return { noteText, rootPosition, ...(material ? { sidebar: { ...material } } : {}), nonStreaming: connection.nonStreaming, ...selection() };
    },
    close() { controller.abort(); sidebar = null; material = null; notePromise = null; noteText = null; rootPosition = null; },
  };
}

module.exports = { createSelectionExploration };
