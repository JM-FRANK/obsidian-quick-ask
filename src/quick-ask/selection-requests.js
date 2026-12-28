const { createAbortController } = require("./transport");

// Requests outlive the displayed branch. Closing a popout settles all
// branches synchronously before their runtime and DOM are disposed.
function createSelectionRequests({ runtime, network, history, persistence, current, repaint, branchChanged, paintTree, onChange }) {
  const stops = new Map();
  let closed = false;

  async function suggest(turn) {
    if (closed || turn.suggesting) return;
    turn.suggesting = true;
    repaint(turn);
    let suggestions, usage;
    try { suggestions = await runtime.suggest(turn, delta => { usage = delta; }); }
    catch { suggestions = []; }
    if (closed) return;
    turn.suggestions = suggestions;
    turn.suggesting = false;
    addUsage(turn, usage);
    persistence?.suggestions(turn, usage);
    repaint(turn);
    onChange();
  }

  // Every billed request of an answer counts toward it, including earlier
  // attempts before a retry and a fallback suggestion request.
  function addUsage(turn, usage) {
    if (closed || !usage?.samples?.length) return;
    turn.usageSamples = [...(turn.usageSamples ?? []), ...usage.samples];
    turn.usageModel = usage.model ?? turn.usageModel ?? null;
    // Inactive turns skip repaint(), but their usage changes the open total.
    if (current() && current().turn !== turn) current().paintUsage();
  }

  async function send(turn) {
    if (closed || turn.status === "running") return;
    Object.assign(turn, { status: "running", answer: "", incompleteReason: undefined, refusalExplanation: undefined, reasoning: "", detail: "", error: null, suggestions: [] });
    const stop = createAbortController(network);
    turn.turnId = globalThis.crypto.randomUUID();
    const selection = runtime.selection();
    // The model can change while the source is being read. Save the one
    // bound to this attempt, even when settling before the read completes.
    let asked = false;
    function ask() {
      if (asked || closed) return;
      asked = true;
      persistence?.ask(turn, { ...runtime.snapshot(), ...selection });
    }
    stops.set(turn.id, { stop, ask, turn });
    if (turn.id !== 0) ask();
    current()?.turn === turn ? current().paint() : branchChanged(turn);
    paintTree();
    onChange();
    let result;
    try {
      result = await runtime.answer(turn, history.ancestors(turn.parentId), answer => {
        if (closed) return;
        turn.answer = answer;
        repaint(turn);
      }, reasoning => {
        if (closed) return;
        turn.reasoning = reasoning;
        repaint(turn);
      }, stop.signal, ask);
    } catch (error) {
      // The runtime reports its own failures; this only keeps an unexpected
      // rejection from leaving the turn running, without hiding its message.
      result = { status: "failed", error: "request", text: turn.answer, reasoning: turn.reasoning,
        detail: error instanceof Error ? error.message : String(error) };
    } finally { if (stops.get(turn.id)?.stop === stop) stops.delete(turn.id); }
    if (closed) return;
    if (result.status === "aborted") {
      // Only a reader stop reaches here; closing returns above.
      if (!stop.signal.aborted) return;
      Object.assign(turn, { status: "stopped", error: null, detail: "" });
    } else {
      Object.assign(turn, { status: result.status, answer: result.text ?? "", reasoning: result.reasoning ?? turn.reasoning,
        incompleteReason: result.incompleteReason, refusalExplanation: result.refusalExplanation, detail: result.detail, error: result.error, suggestions: result.suggestions ?? [] });
    }
    ask();
    addUsage(turn, result.usage);
    persistence?.finish(turn, result.usage);
    repaint(turn);
    branchChanged(turn);
    paintTree();
    onChange(turn);
    if (turn.status === "completed" && !turn.suggestions.length) void suggest(turn);
  }

  return {
    send, suggest,
    running: id => id == null ? stops.size > 0 : stops.has(id),
    stop: id => stops.get(id)?.stop.abort(),
    suspend() {
      for (const { turn, ask } of stops.values()) {
        ask();
        turn.status = "stopped";
        persistence?.finish(turn);
      }
      persistence?.saveView();
    },
    close() {
      closed = true;
      persistence?.cancel();
      runtime.close();
      stops.clear();
    },
  };
}

module.exports = { createSelectionRequests };
