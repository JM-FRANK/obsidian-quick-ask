const { effectiveRecords } = require("./session-editing");
const { selectionSnapshots } = require("./history-selections");
const { isMessage, messageText } = require("./protocol");
const { questionFromInput, messageKey } = require("./conversation-messages");
const { restoreProcess, processParts } = require("./turn-process");
const { estimateText } = require("./tokens");
const { blockIdSuffix, exportBlockIds, renderQuestionCallout } = require("./selection-note-export");
const { t } = require("./i18n");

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
    if (messages.length) turns.push({ id: turns.length, askedAt: current.askedAt, messages });
    current = null;
  }
  for (const { kind, at, payload = {} } of effectiveRecords(records)) {
    if (kind === "turn/started") {
      finish();
      current = { askedAt: at, turnId: payload.turnId, quotes: selectionSnapshots(payload.additions).map(item => item.text),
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
  return materialTurns(records).flatMap(turn => turn.messages);
}

function freezeConversation(records, source, contextWindowTokens, translate = (key, vars) => t(undefined, key, vars)) {
  const turns = materialTurns(records);
  const matches = message => !message.unavailable && message.messageKey === source.messageKey;
  const index = turns.findIndex(turn => turn.messages.some(matches));
  if (index < 0) return null;
  const selected = turns[index].messages.find(matches);
  const ids = exportBlockIds(turns, blockIdSuffix());
  function render(i) {
    const { messages } = turns[i];
    const user = messages.find(message => message.role === "user");
    const answer = messages.find(message => message.role === "assistant");
    const question = user?.text ?? "";
    return renderQuestionCallout({ title: question.split("\n", 1)[0], question, quotes: user?.quotes,
      answer: answer?.text, id: ids.get(i) });
  }

  const budget = Math.min(16 * 1024, (contextWindowTokens ?? Infinity) / 4);
  const count = turns.at(-1).messages.at(-1).number;
  function prefix(i) {
    const omitted = turns[i].messages[0].number - 1;
    return omitted ? translate(omitted === 1 ? "explore.oneOmittedBefore" : "explore.omittedBefore", { count: omitted }) + "\n\n" : "";
  }
  function suffix(i) {
    const omitted = count - turns[i].messages.at(-1).number;
    return omitted ? "\n\n" + translate(omitted === 1 ? "explore.oneOmittedAfter" : "explore.omittedAfter", { count: omitted }) : "";
  }
  const blocks = [render(index)];
  let first = index, last = index, start = 0;
  let cost = estimateText(blocks[0]);
  function include(i) {
    if (cost >= budget) return false;
    const block = render(i);
    const next = cost + estimateText(block + "\n\n");
    if (next + estimateText(prefix(Math.min(first, i))) + estimateText(suffix(Math.max(last, i))) > budget) return false;
    cost = next;
    if (i < first) {
      first = i;
      blocks.unshift(block);
      start += block.length + 2;
    } else {
      last = i;
      blocks.push(block);
    }
    return true;
  }
  for (let i = index - 1; i >= 0; i--) {
    if (!include(i)) break;
  }
  for (let i = index + 1; i < turns.length; i++) {
    if (!include(i)) break;
  }
  const leading = prefix(first);
  const noteText = leading + blocks.join("\n\n") + suffix(last);
  const { sessionId, messageKey, before = "", after = "" } = source;
  // Rendered text can match a different occurrence in the Markdown.
  const startLine = noteText.slice(0, leading.length + start).split("\n").length;
  return { noteText, rootPosition: { from: null, to: null, startLine, startColumn: null, startUnit: null, lineOrigin: "callout" },
    sidebar: { sessionId, messageKey, messageNumber: selected.number, before, after } };
}

module.exports = { projectConversationMessages, freezeConversation };
