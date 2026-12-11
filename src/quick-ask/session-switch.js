// A session's model or role can change between questions. The conversation
// marks such a change only once a question is sent with it, by comparing what
// two consecutive turns actually used; edits that were undone before sending
// leave no trace. A reasoning-effort change alone is not marked.
const { effectiveRecords } = require("./session-editing");

function sameModel(a, b) {
  return a.baseUrl === b.baseUrl && a.secretId === b.secretId && a.model === b.model;
}
function sameRole(a, b) {
  return (a.systemProfileId ?? null) === (b.systemProfileId ?? null) && (a.systemPrompt ?? "") === (b.systemPrompt ?? "");
}

// Turns are `turn/started` payloads, or a live equivalent `{ config, reasoningEffort }`.
function switchEntries(previous, current, turnId = null) {
  const before = previous?.config, after = current?.config;
  if (!before || !after) return [];
  const entries = [];
  if (!sameModel(before, after)) entries.push({ kind: "switch", change: "model", ...(turnId ? { turnId } : {}),
    model: after.model ?? "", effort: current.reasoningEffort ?? null, connection: after.providerProfileName ?? null });
  if (!sameRole(before, after)) entries.push({ kind: "switch", change: "role", ...(turnId ? { turnId } : {}),
    profileId: after.systemProfileId ?? null, profileName: after.systemProfileName ?? null });
  return entries;
}

// Map each turn to the switches shown above it. Withdrawn turns are skipped,
// so a withdrawal also removes the marker that led into it.
function switchesByTurn(records = []) {
  const result = new Map();
  let previous = null;
  for (const record of effectiveRecords(records)) {
    if (record.kind !== "turn/started") continue;
    const entries = switchEntries(previous, record.payload, record.payload?.turnId);
    if (entries.length) result.set(record.payload.turnId, entries);
    previous = record.payload;
  }
  return result;
}

module.exports = { switchEntries, switchesByTurn };
