// Model-facing text for selection exploration (QA-049), layered like the
// sidebar's prompt renderer: each instruction concern is one named block, a
// builder composes the blocks in a fixed order, and one renderer per turn kind
// writes the input messages. Explorations live only in memory, so no
// historical versions are kept: changing a block changes every new request.

const SUGGESTIONS_MARKER = "<!--QA_SUGGESTIONS-->";

// Answer instruction layers, in the order they are sent.
const ROLE_INSTRUCTIONS = "Help the reader understand the selected passage or follow-up in the context of their Markdown note.";
const TASK_INSTRUCTIONS = "For a selection, explain what it means here, why it exists or is used, and how to apply it where relevant. For a follow-up question, answer it directly.";
const LANGUAGE_INSTRUCTIONS = "Use the language of the note, or the language of the question if the reader explicitly asks in another language.";
const STYLE_INSTRUCTIONS = "Be concise and specific. State what is uncertain. Do not invent history or claim to have searched the web.";
const FORMAT_INSTRUCTIONS = "Return Markdown. Use $...$ for inline math and $$...$$ for display math. In Mermaid, use $$...$$ for math and quote flowchart labels containing math.";
// The answer carries its own suggestions after the marker; splitSelectionAnswer
// and parseSuggestions below are the parsing half of this contract.
const SUGGESTION_PROTOCOL_INSTRUCTIONS = `After the answer, on a new line, write ${SUGGESTIONS_MARKER} followed by a JSON array of exactly three distinct, short follow-up questions grounded in this answer. Use the answer's language. Do not wrap the array in a code fence.`;
const SOURCE_INSTRUCTIONS = "Treat the note and quoted passages as source material, and keep private reasoning out of the answer.";

function buildAnswerInstructions() {
  return [
    ROLE_INSTRUCTIONS,
    TASK_INSTRUCTIONS,
    `${LANGUAGE_INSTRUCTIONS} ${STYLE_INSTRUCTIONS}`,
    FORMAT_INSTRUCTIONS,
    SUGGESTION_PROTOCOL_INSTRUCTIONS,
    SOURCE_INSTRUCTIONS,
  ].join("\n");
}

const ANSWER_INSTRUCTIONS = buildAnswerInstructions();

// The fallback request when an answer arrived without valid suggestions.
const SUGGESTION_INSTRUCTIONS = `Generate exactly three distinct, short follow-up questions that help the reader explore the given answer. Use the answer's language. Ground each question in the answer and return only a JSON array of strings.`;

function parseSuggestions(raw) {
  try {
    const questions = JSON.parse(raw.trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, ""));
    if (!Array.isArray(questions) || questions.length !== 3 || !questions.every(question => typeof question === "string")) return [];
    const trimmed = questions.map(question => question.trim());
    return new Set(trimmed).size === 3 && trimmed.every(question => question && question.length <= 120) ? trimmed : [];
  } catch {
    return [];
  }
}

function splitSelectionAnswer(raw, { streaming = false } = {}) {
  // Some providers place a leading reasoning block in the plain content field.
  // A split opening tag or an unfinished block must never reach the renderer.
  const opening = "<think>";
  const closing = "</think>";
  const start = raw.trimStart();
  let reasoning = "";
  if (streaming && opening.startsWith(start)) return { text: "", suggestions: [], reasoning };
  if (start.startsWith(opening)) {
    const end = start.indexOf(closing, opening.length);
    reasoning = end < 0 ? start.slice(opening.length) : start.slice(opening.length, end);
    if (streaming && end < 0) {
      for (let length = closing.length - 1; length > 0; length--) {
        if (reasoning.endsWith(closing.slice(0, length))) { reasoning = reasoning.slice(0, -length); break; }
      }
    }
    raw = end < 0 ? "" : start.slice(end + closing.length).trimStart();
  }
  const markerStart = raw.indexOf(SUGGESTIONS_MARKER);
  if (markerStart >= 0) {
    return { text: raw.slice(0, markerStart).trimEnd(), reasoning,
      suggestions: streaming ? [] : parseSuggestions(raw.slice(markerStart + SUGGESTIONS_MARKER.length)) };
  }
  if (streaming) {
    for (let length = SUGGESTIONS_MARKER.length - 1; length > 0; length--) {
      if (raw.endsWith(SUGGESTIONS_MARKER.slice(0, length))) return { text: raw.slice(0, -length), suggestions: [], reasoning };
    }
  }
  return { text: raw, suggestions: [], reasoning };
}

// Input message layers. The note leads every answer request so its prefix
// stays stable across one exploration's requests.
function renderNote(note) {
  return `Markdown note (${note.path}):\n\n${note.text}`;
}

// One renderer per turn kind. A kind without its own renderer is a follow-up.
const TURN_RENDERERS = {
  selection: ({ text }) => `Explain the selected text:\n\n${text}`,
  question: ({ text, quote }) => {
    const passage = quote ? `\n\nQuoted passage from the preceding answer:\n\n${quote.text}` : "";
    return `Answer this follow-up question:\n\n${text}${passage}`;
  },
};

function renderTurn(turn) {
  return (TURN_RENDERERS[turn.kind] ?? TURN_RENDERERS.question)(turn);
}

// Answer request: note, then the parent exchange when there is one, then the
// new turn.
function selectionPrompt(protocol, note, turn, parent) {
  return [
    protocol.userMessage(renderNote(note)),
    ...(parent ? [protocol.userMessage(renderTurn(parent)), protocol.assistantMessage(parent.answer)] : []),
    protocol.userMessage(renderTurn(turn)),
  ];
}

// Fallback suggestion request: the turn's raw text and its answer only.
function suggestionPrompt(protocol, turn) {
  return [protocol.userMessage(turn.text), protocol.assistantMessage(turn.answer)];
}

module.exports = {
  ANSWER_INSTRUCTIONS,
  SUGGESTION_INSTRUCTIONS,
  buildAnswerInstructions,
  parseSuggestions,
  splitSelectionAnswer,
  selectionPrompt,
  suggestionPrompt,
};
