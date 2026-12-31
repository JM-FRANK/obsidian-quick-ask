const { protocolFor } = require("./protocol");
// The read-only tool continuation. When a completed attempt asks for
// `read-text-file`, Quick Ask executes the calls, appends the canonical
// function-call and function-call-output items, and continues the same turn.
// Tool calls, outputs, and the resulting synchronization baselines are
// append-only additions to the conversation.

const { estimateText } = require("./tokens");
const { CONTEXT_SPACE_EXHAUSTED, GET_IMAGE_TOOL } = require("./tool");
const { READ_TEXT_FILE_TOOL, numberLines, renderContextEnvelope, RENDERER_VERSION } = require("./prompt-renderer");
const { responsesFunctionCallsFrom } = require("./transport");
const { PDF_TOOLS } = require('./pdf-tools');

// Which calls Quick Ask accepts is domain policy. Reading the wire function
// calls belongs to transport with the rest of the Responses vocabulary.
const TOOL_NAMES = Object.freeze([READ_TEXT_FILE_TOOL.name, "web_search", GET_IMAGE_TOOL.name, ...PDF_TOOLS.map(tool => tool.name)]);

function functionCallsFrom(output) {
  return responsesFunctionCallsFrom(output).filter((call) => TOOL_NAMES.includes(call.name));
}

// A domain call record becomes a wire-ready call: its arguments are serialized
// once here, so transport only pairs wire calls with their outputs.
function wireCalls(calls) {
  return calls.map((call) => ({
    id: call.id,
    callId: call.callId,
    name: call.name,
    arguments: typeof call.rawArguments === "string" ? call.rawArguments : JSON.stringify(call.arguments ?? {}),
  }));
}

function createToolLoop({ executor, tracker = null, config = {} }) {

  function beginQuestion(options = {}) {
    return {
      state: executor.createQuestionState(options),
      statuses: [],
    };
  }

  // Execute one batch and return the items to append plus the status UI facts.
  async function runBatch(calls, question, { normalizePath = (value) => value, fitsInContext = () => true, search = null, signal = null,
    onCallQueued = async () => {}, onCallStart = async () => {}, onCallEnd = async () => {} } = {}) {
    question.state.pdfTools?.beginBatch();
    const outputs = [];
    const rendererVersion = config.rendererVersion ?? RENDERER_VERSION;
    const results = await Promise.all(calls.map(async (call, index) => {
      await onCallQueued(call, index);
      let result;
      try {
        result = TOOL_NAMES.includes(call.name)
          ? await executor.executeCall(call, { question: question.state, normalizePath, fitsInContext, search, signal,
            onStart: () => onCallStart(call, index) })
          : { ok: false, output: 'Unsupported tool; not executed' };
      } catch {
        result = { ok: false, output: signal?.aborted ? 'Cancelled' : 'Tool execution failed.' };
      }
      if (result.ok && call.name === READ_TEXT_FILE_TOOL.name) {
        const { path, output: text } = result;
        const rendered = rendererVersion >= 16
          ? renderContextEnvelope([{ kind: 'file', path, text }], { rendererVersion })
          : rendererVersion >= 2 ? numberLines(text) : text;
        if (fitsInContext(path, estimateText(rendered))) outputs[index] = rendered;
        else result = { ok: false, path, output: CONTEXT_SPACE_EXHAUSTED, status: 'context', read: false };
      }
      outputs[index] ??= result.output ?? "";
      await onCallEnd(call, index, result);
      return result;
    }));
    // Native continuation results and file baselines stay in model call order,
    // regardless of completion order. One failure never cancels its siblings.
    for (const [index, result] of results.entries()) {
      question.statuses.push(result.search ? { kind: "search", ok: result.ok, code: result.result?.code, sources: result.result?.sources ?? [] } : result.ok
        ? { kind: "read", path: result.path }
        : { kind: "error", path: result.path, output: result.output });
      if (result.ok && calls[index].name === READ_TEXT_FILE_TOOL.name) {
        tracker?.applyFullFileResult?.(result.path, result.output);
        question.state.documentAllowlist?.add(result.path);
      }
    }
    return {
      items: protocolFor(config).toolContinuationItems({
        calls: wireCalls(calls),
        outputs,
      }),
      results,
    };
  }

  return { beginQuestion, runBatch };
}

module.exports = { createToolLoop, functionCallsFrom, TOOL_NAMES };
