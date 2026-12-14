const { effectiveRecords } = require("./session-editing");
const { selectionSnapshots } = require("./history-selections");
const { isMessage, messageText } = require("./protocol");
const { questionFromInput, messageKey } = require("./conversation-messages");
const { restoreProcess, processParts } = require("./turn-process");
const { estimateText } = require("./tokens");
const { renderMessage, conversationEnvelope, selectionEnvelope } = require("./selection-conversation-prompts");

// Only the last item of an accepted batch is the question. Legacy logs
// recorded the context envelope and question as separate single items.
function materialTurns(records) {
  const turns = [];
  let current;
  let number = 0;
  function finish() {
    if (!current) return;
    const { turnId, question, answer, quotes } = current;
    const messages = [];
    function append(role, text, quotes = []) {
      messages.push({ number: ++number, role, text, quotes,
        messageKey: messageKey(turnId, role), unavailable: !turnId });
    }
    if (question != null) append("user", question, quotes);
    if (answer) append("assistant", answer);
    if (messages.length) turns.push(messages);
    current = null;
  }
  for (const { kind, payload = {} } of effectiveRecords(records)) {
    if (kind === "turn/started") {
      finish();
      current = { turnId: payload.turnId, quotes: selectionSnapshots(payload.additions).map(item => item.text),
        process: payload.processVersion === 1 ? [] : null };
      continue;
    }
    if (!current) continue;
    if (kind === "item/input") {
      const items = payload.items ?? [payload.item];
      const position = items.findLastIndex(isMessage);
      const item = items[position];
      if (!isMessage(item) || (item.role && item.role !== "user") || payload.searchState?.index === position) continue;
      const text = messageText(item);
      const question = questionFromInput(text);
      if (question !== null || (!text.trim() && (current.quotes.length || payload.images?.length))) current.question = text;
    } else if (kind === "item/output" && !payload.tool) {
      const { item } = payload;
      if (isMessage(item) && (!item.role || item.role === "assistant") && !item.tool_calls?.length) {
        current.answer = messageText(item);
      }
    } else if (kind === "turn/process" && current.process && payload.turnId === current.turnId) {
      current.process.push({ kind, payload });
    } else if (kind === "turn/finished") {
      if (payload.text) current.answer = payload.text;
      // Match the display fallback for a finished turn with no canonical answer.
      else if (!current.answer && current.process && payload.text === undefined) {
        current.answer = processParts(restoreProcess(current.process)).answer;
      }
      finish();
    }
  }
  finish();
  return turns;
}

function projectConversationMessages(records) {
  return materialTurns(records).flat();
}

function freezeConversation(records, source, contextWindowTokens) {
  const turns = materialTurns(records);
  const matches = message => !message.unavailable && message.messageKey === source.messageKey;
  const index = turns.findIndex(turn => turn.some(matches));
  if (index < 0) return null;
  const selected = turns[index].find(matches);
  const budget = Math.min(16 * 1024, (contextWindowTokens ?? Infinity) / 4);
  let first = index, last = index;
  const rendered = turns[index].map(renderMessage);
  const count = turns.at(-1).at(-1).number;
  const prefix = i => turns[i][0].number - 1;
  const suffix = i => count - turns[i].at(-1).number;
  let cost = estimateText(rendered.join("\n"));
  // Estimate each candidate once. Omission counts refer to messages, not turns.
  function include(i) {
    if (cost >= budget) return false;
    const lines = turns[i].map(renderMessage);
    const next = cost + estimateText(lines.join("\n"));
    const overhead = conversationEnvelope([], prefix(Math.min(i, first)), suffix(Math.max(i, last)));
    if (next + estimateText(overhead) > budget) return false;
    cost = next;
    if (i < first) { first = i; rendered.unshift(...lines); }
    else { last = i; rendered.push(...lines); }
    return true;
  }
  for (let i = index - 1; i >= 0; i--) {
    if (!include(i)) break;
  }
  for (let i = index + 1; i < turns.length; i++) {
    if (!include(i)) break;
  }
  return {
    sessionId: source.sessionId, messageKey: source.messageKey,
    conversation: conversationEnvelope(rendered, prefix(first), suffix(last)),
    selection: selectionEnvelope(selected, source),
  };
}

module.exports = { projectConversationMessages, freezeConversation };
