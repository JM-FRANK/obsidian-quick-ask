const { sessionConfigSnapshot } = require("./settings");
const { pdfImages } = require('./pdf-input');
const { PDF_INPUT, declaresPdfs, ANTHROPIC_MESSAGES, RETAINED_IMAGES, declaresImages, NEUTRAL_HISTORY, declaration, declaresNeutral,
  MIXED_PROTOCOLS, declaresMixed, sessionViews, encodeAppend, sessionConfig, snapshotRecord, sourceConfig } = require("./session-format");

// Durable Quick Ask session storage: one append-only JSONL log per session plus
// a derived navigation index. The layout is ADR 0010; the tolerant replay and
// seq contract follow the useful subset of pi-agent's session files.
//
// The store receives a pluginData capability slice and a scheduler slice, so it
// never touches the Obsidian API and never reads a global.

// Responses keeps its original format. A distinct Chat Completions version
// makes older plugins refuse to append rather than interpret native chat items
// as Responses items. No existing log is rewritten during upgrade.
const CURRENT_SCHEMA_VERSION = 1;
const CHAT_SCHEMA_VERSION = 2;
const EDIT_SCHEMA_OFFSET = 2;
const MESSAGES_SCHEMA_VERSION = 5;
function sessionSchemaVersion(config, edited = false) {
  const protocol = config?.protocol ?? "responses";
  // Schema 5 already requires a reader that understands edits.
  if (protocol === "anthropic-messages") return MESSAGES_SCHEMA_VERSION;
  const offset = edited ? EDIT_SCHEMA_OFFSET : 0;
  if (protocol === "responses") return CURRENT_SCHEMA_VERSION + offset;
  if (protocol === "chat-completions") return CHAT_SCHEMA_VERSION + offset;
  return null;
}
function isSupportedSession(parsed) {
  if (!parsed?.header) return false;
  const { config, schemaVersion } = parsed.header;
  const expected = sessionSchemaVersion(config);
  return !parsed.damaged && expected !== null &&
    [expected, sessionSchemaVersion(config, true)].includes(parsed.version ?? schemaVersion ?? 1);
}
// Feature declarations apply to the entire physical log, including withdrawn turns.
const SUPPORTED_FEATURES = new Set([NEUTRAL_HISTORY, PDF_INPUT, RETAINED_IMAGES, ANTHROPIC_MESSAGES, MIXED_PROTOCOLS]);
function unknownFeatures(records = []) {
  const unknown = [];
  for (const { kind, payload } of records) {
    if (kind !== "session/features" || !Array.isArray(payload?.features)) continue;
    for (const name of payload.features) {
      if (!SUPPORTED_FEATURES.has(name)) unknown.push({ name, minVersion: payload.minVersion });
    }
  }
  return unknown;
}
function hasUnknownSchema(parsed) {
  return (parsed?.version ?? parsed?.header?.schemaVersion) > MESSAGES_SCHEMA_VERSION;
}
function isWritableSession(parsed) {
  if (!isSupportedSession(parsed) || (parsed.unknownFeatures ?? unknownFeatures(parsed.records)).length) return false;
  try { sessionViews(parsed.header, parsed.records ?? [], { validateOnly: true }); return true; }
  catch { return false; }
}
// readLog and parseLog always describe the physical file. Consumers get a
// separate projection with the same physical seq values, including withdrawals.
function replayRecords(log) {
  if (!isSupportedSession(log)) return [];
  // Future logs have a display projection, but no trusted request surface.
  if ((log.unknownFeatures ?? unknownFeatures(log.records)).length) return log.records;
  return sessionViews(log.header, log.records ?? []).replay.filter(record => KNOWN_RECORD_KINDS.has(record.kind));
}

// Redaction must never silently downgrade a feature we do not understand.
// If its snapshots would lose fields, refuse the transfer before writing.
function portableLog(header, records) {
  const safeHeader = { ...header, config: sessionConfig(header.config) };
  const safeRecords = records.map(snapshotRecord);
  if (unknownFeatures(records).length && (JSON.stringify(safeHeader) !== JSON.stringify(header)
      || JSON.stringify(safeRecords) !== JSON.stringify(records))) {
    throw new Error("Cannot preserve an unknown Quick Ask configuration");
  }
  return { header: safeHeader, records: safeRecords };
}

const INDEX_KIND = "quick-ask-index";
const SESSIONS_DIRECTORY = "quick-ask/sessions";
const INDEX_PATH = "quick-ask/index.json";
const SESSIONS_PATH = "quick-ask/sessions";
const MAX_TITLE_LENGTH = 120;

// Record kinds this version knows how to replay. An unknown kind is skipped so
// a later version can add records without damaging an older reader.
const KNOWN_RECORD_KINDS = new Set([
  "context/file-added",
  "context/file-updated",
  "context/file-diff",
  "context/file-renamed",
  "context/file-deleted",
  "context/file-removed",
  "context/selection-added",
  "context/selection-removed",
  "context/file-reference",
  "context/tool-baseline",
  "item/input",
  "item/output",
  "turn/started",
  "turn/response-created",
  "turn/accepted",
  "turn/process",
  "turn/tool-started",
  "turn/tool-finished",
  "turn/finished",
  "turn/usage",
  "compaction/start",
  "compaction/checkpoint",
  "compaction/end",
  "session/renamed",
  "session/search-state",
  "session/features",
  "session/images",
  "session/thinking-discarded",
  "session/configured",
  "session/withdrawn",
  "search/result",
]);

function join(directory, name) {
  return directory ? `${directory}/${name}` : name;
}

function normalizeTitle(title) {
  if (typeof title !== "string") return "";
  const trimmed = title.replace(/\s+/g, " ").trim();
  return trimmed.length > MAX_TITLE_LENGTH ? trimmed.slice(0, MAX_TITLE_LENGTH) : trimmed;
}

// Derive the initial title locally from the first ten characters of the first
// line. No model call is involved.
function deriveTitle(question) {
  if (typeof question !== "string") return "";
  const firstLine = question.split(/\r?\n/, 1)[0].trim();
  return firstLine.slice(0, 10);
}

function createIdGenerator({ now, random }) {
  let counter = 0;
  return () => {
    counter += 1;
    const time = now().toString(36);
    const noise = Math.floor(random() * 0x1000000).toString(36).padStart(5, "0");
    return `${time}-${noise}-${counter.toString(36)}`;
  };
}

// A first upgrade is a concurrency boundary for permissions and withdrawn
// content. Retain only a digest of the exact legacy prefix until that write,
// never a second copy of an open conversation or a cache of decoded data.
async function logRevision(text) {
  const bytes = await globalThis.crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return new Uint8Array(bytes).join(",");
}

class QuickAskSessionStore {
  constructor({ pluginData, scheduler, onError = () => {}, onCommitted = null } = {}) {
    this.pluginData = pluginData;
    this.scheduler = scheduler;
    this.onError = onError;
    // Called after each durable local commit, so the optional preserved copy
    // mirrors only what the live session already persisted.
    this.onCommitted = onCommitted;
    this.directory = join(pluginData?.pluginDirectory ?? "", "quick-ask");
    this.sessionsDirectory = join(this.directory, "sessions");
    this.indexPath = join(this.directory, "index.json");
    this.tails = new Map();
    this.legacyGuards = new Map();
    this.index = null;
    // The single panel may be closed or still switching to the active session.
    this.shownSessionId = null;
    this.indexTail = Promise.resolve();
    this._newId = createIdGenerator({
      now: () => scheduler?.now?.() ?? Date.now(),
      random: () => Math.random(),
    });
  }

  // The one place a session's plugin-directory path is built.
  adapterPathFor(id) {
    if (typeof id !== "string" || !/^[A-Za-z0-9_-]+$/.test(id)) throw new Error("Invalid Quick Ask session ID");
    return join(this.sessionsDirectory, `${id}.jsonl`);
  }

  async directoryExists(path) {
    try {
      return await this.pluginData.dataAdapter.exists(path);
    } catch {
      return false;
    }
  }

  // Serialize every write for one session so concurrent commits retain order.
  enqueue(id, work) {
    const previous = this.tails.get(id) ?? Promise.resolve();
    const attempt = previous.then(work);
    this.tails.set(id, attempt.catch(() => {}));
    return attempt;
  }

  // Waits for the writes already begun, whose last step updates the index.
  async drain() {
    await Promise.all(this.tails.values());
    await this.indexTail;
  }

  async ensureDirectories() {
    for (const path of [this.directory, this.sessionsDirectory]) {
      if (!(await this.directoryExists(path))) {
        try {
          await this.pluginData.dataAdapter.mkdir(path);
        } catch (error) {
          // A concurrent creator is not a failure.
          if (!(await this.directoryExists(path))) throw error;
        }
      }
    }
  }

  async loadIndex() {
    if (this.index) return this.index;
    return (await this.init()).index;
  }

  // Read the index once per store instance. A missing or invalid cache is
  // rebuilt immediately; rebuilding twice in one instance is never necessary.
  async ensureIndex() {
    if (this.index) return this.index;
    const cached = await this.readIndex();
    if (cached) {
      this.index = cached;
      return cached;
    }
    return await this.rebuildIndex();
  }

  async readIndex() {
    if (!(await this.directoryExists(this.indexPath))) return null;
    let raw;
    try {
      raw = await this.pluginData.dataAdapter.read(this.indexPath);
    } catch {
      return null;
    }
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return null;
    }
    if (!parsed || typeof parsed !== "object" || parsed.kind !== INDEX_KIND) return null;
    if (!Array.isArray(parsed.sessions)) return null;
    const sessions = [];
    const seen = new Set();
    for (const entry of parsed.sessions) {
      if (!entry || typeof entry.id !== "string" || entry.id.length === 0) continue;
      if (seen.has(entry.id)) continue;
      seen.add(entry.id);
      sessions.push({
        id: entry.id,
        title: normalizeTitle(entry.title),
        created: typeof entry.created === "string" ? entry.created : null,
        lastActivity: typeof entry.lastActivity === "string" ? entry.lastActivity : null,
        running: entry.running === true,
        unread: entry.unread === true,
        order: Number.isInteger(entry.order) ? entry.order : sessions.length,
      });
    }
    return {
      kind: INDEX_KIND,
      activeSessionId: typeof parsed.activeSessionId === "string" ? parsed.activeSessionId : null,
      sessions,
      resetNotice: false,
    };
  }

  writeIndex(index) {
    this.index = index;
    const attempt = this.indexTail.then(() => this.persistIndex());
    this.indexTail = attempt.catch(() => {});
    return attempt;
  }

  async persistIndex() {
    await this.ensureDirectories();
    const index = this.index;
    const payload = {
      kind: INDEX_KIND,
      activeSessionId: index.activeSessionId ?? null,
      sessions: index.sessions.map((entry, position) => ({
        id: entry.id,
        title: entry.title,
        created: entry.created,
        lastActivity: entry.lastActivity,
        running: entry.running === true,
        unread: entry.unread === true,
        order: Number.isInteger(entry.order) ? entry.order : position,
      })),
    };
    await this.pluginData.dataAdapter.write(this.indexPath, `${JSON.stringify(payload)}\n`);
  }

  // The index is a derived navigation cache. When it is missing or invalid it
  // is rebuilt only from the dedicated sessions directory, never by scanning
  // the Vault. Display order and the active choice may reset; no conversation
  // content can be lost because it never lived here.
  async rebuildIndex() {
    const sessions = [];
    let listed = { files: [] };
    try {
      listed = await this.pluginData.dataAdapter.list(this.sessionsDirectory);
    } catch {
      listed = { files: [] };
    }
    for (const path of listed.files ?? []) {
      if (!String(path).endsWith(".jsonl")) continue;
      const id = String(path).slice(String(path).lastIndexOf("/") + 1, -".jsonl".length);
      const summary = await this.readSummary(id);
      if (!summary) continue;
      sessions.push(summary);
    }
    const ordered = orderSessions(sessions);
    const index = {
      kind: INDEX_KIND,
      activeSessionId: ordered.length > 0 ? ordered[0].id : null,
      sessions: ordered,
      resetNotice: ordered.length > 0,
    };
    await this.writeIndex(index).catch(this.onError);
    return index;
  }

  // Startup entry point. Only the index is touched; session bodies load on
  // demand through readLog().
  async init() {
    const before = this.index;
    const index = await this.ensureIndex();
    return { index, reset: before === null && index.resetNotice === true };
  }

  // Read just enough of a session log to describe it in the index.
  async readSummary(id) {
    const parsed = await this.readLog(id);
    if (!parsed.header || parsed.header.sessionId !== id) return null;
    return {
      id,
      title: normalizeTitle(parsed.title),
      created: parsed.header.createdAt ?? null,
      lastActivity: parsed.lastActivity ?? parsed.header.createdAt ?? null,
      running: parsed.running,
      unread: false,
      order: 0,
    };
  }

  // Tolerant replay. A torn tail is truncated and the valid prefix preserved;
  // invalid data anywhere earlier marks the session damaged and leaves the
  // original file available for explicit deletion or preserved-copy recovery.
  async readLog(id) {
    const path = this.adapterPathFor(id);
    if (!(await this.directoryExists(path))) return { missing: true };
    let raw;
    try {
      raw = await this.pluginData.dataAdapter.read(path);
    } catch {
      return { damaged: true, reason: "unreadable" };
    }
    return parseLog(raw);
  }

  async listSessions() {
    const index = await this.ensureIndex();
    return orderSessions(index.sessions);
  }

  async ensureActiveSession(config) {
    return this.enqueue("active-session", async () => {
      const index = await this.ensureIndex();
      const active = index.sessions.find(session => session.id === index.activeSessionId) ?? orderSessions(index.sessions)[0];
      if (active) {
        if (index.activeSessionId !== active.id) await this.setActive(active.id);
        return active.id;
      }
      return (await this.createSession({ config })).id;
    });
  }

  // A session made since `old` were listed, by a sidebar opened meanwhile, else
  // a new one. It shares the queue with ensureActiveSession, so only one is made.
  async ensureSessionAfter(old, config) {
    return this.enqueue("active-session", async () => {
      const index = await this.ensureIndex();
      const active = index.sessions.find(session => session.id === index.activeSessionId);
      return active && !old.includes(active.id) ? active.id : (await this.createSession({ config })).id;
    });
  }

  async createSession({ config, title, createdAt, id: requestedId } = {}) {
    await this.ensureDirectories();
    const now = this.scheduler?.now?.() ?? Date.now();
    const created = createdAt ?? new Date(now).toISOString();
    // A restored session (an import) supplies its own id; a new one generates.
    const id = typeof requestedId === "string" && requestedId.length > 0 ? requestedId : this._newId();
    if (sessionSchemaVersion(config) === null) throw new Error("Unsupported Quick Ask request protocol");
    const header = {
      kind: "header",
      schemaVersion: sessionSchemaVersion(config),
      sessionId: id,
      createdAt: created,
      title: normalizeTitle(title),
      config: sessionConfig(config ?? sessionConfigSnapshot({}, { createdAt: created })),
    };
    // Recover the derived index before the new log exists, preserving older
    // sessions without adding the new session twice during a rebuild.
    const index = await this.ensureIndex();
    await this.enqueue(id, async () => {
      if (await this.pluginData.dataAdapter.exists(this.adapterPathFor(id))) throw new Error("Quick Ask session already exists");
      const features = header.schemaVersion === MESSAGES_SCHEMA_VERSION ? [NEUTRAL_HISTORY, ANTHROPIC_MESSAGES] : [NEUTRAL_HISTORY];
      await this.pluginData.dataAdapter.write(this.adapterPathFor(id),
        `${JSON.stringify(header)}\n${JSON.stringify(declaration(0, created, features))}\n`);
    });
    index.sessions.push({
      id,
      title: normalizeTitle(title),
      created,
      lastActivity: created,
      running: false,
      unread: false,
      order: index.sessions.length,
    });
    index.activeSessionId = id;
    await this.writeIndex(index);
    await this.notifyCommitted(id);
    return { id, header };
  }

  async guardUpgrade(id, log) {
    if (log.records.some(declaresNeutral)) {
      this.legacyGuards.delete(id);
      return null;
    }
    const guard = { version: await logRevision(log.validText) };
    this.legacyGuards.set(id, guard);
    return guard;
  }

  // A continuation can also declare the format in this same queued commit.
  async append(id, kind, payload, { at, expectedConfig, upgradeGuard, expectedText, project = false } = {}) {
    const timestamp = at ?? new Date(this.scheduler?.now?.() ?? Date.now()).toISOString();
    return this.enqueue(id, async () => {
      const parsed = await this.readLog(id);
      if (parsed.missing) throw new Error(`Quick Ask session ${id} does not exist`);
      if (parsed.damaged) throw new Error(`Quick Ask session ${id} is damaged and cannot be appended to`);
      if (hasUnknownSchema(parsed)) {
        throw new Error(`Quick Ask session ${id} was created by a newer Scholar Workbench. Update the plugin to open it.`);
      }
      if (!isSupportedSession(parsed)) {
        throw new Error(`Quick Ask session ${id} has an unsupported format version`);
      }
      if (parsed.unknownFeatures.length) throw new Error("Quick Ask session is read-only");
      const neutral = parsed.records.some(declaresNeutral);
      const starting = kind === "turn/started";
      const upgrade = starting && !neutral;
      const guard = this.legacyGuards.get(id);
      const changed = () => Object.assign(new Error("Session changed; reload before sending"), { code: "SESSION_RELOAD" });
      if (expectedText !== undefined && parsed.validText !== expectedText) throw changed();
      // A null guard means the loaded history was already declared. It
      // cannot authorize upgrading a legacy file restored in its place.
      if (starting && (parsed.running || (upgrade && upgradeGuard === null) || (upgradeGuard && (neutral ||
          upgradeGuard.version !== await logRevision(parsed.validText))))) throw changed();
      const declareImages = (kind === "session/images" || payload?.retainedImages ||
        (["item/input", "item/output"].includes(kind) && payload?.pdfs && pdfImages(payload.pdfs).length)) && !parsed.records.some(declaresImages);
      const prefix = [];
      if (upgrade) prefix.push(declaration(parsed.nextSeq, timestamp));
      if (starting && payload?.pdfs && !parsed.records.some(declaresPdfs))
        prefix.push(declaration(parsed.nextSeq + prefix.length, timestamp, PDF_INPUT));
      if (declareImages) prefix.push(declaration(parsed.nextSeq + prefix.length, timestamp, RETAINED_IMAGES));
      const next = snapshotRecord({ seq: parsed.nextSeq + prefix.length, at: timestamp, kind, payload: payload ?? {} });
      const { record, replay } = encodeAppend(parsed.header, [...parsed.records, ...prefix], next, expectedConfig);
      const suffix = [...prefix, record]
        .map(value => JSON.stringify(value) + "\n").join("");
      const path = this.adapterPathFor(id), adapter = this.pluginData.dataAdapter;
      // Exact equality reuses the validation above, including feature gates
      // and running state. A torn suffix must also match before we discard it.
      if (prefix.length || kind === "session/images" || parsed.tornTail || expectedText !== undefined ||
          (adapter.process && (starting || kind.startsWith("compaction/")))) {
        await adapter.process(path, current => {
          if (current !== parsed.validText + (parsed.tail ?? "")) throw changed();
          return parsed.validText + suffix;
        });
      } else {
        await adapter.append(path, suffix);
      }
      if (starting) this.legacyGuards.delete(id);
      else if (guard && !neutral && (kind.startsWith("context/") || kind === "session/renamed" ||
          kind.startsWith("compaction/") || expectedText !== undefined || kind === "turn/finished" ||
          upgradeGuard === guard) &&
          guard.version === await logRevision(parsed.validText)) {
        guard.version = await logRevision(parsed.validText + suffix);
      }
      // The JSONL remains immediate. Only its derived activity cache waits for
      // the turn boundary; standalone Context changes still flush immediately.
      const indexChanged = await this.touch(id, { at: timestamp, kind, payload,
        deferIndex: parsed.running && kind !== "turn/started" && kind !== "turn/finished" && kind !== "session/renamed" });
      await this.notifyCommitted(id, { indexChanged });
      return project ? replay : record;
    });
  }

  // The first edit raises the schema, a protocol switch included. Releases
  // before feature declarations refuse the new header instead of appending.
  async commitEdit(id, kind, payload, { nextSeq, expectedText } = {}) {
    return this.enqueue(id, async () => {
      const parsed = await this.readLog(id);
      if (!isWritableSession(parsed) || parsed.running || (expectedText !== undefined && parsed.validText !== expectedText) || (nextSeq !== undefined && parsed.nextSeq !== nextSeq))
        throw new Error("Session changed; reload before editing");
      const at = new Date(this.scheduler?.now?.() ?? Date.now()).toISOString();
      const additions = [];
      const mixed = parsed.records.some(declaresMixed);
      if (kind === "session/configured") {
        const next = sourceConfig(parsed.header, payload.config);
        // Until the first switch every edit has the header's protocol.
        if (!mixed && next.protocol !== (parsed.header.config?.protocol ?? "responses")) {
          const features = parsed.records.some(declaresNeutral) ? [MIXED_PROTOCOLS] : [NEUTRAL_HISTORY, MIXED_PROTOCOLS];
          additions.push(declaration(parsed.nextSeq, at, features));
        }
      }
      const header = { ...parsed.header, schemaVersion: sessionSchemaVersion(parsed.header.config, true) };
      const record = snapshotRecord({ seq: parsed.nextSeq + additions.length, at, kind, payload });
      const suffix = [...additions, record].map(value => JSON.stringify(value) + "\n").join("");
      const path = this.adapterPathFor(id), adapter = this.pluginData.dataAdapter;
      // Obsidian rename refuses an existing destination. Its public atomic
      // read-modify-save primitive commits any declaration and edit together.
      await adapter.process(path, current => {
        if (current !== parsed.validText + (parsed.tail ?? ""))
          throw new Error("Session changed; reload before editing");
        const prefix = parsed.header.schemaVersion === header.schemaVersion ? parsed.validText
          : JSON.stringify(header) + parsed.validText.slice(parsed.validText.indexOf("\n"));
        return prefix + suffix;
      });
      try { await this.touch(id, { at, kind, payload }); } catch (error) { this.onError(error); }
      await this.notifyCommitted(id);
      return record;
    });
  }

  // Best-effort post-commit notification. A mirror failure never fails or rolls
  // back the live session.
  async notifyCommitted(id, commit = { indexChanged: true }) {
    if (typeof this.onCommitted !== "function") return;
    try {
      await this.onCommitted(id, this, commit);
    } catch (error) {
      this.onError(error);
    }
  }

  async touch(id, { at, kind, payload, deferIndex = false }) {
    const index = await this.ensureIndex();
    const entry = index.sessions.find((session) => session.id === id);
    if (!entry) return false;
    entry.lastActivity = at;
    if (kind === "session/renamed") entry.title = normalizeTitle(payload?.title);
    if (kind === "turn/started") entry.running = true;
    if (kind === "turn/finished") {
      entry.running = false;
      entry.unread = id !== this.shownSessionId;
    }
    if (deferIndex) return false;
    await this.writeIndex(index);
    return true;
  }

  async rename(id, title) {
    const normalized = normalizeTitle(title);
    return await this.append(id, "session/renamed", { title: normalized });
  }

  async delete(id) {
    return this.enqueue(id, async () => {
      const current = await this.ensureIndex();
      await this.pluginData.dataAdapter.remove(this.adapterPathFor(id));
      this.legacyGuards.delete(id);
      const index = { ...current, sessions: current.sessions.filter(session => session.id !== id) };
      if (index.activeSessionId === id) index.activeSessionId = orderSessions(index.sessions)[0]?.id ?? null;
      await this.writeIndex(index);
      await this.notifyCommitted(id);
    });
  }

  async importSession({ id, header, records, title }) {
    const safe = portableLog(header, records);
    const lines = [{ ...safe.header, sessionId: id }, ...safe.records];
    let text = lines.map(line => JSON.stringify(line)).join("\n") + "\n";
    const parsed = parseLog(text);
    if (parsed.damaged || !isSupportedSession(parsed)) throw new Error("Invalid or unsupported Quick Ask session");
    if (!parsed.unknownFeatures.length && !isWritableSession(parsed)) throw new Error("Invalid Quick Ask history");
    // A collision may need a fresh ID, but never append a rename to a read-only log.
    if (!parsed.unknownFeatures.length && title !== parsed.title) {
      text += JSON.stringify({ seq: parsed.nextSeq, at: new Date(this.scheduler?.now?.() ?? Date.now()).toISOString(), kind: "session/renamed", payload: { title } }) + "\n";
    }
    const index = await this.ensureIndex();
    await this.ensureDirectories();
    await this.enqueue(id, async () => {
      if (await this.pluginData.dataAdapter.exists(this.adapterPathFor(id))) throw new Error("Quick Ask session already exists");
      await this.pluginData.dataAdapter.write(this.adapterPathFor(id), text);
    });
    const summary = await this.readSummary(id);
    await this.writeIndex({ ...index, sessions: [...index.sessions, summary] });
    await this.notifyCommitted(id);
    return id;
  }

  // Takes the sessions whose logs were removed out of the index. It is not
  // rebuilt from the directory, whose listing can fail or take a while.
  // A log already missing, after an interrupted clear, counts as removed; one
  // that cannot be checked does not.
  async forgetRemoved(paths) {
    const index = await this.ensureIndex();
    const gone = new Set();
    for (const { id } of [...index.sessions]) {
      const path = this.adapterPathFor(id);
      if (paths.includes(path) || !await this.pluginData.dataAdapter.exists(path).catch(() => true)) gone.add(id);
    }
    index.sessions = index.sessions.filter(session => !gone.has(session.id));
    if (!index.sessions.some(session => session.id === index.activeSessionId)) index.activeSessionId = null;
    await this.writeIndex(index).catch(this.onError);
  }

  async setActive(id) {
    const index = await this.ensureIndex();
    const entry = index.sessions.find((session) => session.id === id);
    if (id !== null && !entry) return null;
    index.activeSessionId = id;
    // Keep navigation usable when the derived index cannot be saved.
    await this.writeIndex(index).catch(this.onError);
    return index;
  }

  // Called when the panel actually changes sessions, after any pending
  // activation write. A turn can finish during that write.
  showSession(id) {
    if (this.shownSessionId === id) return;
    this.shownSessionId = id;
    if (id === null) return;
    // Clearing all data leaves no index until sessions load again.
    const entry = this.index?.sessions.find(session => session.id === id);
    if (!entry?.unread) return;
    entry.unread = false;
    void this.writeIndex(this.index).catch(this.onError);
  }

  async setProjection(id, projection) {
    const index = await this.ensureIndex();
    const entry = index.sessions.find((session) => session.id === id);
    if (!entry) return;
    if (typeof projection.running === "boolean") entry.running = projection.running;
    if (typeof projection.unread === "boolean") entry.unread = projection.unread;
    await this.writeIndex(index);
  }
}

// Ordering for the session list, stated branch by branch so the sign of each
// rule is visible: most recent durable activity first, then the newer
// creation time, then session ID.
function compareSessions(a, b) {
  const aActivity = String(a.lastActivity ?? "");
  const bActivity = String(b.lastActivity ?? "");
  // Descending activity: whoever was active more recently comes first.
  if (aActivity !== bActivity) return aActivity > bActivity ? -1 : 1;
  const aCreated = String(a.created ?? "");
  const bCreated = String(b.created ?? "");
  // Descending creation: the newer session comes first.
  if (aCreated !== bCreated) return aCreated > bCreated ? -1 : 1;
  const aId = String(a.id);
  const bId = String(b.id);
  if (aId === bId) return 0;
  return aId < bId ? -1 : 1;
}

// Order a session list without depending on the engine's sort implementation.
// The list is small, and a selection sort states the ordering rule directly:
// repeatedly take the session that must come first among the remaining ones.
function orderSessions(sessions) {
  const remaining = [...sessions];
  const ordered = [];
  while (remaining.length > 0) {
    let best = 0;
    for (let index = 1; index < remaining.length; index++) {
      if (compareSessions(remaining[index], remaining[best]) < 0) best = index;
    }
    ordered.push(remaining.splice(best, 1)[0]);
  }
  return ordered;
}

// Parse one session log. Only a malformed structure, a missing, duplicate, or
// out-of-order seq, or unreadable JSON makes a session damaged.
function parseLog(raw) {
  const text = String(raw ?? "");
  const lines = text.split("\n");
  const complete = lines.slice(0, -1);
  const tail = lines[lines.length - 1];
  let header = null;
  let title = "";
  let lastActivity = null;
  let running = false;
  let nextSeq = 0;
  const records = [];

  for (let position = 0; position < complete.length; position++) {
    const line = complete[position];
    if (line.trim().length === 0) continue;
    let parsed;
    try {
      parsed = JSON.parse(line);
    } catch {
      return { damaged: true, reason: "invalid-json" };
    }
    if (!parsed || typeof parsed !== "object") return { damaged: true, reason: "invalid-record" };
    if (position === 0 || parsed.kind === "header") {
      if (header || typeof parsed.sessionId !== "string") return { damaged: true, reason: "invalid-header" };
      const version = parsed.schemaVersion === undefined ? 1 : parsed.schemaVersion;
      if (!Number.isInteger(version) || version < 1) return { damaged: true, reason: "invalid-header" };
      header = { ...parsed, schemaVersion: version };
      title = normalizeTitle(header.title);
      lastActivity = header.createdAt ?? null;
      continue;
    }
    if (!Number.isInteger(parsed.seq) || parsed.seq !== nextSeq) {
      return { damaged: true, reason: "seq" };
    }
    nextSeq += 1;
    if (typeof parsed.at === "string") lastActivity = parsed.at;
    if (parsed.kind === "session/renamed" && typeof parsed.payload?.title === "string") {
      title = parsed.payload.title;
    }
    if (parsed.kind === "turn/started") {
      running = true;
    }
    if (parsed.kind === "turn/finished") {
      running = false;
    }
    if (KNOWN_RECORD_KINDS.has(parsed.kind) || typeof parsed.kind === "string") records.push(parsed);
  }

  if (!header) {
    // A single torn line is a torn tail, not a damaged session: the caller may
    // finish writing the header later through an explicit create.
    if (tail.length > 0 && complete.length === 0) {
      return { damaged: true, reason: "missing-header" };
    }
    return { damaged: true, reason: "missing-header" };
  }

  return {
    header,
    version: header.schemaVersion,
    unknownFeatures: unknownFeatures(records),
    title,
    lastActivity,
    running,
    records,
    nextSeq,
    tornTail: tail.length > 0,
    ...(tail && { tail }),
    validText: tail.length > 0 ? `${complete.join("\n")}\n` : text,
  };
}

module.exports = {
  QuickAskSessionStore,
  sessionSchemaVersion,
  logRevision,
  CURRENT_SCHEMA_VERSION,
  CHAT_SCHEMA_VERSION,
  isSupportedSession,
  isWritableSession,
  hasUnknownSchema,
  unknownFeatures,
  INDEX_PATH,
  SESSIONS_PATH,
  SESSIONS_DIRECTORY,
  KNOWN_RECORD_KINDS,
  deriveTitle,
  normalizeTitle,
  parseLog,
  replayRecords,
  portableLog,
  compareSessions,
  orderSessions,
};
