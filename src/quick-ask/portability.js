const { redactQuickAskSettings } = require("./settings");
const { unknownFeatures, portableLog, isSupportedSession } = require("./sessions");
const { declaration, declaresNeutral, declaresMixed, sessionViews, NEUTRAL_HISTORY } = require("./session-format");

// The opt-in Preserved Copy and the explicit data actions. The preserved copy
// mirrors recoverable session data into a Vault folder as plaintext, so the
// settings UI must say so. It never contains an API secret value, and a backup
// failure never fails or rolls back the live session.

const BACKUP_DIRECTORY = "quick-ask-backup";
const SESSIONS_SEGMENT = "sessions";

function backupPaths(directory) {
  const root = String(directory ?? "").replace(/^\/+|\/+$/g, "");
  const base = root ? `${root}/${BACKUP_DIRECTORY}` : BACKUP_DIRECTORY;
  return { base, index: `${base}/index.json`, sessions: `${base}/${SESSIONS_SEGMENT}` };
}

function createPreservedCopy({ pluginData, vault, getSettings, now = () => new Date().toISOString() }) {
  const state = { enabled: false, directory: "", lastSuccessAt: null, lastError: null };

  function settings() {
    const values = getSettings?.() ?? {};
    const preserved = values.preservedCopy ?? {};
    state.enabled = preserved.enabled === true;
    state.directory = preserved.directory ?? "";
    return state;
  }

  function isEnabled() {
    settings();
    return state.enabled && state.directory.length > 0;
  }

  let syncTail = Promise.resolve();

  // Copying never blocks or rolls back the live session: a failure is recorded
  // and reported in settings instead.
  function syncSession(snapshot) {
    const attempt = syncTail.then(() => synchronize(snapshot));
    syncTail = attempt.catch(() => {});
    return attempt;
  }

  async function synchronize({ id, header, records, index }) {
    if (!isEnabled()) return { status: "disabled" };
    const paths = backupPaths(state.directory);
    try {
      const path = `${paths.sessions}/${id}.jsonl`;
      const text = serializeLog(header, records);
      // Read the actual copy, including after reload or an external edit. A
      // complete matching prefix can be extended; torn/edited copies rebuild.
      const read = vault.readPreservedText ?? vault.readText;
      const existing = await read.call(vault, path);
      if (existing !== text) {
        if (existing && existing.endsWith("\n") && text.startsWith(existing) && typeof vault.appendText === "function") {
          await vault.appendText(path, text.slice(existing.length));
        } else {
          await vault.writeText(path, text);
        }
      }
      if (index) await vault.writeText(paths.index, `${JSON.stringify(sanitizeIndex(index))}\n`);
      state.lastSuccessAt = now();
      state.lastError = null;
      return { status: "synced", at: state.lastSuccessAt };
    } catch (error) {
      state.lastError = error?.message ?? String(error);
      return { status: "failed", error: state.lastError };
    }
  }

  function status() {
    settings();
    return {
      enabled: state.enabled,
      directory: state.directory,
      lastSuccessAt: state.lastSuccessAt,
      lastError: state.lastError,
      unsynchronized: state.lastSuccessAt === null,
    };
  }

  return { isEnabled, syncSession, status, backupPaths: () => backupPaths(state.directory) };
}

// The preserved copy is an append-only mirror of the local log: the header keeps
// its immutable configuration snapshot, but only the redacted settings cross the
// boundary, so a secret value can never be written there.
function serializeLog(header, records) {
  const safe = portableLog(header, records ?? []);
  return [safe.header, ...safe.records].map(value => JSON.stringify(value)).join("\n") + "\n";
}

function sanitizeIndex(index) {
  return {
    kind: "quick-ask-index",
    activeSessionId: index?.activeSessionId ?? null,
    sessions: (index?.sessions ?? []).map((session) => ({
      id: session.id,
      title: session.title,
      created: session.created,
      lastActivity: session.lastActivity,
      order: session.order,
    })),
  };
}

// Import adds valid sessions that are missing locally without changing their
// ids. A collision keeps both: the imported session gets a new id and its title
// gains the import suffix. Sessions are never merged or overwritten.
function planImport({ localIds = [], backupSessions = [], suffix = "（导入）" } = {}) {
  const local = new Set(localIds);
  const planned = [];
  const used = new Set(localIds);
  for (const session of backupSessions) {
    if (!session || typeof session.id !== "string" || session.id.length === 0) continue;
    // `sourceId` is the id inside the backup, so an import can find its body
    // even after a collision renames the session it creates.
    if (!local.has(session.id) && !used.has(session.id)) {
      used.add(session.id);
      planned.push({ id: session.id, sourceId: session.id, title: session.title ?? "", collision: false });
      continue;
    }
    let number = 1;
    while (used.has(`${session.id}-import-${number}`)) number += 1;
    const newId = `${session.id}-import-${number}`;
    used.add(newId);
    planned.push({ id: newId, sourceId: session.id, title: `${session.title ?? ""}${suffix}`, collision: true });
  }
  return planned;
}

// Only the exported copy is resequenced. Unknown features can introduce
// physical references, so transport such a log without moving any records.
function exportSession({ id, header, records = [] }) {
  if (header.schemaVersion !== undefined && !isSupportedSession({ header })) throw new Error("Cannot export an unknown Quick Ask schema");
  const copy = { id, ...portableLog(header, records) };
  if (unknownFeatures(records).length) return copy;
  const { neutral, preservePhysical } = sessionViews(copy.header, copy.records);
  if (preservePhysical) return { ...copy, records: neutral };
  // Only the neutral format moves to the front. Keep the first mixed
  // switch at its original position so earlier turns retain legacy rules.
  const upgrade = neutral.findIndex(declaresNeutral);
  if (upgrade > 0 && declaresMixed(neutral[upgrade])) {
    const record = neutral[upgrade];
    const features = record.payload.features.filter(f => f !== NEUTRAL_HISTORY);
    neutral[upgrade] = { ...record, payload: { ...record.payload, features } };
  }
  const first = neutral.find(declaresNeutral) ?? declaration(0, header.createdAt);
  const ordered = [first, ...neutral.filter(r => r !== first)];
  return { ...copy, records: ordered.map((r, seq) => ({ ...r, seq })) };
}

// Export is a whole-Quick-Ask snapshot for portability; it carries secret
// references only.
function buildExport({ settings, index, sessions = [] } = {}) {
  return {
    kind: "quick-ask-export",
    exportedAt: new Date().toISOString(),
    settings: redactQuickAskSettings(settings),
    index: sanitizeIndex(index),
    sessions: sessions.map(exportSession),
  };
}

function parseExport(text) {
  let parsed;
  try {
    parsed = JSON.parse(String(text ?? ""));
  } catch {
    return { ok: false, reason: "invalid-json" };
  }
  if (!parsed || typeof parsed !== "object" || parsed.kind !== "quick-ask-export") {
    return { ok: false, reason: "not-an-export" };
  }
  if (!Array.isArray(parsed.sessions)) return { ok: false, reason: "missing-sessions" };
  return { ok: true, export: parsed };
}

// Clearing Quick Ask data removes only the stored secret-ID reference. The
// referenced Obsidian Secret is shared and is never deleted.
// `keep` is the new session an open sidebar has already moved to.
async function clearQuickAskData({ pluginData, sessionsDirectory, indexPath, explorations, keep = null }) {
  const storage = explorations ?? require("./exploration-storage").createExplorationStorage({ pluginData, notice() {} });
  const removed = await storage.clear();
  let listed = { files: [] };
  try {
    listed = await pluginData.dataAdapter.list(sessionsDirectory);
  } catch {
    listed = { files: [] };
  }
  for (const path of listed.files ?? []) {
    if (!path.startsWith(sessionsDirectory + "/") || !/^[A-Za-z0-9_-]+\.jsonl$/.test(path.slice(sessionsDirectory.length + 1))) continue;
    if (keep && path === `${sessionsDirectory}/${keep}.jsonl`) continue;
    try {
      await pluginData.dataAdapter.remove(path);
      removed.push(path);
    } catch {
      // A file that cannot be removed is simply not reported as removed.
    }
  }
  if (indexPath) {
    try {
      await pluginData.dataAdapter.remove(indexPath);
      removed.push(indexPath);
    } catch {
      // The index is a derived cache; a failed removal is not fatal.
    }
  }
  return {
    removed,
    // The caller keeps the stored secret reference unless the user also clears
    // the setting; no Obsidian Secret is ever deleted here.
    secretsDeleted: 0,
  };
}

module.exports = {
  BACKUP_DIRECTORY,
  SESSIONS_SEGMENT,
  backupPaths,
  createPreservedCopy,
  serializeLog,
  sanitizeIndex,
  planImport,
  buildExport,
  parseExport,
  clearQuickAskData,
};
