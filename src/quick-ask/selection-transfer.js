const { resolveSelectionPosition } = require("./selection-position");
const { escapeAttribute, renderContextEnvelope, RENDERER_VERSION } = require("./prompt-renderer");
const { isUserMessage, messageText } = require("./protocol");
const { exactMarkdownPath } = require("./image-link");

const { normalizeReasoningEffort } = require("./reasoning");
const { providerReasoningEfforts } = require("./provider-adapter");
const { sessionConfigSnapshot } = require("./settings");
const { inheritSessionRole, hasQuestionHistory } = require("./session-editing");

function newExplorationSessionConfig(settings, current, selection) {
  const config = inheritSessionRole({ ...sessionConfigSnapshot(settings), ...selection?.connection }, current);
  if (selection?.connection) config.protocol = selection.connection.protocol ?? "responses";
  if (selection?.reasoningEffort != null) config.reasoningEffort = selection.reasoningEffort;
  return config;
}

// The connection fields a model choice changes, as in the sidebar's model menu.
const CONNECTION_KEYS = ["providerProfileId", "providerProfileName", "providerSearchMode",
  "baseUrl", "secretId", "protocol", "model", "contextWindowTokens"];

// How an exploration dropped on an open session enters it. A session with no
// question yet is the sidebar's new-session page, so like a new session it
// adopts the exploration's connection, keeping its own role, and its effort;
// a null effort is the provider default, which leaves the sidebar's default.
// Any other session takes the branch as it is.
function explorationSessionPlan(parsed, selection, settings) {
  if (!selection || hasQuestionHistory(parsed.records)) return { adopt: false };
  const patch = Object.fromEntries(CONNECTION_KEYS
    .filter(key => selection.connection?.[key] !== undefined).map(key => [key, selection.connection[key]]));
  patch.protocol ??= "responses";
  patch.reasoningEffort = normalizeReasoningEffort(selection.reasoningEffort, providerReasoningEfforts(selection.connection, settings));
  return { adopt: true, patch };
}

// What follows an attempt to adopt the exploration's connection. A busy
// session is preparing or answering a question that has no record yet, so
// it is not blank: the branch joins it unchanged. A protocol mismatch gives
// way to a new session. Other failures stop the transfer, so they are
// reported instead of hidden.
function adoptionFallback(result) {
  if (result?.status === "committed") return "adopted";
  if (result?.status === "busy") return "append";
  if (result?.error?.code === "HISTORY_INCOMPATIBLE") return "new-session";
  return "failed";
}

function explorationIntro(turns, sidebar = false) {
  const scope = hasExplorationBranches(turns)
    ? "This is what the user moved here from that tree. Each non-root turn's parent attribute identifies its parent by that turn's `turn index`. A turn without an answer is a node the user did not select, included only to show the path."
    : "This is one branch of that tree, from the first question to the point where the user moved it here.";
  const origin = sidebar ? "a sidebar conversation" : "a note";
  const end = sidebar ? "The conversation's full text is not included."
    : "The note's full text is not included. The user has authorized its path for get-full-file if you need it.";
  return `Selection Exploration is a popup beside ${origin} where the user selects a passage and asks about it. Each follow-up, whether on a highlighted part of an answer or typed freely, opens a branch, so the exploration grows into a tree of questions. ${scope} ${end}`;
}

const NOTE_EXTENSION = /\.(?:md|markdown)$/i;
const isNotePath = path => typeof path === "string" && exactMarkdownPath(path.replace(NOTE_EXTENSION, ".md"));

function hasExplorationBranches(turns) {
  return turns.some(turn => turn.parent != null || turn.skeleton === true);
}

function explorationTurnCount(turns) {
  return turns.reduce((count, turn) => count + (turn.skeleton === true ? 0 : 1), 0);
}

// Copy the selected turns and source identity at drag start. History changes
// while a drag is in flight, and the note is read again at the drop.
function captureExploration(path, history, scope, rootPosition, sidebar) {
  if ((!sidebar && !isNotePath(path)) || !scope.full.size) return null;
  const nodes = history.filter(turn => scope.full.has(turn.id) || scope.skeleton.has(turn.id))
    .sort((a, b) => a.id - b.id);
  const linear = !scope.skeleton.size && nodes.every((turn, i) => turn.parentId === (i ? nodes[i - 1].id : null));
  const indices = new Map(nodes.map((turn, i) => [turn.id, i + 1]));
  const turns = nodes.map(turn => {
    const skeleton = scope.skeleton.has(turn.id);
    return {
      quote: turn.kind === "selection" ? turn.text : turn.quote?.text ?? null,
      question: turn.kind === "selection" ? null : turn.text,
      // Even question-only turns need a string answer for 1.1.1 readers.
      answer: skeleton ? "" : turn.answer,
      ...(!linear && turn.parentId != null ? { parent: indices.get(turn.parentId) } : {}),
      ...(skeleton ? { skeleton: true } : {}),
    };
  });
  if (sidebar) {
    const { sessionId, messageKey, selection, sessionTitle, explorationId } = sidebar;
    // Reuse the frozen selection, including snapshots made before transfers.
    // Strip only the renderer-owned envelope. Body text may itself contain tags.
    const header = /^<quick_ask_context>\n<selection number="(\d+)" role="(?:user|assistant)">\n/.exec(selection);
    const footer = "\n</selection>\n</quick_ask_context>";
    if (!header || !selection.endsWith(footer)) return null;
    return { sourceKind: "sidebar", sessionId, messageKey, messageNumber: Number(header[1]), sessionTitle,
      explorationId, nodeIds: nodes.map(node => node.id), turns,
      selectionBody: selection.slice(header[0].length, -footer.length) };
  }
  const { source } = nodes[0];
  return { path, turns, source: source && { ...source, ...rootPosition } };
}

// Every outgoing question uses the current renderer, so the transfer that
// travels with it does too, whatever version older turns were sent with.
function prepareExploration(transfer, note) {
  const { path, turns, source } = transfer;
  if (transfer.sourceKind === "sidebar") {
    const { selectionBody, ...metadata } = transfer;
    const envelope = renderContextEnvelope([{ kind: "exploration", ...transfer }], { rendererVersion: RENDERER_VERSION });
    return { ...metadata, text: `${explorationIntro(turns, true)}\n\n${envelope}` };
  }
  const position = resolveSelectionPosition(note, { ...source, text: turns[0].quote });
  const envelope = renderContextEnvelope([
    { kind: "reference", path }, { kind: "exploration", path, turns, position },
  ], { rendererVersion: RENDERER_VERSION });
  return { path, turns, text: `${explorationIntro(turns)}\n\n${envelope}` };
}

function validSidebarTransfer(transfer, text) {
  const { sessionId, messageKey, messageNumber, sessionTitle, explorationId, nodeIds, turns } = transfer;
  if ("path" in transfer || ![sessionId, messageKey, sessionTitle, explorationId].every(value => typeof value === "string" && value.trim()) ||
    !Number.isSafeInteger(messageNumber) || messageNumber < 1) return false;
  if (!Array.isArray(nodeIds) || nodeIds.length !== turns.length || nodeIds[0] !== 0 ||
    !nodeIds.every((id, i) => Number.isSafeInteger(id) && (!i || id > nodeIds[i - 1]))) return false;
  const branched = hasExplorationBranches(turns);
  if (!turns[0].quote || turns[0].question !== null || !explorationTurnCount(turns)) return false;
  for (const [i, turn] of turns.entries()) {
    if (turn.skeleton !== undefined && (turn.skeleton !== true || turn.answer !== "")) return false;
    if (i && branched) {
      if (!Number.isInteger(turn.parent) || turn.parent < 1 || turn.parent > i) return false;
    } else if (turn.parent !== undefined) return false;
  }
  const envelope = `\n\n<quick_ask_context>\n<context_exploration session="${escapeAttribute(sessionId)}" message="${messageNumber}">\n<turn index="1">\n<user>\n<selection>\n<before>\n`;
  return text.startsWith(envelope, text.indexOf("\n\n")) && text.endsWith("\n</turn>\n</context_exploration>\n</quick_ask_context>");
}

// Only a note transfer attached to a canonical user message grants access.
// A string that happens to contain the same XML is ordinary message text.
function acceptedExplorations(payload = {}) {
  if (!Array.isArray(payload?.explorations) || !Array.isArray(payload.items)) return [];
  return payload.explorations.flatMap(transfer => {
    const { index, path, turns } = transfer ?? {};
    const item = payload.items[index];
    if (!Number.isInteger(index) || index < 0 || index >= payload.items.length - 1 ||
      !Array.isArray(turns) || !turns.length || !isUserMessage(item)) return [];
    if (!turns.every(turn => turn && typeof turn.answer === "string" &&
      (turn.quote === null || typeof turn.quote === "string") && (turn.question === null || typeof turn.question === "string"))) return [];
    const text = messageText(item);
    if (transfer.sourceKind === "sidebar") {
      const { sessionId, messageKey, messageNumber, sessionTitle, explorationId, nodeIds } = transfer;
      if (!validSidebarTransfer(transfer, text)) return [];
      return [{ index, sourceKind: "sidebar", sessionId, messageKey, messageNumber, sessionTitle, explorationId, nodeIds, turns, text }];
    }
    if (transfer.sourceKind !== undefined || !isNotePath(path)) return [];
    const envelope = `\n\n<quick_ask_context>\n<context_file_reference path="${escapeAttribute(path)}" />\n<context_exploration path="${escapeAttribute(path)}">`;
    if (!text.includes(envelope)) return [];
    return [{ index, path, turns, text }];
  });
}

function explorationTitle({ path, sourceKind, sessionTitle }) {
  if (sourceKind === "sidebar") return sessionTitle;
  return path.split("/").at(-1).replace(NOTE_EXTENSION, "");
}

module.exports = { newExplorationSessionConfig, explorationSessionPlan, adoptionFallback,
  captureExploration, prepareExploration, acceptedExplorations, explorationTitle, explorationTurnCount, hasExplorationBranches };
