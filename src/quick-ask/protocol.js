const responses = require("./transport");
const chat = require("./chat-completions");
const messages = require("./anthropic-messages");

// Each descriptor defines the wire adapter the shared transport shell
// runs (endpoint, streaming extras, frame and payload folding, partial output),
// the request body and message shapes, the tool wire shape, the continuation
// items, and the supported-capability flags. Adding a protocol means adding a
// descriptor here, not editing the transport or the conversation.

// A PDF label is its own text part immediately before the corresponding image.
function imageParts(images, text, picture) {
  return images.flatMap(image => image.placeholder ? [text(image.placeholder)]
    : [...(image.label ? [text(image.label)] : []), picture(image)]);
}

const RESPONSE_PROTOCOL = Object.freeze({
  ...responses.RESPONSES_WIRE,
  remoteCompaction: true, inputTokens: true, serverSearch: true,
  // A stored response can still be retrieved for a run interrupted before the
  // local replay model became the default.
  storedResponses: true,
  // A finished turn does not have to spell out unexecuted tool calls: the next
  // request replays the call items and their outputs as they stand.
  answersEveryToolCall: false,
  // An empty tools array is a valid request here.
  emptyToolsAreInvalid: false,
  userMessage: responses.responsesUserMessage,
  imageMessage: (text, images) => ({ type: "message", role: "user", content: [
    ...(text ? [{ type: "input_text", text }] : []),
    ...imageParts(images, text => ({ type: "input_text", text }), image => ({ type: "input_image", image_url: image.url })),
  ] }),
  assistantMessage: responses.responsesAssistantMessage,
  buildRequestBody: responses.buildRequestBody,
  functionTool: tool => tool,
  toolContinuationItems: responses.responsesToolContinuationItems,
  imageToolResults: (items, results) => items.map(item => {
    const result = results.get(item);
    if (!result) return item;
    return { ...item, output: [
      { type: 'input_text', text: item.output ?? '' },
      ...imageParts(result.images, text => ({ type: 'input_text', text }), image => ({ type: 'input_image', image_url: image.url })),
    ] };
  }),
});
const CHAT_PROTOCOL = Object.freeze({
  ...chat.chatWire,
  remoteCompaction: false, inputTokens: false, serverSearch: true, // restricted by endpoint/model searchRoute
  storedResponses: false,
  // Every native tool call keeps a matching tool message, so a turn that ends
  // without a usable tool batch still records explicit non-execution results.
  answersEveryToolCall: true,
  // Sending `tools: []` is rejected, so the fields are dropped instead.
  emptyToolsAreInvalid: true,
  userMessage: chat.userMessage, assistantMessage: chat.assistantMessage,
  imageMessage: (text, images) => chat.userMessage([
    ...(text ? [{ type: "text", text }] : []),
    ...imageParts(images, text => ({ type: "text", text }), image => ({ type: "image_url", image_url: { url: image.url } })),
  ]),
  buildRequestBody: chat.buildRequestBody, functionTool: chat.functionTool,
  toolContinuationItems: chat.toolContinuationItems,
  imageToolResults: (items, results) => {
    const output = [];
    let pending = [];
    const flush = () => {
      if (!pending.length) return;
      const paths = pending.filter(image => !image.label).map(image => image.path);
      output.push(CHAT_PROTOCOL.imageMessage(paths.length ? `Images requested via get-image: ${JSON.stringify(paths)}` : '', pending));
      pending = [];
    };
    for (const item of items) {
      // All outputs of one assistant tool batch must precede its image message.
      if (item.role !== 'tool') flush();
      const result = results.get(item);
      const omissions = result?.images.filter(image => image.placeholder).map(image => image.placeholder);
      output.push(omissions?.length ? { ...item, content: [item.content, ...omissions].join('\n') } : item);
      if (result) pending.push(...result.images.filter(image => !image.placeholder));
    }
    flush();
    return output;
  },
});
const MESSAGES_PROTOCOL = Object.freeze({
  id: "anthropic-messages",
  createUrl: baseUrl => baseUrl + "/messages",
  requestHeaders: messages.requestHeaders,
  handleFrame: messages.handleFrame, partialOutput: messages.partialOutput,
  remoteCompaction: false, inputTokens: false, serverSearch: true, storedResponses: false,
  answersEveryToolCall: true, emptyToolsAreInvalid: true, requiresFinalUser: true,
  // Even an empty partial output is authoritative for this generation.
  replayStreamOutputOnly: true,
  userMessage: messages.userMessage, assistantMessage: messages.assistantMessage,
  imageMessage: messages.imageMessage, imageToolResults: messages.imageToolResults,
  historyCalls: messages.historyCalls,
  historyMessages: messages.historyMessages,
  buildRequestBody: messages.buildRequestBody,
  functionTool: ({ name, description, parameters }) => ({ name, description, input_schema: parameters }),
  toolContinuationItems: messages.toolContinuationItems,
  retryWithoutThinking: messages.retryWithoutThinking,
  withoutThinking: messages.withoutThinking,
});
function protocolFor(config) {
  const id = config?.protocol ?? "responses";
  if (id === "responses") return RESPONSE_PROTOCOL;
  if (id === "chat-completions") return CHAT_PROTOCOL;
  if (id === MESSAGES_PROTOCOL.id) return MESSAGES_PROTOCOL;
  throw new Error("Unsupported Quick Ask request protocol");
}
// Reading a preserved protocol-native item is not conversion. These projections
// are used by display, compaction boundaries and metering, never to rewrite logs.
function isMessage(item) { return item?.type === "anthropic_message" || responses.isResponsesMessage(item) || (!item?.type && ["user", "assistant", "system"].includes(item?.role)); }
function messageText(item) { return (typeof item?.content === "string" ? item.content : responses.responsesMessageText(item)) + (typeof item?.refusal === "string" ? item.refusal : ""); }
function messageReasoning(item) {
  if (item?.type === "anthropic_message") return item.content.filter(block => block.type === "thinking").map(block => block.thinking).join("");
  return isMessage(item) ? chat.readableReasoning(item) : "";
}
function isUserMessage(item) { return isMessage(item) && item.role === "user"; }
function isToolOutput(item) { return item?.type === "anthropic_tool_result" || responses.isResponsesFunctionCallOutput(item) || (!item?.type && item?.role === "tool"); }
function responsesCallId(item) { return item.call_id ?? item.callId ?? item.id; }
function callsFromItem(item) {
  if (item?.type === "anthropic_message") return messages.functionCalls(item);
  return responses.isResponsesFunctionCall(item) ? [{ callId: responsesCallId(item) }]
    : !item?.type && item?.role === "assistant" ? chat.functionCallsFrom([item]) : [];
}
function toolOutputId(item) { return item.tool_use_id ?? item.tool_call_id ?? item.call_id ?? item.id; }
function truncateOutput(item, truncate) { return item.role === "tool" || item.type === "anthropic_tool_result" ? { ...item, content: truncate(item.content) } : { ...item, output: truncate(item.output) }; }
module.exports = { protocolFor, isMessage, messageText, messageReasoning, isUserMessage, isToolOutput, responsesCallId, callsFromItem, toolOutputId, truncateOutput };
