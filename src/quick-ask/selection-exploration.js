const { sessionConfigSnapshot, validateQuickAskSettings } = require("./settings");
const { protocolFor, isMessage, messageText } = require("./protocol");
const { createAbortController, createRetryPolicy, normalizeError, streamAttempt } = require("./transport");
const { ANSWER_INSTRUCTIONS, SUGGESTION_INSTRUCTIONS, parseSuggestions, splitSelectionAnswer, selectionPrompt, suggestionPrompt } = require("./selection-prompts");
const { resolveSelectionPosition } = require("./selection-position");
const { modelChoices, changedConnection } = require("./session-editing");
const { providerReasoningEfforts } = require("./provider-adapter");

function explorationConnection(config) {
  const { protocol, baseUrl, secretId, model, contextWindowTokens, providerProfileId, providerProfileName, providerSearchMode } = config;
  return { protocol, baseUrl, secretId, model, contextWindowTokens, providerProfileId, providerProfileName, providerSearchMode };
}

function errorDetail({ status, message }) {
  return status ? `HTTP ${status}: ${message}` : message;
}

// An exploration owns its source snapshot, connection, and all in-flight
// requests. It needs only the transport and secret capabilities.
function createSelectionExploration({ path, readNote, settings, getSettings = () => settings, secrets, network, scheduler, snapshot }) {
  const controller = createAbortController(network);
  const initial = snapshot?.connection ?? sessionConfigSnapshot(getSettings());
  let connection = bind(initial, snapshot?.nonStreaming === true);
  let effort = snapshot?.reasoningEffort ?? null;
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
    return { connection: { ...connection.config }, reasoningEffort: currentEffort() };
  }

  function modelOptions(defaultConnectionLabel) {
    const { config } = connection;
    const choices = modelChoices(getSettings(), config.protocol, defaultConnectionLabel);
    const matches = choices.filter(choice => !changedConnection(config, choice.config)
      && (!config.providerProfileId || config.providerProfileId === choice.profileId));
    // Older snapshots identify only the endpoint, key reference and model.
    const selected = matches.length === 1 ? matches[0] : null;
    const models = choices.map(choice => ({
      profileId: choice.profileId, model: choice.model, label: choice.label, current: choice === selected,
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
    let raw = "";
    let reasoning = "";
    let inlineReasoning = "";
    const result = await streamAttempt({
      protocol, network, scheduler, apiKey, baseUrl: config.baseUrl, signal, policy, nonStreaming,
      body: protocol.buildRequestBody({ model: config.model, instructions, input, store: false, reasoningEffort: reasoningEffort ?? undefined }),
      onEvent(event) {
        if (signal.aborted) return;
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
    if (signal.aborted) return { status: "aborted" };
    const output = result.output?.filter(item => isMessage(item) && item.role === "assistant").map(messageText).join("");
    return { status: result.status, text: result.text || output || raw, detail: result.error && errorDetail(result.error),
      reasoning: result.reasoning || reasoning };
  }

  return {
    modelOptions, selectModel, setReasoningEffort, selection,
    async answer(turn, ancestors = [], onText, onReasoning, stop) {
      if (controller.signal.aborted) return { status: "aborted" };
      const bound = connection;
      const selectedEffort = currentEffort();
      suggestionRequests.delete(turn);
      if (!bound.protocol) return { status: "failed", error: "config" };
      let release;
      try {
        const scope = requestSignal(stop);
        const { signal } = scope;
        release = scope.release;
        let note;
        try { note = await noteForRequest(ancestors[0] ?? turn); }
        catch (error) {
          return signal.aborted ? { status: "aborted" } : { status: "failed", error: "note", detail: errorDetail(normalizeError(error)) };
        }
        if (signal.aborted) return { status: "aborted" };
        const input = selectionPrompt(bound.protocol, note, turn, ancestors, rootPosition);
        const result = await request(bound, selectedEffort, ANSWER_INSTRUCTIONS, input, signal, onText, onReasoning);
        if (result.status === "aborted") return result;
        const { text, suggestions, reasoning } = splitSelectionAnswer(result.text);
        if (result.status === "completed" && text.trim() && !suggestions.length) {
          suggestionRequests.set(turn, { bound, effort: selectedEffort });
        }
        return { text, suggestions, reasoning: result.reasoning || reasoning, detail: result.detail,
          status: result.status === "completed" && text.trim() ? "completed" : "failed",
          error: result.status === "incomplete" ? "incomplete" : "request" };
      } catch (error) {
        if (controller.signal.aborted || stop?.aborted) return { status: "aborted" };
        return { status: "failed", error: "request", detail: errorDetail(normalizeError(error)),
          text: turn.answer, reasoning: turn.reasoning };
      } finally { release?.(); }
    },
    async suggest(turn) {
      const { signal } = controller;
      const followUp = suggestionRequests.get(turn);
      const bound = followUp?.bound ?? connection;
      const selectedEffort = followUp ? followUp.effort : currentEffort();
      suggestionRequests.delete(turn);
      if (signal.aborted || !bound.protocol) return [];
      const input = suggestionPrompt(bound.protocol, turn);
      const result = await request(bound, selectedEffort, SUGGESTION_INSTRUCTIONS, input, signal);
      return result.status === "completed" ? parseSuggestions(splitSelectionAnswer(result.text).text) : [];
    },
    snapshot() {
      return { noteText, rootPosition, nonStreaming: connection.nonStreaming, ...selection() };
    },
    close() { controller.abort(); notePromise = null; noteText = null; rootPosition = null; },
  };
}

module.exports = { createSelectionExploration };
