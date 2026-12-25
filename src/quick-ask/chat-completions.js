// Chat Completions wire adapter. The shared transport owns networking/retries;
// this module only builds native messages and folds protocol payloads.
const { chatCompat, chatSearchFields, chatHistoryItem } = require("./provider-compat");
const { reasoningAliases } = chatCompat;

function userMessage(content) { return { role: "user", content }; }
function assistantMessage(content) { return { role: "assistant", content }; }
function buildRequestBody({ model, instructions, input = [], tools = [], toolChoice = "auto", parallelToolCalls = true, maxOutputTokens, reasoningEffort, store, serverSearch } = {}) {
  const messages = serverSearch?.native ? input : input.map(chatHistoryItem);
  const body = { model, messages: [{ role: chatCompat.developerRole ? "developer" : "system", content: instructions ?? "" }, ...messages] };
  if (reasoningEffort !== undefined) body[chatCompat.thinkingField] = reasoningEffort;
  if (tools.length) Object.assign(body, { tools, tool_choice: toolChoice, parallel_tool_calls: parallelToolCalls });
  if (Number.isInteger(maxOutputTokens) && maxOutputTokens > 0) body[chatCompat.maxTokensField] = maxOutputTokens;
  if (chatCompat.store && typeof store === "boolean") body.store = store;
  Object.assign(body, chatSearchFields(serverSearch, tools));
  return body;
}
function functionTool(tool) {
  const { type, ...definition } = tool;
  return { type: "function", function: definition };
}
function functionCallsFrom(output) {
  return (output ?? []).flatMap(item => (item.tool_calls ?? []).map(call => ({
    id: call.id, callId: call.id, name: call.function?.name, arguments: call.function?.arguments ?? "",
  })));
}
function toolContinuationItems({ calls, outputs }) {
  return calls.map((call, index) => ({ role: "tool", tool_call_id: call.callId, content: outputs[index] ?? "" }));
}
function historyCalls(calls, messages) {
  if (calls.some(call => !/^[a-zA-Z0-9_-]{1,64}$/.test(call.name))) throw new Error("HISTORY_INCOMPATIBLE");
  const content = messages.map(message => message.content).join("\n\n") || null;
  return [{ role: "assistant", content, tool_calls: calls.map(call => ({
    id: call.callId, type: "function", function: { name: call.name, arguments: call.arguments },
  })) }];
}
function protocolError(message) { throw { kind: "protocol", message }; }
function accept(state, payload, emit) {
  if (state.chatCreated) return;
  state.chatCreated = true;
  state.responseId = typeof payload.id === "string" ? payload.id : null;
  emit({ type: "created", responseId: state.responseId });
}
function usage(state, value, emit) {
  if (!value || typeof value !== "object") return;
  state.usage = state.terminalUsage = value;
  const sample = { source: "terminal", usage: value };
  state.usageSamples.push(sample);
  emit({ type: "usage", ...sample });
}
function searchMetadata(state, message, emit) {
  if (Array.isArray(message.annotations)) {
    state.chatAnnotations ??= [];
    state.chatAnnotations.push(...message.annotations);
    if (message.annotations.some(annotation => annotation?.type === "url_citation")) emit({ type: "search-progress" });
  }
  // Keep opaque provider extensions without guessing a vendor-specific schema.
  if (message.extra_content && typeof message.extra_content === "object" && !Array.isArray(message.extra_content)) {
    state.chatExtraContent = { ...state.chatExtraContent, ...message.extra_content };
  }
}
function metadataFields(state) {
  return { ...(state.chatAnnotations ? { annotations: state.chatAnnotations } : {}),
    ...(state.chatExtraContent ? { extra_content: state.chatExtraContent } : {}) };
}
function complete(state, emit) {
  if (!state.chatFinish) protocolError("Chat Completions stream ended without a finish_reason");
  const calls = state.callOrder;
  if (state.chatFinish === "tool_calls" && !calls.length) protocolError("Missing Chat Completions tool calls");
  const ids = new Set();
  for (const call of calls) {
    if (ids.has(call.callId)) protocolError("Duplicate Chat Completions tool call ID");
    ids.add(call.callId);
    if (!call.callId || !call.name) protocolError("Incomplete Chat Completions tool call");
    call.emitted = state.chatFinish === "tool_calls";
    if (call.emitted) emit({ type: "function-call", ...call });
  }
  const message = assistantMessage(state.chatContent || (calls.length || state.chatRefusal ? null : ""));
  Object.assign(message, state.chatReasoning, metadataFields(state));
  if (state.chatRefusal) message.refusal = state.chatRefusal;
  if (calls.length) message.tool_calls = calls.map(call => ({
    id: call.callId, type: "function", function: { name: call.name, arguments: call.arguments },
  }));
  state.terminalOutput = [message];
  state.terminal = { type: "terminal", status: ["stop", "tool_calls"].includes(state.chatFinish) ? "completed" : "incomplete",
    responseId: state.responseId, incompleteReason: state.chatFinish === "stop" ? null : state.chatFinish, output: state.terminalOutput };
  emit(state.terminal);
}
function handleFrame(frame, state, emit) {
  if (state.terminal) return;
  if (frame.data.trim() === "[DONE]") { complete(state, emit); return; }
  let payload;
  try { payload = JSON.parse(frame.data); } catch { protocolError("Invalid Chat Completions stream JSON"); }
  if (payload.error) throw { kind: "provider", error: payload.error };
  if (!Array.isArray(payload.choices)) protocolError("Expected Chat Completions choices; check the selected protocol");
  if (payload.choices.length > 1 || payload.choices.some(choice => choice.index !== 0)) protocolError("Only one Chat Completions choice is supported");
  usage(state, payload.usage, emit);
  const choice = payload.choices[0];
  if (!choice) return;
  if (!choice.delta || typeof choice.delta !== "object") protocolError("Missing Chat Completions delta");
  accept(state, payload, emit);
  const delta = choice.delta;
  searchMetadata(state, delta, emit);
  for (const key of reasoningAliases) {
    if (typeof delta[key] !== "string" || !delta[key]) continue;
    state.chatReasoning ??= {};
    state.chatReasoning[key] = (state.chatReasoning[key] ?? "") + delta[key];
  }
  // Pick one readable alias for this stream and append deltas directly;
  // comparing the growing prefix on every token makes long reasoning quadratic.
  state.chatReasoningKey ??= reasoningAliases.find(key => typeof delta[key] === "string" && delta[key]);
  const reasoningDelta = delta[state.chatReasoningKey];
  if (typeof reasoningDelta === "string" && reasoningDelta) {
    state.reasoning += reasoningDelta;
    emit({ type: "reasoning-text-delta", delta: reasoningDelta });
  }
  if (typeof delta.content === "string" && delta.content.length) {
    state.chatContent = (state.chatContent ?? "") + delta.content;
    state.text += delta.content; emit({ type: "text-delta", delta: delta.content });
  }
  if (typeof delta.refusal === "string" && delta.refusal.length) {
    state.chatRefusal = (state.chatRefusal ?? "") + delta.refusal;
    state.text += delta.refusal; emit({ type: "text-delta", delta: delta.refusal });
  }
  for (const part of delta.tool_calls ?? []) {
    if (part.type && part.type !== "function") protocolError("Unsupported Chat Completions tool type");
    if (!Number.isInteger(part.index) || part.index < 0) protocolError("Invalid Chat Completions tool index");
    let call = state.calls.get(part.index);
    if (!call) { call = { id: null, callId: null, name: "", arguments: "", emitted: false }; state.calls.set(part.index, call); state.callOrder.push(call); }
    if (part.id) call.id = call.callId = part.id;
    if (part.function?.name) call.name += part.function.name;
    if (part.function?.arguments) call.arguments += part.function.arguments;
  }
  if (choice.finish_reason != null) state.chatFinish = choice.finish_reason;
}
// Prefer the explicit reasoning_content alias if both strings are supplied.
// Opaque/encrypted provider state is never interpreted as readable reasoning.
function readableReasoning(message) {
  for (const key of reasoningAliases) {
    if (typeof message?.[key] === "string" && message[key]) return message[key];
  }
  return "";
}
function partialOutput(state) {
  if (!state.chatCreated) return null;
  return [{ ...assistantMessage(state.chatContent ?? ""), ...state.chatReasoning,
    ...metadataFields(state),
    ...(state.chatRefusal ? { refusal: state.chatRefusal } : {}) }];
}
// The Chat Completions wire adapter: everything the shared transport shell
// needs in order to run one attempt without knowing which protocol it is.
const CHAT_COMPLETIONS_PATH = "/chat/completions";
const CHAT_STREAM_BODY_EXTRAS = Object.freeze({
  stream_options: Object.freeze({ include_usage: true }),
});
const chatWire = Object.freeze({
  id: "chat-completions",
  historyCalls,
  createUrl: baseUrl => `${baseUrl}${CHAT_COMPLETIONS_PATH}`,
  streamBodyExtras: CHAT_STREAM_BODY_EXTRAS,
  handleFrame,
  partialOutput,
});
module.exports = { chatWire, readableReasoning, partialOutput, userMessage, assistantMessage, buildRequestBody, functionTool, functionCallsFrom, toolContinuationItems, handleFrame };
