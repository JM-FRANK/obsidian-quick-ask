// These protocol values are shared by every provider. Unsupported levels are
// reported by the configured API; the plugin does not guess provider mappings.
const REASONING_LEVELS = Object.freeze({ none: "Off", low: "Low", medium: "Medium", high: "High", xhigh: "XHigh", max: "Max" });
const DEFAULT_REASONING_EFFORT = "high";
const levels = Object.keys(REASONING_LEVELS);

function normalizeHiddenReasoningEfforts(value) {
  const hidden = Array.isArray(value) ? levels.filter(level => value.includes(level)) : [];
  return hidden.length === levels.length ? hidden.filter(level => level !== DEFAULT_REASONING_EFFORT) : hidden;
}

function visibleReasoningEfforts(hidden = []) { return levels.filter(level => !hidden.includes(level)); }

function normalizeReasoningEffort(value, available = levels) {
  if (available.includes(value)) return value;
  return available.includes(DEFAULT_REASONING_EFFORT) ? DEFAULT_REASONING_EFFORT : available[0];
}

function nextReasoningEffort(value, available = levels) {
  return available[(available.indexOf(normalizeReasoningEffort(value, available)) + 1) % available.length];
}

module.exports = { REASONING_LEVELS, DEFAULT_REASONING_EFFORT, normalizeHiddenReasoningEfforts, visibleReasoningEfforts, normalizeReasoningEffort, nextReasoningEffort };
