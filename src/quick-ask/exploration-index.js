// Only summaries go in the cache. A matching byte length lets startup
// skip a log. Appending ordinary answers never forces an index rewrite.
function createExplorationIndex(log, adapter, { discovered, deletion }) {
  const path = log.directory + "/index.json";
  let cards;
  let tail = Promise.resolve();

  function serialize(action) {
    const task = tail.then(action);
    tail = task.catch(() => {});
    return task;
  }

  async function save(index) {
    try {
      if (index.size) await adapter.write(path, JSON.stringify(Array.from(index.values(), ({ lastUsed, ...card }) => card)));
      else if (await adapter.exists(path)) await adapter.remove(path);
    } catch { /* The next startup reconciles this cache with the logs. */ }
  }

  function summary({ id, title, path, sessionId }, size) {
    if (typeof title !== "string") return null;
    if (typeof path === "string" && path && !sessionId) return { id, title, path, size };
    if (typeof sessionId === "string" && sessionId && !path) return { id, title, path: null, sessionId, size };
    return null;
  }

  async function stat(id) {
    try { return await adapter.stat(log.pathFor(id)); }
    catch { return undefined; }
  }

  // Start each deletion in its own log queue. A marker survives loss of
  // the index, and failure to create one cannot block another deletion.
  async function remove(id, marked = false) {
    const file = log.pathFor(id);
    const marker = file + ".delete";
    try {
      await log.delete(id);
      if (marked || await adapter.exists(marker)) await adapter.remove(marker);
      deletion(true);
      return file;
    } catch {
      deletion(false);
      if (!marked) {
        try { await adapter.write(marker, ""); }
        catch { /* The log retains the pending deletion for this plugin instance. */ }
      }
      return null;
    }
  }

  async function files() {
    try {
      const listed = await adapter.list(log.directory);
      return listed.files.filter(file => file.startsWith(log.directory + "/"));
    } catch { return null; }
  }

  async function load() {
    if (cards) return true;
    const names = await adapter.exists(log.directory).catch(() => true) ? await files() : [];
    if (!names) return false;
    const listed = new Set(names);
    let cached = [];
    if (listed.has(path)) {
      try {
        const parsed = JSON.parse(await adapter.read(path));
        if (Array.isArray(parsed)) cached = parsed;
      } catch { /* Rebuild a missing or unreadable cache below. */ }
    }
    const old = new Map(cached.filter(Boolean).map(item => [item.id, summary(item, item.size)]));
    const result = new Map();
    let complete = true, changed = false;
    const retries = [];
    for (const id of await log.listIds([...listed])) {
      const marked = listed.has(log.pathFor(id) + ".delete");
      if (marked || log.isDeleted(id)) {
        retries.push(remove(id, marked));
        continue;
      }
      const metadata = await stat(id);
      const size = metadata?.size;
      let card = old.get(id);
      if (!card || size == null || card.size !== size) {
        changed = true;
        try {
          const { title, source, missing } = await log.readSummary(id);
          if (missing) complete = false;
          card = summary({ ...source, id, title }, size);
        } catch {
          complete = false;
          continue;
        }
      }
      // Trust the log's time even when its cached size still matches.
      if (card && !log.isDeleted(id)) result.set(id, { ...card, lastUsed: metadata?.mtime ?? 0 });
    }
    await Promise.all(retries);
    // Publish partial results, but retry on the next use of the index.
    if (complete) cards = result;
    discovered(result.values());
    if (complete && (changed || result.size !== cached.length)) await save(result);
    return complete;
  }

  return {
    ensure: () => serialize(load),
    put(card, committed) {
      const item = summary(card);
      return serialize(async () => {
        if (!await committed || log.isDeleted(item.id)) return;
        await load();
        if (!cards) return;
        const old = cards.get(item.id);
        if (old?.path === item.path && old?.sessionId === item.sessionId && old?.title === item.title) return;
        item.size = (await stat(item.id))?.size;
        if (card.path !== item.path || log.isDeleted(item.id)) return;
        cards.set(item.id, item);
        await save(cards);
      });
    },
    delete(ids) {
      const removed = Promise.all(ids.map(id => remove(id)));
      return serialize(async () => {
        await removed;
        if (!cards) return;
        const before = cards.size;
        for (const id of ids) cards.delete(id);
        if (cards.size !== before) await save(cards);
      });
    },
    clear(ids) {
      // Snapshot the directory at the clear action, before a queued cache
      // write can give another window time to create a new exploration.
      const listed = files();
      const known = new Set(ids);
      const pending = ids.map(id => remove(id));
      const removed = listed.then(async names => {
        const markers = (names ?? []).filter(file => file.endsWith(".jsonl.delete")).map(file => file.slice(0, -".delete".length));
        for (const id of new Set(await log.listIds([...(names ?? []), ...markers]))) {
          if (!known.has(id)) pending.push(remove(id));
        }
        return (await Promise.all(pending)).filter(Boolean);
      });
      return serialize(async () => {
        const paths = await removed;
        cards = new Map();
        try {
          if (await adapter.exists(path)) {
            await adapter.remove(path);
            paths.push(path);
          }
        } catch { /* Report only successful removals, like session clearing. */ }
        return paths;
      });
    },
    release: () => serialize(() => { cards = null; }),
  };
}

module.exports = { createExplorationIndex };
