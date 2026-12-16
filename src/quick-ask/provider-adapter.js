const { providerForConnection } = require("./provider-profiles");
const { DEFAULT_REASONING_EFFORT, visibleReasoningEfforts } = require("./reasoning");
const {
  knownModel, supportsEffortUpdates, isOfficialOpenAI, usesOfficialCompaction, cachedInputTokens, serverSearch,
} = require("./provider-compat");

function providerReasoningEfforts(config, settings) {
  const profile = providerForConnection(config, settings);
  const visible = visibleReasoningEfforts(profile?.hiddenReasoningEfforts);
  const known = knownModel(config);
  if (!known) return visible;
  const supported = visible.filter(effort => known.efforts.includes(effort));
  return supported.length ? supported : [DEFAULT_REASONING_EFFORT];
}

module.exports = { providerReasoningEfforts, supportsEffortUpdates, isOfficialOpenAI, usesOfficialCompaction, cachedInputTokens, serverSearch };
