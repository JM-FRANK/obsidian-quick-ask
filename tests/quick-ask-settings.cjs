// quick-ask-suite: portable
const { test } = require('node:test');
const assert = require('node:assert/strict');
const {
  ANSWER_RESERVE_TOKENS,
  DEFAULT_CONTEXT_WINDOW_TOKENS,
  DEFAULT_TOOL_CONCURRENCY,
  defaultQuickAskSettings,
  normalizeQuickAskSettings,
  normalizeToolConcurrency,
  normalizeBaseUrl,
  baseUrlError,
  validateQuickAskSettings,
  sessionConfigSnapshot,
  redactQuickAskSettings,
  normalizeDisplaySettings,
  conversationStyles,
  explorationDisplay,
  quickAskDisplayPage,
  BUBBLE_COLOR_DEFAULTS,
} = require('../src/quick-ask/settings');

test('display settings validate independently from frozen session configuration', () => {
  const display = normalizeDisplaySettings({ fontSize: 18, lineHeight: 1.7, paragraphSpacing: 0, showReasoning: false });
  assert.equal(display.fontSize, 18);
  assert.equal(display.lineHeight, 1.7);
  assert.equal(display.paragraphSpacing, 0);
  assert.equal(display.showReasoning, false);
  assert.equal(normalizeDisplaySettings({ fontSize: 300, lineHeight: NaN }).fontSize, 14);
  assert.equal(normalizeDisplaySettings({ lineHeight: NaN }).lineHeight, 1.5);
  assert.equal(sessionConfigSnapshot({ display }).display, undefined);
  assert.equal(redactQuickAskSettings({ display }).display.fontSize, 18);
});

test('explorations follow the sidebar until they are adjusted separately', async () => {
  const { QuickAskSettings } = require('../release/quick-ask/settings-store');
  let disk;
  const settings = new QuickAskSettings({}, async value => { disk = structuredClone(value); });
  const set = display => settings.update({ quickAsk: { display } });
  const shown = () => {
    const { fontSize, lineHeight, paragraphSpacing, mathSpacing } = explorationDisplay(settings.values().quickAsk.display);
    return [fontSize, lineHeight, paragraphSpacing, mathSpacing];
  };
  const visible = () => quickAskDisplayPage(settings).items[1].items.filter(item => item.visible?.() ?? true).map(item => item.control.key.split('.').at(-1));
  await set({ fontSize: 18, mathSpacing: 0.1 });
  assert.deepEqual(shown(), [18, 1.5, 0.65, 0.1]);
  assert.deepEqual(visible(), ['explorationSeparate']);
  const { quickAskControlValue } = require('../src/quick-ask/settings-controls');
  assert.equal(quickAskControlValue(settings.values(), 'quickAsk.display.explorationFontSize'), 18);
  // Turning it on changes nothing by itself; from then on the two are independent.
  await set({ explorationSeparate: true });
  assert.deepEqual(shown(), [18, 1.5, 0.65, 0.1]);
  assert.deepEqual(visible(), ['explorationSeparate', 'explorationFontSize', 'explorationLineHeight', 'explorationParagraphSpacing', 'explorationMathSpacing']);
  await set({ explorationFontSize: 15 });
  await set({ fontSize: 20, lineHeight: 1.8 });
  assert.deepEqual(shown(), [15, 1.5, 0.65, 0.1]);
  assert.equal(settings.values().quickAsk.display.fontSize, 20);
  await set({ explorationSeparate: false });
  assert.deepEqual(shown(), [20, 1.8, 0.65, 0.1]);
  await set({ explorationSeparate: true });
  assert.deepEqual(shown(), [15, 1.5, 0.65, 0.1], 'the earlier values come back');
  assert.equal(new QuickAskSettings(disk, async () => {}).values().quickAsk.display.explorationFontSize, 15);
});

test('formula spacing defaults to a quarter em and goes below the paragraph margin', () => {
  const styles = saved => {
    const values = conversationStyles(normalizeDisplaySettings(saved));
    return [values['--scholar-chat-math-spacing'], values['--scholar-chat-math-paragraph-margin']];
  };
  assert.deepEqual(styles({}), ['0.25em', '-0.4em']);
  assert.deepEqual(styles({ mathSpacing: 0 }), ['0em', '-0.65em']);
  // A larger margin wins on its own when it collapses with the paragraph's.
  assert.deepEqual(styles({ mathSpacing: 1 }), ['1em', '1em']);
  assert.deepEqual(styles({ mathSpacing: 0.25, paragraphSpacing: 0 }), ['0.25em', '0.25em']);
  assert.equal(normalizeDisplaySettings({ mathSpacing: -1 }).mathSpacing, 0.25);
});

test('bubble colors normalize hex values while theme defaults remain the default mode', () => {
  assert.equal(normalizeDisplaySettings().customBubbleColors, false);
  const custom = normalizeDisplaySettings({ customBubbleColors: true, userBubbleColor: ' #ABC ', assistantBubbleColor: '#12ABef' });
  assert.equal(custom.userBubbleColor, '#aabbcc');
  assert.equal(custom.assistantBubbleColor, '#12abef');
  assert.equal(normalizeDisplaySettings({ userBubbleColor: 'url(example)' }).userBubbleColor, BUBBLE_COLOR_DEFAULTS.userBubbleColor);
  const off = normalizeDisplaySettings({ ...custom, customBubbleColors: false });
  assert.equal(off.userBubbleColor, custom.userBubbleColor);
  assert.equal(sessionConfigSnapshot({ display: custom }).display, undefined);
  assert.deepEqual(redactQuickAskSettings({ display: custom }).display, custom);
});

test('bubble tint rows use the public native color control and follow the custom-color toggle', () => {
  const settings = { quickAsk: { display: { customBubbleColors: false } } };
  const colors = quickAskDisplayPage(settings).items.flatMap(group => group.items).filter(item => item.control.type === 'color');
  assert.equal(colors.length, 2);
  assert.equal(colors[0].control.disabled(), true);
  settings.quickAsk.display.customBubbleColors = true;
  assert.equal(colors[0].control.disabled(), false);
  assert.equal(colors[1].control.disabled(), false);
});


test('network sends stay off until the user asks a question, so the feature defaults to on', () => {
  const defaults = defaultQuickAskSettings();
  assert.equal(defaults.enable, true);
  assert.equal(defaults.baseUrl, '');
  assert.equal(defaults.secretId, '');
  assert.equal(defaults.model, '');
  assert.equal(defaults.systemPrompt, '');
  assert.equal(defaults.toolConcurrency, DEFAULT_TOOL_CONCURRENCY);
  assert.equal(defaults.preservedCopy.enabled, false);
});

test('a new installation starts with the 256K context capacity and the fixed answer reserve is not a setting', () => {
  const defaults = defaultQuickAskSettings();
  assert.equal(defaults.contextWindowTokens, DEFAULT_CONTEXT_WINDOW_TOKENS);
  assert.equal(ANSWER_RESERVE_TOKENS, 16384);
  assert.equal(Object.hasOwn(defaults, 'answerReserveTokens'), false);
  assert.equal(normalizeQuickAskSettings({}).contextWindowTokens, DEFAULT_CONTEXT_WINDOW_TOKENS);
});

test('Base URL normalization strips trailing slashes, trims, and never appends /v1', () => {
  assert.equal(normalizeBaseUrl('https://api.openai.com/v1/'), 'https://api.openai.com/v1');
  assert.equal(normalizeBaseUrl('  https://api.deepseek.com//  '), 'https://api.deepseek.com');
  assert.equal(normalizeBaseUrl('https://api.openai.com'), 'https://api.openai.com');
  assert.equal(normalizeBaseUrl(undefined), '');
  assert.equal(normalizeBaseUrl(42), '');
});

test('only http and https roots are accepted, and the /responses suffix is refused inline', () => {
  assert.equal(baseUrlError('https://api.openai.com/v1'), null);
  assert.equal(baseUrlError('http://127.0.0.1:11434'), null);
  assert.equal(baseUrlError('ftp://example.com'), 'baseUrlScheme');
  assert.equal(baseUrlError('api.openai.com/v1'), 'baseUrlScheme');
  assert.equal(baseUrlError(''), 'baseUrlMissing');
  assert.equal(baseUrlError('https://api.openai.com/v1/responses'), 'baseUrlResponses');
  assert.equal(baseUrlError('https://api.openai.com/v1/responses/'), 'baseUrlResponses');
});

test('the full-file call limit normalizes stored integers from 1 to 10 and falls back to 3', () => {
  assert.equal(normalizeToolConcurrency(1), 1);
  assert.equal(normalizeToolConcurrency(10), 10);
  assert.equal(normalizeToolConcurrency(0), 3);
  assert.equal(normalizeToolConcurrency(11), 3);
  assert.equal(normalizeToolConcurrency(2.5), 3);
  assert.equal(normalizeToolConcurrency('4'), 3);
  assert.equal(normalizeToolConcurrency(undefined), 3);
});

test('clearing the context capacity disables proactive compaction instead of restoring the default', () => {
  assert.equal(normalizeQuickAskSettings({ contextWindowTokens: '' }).contextWindowTokens, null);
  assert.equal(normalizeQuickAskSettings({ contextWindowTokens: null }).contextWindowTokens, null);
  assert.equal(normalizeQuickAskSettings({ contextWindowTokens: 0 }).contextWindowTokens, null);
  assert.equal(normalizeQuickAskSettings({ contextWindowTokens: 131072 }).contextWindowTokens, 131072);
  assert.equal(normalizeQuickAskSettings({ contextWindowTokens: 'abc' }).contextWindowTokens, null);
});

test('declarative validation reports each missing item inline and claims no capability', () => {
  const empty = validateQuickAskSettings({});
  assert.equal(empty.valid, false);
  assert.deepEqual(Object.keys(empty.errors).sort(), ['baseUrl', 'model', 'secretId']);

  const complete = validateQuickAskSettings({
    baseUrl: 'https://api.openai.com/v1', model: 'gpt-5', secretId: 'openai-key',
  });
  assert.equal(complete.valid, true);
  assert.deepEqual(complete.errors, {});
});

test('a capacity at or below the fixed answer reserve is an inline error treated as no capacity', () => {
  const base = { baseUrl: 'https://api.openai.com/v1', model: 'gpt-5', secretId: 'key' };
  for (const value of [16384, 8192, 1]) {
    const result = validateQuickAskSettings({ ...base, contextWindowTokens: value });
    assert.equal(result.valid, false);
    assert.equal(result.errors.contextWindowTokens, 'contextWindowReserve');
  }
  assert.equal(validateQuickAskSettings({ ...base, contextWindowTokens: 16385 }).valid, true);
  assert.equal(validateQuickAskSettings({ ...base, contextWindowTokens: '' }).valid, true);
});

test('a session snapshots endpoint, model, credential reference, prompt, and capacity once', () => {
  const settings = {
    baseUrl: 'https://api.deepseek.com/', model: 'deepseek-chat', secretId: 'deepseek-key',
    systemPrompt: 'Be terse.', contextWindowTokens: 131072, callLimit: 5, language: 'zh-CN',
  };
  const snapshot = sessionConfigSnapshot(settings, { createdAt: '2026-09-12T00:00:00.000Z' });
  assert.deepEqual(snapshot, {
    systemProfileId: 'default',
    systemProfileName: null,
    providerProfileId: 'default',
    providerSearchMode: 'mixed',
    protocol: 'responses',
    baseUrl: 'https://api.deepseek.com',
    model: 'deepseek-chat',
    secretId: 'deepseek-key',
    systemPrompt: 'Be terse.',
    contextWindowTokens: 131072,
    language: 'zh-CN',
    createdAt: '2026-09-12T00:00:00.000Z',
  });
  assert.equal(sessionConfigSnapshot({}).callLimit, undefined);
  assert.equal(sessionConfigSnapshot({toolConcurrency: 8}).toolConcurrency, undefined);
  assert.equal(sessionConfigSnapshot({}).language, 'en');
});

test('settings that leave the machine carry the secret reference only, never a value', () => {
  const redacted = redactQuickAskSettings({
    secretId: 'openai-key',
    baseUrl: 'https://api.openai.com/v1',
    secretValue: 'sk-live-secret-value',
  });
  assert.equal(redacted.secretId, 'openai-key');
  // The redaction is an allowlist: a value field on the input cannot survive it.
  for (const forbidden of ['secretValue', 'apiKey', 'key', 'value', 'token']) {
    assert.equal(Object.hasOwn(redacted, forbidden), false, `${forbidden} must not be exported`);
  }
  assert.equal(JSON.stringify(redacted).includes('sk-live-secret-value'), false);
  assert.deepEqual(Object.keys(redacted).sort(), [
    'activeProviderProfileId', 'activeSystemProfileId', 'baseUrl', 'contextWindowTokens', 'display', 'enable', 'initialProfilesVersion', 'model', 'preservedCopy', 'protocol', 'providerProfiles', 'secretId', 'selectionAskButton', 'selectionCloseReturnsToNote', 'systemProfiles', 'systemPrompt', 'toolConcurrency', 'webSearch',
  ]);
});

test('search preferences patch independently and export only named secrets',()=>{
 const {applyQuickAskPatch}=require('../src/quick-ask/settings');
 const {quickAskControlPatch,quickAskControlValue}=require('../src/quick-ask/settings-controls');
 const target=normalizeQuickAskSettings({webSearch:{provider:'exa',secretId:'search-reference',defaultEnabled:true,apiKey:'PRIVATE_KEY'}});
 applyQuickAskPatch(target,quickAskControlPatch('quickAsk.webSearch.defaultEnabled',false));
 assert.equal(quickAskControlValue({quickAsk:target},'quickAsk.webSearch.defaultEnabled'),false);
 assert.equal(target.webSearch.provider,'exa');assert.equal(target.webSearch.secretId,'search-reference');
 assert.equal(JSON.stringify(redactQuickAskSettings(target)).includes('PRIVATE_KEY'),false);
});


test('search method defaults to DuckDuckGo and keeps provider secret references separate',()=>{
 const {applyQuickAskPatch}=require('../src/quick-ask/settings');
 const settings=normalizeQuickAskSettings({webSearch:{provider:'exa',secretId:'exa-ref'}});
 assert.equal(normalizeQuickAskSettings({}).webSearch.provider,'duckduckgo');
 applyQuickAskPatch(settings,{webSearch:{provider:'parallel'}});
 assert.equal(settings.webSearch.secretId,'');
 applyQuickAskPatch(settings,{webSearch:{secretId:'parallel-ref'}});
 applyQuickAskPatch(settings,{webSearch:{provider:'exa'}});
 assert.equal(settings.webSearch.secretId,'exa-ref');
 assert.equal(settings.webSearch.secretIds.parallel,'parallel-ref');
});

test('search settings expose only the selected method configuration',()=>{
 const {searchSettingsPage}=require('../src/quick-ask/settings-ui');
 const make=provider=>{const data={language:'en',quickAsk:normalizeQuickAskSettings({webSearch:{provider}})};return searchSettingsPage({settings:data,current:()=>data},class {});};
 assert.equal(make('duckduckgo').items.some(i=>i.render),false);
 assert.equal(make('server').items.some(i=>i.render),false);
 const exa=make('exa');assert.equal(exa.items.filter(i=>i.render).length,2);
 assert.ok(exa.items.some(i=>i.name==='Exa API Key'));
 assert.equal(exa.items.some(i=>i.name==='Parallel API Key'),false);
});


test('context capacity uses decimal K controls without migrating session snapshots', () => {
  const { quickAskControlPatch, quickAskControlValue, validContextWindowControl } = require('../src/quick-ask/settings-controls');
  assert.equal(defaultQuickAskSettings().contextWindowTokens, 200000);
  const old = sessionConfigSnapshot({ contextWindowTokens: 262144 });
  const settings = normalizeQuickAskSettings({ contextWindowTokens: 262144 });
  assert.equal(quickAskControlValue({ quickAsk: settings }, 'quickAsk.contextWindowTokens'), '262.144');
  const { applyQuickAskPatch } = require('../src/quick-ask/settings');
  applyQuickAskPatch(settings, quickAskControlPatch('quickAsk.contextWindowTokens', '200'));
  assert.equal(settings.contextWindowTokens, 200000);
  assert.equal(quickAskControlValue({ quickAsk: settings }, 'quickAsk.contextWindowTokens'), '200');
  assert.equal(old.contextWindowTokens, 262144);
  assert.equal(sessionConfigSnapshot(settings).contextWindowTokens, 200000);
  for (const value of ['', ' ', '17', '200', '17.1', '262.144']) assert.equal(validContextWindowControl(value), true, value);
  for (const value of ['16', '16.384', '16.3841', 'abc', '-1', 'Infinity', '9007199254740991']) assert.equal(validContextWindowControl(value), false, value);
  applyQuickAskPatch(settings, quickAskControlPatch('quickAsk.contextWindowTokens', ''));
  assert.equal(settings.contextWindowTokens, null);
});


test('the retired image cache toggle no longer affects settings or exports', () => {
  const { applyQuickAskPatch } = require('../src/quick-ask/settings');
  const values = normalizeQuickAskSettings({});
  assert.equal(values.keepCachedImages, undefined);
  applyQuickAskPatch(values, { keepCachedImages: false });
  assert.equal(values.keepCachedImages, undefined);
  assert.equal(normalizeQuickAskSettings({ keepCachedImages: false }).keepCachedImages, undefined);
  assert.equal(sessionConfigSnapshot(values).keepCachedImages, undefined);
});


test('the retired effort switch survives unrelated saves only as an unknown key', () => {
  const { applyQuickAskPatch, settingsForSave } = require('../src/quick-ask/settings');
  assert.ok(!Object.hasOwn(defaultQuickAskSettings(), 'effortUpdates'));
  for (const effortUpdates of [false, true]) {
    const saved = { effortUpdates, selectionAskButton: false };
    const before = normalizeQuickAskSettings(saved);
    assert.ok(!Object.hasOwn(before, 'effortUpdates'));
    assert.ok(!Object.hasOwn(sessionConfigSnapshot(saved), 'effortUpdates'));
    const next = normalizeQuickAskSettings(before);
    assert.equal(applyQuickAskPatch(next, { effortUpdates: !effortUpdates }), 0);
    assert.equal(applyQuickAskPatch(next, { selectionAskButton: true }), 1);
    assert.ok(!Object.hasOwn(next, 'effortUpdates'));
    const written = settingsForSave(saved, before, next);
    assert.equal(written.selectionAskButton, true);
    assert.equal(written.effortUpdates, effortUpdates);
  }
});

test('official OpenAI address matching excludes relays and other providers', () => {
  const { isOfficialOpenAI } = require('../src/quick-ask/provider-adapter');
  assert.equal(isOfficialOpenAI('https://api.openai.com/v1'), true);
  assert.equal(isOfficialOpenAI('https://API.openai.com/v1/'), true);
  assert.equal(isOfficialOpenAI('https://relay.example/v1'), false);
  assert.equal(isOfficialOpenAI('https://api.deepseek.com'), false);
  assert.equal(isOfficialOpenAI(undefined), false);
});

test('decimal K capacities validate, save exact whole tokens and round-trip without floating-point loss', () => {
  const { quickAskControlPatch, quickAskControlValue, validContextWindowControl } = require('../src/quick-ask/settings-controls');
  const { applyQuickAskPatch } = require('../src/quick-ask/settings');
  for (const [input, tokens, display] of [
    ['200.5', 200500, '200.5'], ['262.144', 262144, '262.144'],
    ['131.072', 131072, '131.072'], ['16.385', 16385, '16.385'], ['32.001', 32001, '32.001'],
    ['1047.576', 1047576, '1047.576'], ['200.5000', 200500, '200.5'],
    ['9007199254740.991', Number.MAX_SAFE_INTEGER, '9007199254740.991'],
  ]) {
    assert.equal(validContextWindowControl(input), true, input);
    const settings = normalizeQuickAskSettings({});
    const patch = quickAskControlPatch('quickAsk.contextWindowTokens', input);
    assert.equal(patch.contextWindowTokens, tokens, input);
    applyQuickAskPatch(settings, patch);
    assert.equal(settings.contextWindowTokens, tokens, input);
    assert.equal(validateQuickAskSettings({ ...settings, baseUrl: 'https://example.test/v1', secretId: 'key', model: 'model' }).valid, true);
    assert.equal(quickAskControlValue({ quickAsk: settings }, 'quickAsk.contextWindowTokens'), display);
  }
  for (const input of ['16.384', '16.38', '0.5', '200.0001', '16.384999', '9007199254740.992', 'abc', 'Infinity'])
    assert.equal(validContextWindowControl(input), false, input);
});

test('standalone saves preserve opaque settings separately from normalized runtime and exports', async () => {
  const { QuickAskSettings } = require('../release/quick-ask/settings-store');
  const saved = { language: 'future', shellFlag: 42, quickAsk: {
    nextVersion: { value: true }, selectionExportOrder: 'newest', toolConcurrency: 'dynamic',
    display: { fontSize: 'auto', newColor: 'blue' },
    webSearch: { defaultEnabled: 'sometimes', secretIds: { custom: 'ref' } },
    preservedCopy: { directory: 'here', mode: 'incremental' },
    systemProfiles: [{ id: 'default', prompt: '', color: 'blue' }],
    providerProfiles: [
      { id: 'first', metadata: true },
      { id: 'second', searchMode: 'future', hiddenReasoningEfforts: ['extra'], metadata: 'keep',
        models: [{ id: 'old' }, { id: 'model', contextWindowTokens: 'auto', future: 'keep' }] },
    ],
  } };
  let disk, fail = false;
  const settings = new QuickAskSettings(saved, async value => {
    if (fail) throw new Error('disk');
    disk = structuredClone(value);
  });
  const runtime = settings.values().quickAsk;
  assert.equal(runtime.nextVersion, undefined);
  assert.equal(runtime.display.fontSize, 14);
  assert.equal(runtime.selectionExportOrder, 'chronological');
  assert.equal(runtime.providerProfiles[1].searchMode, 'mixed');
  assert.equal(runtime.toolConcurrency, 3);
  assert.equal(runtime.webSearch.defaultEnabled, false);
  assert.equal(runtime.providerProfiles[1].models[1].contextWindowTokens, null);
  await settings.update({ lastSeenReleaseNotesVersion: '1.1.1' });
  assert.equal(disk.shellFlag, 42);
  assert.equal(disk.language, 'future');
  assert.equal(disk.quickAsk.display.fontSize, 'auto');
  await settings.update({ quickAsk: { display: { lineHeight: 1.8 }, preservedCopy: { enabled: true } } });
  await settings.update({ quickAsk: { profileAction: { type: 'prompt', id: 'default', prompt: 'edited' } } });
  for (const action of [{ type: 'delete', id: 'first' }, { type: 'model-delete', id: 'second', modelId: 'old' },
    { type: 'reasoning-visibility', id: 'second', effort: 'low', visible: false }]) {
    await settings.update({ quickAsk: { providerAction: action } });
  }
  const qa = disk.quickAsk;
  assert.deepEqual(qa.nextVersion, saved.quickAsk.nextVersion);
  assert.equal(qa.selectionExportOrder, 'newest');
  assert.equal(qa.toolConcurrency, 'dynamic');
  assert.equal(qa.display.fontSize, 'auto');
  assert.equal(qa.display.lineHeight, 1.8);
  assert.equal(qa.display.newColor, 'blue');
  assert.equal(qa.webSearch.defaultEnabled, 'sometimes');
  assert.equal(qa.webSearch.secretIds.custom, 'ref');
  assert.equal(qa.preservedCopy.mode, 'incremental');
  assert.equal(qa.systemProfiles[0].color, 'blue');
  assert.equal(qa.systemProfiles[0].prompt, 'edited');
  assert.equal(qa.providerProfiles.length, 1);
  const [profile] = qa.providerProfiles;
  assert.equal(profile.metadata, 'keep');
  assert.equal(profile.searchMode, 'future');
  assert.deepEqual(profile.hiddenReasoningEfforts.sort(), ['extra', 'low']);
  assert.equal(profile.models.length, 1);
  assert.equal(profile.models[0].future, 'keep');
  assert.equal(profile.models[0].contextWindowTokens, 'auto');
  assert.doesNotMatch(JSON.stringify(redactQuickAskSettings(qa)), /newColor|nextVersion|incremental|metadata/);
  fail = true;
  await assert.rejects(settings.update({ quickAsk: { display: { fontSize: 17 } } }), /disk/);
  fail = false;
  await settings.update({ language: 'zh-CN' });
  assert.equal(disk.quickAsk.display.fontSize, 'auto');
  await settings.update({ quickAsk: { display: { fontSize: 18 } } });
  await settings.update({ language: 'en' });
  assert.equal(disk.quickAsk.display.fontSize, 18);
});
