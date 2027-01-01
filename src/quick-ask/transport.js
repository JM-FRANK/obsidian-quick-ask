// Quick Ask transport: the Responses API request body, SSE framing, normalized
// failure classification, the bounded retry policy, and one streaming attempt.
//
// The module is pure Node-compatible CommonJS. It never requires `obsidian`,
// never reads the global `fetch`, and never touches `document` or `window`: the
// caller injects the `network` and `scheduler` capability slices built by
// src/quick-ask/environment.js. The caller resolves the API key for request
// headers and error redaction. It is never stored here.
//
// Vocabulary: one "attempt" is one request/stream
// cycle; the retry budget is shared across both native fetch and the
// buffered requestUrl fallback.

const { responsesCompat, generationBody } = require("./provider-compat");
const { createParser } = require("eventsource-parser");

// At most two automatic retries after the first attempt, so at most three
// attempts total.
const MAX_ATTEMPTS = 3;

// The retryable failure classes. AUTH, PROTOCOL, and ABORTED are deliberately
// absent: authentication failure is never retried, a protocol failure is the
// endpoint's explicit answer, and an aborted turn is the user's decision.
const RETRYABLE_CODES = Object.freeze([
  "EMPTY_RESPONSE",
  "RATE_LIMIT",
  "SERVER",
  "TIMEOUT",
  "TRANSPORT",
]);

// Deadlines that belong to this module rather than to a setting.
const INITIAL_DELAY_MS = 500;
const MAX_DELAY_MS = 10_000;
const JITTER_RATIO = 0.1;
const MAX_RETRY_AFTER_MS = 60_000;
// A stream that produces no data for five minutes is a TIMEOUT. The idle window
// is not a setting.
const DEFAULT_IDLE_TIMEOUT_MS = 300_000;

const TERMINAL_EVENT_TYPES = new Set(["response.completed", "response.incomplete", "response.failed"]);

// Build the JSON body for POST {baseUrl}/responses.
// `truncation`, `tool_choice`, and `parallel_tool_calls` are always present so
// that no ordinary Responses request depends on a provider's defaults.
function buildRequestBody({
  instructions,
  input,
  tools,
  toolChoice,
  parallelToolCalls,
  store,
  model,
  maxOutputTokens,
  reasoningEffort,
} = {}) {
  // Put reusable instructions ahead of the replayed history on the wire.
  const history = typeof input === "string" ? [responsesUserMessage(input)] : input ?? [];
  const body = {
    model,
    input: instructions ? [responsesInputMessage(responsesCompat.developerRole ? "developer" : "system", instructions), ...history] : input,
    tool_choice: toolChoice ?? "auto",
    parallel_tool_calls: parallelToolCalls ?? true,
    truncation: "disabled",
  };
  if (reasoningEffort !== undefined) body[responsesCompat.thinkingField] = { effort: reasoningEffort, ...(reasoningEffort !== "none" ? { summary: "auto" } : {}) };
  if (Array.isArray(tools) && tools.length > 0) body.tools = tools;
  if (responsesCompat.store && typeof store === "boolean") body.store = store;
  // The fallback summarizer requests its fixed output cap; an ordinary turn
  // does not send the field at all.
  if (Number.isInteger(maxOutputTokens) && maxOutputTokens > 0) {
    body[responsesCompat.maxTokensField] = maxOutputTokens;
  }
  return body;
}

// ---------------------------------------------------------------------------
// Responses protocol vocabulary
// ---------------------------------------------------------------------------
// transport owns every Responses wire fact: the request body, the endpoint
// paths, the canonical item shapes, and the SSE-to-event mapping above. Callers
// build and read items through these constructors and predicates instead of
// writing Responses literals, so this knowledge lives in one module.

const RESPONSES_PATH = "/responses";

function responsesCreateUrl(baseUrl) {
  return `${baseUrl}${RESPONSES_PATH}`;
}

function responsesCompactUrl(baseUrl) {
  return `${baseUrl}${RESPONSES_PATH}/compact`;
}

function responsesInputTokensUrl(baseUrl) {
  return `${baseUrl}${RESPONSES_PATH}/input_tokens`;
}

// The stored Response resource URL, used for both retrieval and deletion.
function responsesResponseUrl(baseUrl, responseId) {
  return `${baseUrl}${RESPONSES_PATH}/${encodeURIComponent(responseId)}`;
}

// `input_text` and `output_text` are the Responses content-part types for
// a request and a stored answer.
function responsesInputMessage(role, text) {
  return { type: "message", role, content: [{ type: "input_text", text }] };
}

function responsesUserMessage(text) {
  return responsesInputMessage("user", text);
}

function responsesAssistantMessage(text, phase) {
  return { type: "message", role: "assistant", ...(phase && { phase }), content: [{ type: "output_text", text }] };
}

function responsesFunctionCallItem({ id, callId, name, arguments: args } = {}) {
  return { type: "function_call", id: id ?? undefined, call_id: callId ?? undefined, name, arguments: args };
}

function responsesFunctionCallOutputItem({ callId, output } = {}) {
  return { type: "function_call_output", call_id: callId ?? undefined, output: output ?? "" };
}

function isResponsesFunctionCall(item) {
  return item?.type === "function_call";
}

function isResponsesFunctionCallOutput(item) {
  return item?.type === "function_call_output";
}

function parseToolArguments(raw) {
  if (raw == null) return {};
  if (typeof raw === "object") return raw;
  try {
    const parsed = JSON.parse(String(raw));
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

// Every function call in one completed Responses output, with its wire
// arguments parsed. Which tool names matter is caller policy, not protocol
// knowledge, so this does not filter.
function responsesFunctionCallsFrom(output) {
  if (!Array.isArray(output)) return [];
  return output.filter(isResponsesFunctionCall).map((item) => ({
    id: item.id ?? null,
    callId: item.call_id ?? item.callId ?? null,
    name: item.name,
    arguments: parseToolArguments(item.arguments),
  }));
}

// The canonical continuation items for one executed batch: each wire-ready call
// paired with its output, exactly as the conversation stores and replays them.
function responsesToolContinuationItems({ calls, outputs }) {
  const items = [];
  calls.forEach((call, index) => {
    items.push(responsesFunctionCallItem({ id: call.id, callId: call.callId, name: call.name, arguments: call.arguments }));
    items.push(responsesFunctionCallOutputItem({ callId: call.callId, output: outputs?.[index] ?? "" }));
  });
  return items;
}

function isResponsesMessage(item) {
  return item?.type === "message";
}

// The readable text of a Responses message item: its content parts joined.
function responsesMessageText(item) {
  const blocks = responsesMessageBlocks(item);
  return blocks.map(block => block.text ?? "").join("")
    || blocks.filter(block => block.type === "refusal").map(block => block.refusal ?? "").join("");
}

function isResponsesUserMessage(item) {
  return isResponsesMessage(item) && item.role === "user";
}

function isResponsesWebSearchCall(item) {
  return item?.type === "web_search_call";
}

// The non-function tools in a request: Responses built-ins such as server-side
// web search, which are dropped when the per-question tool budget is spent.
function responsesBuiltInTools(tools) {
  return tools.filter((tool) => tool.type !== "function");
}

function deepFreeze(value) {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const key of Object.keys(value)) deepFreeze(value[key]);
  }
  return value;
}

// A function-tool declaration wrapped in the Responses wire shape. The tool's own
// name, description and parameter schema stay with the feature that owns them.
function responsesFunctionTool({ name, description, parameters }) {
  return deepFreeze({ type: "function", name, description, parameters, strict: true });
}

function responsesMessageBlocks(item) {
  return Array.isArray(item?.content) ? item.content.filter(block => block && typeof block === "object") : [];
}

// The URL citations carried by one content part, flattening the annotation's
// `url_citation` wrapper. Caller policy decides what to do with them.
function responsesCitationAnnotations(block) {
  return (Array.isArray(block?.annotations) ? block.annotations : [])
    .filter((annotation) => annotation?.type === "url_citation")
    .map((annotation) => annotation.url_citation ?? annotation);
}

// Raw citation rows from one completed Responses output: built-in search action
// sources first, then per-message inline annotations. Normalization is caller policy.
function responsesCitationRows(output) {
  const rows = [];
  for (const item of output ?? []) {
    rows.push(...(item?.action?.sources ?? []));
    if (isResponsesWebSearchCall(item) && ['open_page', 'find_in_page'].includes(item.action?.type) && item.action.url)
      rows.push({ url: item.action.url });
    for (const block of responsesMessageBlocks(item)) rows.push(...responsesCitationAnnotations(block));
  }
  return rows;
}

// The counting endpoint returns its count at the top level rather than inside
// a response usage object, even though the wire field has the same name.
function responsesInputTokenCount(payload) {
  return payload?.input_tokens;
}

// ---------------------------------------------------------------------------
// Failure normalization
// ---------------------------------------------------------------------------

// Neutral fallbacks used only when neither the provider nor the thrown error
// supplied any text. They describe the transport fact, never a diagnosed cause.
const FALLBACK_MESSAGES = Object.freeze({
  AUTH: "The endpoint rejected the credential",
  RATE_LIMIT: "The endpoint rate limited the request",
  TIMEOUT: "The request timed out",
  SERVER: "The endpoint reported a server error",
  TRANSPORT: "Transport failure",
  EMPTY_RESPONSE: "The endpoint returned no response payload",
  PROTOCOL: "The endpoint returned an unexpected response",
  // A provider context-window overflow is labelled so the caller can compact
  // and retry it; it is never a retryable transport class.
  CONTEXT_OVERFLOW: "The request exceeded the context window",
  ABORTED: "The request was aborted",
});

function isNormalizedError(value) {
  return value !== null
    && typeof value === "object"
    && typeof value.code === "string"
    && Object.hasOwn(FALLBACK_MESSAGES, value.code)
    && typeof value.message === "string";
}

function isAbortError(error) {
  if (error === null || typeof error !== "object") return false;
  return error.kind === "abort" || error.name === "AbortError" || error.code === "ABORT_ERR";
}

function errorMessage(error, fallback) {
  if (typeof error === "string" && error.length > 0) return error;
  if (error !== null && typeof error === "object" && typeof error.message === "string" && error.message.length > 0) {
    return error.message;
  }
  return fallback;
}

function redactApiKey(text, apiKey) {
  apiKey = apiKey?.trim();
  if (!apiKey || typeof text !== "string") return text;
  // HTTP errors without a message or code can fall back to the raw JSON body.
  const escaped = JSON.stringify(apiKey).slice(1, -1);
  if (escaped.includes("/")) {
    // JSON allows each slash to be escaped independently.
    const literal = escaped.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    text = text.replace(new RegExp(literal.replaceAll("/", "\\\\?/"), "g"), "[API key]");
  } else if (escaped !== apiKey) text = text.replaceAll(escaped, "[API key]");
  return text.replaceAll(apiKey, "[API key]");
}

function statusOrNull(value) {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

// Every failure leaves this module in one stable shape. `retryable` describes
// the failure class; the acceptance checkpoint and the attempt budget are
// decided by the retry policy, which knows the attempt's history.
function createFailure(code, { status = null, message, retryAfterMs = null } = {}) {
  return {
    code,
    status: statusOrNull(status),
    message: typeof message === "string" && message.length > 0 ? message : FALLBACK_MESSAGES[code],
    retryAfterMs: typeof retryAfterMs === "number" && Number.isFinite(retryAfterMs) && retryAfterMs > 0
      ? retryAfterMs
      : null,
    retryable: RETRYABLE_CODES.includes(code),
  };
}

// A Response-like object and Obsidian's requestUrl header record must both be
// readable, because native fetch and the buffered fallback use different
// header shapes.
function getHeader(headers, name) {
  if (headers === null || headers === undefined) return null;
  if (typeof headers.get === "function") {
    const value = headers.get(name);
    return typeof value === "string" ? value : null;
  }
  if (typeof headers !== "object") return null;
  const wanted = name.toLowerCase();
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() !== wanted) continue;
    const value = headers[key];
    if (typeof value === "string") return value;
    return value === null || value === undefined ? null : String(value);
  }
  return null;
}

// Honor retry-after-ms first, then Retry-After in seconds or as an HTTP date.
// The 60 s cap belongs to the retry policy: this function only reports what the
// provider asked for, and reports nothing when the asked-for wait already passed.
function parseRetryAfterMs(headers, now) {
  const milliseconds = getHeader(headers, "retry-after-ms");
  if (milliseconds !== null && /^\d+(\.\d+)?$/.test(milliseconds.trim())) {
    const value = Number.parseFloat(milliseconds);
    if (Number.isFinite(value) && value > 0) return value;
  }
  const raw = getHeader(headers, "retry-after");
  if (raw === null) return null;
  const value = raw.trim();
  if (value.length === 0) return null;
  if (/^\d+(\.\d+)?$/.test(value)) {
    const millisecondsFromSeconds = Number.parseFloat(value) * 1000;
    return Number.isFinite(millisecondsFromSeconds) && millisecondsFromSeconds > 0
      ? millisecondsFromSeconds
      : null;
  }
  const at = Date.parse(value);
  if (!Number.isFinite(at)) return null;
  const wait = at - now();
  return wait > 0 ? wait : null;
}

// The provider's own error payload, kept verbatim. `error` may be nested under
// `error` or be the top-level object, matching the shapes OpenAI-compatible
// endpoints actually return.
function parseProviderError(bodyText) {
  if (typeof bodyText !== "string" || bodyText.length === 0) return null;
  let parsed;
  try {
    parsed = JSON.parse(bodyText);
  } catch {
    return { text: bodyText };
  }
  if (parsed === null || typeof parsed !== "object") return null;
  const source = parsed.error !== null && typeof parsed.error === "object" ? parsed.error : parsed;
  const stringError = typeof parsed.error === "string" ? parsed.error : null;
  return { ...providerErrorDetail(source), stringError, nested: source !== parsed };
}

function providerErrorDetail(error) {
  if (error === null || typeof error !== "object") return { message: null, code: null };
  const message = typeof error.message === "string" && error.message.length > 0 ? error.message : null;
  const type = typeof error.type === "string" && error.type.length > 0 ? error.type : null;
  const code = typeof error.code === "string" && error.code.length > 0 ? error.code : type;
  return { message, code, type };
}

// The retryable HTTP classes: 408, 409, 429, and 5xx. Everything else is
// the endpoint's explicit answer. Authentication is never retried.
function httpErrorCode(status) {
  if (status === 401 || status === 403) return "AUTH";
  if (status === 408) return "TIMEOUT";
  if (status === 409) return "TRANSPORT";
  if (status === 429) return "RATE_LIMIT";
  if (status >= 500) return "SERVER";
  return "PROTOCOL";
}

// A terminal `response.failed` or top-level `error` event carries the provider's
// own code. The mapping only names a class; the provider's message is preserved.
function providerFailureCode(error, status) {
  if (typeof status === "number" && Number.isFinite(status) && status >= 400) return httpErrorCode(status);
  const { code } = providerErrorDetail(error);
  const detail = typeof code === "string" ? code.toLowerCase() : "";
  if (/rate.?limit|too.?many.?requests/.test(detail)) return "RATE_LIMIT";
  if (/auth|api.?key|unauthorized|forbidden|permission/.test(detail)) return "AUTH";
  if (/timeout|timed.?out/.test(detail)) return "TIMEOUT";
  if (/server|internal|overload|unavailable/.test(detail)) return "SERVER";
  if (/empty/.test(detail)) return "EMPTY_RESPONSE";
  return "PROTOCOL";
}

// The conversation handles overflow recovery separately from transport retries.
const TOKEN_RATE_PATTERN = /\btpm\b|\bper\s*(?:1\s*)?min(?:ute)?\b|\bin the last minute\b|tokens?\s*\/\s*min|\brate\s*limit|too\s*many\s*requests/i;
const OVERFLOW_PATTERN = /context[_ ]length|context window|maximum context|too many tokens|too long|input token count .*exceeds the maximum number of tokens/i;

function isContextOverflow({ code, type, stringError, status, message, text } = {}) {
  if (status != null && status !== 400 && status !== 413 && status !== 422) return false;
  const codes = [code, type, stringError];
  if (codes.some(value => /^(?:context_overflow|(?:max_)?context_length_exceeded)$/i.test(value))) return true;
  if (status == null) return false;
  // Quota errors can also say "too many tokens", even without a rate-limit code.
  const fields = [...codes, message, text];
  if (fields.some(value => TOKEN_RATE_PATTERN.test(value?.replace(/[_-]/g, " ")))) return false;
  return fields.some(value => OVERFLOW_PATTERN.test(value));
}

function normalizeError(error, { now = () => Date.now() } = {}) {
  if (isNormalizedError(error)) return { ...error };
  if (isAbortError(error)) {
    return createFailure("ABORTED", { message: errorMessage(error, FALLBACK_MESSAGES.ABORTED) });
  }
  const kind = error !== null && typeof error === "object" ? error.kind : null;
  if (kind === "timeout") {
    return createFailure("TIMEOUT", { message: errorMessage(error, FALLBACK_MESSAGES.TIMEOUT) });
  }
  if (kind === "empty") {
    return createFailure("EMPTY_RESPONSE", {
      status: error.status,
      message: errorMessage(error, FALLBACK_MESSAGES.EMPTY_RESPONSE),
    });
  }
  if (kind === "protocol") {
    return createFailure("PROTOCOL", {
      status: error.status,
      message: errorMessage(error, FALLBACK_MESSAGES.PROTOCOL),
    });
  }
  if (kind === "http") {
    const providerError = parseProviderError(error.bodyText);
    const providerMessage = providerError?.message ?? providerError?.code ?? null;
    const rawText = typeof error.bodyText === "string" ? error.bodyText.trim() : "";
    // A generic rejection can carry a more specific provider class. Prefer it
    // over overflow wording without making an HTTP 400 eligible for retries.
    const detail = error.status === 400 && providerError?.nested ? providerError : null;
    const providerCode = detail ? providerFailureCode(detail) : "PROTOCOL";
    if (providerCode !== "PROTOCOL") {
      const failure = createFailure(providerCode, {
        status: error.status, message: providerMessage, retryAfterMs: parseRetryAfterMs(error.headers, now),
      });
      return { ...failure, retryable: false };
    }
    if (isContextOverflow({ ...providerError, status: error.status })) {
      return createFailure("CONTEXT_OVERFLOW", {
        status: error.status,
        message: providerMessage ?? rawText.slice(0, 500) ?? FALLBACK_MESSAGES.PROTOCOL,
      });
    }
    const message = providerMessage
      ?? (rawText.length > 0 ? rawText.slice(0, 500) : errorMessage(error, FALLBACK_MESSAGES[httpErrorCode(error.status)]));
    return createFailure(httpErrorCode(error.status), {
      status: error.status,
      message,
      retryAfterMs: parseRetryAfterMs(error.headers, now),
    });
  }
  if (kind === "provider") {
    const detail = providerErrorDetail(error.error);
    const message = detail.message ?? detail.code ?? null;
    if (isContextOverflow({ ...detail, status: error.status })) {
      return createFailure("CONTEXT_OVERFLOW", { status: error.status, message: message ?? FALLBACK_MESSAGES.PROTOCOL });
    }
    const code = providerFailureCode(error.error, error.status);
    return createFailure(code, {
      status: error.status,
      message,
      retryAfterMs: parseRetryAfterMs(error.headers, now),
    });
  }
  if (kind === "transport") {
    return createFailure("TRANSPORT", { message: errorMessage(error, FALLBACK_MESSAGES.TRANSPORT) });
  }
  return createFailure("TRANSPORT", { message: errorMessage(error, FALLBACK_MESSAGES.TRANSPORT) });
}

// ---------------------------------------------------------------------------
// Retry policy
// ---------------------------------------------------------------------------

// One policy governs both transports. Its defaults are the confirmed ones:
// two automatic retries after the first attempt, 500 ms exponential backoff
// with 10 percent jitter under a 10 s local ceiling, and a 60 s cap on a
// provider-requested wait.
function createRetryPolicy(overrides = {}) {
  const initialDelayMs = overrides.initialDelayMs ?? INITIAL_DELAY_MS;
  const maxDelayMs = overrides.maxDelayMs ?? MAX_DELAY_MS;
  const jitterRatio = overrides.jitterRatio ?? JITTER_RATIO;
  const maxAttempts = overrides.maxAttempts ?? MAX_ATTEMPTS;
  const retryableCodes = overrides.retryableCodes ?? [...RETRYABLE_CODES];
  const maxRetryAfterMs = overrides.maxRetryAfterMs ?? MAX_RETRY_AFTER_MS;
  const random = typeof overrides.random === "function" ? overrides.random : Math.random;

  function classify(error) {
    if (typeof error === "string") return error;
    return normalizeError(error).code;
  }

  function backoffDelay(attempt) {
    const exponent = Math.min(Math.max(attempt - 1, 0), 30);
    const exponential = Math.min(initialDelayMs * 2 ** exponent, maxDelayMs);
    const jitter = 1 - jitterRatio + 2 * jitterRatio * random();
    return Math.min(exponential * jitter, maxDelayMs);
  }

  // `attempt` is the number of attempts already made, so the first failure is
  // attempt 1. `accepted` is the acceptance checkpoint: once any SSE event or
  // response.created has arrived, no automatic retry may happen, because the
  // endpoint already took responsibility for the turn.
  function decide({ error, attempt = 1, accepted = false } = {}) {
    if (accepted === true) return { retry: false, delayMs: null, reason: "accepted" };
    const normalized = normalizeError(error);
    if (normalized.code === "ABORTED") return { retry: false, delayMs: null, reason: "aborted" };
    // The proven retryable classes are transport, rate limit, timeout, server,
    // and empty response. A failure the normalizer marked non-retryable, such as
    // a provider context-window overflow, must not consume the budget: repeating
    // it cannot succeed, and the caller has a recovery path of its own.
    if (normalized.retryable !== true || !retryableCodes.includes(normalized.code)) {
      return { retry: false, delayMs: null, reason: "not-retryable" };
    }
    if (attempt >= maxAttempts) {
      return { retry: false, delayMs: null, reason: "attempts-exhausted" };
    }
    const requested = normalized.retryAfterMs;
    if (requested !== null) {
      if (requested > maxRetryAfterMs) {
        return { retry: false, delayMs: null, reason: "retry-after-exceeds-cap" };
      }
      return { retry: true, delayMs: requested, reason: "retry-after" };
    }
    return { retry: true, delayMs: backoffDelay(attempt), reason: "backoff" };
  }

  return Object.freeze({
    initialDelayMs,
    maxDelayMs,
    jitterRatio,
    maxAttempts,
    retryableCodes: Object.freeze([...retryableCodes]),
    maxRetryAfterMs,
    classify,
    decide,
  });
}

// ---------------------------------------------------------------------------
// SSE framing
// ---------------------------------------------------------------------------

// Frame fields, event boundaries, BOM handling, and CRLF rules belong to the
// pinned eventsource-parser. This module only has to know where the trailing
// partial frame begins so the caller can re-feed it with the next chunk; the
// parser's own API keeps that leftover private.
//
// A frame ends at a blank line. The scan below returns the offset just past the
// last blank line, treating a lone trailing CR as possibly the first half of a
// CRLF that spans two chunks.
function frameTailStart(text) {
  let lineStart = 0;
  let restStart = 0;
  let index = 0;
  while (index < text.length) {
    const char = text[index];
    if (char === "\n") {
      if (index === lineStart) restStart = index + 1;
      lineStart = index + 1;
      index += 1;
      continue;
    }
    if (char === "\r") {
      if (index === text.length - 1) break;
      const next = text[index + 1] === "\n" ? index + 2 : index + 1;
      if (index === lineStart) restStart = next;
      lineStart = next;
      index = next;
      continue;
    }
    index += 1;
  }
  return restStart;
}

// The text decoder is a host capability: the network slice supplies it, and a
// host without the global still works because a string chunk needs no decoding.
// The abort controller comes from the network capability; a host without the
// global still gets a controller that aborts its own signal.
function createAbortController(network) {
  const Controller = network?.AbortController ?? (typeof AbortController === "function" ? AbortController : null);
  if (Controller) return new Controller();
  const listeners = new Set();
  const signal = {
    aborted: false,
    addEventListener: (_type, listener) => listeners.add(listener),
    removeEventListener: (_type, listener) => listeners.delete(listener),
  };
  return {
    signal,
    abort() {
      if (signal.aborted) return;
      signal.aborted = true;
      for (const listener of listeners) listener();
    },
  };
}

function createTextDecoder(network) {
  const Decoder = network?.TextDecoder ?? (typeof TextDecoder === "function" ? TextDecoder : null);
  return Decoder ? new Decoder() : null;
}

function decodeChunk(decoder, chunk) {
  if (typeof chunk === "string") return chunk;
  if (decoder === null) return String(chunk);
  return decoder.decode(chunk, { stream: true });
}

function decodeChunks(chunks, decoder = createTextDecoder(null)) {
  let text = "";
  for (const chunk of chunks) {
    if (chunk === null || chunk === undefined) continue;
    text += decodeChunk(decoder, chunk);
  }
  return text;
}

// Incremental framing: feed the unconsumed `rest` back in with the next chunk.
function parseSseEvents(chunksOrText) {
  const text = Array.isArray(chunksOrText) ? decodeChunks(chunksOrText) : decodeChunks([chunksOrText]);
  const restStart = frameTailStart(text);
  const events = [];
  if (restStart > 0) {
    const parser = createParser({
      onEvent(message) {
        events.push({ event: message.event ?? null, id: message.id ?? null, data: message.data });
      },
    });
    parser.feed(text.slice(0, restStart));
  }
  return { events, rest: text.slice(restStart) };
}

// ---------------------------------------------------------------------------
// Streaming attempt
// ---------------------------------------------------------------------------

// The scheduler slice owns time. A missing or partial slice falls back to the
// host clock rather than failing the attempt.
function attemptClock(scheduler) {
  return () => (typeof scheduler?.now === "function" ? scheduler.now() : Date.now());
}

function isOkResponse(response) {
  if (response === null || typeof response !== "object") return false;
  if (typeof response.ok === "boolean") return response.ok;
  return typeof response.status === "number" && response.status >= 200 && response.status < 300;
}

function emptyAttemptState() {
  return {
    accepted: false,
    responseId: null,
    text: "",
    reasoning: "",
    usage: null,
    terminalUsage: null,
    usageSamples: [],
    calls: new Map(),
    callOrder: [],
    terminal: null,
    terminalError: null,
  };
}

function indexKey(outputIndex) {
  return `index:${outputIndex}`;
}

function callRecordFor(state, key, outputIndex, callId = null) {
  // A partial terminal output can move a call to an earlier array position.
  const byCallId = callId != null ? state.callOrder.find(call => call.callId === callId) : null;
  const indexed = typeof outputIndex === "number" ? state.calls.get(indexKey(outputIndex)) : null;
  const conflict = (callId != null && indexed?.callId != null && indexed.callId !== callId)
    || (key != null && indexed?.id != null && indexed.id !== key);
  const existing = byCallId ?? state.calls.get(key) ?? (conflict ? null : indexed);
  const record = existing ?? { id: null, callId: null, name: null, arguments: "", emitted: false };
  if (!existing) state.callOrder.push(record);
  if (key !== null) state.calls.set(key, record);
  if (typeof outputIndex === "number") state.calls.set(indexKey(outputIndex), record);
  return record;
}

function finalizeCall(record, emit, complete = true) {
  // An unsuccessful flush preserves prior confirmation. Terminal output
  // can still confirm a call that was already emitted.
  record.complete ||= complete;
  if (record.emitted) return;
  record.emitted = true;
  emit({
    type: "function-call",
    call: { id: record.id, callId: record.callId, name: record.name, arguments: record.arguments },
  });
}

function emitUsage(state, payload, source, emit) {
  const usage = payload !== null && typeof payload === "object"
    ? (payload.response !== null && typeof payload.response === "object" && payload.response.usage
      ? payload.response.usage
      : payload.usage)
    : null;
  if (usage === null || typeof usage !== "object") return;
  const sample = { source, usage };
  state.usageSamples.push(sample);
  if (source === "terminal") state.terminalUsage = usage;
  else state.usage = usage;
  emit({ type: "usage", source, usage });
}

// Keep coordinates off the public delta events. Adjacent tokens from the
// same part need only one entry, even for long reasoning streams.
function streamPart(state, payload, type, emit) {
  const delta = payload?.delta;
  if (typeof delta !== "string" || !delta) return;
  const id = payload.item_id, output = payload.output_index;
  const index = type === "reasoning-summary-delta" ? payload.summary_index : payload.content_index;
  const parts = state.parts ??= [];
  const last = parts.at(-1);
  if (last?.type === type && last.id === id && last.output === output && last.index === index) last.text += delta;
  else parts.push({ type, id, output, index, text: delta });
  if (type === "text-delta") state.text += delta;
  else state.reasoning += delta;
  emit({ type, delta });
}

// Preserve the wire indices even when some blocks are not readable.
function terminalParts(item, type) {
  const content = Array.isArray(item?.content) ? item.content : [];
  if (type === "text-delta") {
    if (!isResponsesMessage(item)) return [];
    const text = content.map(part => part?.type === "output_text" || part?.type === "text" ? part.text : "");
    return text.some(Boolean) ? text : content.map(part => part?.type === "refusal" ? part.refusal : "");
  }
  if (item?.type !== "reasoning") return [];
  if (type === "reasoning-summary-delta") return (Array.isArray(item.summary) ? item.summary : []).map(part =>
    part?.type === "summary_text" || part?.type == null ? part?.text : "");
  return content.map(part => part?.type === "reasoning_text" || part?.type === "text" ? part.text : "");
}

function summaryMessage(previous, { id, phase }, index) {
  const same = previous && (id && previous.id ? id === previous.id : index === previous.index);
  if (!same) return { id, index, phase };
  return { id: id ?? previous.id, index: previous.index ?? index, phase: phase ?? previous.phase };
}

// A checkpoint needs the last message's output text before display recovery
// adds readable refusals. A sparse terminal message can omit streamed text.
function finalAnswerText(state, output) {
  const index = output.findLastIndex(isResponsesMessage);
  const answer = output[index];
  const message = answer ? summaryMessage(state.lastMessage, answer, index) : state.lastMessage;
  if (!message) return state.text;
  if (message.phase === "commentary") return "";
  const single = !answer || output.findIndex(isResponsesMessage) === index;
  const streamed = (state.parts ?? []).filter(part => {
    if (part.type !== "text-delta") return false;
    if (message.id && part.id) return part.id === message.id;
    if (message.index != null && part.output != null) return part.output === message.index;
    return single;
  }).map(part => part.text).join("");
  const terminal = typeof answer?.content === "string" ? answer.content : responsesMessageBlocks(answer)
    .filter(part => part?.type === "output_text" || part?.type === "text").map(part => part.text).join("");
  return terminal.startsWith(streamed) ? terminal : streamed;
}

// Replay still uses the unmodified terminal array. Only reconcile readable
// parts when a terminal item supplies text the stream actually omitted.
function recoverTerminalText(output, state, emit) {
  const answer = output.findLastIndex(isResponsesMessage);
  const parts = [];
  for (const part of state.parts ?? []) {
    const byId = part.id ? output.findIndex(item => item?.id === part.id) : -1;
    if (byId >= 0) part.output = byId;
    // Repeated text cannot identify an item. Keep the whole stream as delivered.
    if (part.output == null) {
      if (!state.text && answer >= 0) {
        state.text = terminalParts(output[answer], "text-delta").join("");
        if (state.text) emit({ type: "text-delta", delta: state.text });
      }
      return;
    }
    parts.push(part);
  }
  const streamedCount = parts.length;
  const missing = [];
  output.forEach((item, position) => {
    const streamed = parts.filter(part => part.output === position);
    function complete(type, texts) {
      const seen = streamed.filter(part => part.type === type);
      // Without part indices the only safe prefix is this item's same-kind text.
      if (seen.length && seen.every(part => part.index == null)) texts = [texts.join("")];
      texts.forEach((text, index) => {
        if (typeof text !== "string" || !text) return;
        const matches = seen.filter(part => (part.index ?? 0) === index);
        const prefix = matches.map(part => part.text).join("");
        if (!text.startsWith(prefix) || text === prefix) return;
        const delta = text.slice(prefix.length);
        if (matches.length) matches.at(-1).text += delta;
        else parts.push({ type, output: position, index, text });
        missing.push({ type, delta });
      });
    }
    if (item?.type === "reasoning") {
      const summary = terminalParts(item, "reasoning-summary-delta");
      const hasSummary = streamed.some(part => part.type === "reasoning-summary-delta");
      const hasContent = streamed.some(part => part.type === "reasoning-text-delta");
      // Prefer a readable summary when neither representation was streamed.
      const summarize = hasSummary || (!hasContent && summary.some(Boolean));
      if (summarize) complete("reasoning-summary-delta", summary);
      if (hasContent || !summarize) complete("reasoning-text-delta", terminalParts(item, "reasoning-text-delta"));
    } else if (isResponsesMessage(item)) {
      complete("text-delta", terminalParts(item, "text-delta"));
    }
  });
  if (!missing.length) return;

  // A recovered prefix can precede an already streamed answer. Give the
  // process recorder the ordered items alongside the missing deltas.
  const steps = [];
  parts.sort((a, b) => a.output - b.output || (a.index ?? 0) - (b.index ?? 0));
  for (const part of parts) {
    const kind = part.type === "text-delta" ? "text" : "reasoning";
    const last = steps.at(-1);
    if (last?.output === part.output && last.kind === kind) last.text += part.text;
    else steps.push({ kind, output: part.output, text: part.text });
  }
  state.reasoning = steps.filter(step => step.kind === "reasoning").map(step => step.text).join("");
  state.text = steps.find(step => step.kind === "text" && step.output === answer)?.text ?? state.text;
  const search = output.findIndex(isResponsesWebSearchCall);
  if (search >= 0) steps.splice(steps.filter(step => step.output < search).length, 0, { kind: "tool" });
  const reorder = streamedCount || search >= 0 || steps.some(step => step.kind === "text" && step.output !== answer);
  for (const event of missing) emit(reorder ? { ...event, recovery: steps } : event);
}

// Only report unexpected reasoning removals. Keep provider metadata out of
// readable reasoning, model history and the session log.
function reasoningRemovals(transformations) {
  if (!Array.isArray(transformations)) return [];
  return transformations.filter(entry => entry?.type === "reasoning" && entry.action === "removed"
    && entry.reason !== "turn_boundary").map(({ id, reason }) => ({
      ...(typeof id === "string" && { id }), ...(typeof reason === "string" && { reason }),
    }));
}

// Normalize one framed Responses event into the transport's event vocabulary.
// Unknown events still count as the acceptance checkpoint; they simply emit
// nothing.
function handleFrame(frame, state, emit) {
  let payload = null;
  if (typeof frame.data === "string" && frame.data.length > 0) {
    try {
      payload = JSON.parse(frame.data);
    } catch {
      payload = null;
    }
  }
  const declared = typeof frame.event === "string" && frame.event.length > 0 ? frame.event : null;
  const type = declared ?? (payload !== null && typeof payload.type === "string" ? payload.type : null);
  if (type === null) return;

  if (TERMINAL_EVENT_TYPES.has(type)) {
    for (const record of state.callOrder) finalizeCall(record, emit, type === "response.completed");
    emitUsage(state, payload, "terminal", emit);
    const response = payload !== null && typeof payload.response === "object" ? payload.response : null;
    if (response !== null && typeof response.id === "string" && response.id.length > 0) {
      state.responseId = response.id;
    }
    const output = response !== null && Array.isArray(response.output) ? response.output : [];
    if (state.summary && type === "response.completed") state.text = finalAnswerText(state, output);
    else recoverTerminalText(output, state, emit);
    const removed = reasoningRemovals(response?.input_transformations);
    if (removed.length) {
      state.reasoningRemovals = removed;
      emit({ type: "diagnostic", code: "REASONING_REMOVED", removed });
    }
    output.forEach((item, index) => {
      if (item?.type !== "function_call") return;
      const record = callRecordFor(state, item.id ?? null, index, item.call_id);
      record.id = item.id ?? record.id; record.callId = item.call_id ?? record.callId;
      record.name = item.name ?? record.name; record.arguments = item.arguments ?? record.arguments;
      finalizeCall(record, emit);
    });
    // Keep the canonical items on the attempt state so the caller can persist
    // them for local replay and tool continuations.
    state.terminalOutput = output;
    if (type === "response.completed") {
      state.terminal = {
        type: "terminal", status: "completed", responseId: state.responseId, incompleteReason: null, output,
      };
    } else if (type === "response.incomplete") {
      const reason = response?.incomplete_details?.reason;
      state.terminal = {
        type: "terminal",
        status: "incomplete",
        responseId: state.responseId,
        incompleteReason: typeof reason === "string" && reason.length > 0 ? reason : null,
        output,
      };
    } else {
      state.terminalError = normalizeError({
        kind: "provider",
        error: response?.error ?? payload?.error ?? payload,
      });
      state.terminal = {
        type: "terminal", status: "failed", responseId: state.responseId, incompleteReason: null, output,
      };
    }
    emit(state.terminal);
    return;
  }

  if (type === "error") {
    for (const record of state.callOrder) finalizeCall(record, emit, false);
    state.terminalError = normalizeError({
      kind: "provider",
      error: payload !== null && typeof payload.error === "object" && payload.error !== null
        ? payload.error
        : payload,
    });
    state.terminal = {
      type: "terminal", status: "failed", responseId: state.responseId, incompleteReason: null, output: [],
    };
    emit(state.terminal);
    return;
  }

  emitUsage(state, payload, "stream", emit);

  if (state.summary && isResponsesMessage(payload?.item)
      && (type === "response.output_item.added" || type === "response.output_item.done")) {
    state.lastMessage = summaryMessage(state.lastMessage, payload.item, payload.output_index);
  }

  switch (type) {
    case "response.created": {
      const responseId = payload?.response?.id;
      if (typeof responseId === "string" && responseId.length > 0) {
        state.responseId = responseId;
        emit({ type: "created", responseId });
      } else {
        emit({ type: "created", responseId: null });
      }
      break;
    }
    case "response.output_text.delta":
      streamPart(state, payload, "text-delta", emit);
      break;
    case "response.reasoning_summary_text.delta":
    case "response.reasoning_summary.delta":
      streamPart(state, payload, "reasoning-summary-delta", emit);
      break;
    case "response.reasoning_text.delta":
      streamPart(state, payload, "reasoning-text-delta", emit);
      break;
    case "response.web_search_call.in_progress":
    case "response.web_search_call.searching":
      emit({ type: "search-progress" });
      break;
    case "response.output_item.added": {
      const item = payload?.item;
      if (item !== null && typeof item === "object" && item.type === "function_call") {
        const record = callRecordFor(state, item.id ?? null, payload?.output_index);
        record.id = item.id ?? record.id;
        record.callId = item.call_id ?? record.callId;
        record.name = item.name ?? record.name;
        if (typeof item.arguments === "string" && item.arguments.length > 0) record.arguments = item.arguments;
      }
      break;
    }
    case "response.function_call_arguments.delta": {
      const itemId = typeof payload?.item_id === "string" && payload.item_id.length > 0 ? payload.item_id : null;
      const record = callRecordFor(state, itemId, payload?.output_index);
      record.id = record.id ?? itemId;
      const delta = typeof payload?.delta === "string" ? payload.delta : "";
      record.arguments += delta;
      emit({ type: "function-call-delta", itemId: record.id, delta });
      break;
    }
    case "response.function_call_arguments.done": {
      const itemId = typeof payload?.item_id === "string" && payload.item_id.length > 0 ? payload.item_id : null;
      const record = callRecordFor(state, itemId, payload?.output_index);
      record.id = record.id ?? itemId;
      if (typeof payload?.arguments === "string" && payload.arguments.length > 0) record.arguments = payload.arguments;
      // Defer emission so output_item.done can still supply the name and call id.
      record.complete = true;
      break;
    }
    case "response.output_item.done": {
      const item = payload?.item;
      if (item !== null && typeof item === "object" && item.type === "function_call") {
        const record = callRecordFor(state, item.id ?? null, payload?.output_index);
        record.id = item.id ?? record.id;
        record.callId = item.call_id ?? record.callId;
        record.name = item.name ?? record.name;
        if (typeof item.arguments === "string" && item.arguments.length > 0) record.arguments = item.arguments;
        finalizeCall(record, emit);
      }
      break;
    }
    default:
      break;
  }
}

// The idle window is five minutes by default and resets on any received data.
// It is local transport state, never a setting.
function createIdleWatchdog({ scheduler, idleTimeoutMs, onFire }) {
  const enabled = typeof idleTimeoutMs === "number" && idleTimeoutMs > 0;
  let handle = null;
  let armed = false;
  function clear() {
    if (!armed) return;
    armed = false;
    scheduler.cancelDelay(handle);
    handle = null;
  }
  function arm() {
    if (!enabled) return;
    clear();
    armed = true;
    handle = scheduler.delay(idleTimeoutMs, () => {
      armed = false;
      handle = null;
      onFire();
    });
  }
  return { arm, clear, touch: arm };
}

// An abort is the user's decision, so nothing is retried. Partial output that
// already streamed is preserved: a stopped turn commits what the user saw.
function abortedAttempt(attempts, nonStreaming, state = emptyAttemptState()) {
  return attemptResultFrom(state, {
    status: "aborted",
    error: normalizeError({ kind: "abort" }),
    attempts,
    nonStreaming,
  });
}

function attemptResultFrom(state, { status, error, attempts, nonStreaming }) {
  return {
    status,
    ok: status === "completed" || status === "incomplete",
    responseId: state.responseId,
    text: state.text,
    reasoning: state.reasoning,
    functionCalls: state.callOrder
      // The stream can break after arguments.done but before emission.
      .filter((record) => record.emitted || record.complete)
      .map((record) => ({
        id: record.id,
        callId: record.callId,
        name: record.name,
        arguments: record.arguments,
        ...(record.complete === false && { complete: false }),
      })),
    // The endpoint's canonical output items, kept verbatim (including opaque
    // reasoning items) so local replay and tool continuations have the real
    // protocol shapes.
    output: state.terminalOutput ?? state.wire?.partialOutput?.(state) ?? null,
    usage: state.terminalUsage ?? state.usage,
    usageSamples: state.usageSamples,
    ...(state.searchEvidence && { searchEvidence: state.searchEvidence }),
    ...(state.reasoningRemovals && { reasoningRemovals: state.reasoningRemovals }),
    accepted: state.accepted,
    attempts,
    nonStreaming,
    error: error ?? null,
  };
}

async function runStreamAttempt({
  network,
  scheduler,
  url,
  apiKey,
  body,
  signal,
  onEvent,
  idleTimeoutMs,
  attempts,
  protocol,
  summary,
}) {
  const state = emptyAttemptState();
  state.summary = summary;
  // The attempt state carries its protocol adapter so the shared result builder
  // can ask for a partial output without knowing which protocol produced it.
  state.wire = protocol;
  // The abort controller is a host global; a test context may not provide one.
  const controller = typeof AbortController === "function"
    ? new AbortController()
    : { signal: { aborted: false }, abort() { this.signal.aborted = true; } };
  let callerAborted = false;
  let idleTimedOut = false;

  function onCallerAbort() {
    callerAborted = true;
    controller.abort(signal.reason);
  }
  if (signal !== null && signal !== undefined && signal.addEventListener) {
    signal.addEventListener("abort", onCallerAbort);
  }
  const watchdog = createIdleWatchdog({
    scheduler,
    idleTimeoutMs,
    onFire() {
      idleTimedOut = true;
      controller.abort();
    },
  });

  function idleTimeoutFailure() {
    return normalizeError({
      kind: "timeout",
      message: `Stream idle timeout after ${idleTimeoutMs} ms`,
    });
  }

  function release() {
    watchdog.clear();
    if (signal !== null && signal !== undefined && signal.removeEventListener) {
      signal.removeEventListener("abort", onCallerAbort);
    }
  }

  watchdog.arm();
  let response;
  try {
    response = await network.fetch(url, {
      ...streamRequest(protocol, apiKey, body),
      signal: controller.signal,
    });
  } catch (error) {
    release();
    if (callerAborted) return abortedAttempt(attempts, false);
    if (idleTimedOut) return failedAttempt(state, idleTimeoutFailure(), attempts, false);
    return failedAttempt(state, normalizeError(error), attempts, false);
  }

  if (!isOkResponse(response)) {
    let bodyText = "";
    try {
      bodyText = typeof response.text === "function" ? await response.text() : "";
    } catch {
      bodyText = "";
    }
    release();
    if (callerAborted) return abortedAttempt(attempts, false);
    if (idleTimedOut) return failedAttempt(state, idleTimeoutFailure(), attempts, false);
    return failedAttempt(state, normalizeError({
      kind: "http",
      status: response.status,
      headers: response.headers,
      bodyText,
    }, { now: attemptClock(scheduler) }), attempts, false);
  }

  const httpStatus = typeof response.status === "number" ? response.status : null;
  if (response.body === null || response.body === undefined) {
    release();
    return failedAttempt(state, normalizeError({ kind: "empty", status: httpStatus }), attempts, false);
  }

  const decoder = createTextDecoder(network);
  let buffer = "";
  let failure = null;
  try {
    for await (const chunk of response.body) {
      watchdog.touch();
      const text = decodeChunk(decoder, chunk);
      if (text.length === 0) continue;
      buffer = consumeSse(buffer + text, state, onEvent, signal);
      if (state.terminal !== null) break;
    }
  } catch (error) {
    if (callerAborted) {
      release();
      return abortedAttempt(attempts, false, state);
    }
    if (idleTimedOut) {
      release();
      return failedAttempt(state, idleTimeoutFailure(), attempts, false);
    }
    failure = normalizeError(error);
  }
  release();

  if (callerAborted) return abortedAttempt(attempts, false, state);
  if (failure !== null) return failedAttempt(state, failure, attempts, false);
  return finishResponse(state, httpStatus, attempts, false);
}

function streamRequest(protocol, apiKey, body) {
  return {
    method: "POST",
    headers: {
      ...(protocol.requestHeaders ? protocol.requestHeaders(apiKey) : { Authorization: `Bearer ${apiKey}` }),
      "Content-Type": "application/json",
      Accept: "text/event-stream",
    },
    body: JSON.stringify({ ...body, stream: true, ...protocol.streamBodyExtras }),
  };
}

function consumeSse(text, state, onEvent, signal) {
  const parsed = parseSseEvents(text);
  for (const frame of parsed.events) {
    if (signal?.aborted || state.terminal) break;
    state.accepted = true;
    state.wire.handleFrame(frame, state, onEvent);
  }
  return parsed.rest;
}

function finishResponse(state, httpStatus, attempts, buffered) {
  if (state.terminal !== null) {
    if (state.terminal.status === "failed") {
      return failedAttempt(state, state.terminalError ?? normalizeError({ kind: "protocol", status: httpStatus }), attempts, buffered);
    }
    return attemptResultFrom(state, {
      status: state.terminal.status,
      attempts,
      nonStreaming: buffered,
    });
  }
  if (!state.accepted) {
    return failedAttempt(state, normalizeError({ kind: "empty", status: httpStatus }), attempts, buffered);
  }
  return failedAttempt(state, normalizeError({
    kind: "protocol",
    status: httpStatus,
    message: "The response stream ended without a terminal event",
  }), attempts, buffered);
}

function failedAttempt(state, error, attempts, nonStreaming) {
  return attemptResultFrom(state, {
    status: "failed",
    error: normalizeError(error),
    attempts,
    nonStreaming,
  });
}

// A buffered JSON reply may already have been billed. Never retry it or
// interpret its content as an answer to a streaming request.
function bufferedJsonFailure(text, status) {
  let body;
  try { body = JSON.parse(text); } catch { return null; }
  const nested = body?.error && (typeof body.error === "string" ||
    (typeof body.error === "object" && !Array.isArray(body.error)));
  if (!nested && typeof body?.code !== "string" && typeof body?.type !== "string" && typeof body?.message !== "string") {
    return normalizeError({ kind: "protocol", status, message: "The endpoint must return SSE for streaming requests" });
  }
  // A 2xx envelope gives no error status. Classify the body as a generic
  // HTTP 400, then keep the actual status for diagnostics.
  const error = normalizeError({ kind: "http", status: 400, bodyText: text });
  return { ...error, status, retryable: false };
}

// requestUrl buffers the whole response. The environment owns cancellation
// while waiting. Only native fetch has an idle watchdog.
async function runRequestAttempt({ network, scheduler, url, apiKey, body, signal, onEvent, attempts, protocol, summary }) {
  const state = emptyAttemptState();
  state.summary = summary;
  state.wire = protocol;
  let response;
  try {
    const request = protocol.bufferedRequest
      ? protocol.bufferedRequest(apiKey, body)
      : streamRequest(protocol, apiKey, body);
    response = await network.request({ url, ...request, signal });
  } catch (error) {
    if (signal !== null && signal !== undefined && signal.aborted) return abortedAttempt(attempts, true);
    return failedAttempt(state, normalizeError(error), attempts, true);
  }
  if (signal !== null && signal !== undefined && signal.aborted) return abortedAttempt(attempts, true);

  const status = typeof response?.status === "number" ? response.status : null;
  if (!(status !== null && status >= 200 && status < 300)) {
    return failedAttempt(state, normalizeError({
      kind: "http",
      status,
      headers: response?.headers,
      bodyText: typeof response?.text === "string" ? response.text : "",
    }, { now: attemptClock(scheduler) }), attempts, true);
  }

  try {
    if (protocol.handleBufferedResponse) protocol.handleBufferedResponse(response, state, onEvent);
    else consumeSse(response.text ?? "", state, onEvent, signal);
  } catch (error) {
    return failedAttempt(state, normalizeError(error), attempts, true);
  }
  if (signal?.aborted) return abortedAttempt(attempts, true, state);
  if (!protocol.handleBufferedResponse && !state.accepted && response.text) {
    const failure = bufferedJsonFailure(response.text, status);
    if (failure) return failedAttempt(state, failure, attempts, true);
  }
  return finishResponse(state, status, attempts, true);
}

// An abortable wait: the injected scheduler owns the timer, and an abort during
// the wait settles it immediately so a stopped turn never hangs on backoff.
function waitForDelay(scheduler, signal, milliseconds) {
  return new Promise((resolve) => {
    if (signal !== null && signal !== undefined && signal.aborted) {
      resolve(false);
      return;
    }
    let settled = false;
    function finish(value) {
      if (settled) return;
      settled = true;
      if (signal !== null && signal !== undefined && signal.removeEventListener) {
        signal.removeEventListener("abort", onAbort);
      }
      resolve(value);
    }
    function onAbort() {
      scheduler.cancelDelay(handle);
      finish(false);
    }
    const handle = scheduler.delay(milliseconds, () => finish(true));
    if (signal !== null && signal !== undefined && signal.addEventListener) {
      signal.addEventListener("abort", onAbort);
    }
  });
}

// One turn is one or more attempts. Automatic retries happen only before the
// acceptance checkpoint: as soon as any SSE event or response.created arrives,
// the endpoint owns the turn and no retry may duplicate it.
// ---------------------------------------------------------------------------
// The Responses wire adapter
// ---------------------------------------------------------------------------
// Everything protocol-specific about one attempt, in one object: where the
// request goes, what streaming adds to the body, how frames and finished
// payloads become the shared event vocabulary, and what a partial output looks
// like. The transport shell above only ever talks to this interface, so adding
// a protocol means adding an adapter rather than editing the shell.
//
// Responses has no partial-output item: canonical items only exist once the
// terminal event has been folded, so an interrupted attempt yields none.
const RESPONSES_WIRE = Object.freeze({
  id: "responses",
  historyCalls: (calls, messages) => [...messages, ...calls.map(responsesFunctionCallItem)],
  createUrl: responsesCreateUrl,
  streamBodyExtras: Object.freeze({}),
  handleFrame,
  partialOutput: () => null,
});

async function streamAttempt(options = {}) {
  const {
    network,
    scheduler,
    baseUrl,
    apiKey,
    signal = null,
    onEvent = () => {},
    idleTimeoutMs = DEFAULT_IDLE_TIMEOUT_MS,
    policy = createRetryPolicy(),
    nonStreaming = false,
    summary = false,
  } = options;
  // The caller supplies the protocol adapter (see src/quick-ask/protocol.js).
  // The shell never selects one by name, so it holds no protocol knowledge.
  const protocol = options.protocol ?? RESPONSES_WIRE;
  if (protocol === null || typeof protocol !== "object" || typeof protocol.createUrl !== "function") {
    return failedAttempt(emptyAttemptState(), normalizeError({
      kind: "protocol",
      message: "A request protocol adapter is required",
    }), 0, false);
  }
  // Token counting reuses the model body. Apply generation fields only here,
  // before either SSE transport, leaving native JSON adapters untouched.
  const body = protocol.bufferedRequest ? options.body : generationBody(options);
  let url;
  try { url = protocol.createUrl(baseUrl, body); }
  catch (error) { return failedAttempt(emptyAttemptState(), normalizeError(error), 0, false); }
  // The legacy nonStreaming flag selects requestUrl buffering. A pre-event
  // native transport failure switches to it once, and the caller marks the
  // endpoint for the rest of the plugin lifecycle from the result.
  let useRequestTransport = nonStreaming === true || Boolean(protocol.bufferedRequest);
  let attempt = 0;

  for (;;) {
    if (signal !== null && signal !== undefined && signal.aborted) {
      return abortedAttempt(Math.max(attempt, 1), useRequestTransport);
    }
    attempt += 1;
    // A retry always starts a fresh attempt with a fresh response buffer.
    const result = useRequestTransport
      ? await runRequestAttempt({
        network, scheduler, url, apiKey, body, signal, onEvent, attempts: attempt, protocol, summary,
      })
      : await runStreamAttempt({
        network,
        scheduler,
        url,
        apiKey,
        body,
        signal,
        onEvent,
        idleTimeoutMs,
        attempts: attempt,
        protocol,
        summary,
      });
    if (result.ok || result.status === "aborted") return result;
    const decision = attempt >= MAX_ATTEMPTS ? { retry: false }
      : policy.decide({ error: result.error, attempt, accepted: result.accepted });
    if (!decision.retry) {
      result.error.message = redactApiKey(result.error.message, apiKey);
      return result;
    }
    if (decision.delayMs > 0) {
      const waited = await waitForDelay(scheduler, signal, decision.delayMs);
      if (!waited) return abortedAttempt(attempt, useRequestTransport);
    }
    if (!useRequestTransport && result.accepted !== true && result.error.code === "TRANSPORT") {
      useRequestTransport = true;
    }
  }
}

module.exports = {
  normalizeError,
  redactApiKey,
  isContextOverflow,
  buildRequestBody,
  parseSseEvents,
  streamAttempt,
  createRetryPolicy,
  createAbortController,
  RETRYABLE_CODES,
  MAX_ATTEMPTS,
  RESPONSES_WIRE,
  responsesCreateUrl,
  responsesCompactUrl,
  responsesInputTokensUrl,
  responsesResponseUrl,
  responsesUserMessage,
  responsesAssistantMessage,
  isResponsesFunctionCall,
  isResponsesFunctionCallOutput,
  parseToolArguments,
  responsesFunctionCallsFrom,
  responsesToolContinuationItems,
  isResponsesMessage,
  responsesMessageText,
  isResponsesUserMessage,
  isResponsesWebSearchCall,
  responsesBuiltInTools,
  responsesFunctionTool,
  responsesMessageBlocks,
  responsesCitationAnnotations,
  responsesCitationRows,
  responsesInputTokenCount,
};
