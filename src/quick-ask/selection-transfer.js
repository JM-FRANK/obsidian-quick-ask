const { resolveSelectionPosition } = require("./selection-position");
const { escapeAttribute, renderContextEnvelope, RENDERER_VERSION } = require("./prompt-renderer");
const { isUserMessage, messageText } = require("./protocol");
const { exactMarkdownPath } = require("./image-link");

const { sessionConfigSnapshot } = require("./settings");
const { inheritSessionRole } = require("./session-editing");

function newExplorationSessionConfig(settings, current, selection) {
  const config = inheritSessionRole({ ...sessionConfigSnapshot(settings), ...selection?.connection }, current);
  if (selection?.reasoningEffort != null) config.reasoningEffort = selection.reasoningEffort;
  return config;
}

const INTRO = "Selection Exploration is a popup beside a note where the user selects a passage and asks about it. Each follow-up, whether on a highlighted part of an answer or typed freely, opens a branch, so the exploration grows into a tree of questions. This is one branch of that tree, from the first question to the point where the user moved it here. The note's full text is not included. The user has authorized its path for get-full-file if you need it.";
const NOTE_EXTENSION = /\.(?:md|markdown)$/i;
const isNotePath = path => typeof path === "string" && exactMarkdownPath(path.replace(NOTE_EXTENSION, ".md"));

// Capture the chosen branch before reading the current note or opening the sidebar.
function captureExploration(path, branch, rootPosition) {
  if (!isNotePath(path) || branch.some(turn => turn.status === "running" || turn.status === "new")) return null;
  const turns = branch.filter(turn => turn.status !== "failed" || turn.answer.trim()).map(turn => ({
    quote: turn.kind === "selection" ? turn.text : turn.quote?.text ?? null,
    question: turn.kind === "selection" ? null : turn.text,
    answer: turn.status === "stopped" ? [turn.answer, "[answer interrupted]"].filter(Boolean).join("\n\n")
      : turn.status === "failed" ? `${turn.answer}\n\n[answer incomplete]` : turn.answer,
  }));
  if (!turns.length) return null;
  const { source } = branch[0];
  return { path, turns, source: source && { ...source, ...rootPosition } };
}

// Every outgoing question uses the current renderer, so the transfer that
// travels with it does too, whatever version older turns were sent with.
function prepareExploration(transfer, note) {
  const { path, turns, source } = transfer;
  const position = resolveSelectionPosition(note, { ...source, text: turns[0].quote });
  const envelope = renderContextEnvelope([
    { kind: "reference", path }, { kind: "exploration", path, turns, position },
  ], { rendererVersion: RENDERER_VERSION });
  return { path, turns, text: `${INTRO}\n\n${envelope}` };
}

// Only structured metadata attached to a canonical user message grants access.
// A string that happens to contain the same XML is ordinary message text.
function acceptedExplorations(payload = {}) {
  if (!Array.isArray(payload?.explorations) || !Array.isArray(payload.items)) return [];
  return payload.explorations.flatMap(transfer => {
    const { index, path, turns } = transfer ?? {};
    const item = payload.items[index];
    if (!Number.isInteger(index) || index < 0 || index >= payload.items.length - 1 ||
      !isNotePath(path) || !Array.isArray(turns) || !turns.length || !isUserMessage(item)) return [];
    if (!turns.every(turn => turn && typeof turn.answer === "string" &&
      (turn.quote === null || typeof turn.quote === "string") && (turn.question === null || typeof turn.question === "string"))) return [];
    const text = messageText(item);
    const envelope = `\n\n<quick_ask_context>\n<context_file_reference path="${escapeAttribute(path)}" />\n<context_exploration path="${escapeAttribute(path)}">`;
    if (!text.includes(envelope)) return [];
    return [{ index, path, turns, text }];
  });
}

function explorationTitle(path) {
  return path.split("/").at(-1).replace(NOTE_EXTENSION, "");
}

module.exports = { newExplorationSessionConfig, captureExploration, prepareExploration, acceptedExplorations, explorationTitle };
