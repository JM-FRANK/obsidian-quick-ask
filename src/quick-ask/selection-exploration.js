const { normalizeQuickAskSettings, validateQuickAskSettings } = require("./settings");
const { protocolFor, isMessage, messageText } = require("./protocol");
const { createAbortController, createRetryPolicy, normalizeError, streamAttempt } = require("./transport");
const { ANSWER_INSTRUCTIONS, SUGGESTION_INSTRUCTIONS, parseSuggestions, splitSelectionAnswer, selectionPrompt, suggestionPrompt } = require("./selection-prompts");
const { resolveSelectionPosition } = require("./selection-position");

function errorDetail({ status, message }) {
  return status ? `HTTP ${status}: ${message}` : message;
}

// An exploration owns its source snapshot, connection, and all in-flight
// requests. It needs only the transport and secret capabilities.
function createSelectionExploration({ path, readNote, settings, secrets, network, scheduler, snapshot }) {
  const controller = createAbortController(network);
  const config = normalizeQuickAskSettings(snapshot?.connection ?? settings);
  const valid = validateQuickAskSettings(config).valid;
  const apiKey = valid ? secrets.resolve(config.secretId)?.trim() : null;
  const protocol = apiKey ? protocolFor(config) : null;
  // Transport parity with the sidebar: the same default retry policy, so a
  // TRANSPORT failure before the first SSE event can switch to the
  // non-streaming transport, and nothing is resent once an event arrived.
  // The first POST may already have reached the provider.
  const policy = createRetryPolicy();
  // Once switched, the exploration keeps the non-streaming transport for later
  // answers and suggestions, including after its snapshot is restored.
  let nonStreaming = snapshot?.nonStreaming === true;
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

  async function request(instructions, input, signal, onText, onReasoning) {
    let raw = "";
    let reasoning = "";
    let inlineReasoning = "";
    const result = await streamAttempt({
      protocol, network, scheduler, apiKey, baseUrl: config.baseUrl, signal, policy, nonStreaming,
      body: protocol.buildRequestBody({ model: config.model, instructions, input, store: false }),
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
    if (result.nonStreaming) nonStreaming = true;
    if (signal.aborted) return { status: "aborted" };
    const output = result.output?.filter(item => isMessage(item) && item.role === "assistant").map(messageText).join("");
    return { status: result.status, text: result.text || output || raw, detail: result.error && errorDetail(result.error),
      reasoning: result.reasoning || reasoning };
  }

  return {
    async answer(turn, ancestors = [], onText, onReasoning, stop) {
      if (controller.signal.aborted) return { status: "aborted" };
      if (!protocol) return { status: "failed", error: "config" };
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
        const input = selectionPrompt(protocol, note, turn, ancestors, rootPosition);
        const result = await request(ANSWER_INSTRUCTIONS, input, signal, onText, onReasoning);
        if (result.status === "aborted") return result;
        const { text, suggestions, reasoning } = splitSelectionAnswer(result.text);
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
      if (signal.aborted || !protocol) return [];
      const input = suggestionPrompt(protocol, turn);
      const result = await request(SUGGESTION_INSTRUCTIONS, input, signal);
      return result.status === "completed" ? parseSuggestions(splitSelectionAnswer(result.text).text) : [];
    },
    snapshot() {
      const { protocol, baseUrl, secretId, model, contextWindowTokens } = config;
      return { noteText, rootPosition, nonStreaming, connection: { protocol, baseUrl, secretId, model, contextWindowTokens } };
    },
    close() { controller.abort(); notePromise = null; noteText = null; rootPosition = null; },
  };
}

module.exports = { createSelectionExploration };
