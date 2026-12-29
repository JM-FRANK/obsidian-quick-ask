// quick-ask-suite: portable
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { t } = require('../src/quick-ask/i18n');
const { normalizeQuickAskSettings, applyQuickAskPatch, sessionConfigSnapshot, sessionContextWindow, sessionSupportsImages, redactQuickAskSettings } = require('../src/quick-ask/settings');
const { activeProvider, selectedModel } = require('../src/quick-ask/provider-profiles');
const { discoverModels, createProviderManager } = require('../src/quick-ask/model-discovery');
const { QuickAskSettings } = require('../release/quick-ask/settings-store');
const act = (settings, action) => applyQuickAskPatch(settings, { providerAction: action });
const deferred = () => { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; };
const flush = () => new Promise(resolve => setImmediate(resolve));

function fixture(saved = { baseUrl: 'https://one.test/v1', secretId: 'key-one', model: 'old' }) {
  let fail = false;
  const store = new QuickAskSettings({ quickAsk: saved }, async () => { if (fail) throw new Error('disk'); });
  const timers = new Map(), calls = [], responses = [], notices = [];
  let timerId = 0;
  const scheduler = { delay(ms, callback) { const id = ++timerId; timers.set(id, { ms, callback }); return id; }, cancelDelay(id) { timers.delete(id); } };
  const network = { AbortController, async request(options) {
    calls.push(options);
    return responses.length ? await responses.shift() : { status: 200, json: { data: [{ id: 'new' }] } };
  } };
  const manager = createProviderManager({ getSettings: () => store.values(), write: patch => store.update({ quickAsk: patch }),
    secrets: { resolve: id => id ? 'dummy-secret' : null }, network, scheduler, notice: key => notices.push(key) });
  return { store, manager, calls, responses, notices, timers, fail: value => { fail = value; },
    async tick(ms = 600) {
      for (const [id, timer] of [...timers]) if (timer.ms === ms) { timers.delete(id); timer.callback(); }
      await flush();
    } };
}

test('legacy connection migrates once without losing blank capacity, protocol, key reference or role bytes', () => {
  const input = { baseUrl: ' https://one.test/v1/ ', secretId: 'named', model: 'legacy', protocol: 'chat-completions', contextWindowTokens: null, systemPrompt: '  role\n' };
  const saved = normalizeQuickAskSettings(input), profile = activeProvider(saved);
  assert.equal(profile.baseUrl, 'https://one.test/v1');
  assert.equal(profile.secretId, 'named');
  assert.deepEqual(selectedModel(profile), { id: 'legacy', protocol: 'chat-completions', contextWindowTokens: null, contextWindowSource: 'user', supportsImagesSource: 'default' });
  assert.equal(saved.systemPrompt, input.systemPrompt);
  assert.deepEqual(normalizeQuickAskSettings(JSON.parse(JSON.stringify(saved))), saved);
  assert.equal(input.providerProfiles, undefined);
});

test('choosing an official URL preset clears an old secret reference before any discovery', async () => {
  const f = fixture();
  const id = 'default';
  assert.equal(await f.manager.run({ type: 'base-url-preset', id, preset: 'DeepSeek' }), true);
  assert.equal(f.store.values().quickAsk.baseUrl, 'https://api.deepseek.com');
  assert.equal(f.store.values().quickAsk.secretId, '');
  await f.tick();
  assert.equal(f.calls.length, 0);
  await f.manager.run({ type: 'connection', id, secretId: 'deepseek-key' });
  await f.tick();
  assert.equal(f.calls[0].url, 'https://api.deepseek.com/models');
  await f.manager.run({ type: 'base-url-preset', id, preset: 'DeepSeek' });
  assert.equal(f.store.values().quickAsk.secretId, 'deepseek-key');
  await f.manager.run({ type: 'base-url-preset', id, preset: 'OpenAI' });
  assert.equal(f.store.values().quickAsk.baseUrl, 'https://api.openai.com/v1');
  assert.equal(f.store.values().quickAsk.secretId, '');
});

test('effort visibility is saved per connection and keeps at least one available level', async () => {
  const f = fixture();
  const visibility = (id, effort, visible) => f.manager.run({ type: 'reasoning-visibility', id, effort, visible });
  for (const effort of ['none', 'low', 'high', 'xhigh', 'max']) assert.equal(await visibility('default', effort, false), true);
  assert.equal(await visibility('default', 'medium', false), false);
  assert.deepEqual(f.notices, ['providers.lastReasoningEffort']);
  await f.manager.run({ type: 'add', id: 'two', name: 'Second' });
  await visibility('two', 'medium', false);
  const saved = normalizeQuickAskSettings(JSON.parse(JSON.stringify(f.store.values().quickAsk)));
  assert.deepEqual(saved.providerProfiles.map(profile => profile.hiddenReasoningEfforts), [
    ['none', 'low', 'high', 'xhigh', 'max'], ['medium'],
  ]);
  assert.deepEqual(redactQuickAskSettings(saved).providerProfiles, saved.providerProfiles);
  assert.equal(await visibility('default', 'high', true), true);
  assert.deepEqual(f.store.values().quickAsk.providerProfiles[0].hiddenReasoningEfforts, ['none', 'low', 'xhigh', 'max']);
  assert.equal(f.calls.length, 0);
});

test('profiles remember their models and per-model protocol/capacity; snapshots stay independent after editing/deleting', () => {
  const settings = normalizeQuickAskSettings({ baseUrl: 'https://one.test', secretId: 'one', model: 'a', protocol: 'responses', contextWindowTokens: 32001 });
  const old = sessionConfigSnapshot(settings);
  act(settings, { type: 'add', id: 'two', name: 'Second' });
  act(settings, { type: 'connection', id: 'two', baseUrl: 'https://two.test/v1', secretId: 'two' });
  act(settings, { type: 'model-add', id: 'two', modelId: 'b' });
  act(settings, { type: 'model-edit', id: 'two', modelId: 'b', patch: { protocol: 'chat-completions', contextWindowTokens: null } });
  const second = sessionConfigSnapshot(settings);
  act(settings, { type: 'model-add', id: 'two', modelId: 'c' });
  act(settings, { type: 'model-edit', id: 'two', modelId: 'c', patch: { protocol: 'responses', contextWindowTokens: 262144 } });
  act(settings, { type: 'select', id: 'default' });
  assert.equal(settings.model, 'a'); assert.equal(settings.contextWindowTokens, 32001);
  act(settings, { type: 'select', id: 'two' });
  assert.equal(settings.model, 'c'); assert.equal(settings.contextWindowTokens, 262144);
  act(settings, { type: 'model-select', id: 'two', modelId: 'b' });
  assert.equal(settings.protocol, 'chat-completions'); assert.equal(settings.contextWindowTokens, null);
  act(settings, { type: 'delete', id: 'two' });
  assert.equal(settings.baseUrl, 'https://one.test');
  assert.equal(old.model, 'a'); assert.equal(old.contextWindowTokens, 32001);
  assert.equal(second.model, 'b'); assert.equal(second.baseUrl, 'https://two.test/v1');
  assert.equal(second.protocol, 'chat-completions'); assert.equal(second.providerProfiles, undefined);
});

test('invalid names/IDs and last-profile deletion cannot damage the saved catalog', () => {
  const saved = normalizeQuickAskSettings();
  act(saved, { type: 'rename', id: 'default', name: 'First' });
  const before = structuredClone(saved);
  for (const action of [{ type: 'add', id: 'x', name: '' }, { type: 'add', id: 'x', name: ' first ' },
    { type: 'delete', id: 'default' }, { type: 'select', id: 'missing' }, { type: 'model-add', id: 'default', modelId: ' ' }]) {
    assert.throws(() => act(saved, action)); assert.deepEqual(saved, before);
  }
});

test('legacy patches, catalog-only imports, and actions atomically publish compatibility fields', () => {
  const saved = normalizeQuickAskSettings();
  applyQuickAskPatch(saved, { baseUrl: 'https://one.test/', secretId: 'key', model: 'a', protocol: 'chat-completions', contextWindowTokens: null });
  assert.equal(activeProvider(saved).baseUrl, 'https://one.test');
  assert.equal(selectedModel(activeProvider(saved)).protocol, 'chat-completions');
  applyQuickAskPatch(saved, { model: '' }); assert.equal(saved.model, '');
  const imported = normalizeQuickAskSettings({ baseUrl: 'https://other.test', model: 'other' });
  applyQuickAskPatch(saved, { providerProfiles: imported.providerProfiles, activeProviderProfileId: imported.activeProviderProfileId });
  assert.equal(saved.baseUrl, 'https://other.test'); assert.equal(saved.model, 'other');
  applyQuickAskPatch(saved, { baseUrl: 'https://ignored.test', providerAction: { type: 'rename', id: 'default', name: 'Renamed' } });
  assert.equal(saved.baseUrl, 'https://other.test');
});

test('export/import retain all connections but discard unknown secret values at every catalog level', () => {
  const saved = normalizeQuickAskSettings({ secretId: 'one', apiKey: 'LEAK', providerProfiles: [
    { id: 'x', name: 'X', baseUrl: 'https://x.test', secretId: 'ref', apiKey: 'LEAK', selectedModelId: 'm', models: [{ id: 'm', apiKey: 'LEAK' }] },
  ] });
  const exported = redactQuickAskSettings(saved);
  assert.equal(JSON.stringify(exported).includes('LEAK'), false);
  assert.equal(exported.providerProfiles[0].secretId, 'one'); // Explicit legacy reference remains authoritative.
  const restored = normalizeQuickAskSettings();
  applyQuickAskPatch(restored, JSON.parse(JSON.stringify(exported)));
  assert.deepEqual(restored, saved);
});

test('model discovery uses only GET base/models and key; parses explicit IDs/capacities without guessing protocol', async () => {
  const calls = [];
  const models = await discoverModels({ profile: { baseUrl: 'https://relay.test/custom/v1', secretId: 'ref' }, apiKey: 'dummy', network: { request: async options => {
    calls.push(options); return { status: 200, json: { data: [{ id: ' z ', context_window: 1048576 }, { id: 'a' }, { id: 'a' }, { id: '' }, { id: 4 }] } };
  } } });
  assert.deepEqual(models, [{ id: 'a' }, { id: 'z', contextWindowTokens: 1048576 }]);
  assert.equal(calls[0].url, 'https://relay.test/custom/v1/models'); assert.equal(calls[0].method, 'GET');
  assert.equal(calls[0].headers.Authorization, 'Bearer dummy'); assert.equal(calls[0].body, undefined);
  for (const response of [{ status: 401, json: { error: 'secret body' } }, { status: 200, json: {} }, { status: 200, json() { throw new Error('private'); } }]) {
    await assert.rejects(discoverModels({ profile: { baseUrl: 'https://x.test' }, apiKey: 'dummy', network: { request: async () => response } }), /^Error: providers\./);
  }
});

test('discovery merges models without resetting manual models, selected model or custom overrides', () => {
  const saved = normalizeQuickAskSettings({ baseUrl: 'https://one.test', secretId: 'key', model: 'manual', protocol: 'chat-completions', contextWindowTokens: null });
  act(saved, { type: 'discovered', id: 'default', baseUrl: saved.baseUrl, secretId: saved.secretId,
    models: [{ id: 'manual', contextWindowTokens: 999999 }, { id: 'new', contextWindowTokens: 1048576 }] });
  assert.equal(saved.model, 'manual'); assert.equal(saved.contextWindowTokens, null); assert.equal(saved.protocol, 'chat-completions');
  assert.equal(activeProvider(saved).models.find(model => model.id === 'new').contextWindowTokens, 1048576);
  const before = structuredClone(saved);
  act(saved, { type: 'discovered', id: 'default', baseUrl: 'https://stale.test', secretId: saved.secretId, models: [{ id: 'stale' }] });
  assert.deepEqual(saved, before);
});

test('opening settings, selecting profiles, reload and non-connection edits cause zero discovery requests', async () => {
  const f = fixture();
  f.manager.watch({ isConnected: true }, () => {});
  await f.manager.run({ type: 'rename', id: 'default', name: 'Main' });
  await f.manager.run({ type: 'select', id: 'default' });
  await f.manager.run({ type: 'model-edit', id: 'default', modelId: 'old', patch: { contextWindowTokens: null } });
  await f.tick(); assert.equal(f.calls.length, 0); assert.equal(f.timers.size, 0);
  f.manager.dispose();
});

test('connection edits debounce discovery; incomplete pairs never fetch; manual refresh repeats on demand', async () => {
  const f = fixture({});
  await f.manager.run({ type: 'connection', id: 'default', baseUrl: 'https://one.test/v1' });
  await f.tick(); assert.equal(f.calls.length, 0);
  await f.manager.run({ type: 'connection', id: 'default', secretId: 'key' });
  await f.manager.run({ type: 'connection', id: 'default', baseUrl: 'https://two.test/v1' });
  assert.equal(f.calls.length, 0);
  await f.tick(); assert.equal(f.calls.length, 1); assert.equal(f.calls[0].url, 'https://two.test/v1/models');
  assert.equal(f.store.values().quickAsk.model, '', 'discovery must not choose an arbitrary model');
  await f.manager.refresh(); assert.equal(f.calls.length, 2);
  f.manager.dispose(); assert.equal(f.timers.size, 0);
});

test('late requests cannot overwrite an edited or deleted connection; keys are never written', async () => {
  const f = fixture(), response = deferred();
  f.responses.push(response.promise);
  const first = f.manager.refresh(); await flush();
  await f.manager.run({ type: 'connection', id: 'default', baseUrl: 'https://new.test' });
  assert.equal(f.calls[0].signal.aborted, true);
  response.resolve({ status: 200, json: { data: [{ id: 'stale' }] } }); await first;
  assert.equal(activeProvider(f.store.values().quickAsk).models.some(model => model.id === 'stale'), false);
  assert.equal(JSON.stringify(f.store.values()).includes('dummy-secret'), false);
  f.manager.dispose();
});

test('timeouts report a retryable status and ignore late results; dispose cancels pending discovery', async () => {
  const f = fixture(), response = deferred(); f.responses.push(response.promise);
  const request = f.manager.refresh(); await flush(); await f.tick(20000);
  assert.equal(f.manager.status('default'), 'providers.discoveryFailed'); assert.equal(f.calls[0].signal.aborted, true);
  response.resolve({ status: 200, json: { data: [{ id: 'late' }] } }); await request;
  assert.equal(f.store.values().quickAsk.model, 'old');
  await f.manager.run({ type: 'connection', id: 'default', secretId: 'new-key' });
  f.manager.dispose(); await f.tick(); assert.equal(f.calls.length, 1); assert.equal(f.timers.size, 0);
});

test('save failures leave selection and model catalog unchanged and do not trigger discovery', async () => {
  const f = fixture(), before = f.store.values(); f.fail(true);
  assert.equal(await f.manager.run({ type: 'connection', id: 'default', baseUrl: 'https://unsaved.test' }), false);
  assert.deepEqual(f.store.values(), before); await f.tick(); assert.equal(f.calls.length, 0);
  await f.manager.refresh(); assert.deepEqual(f.store.values(), before);
  assert.equal(f.manager.status('default'), 'providers.saveFailed');
  f.fail(false); await f.manager.run({ type: 'rename', id: 'default', name: 'Recovered' });
  assert.equal(activeProvider(f.store.values().quickAsk).name, 'Recovered'); f.manager.dispose();
});

test('serialized rapid edits publish only the saved final value and schedule only the final connection', async () => {
  const f = fixture(), seen = [];
  f.manager.watch({ isConnected: true }, () => seen.push(f.store.values().quickAsk.baseUrl));
  await Promise.all(['https://a.test', 'https://b.test', 'https://c.test'].map(baseUrl => f.manager.run({ type: 'connection', id: 'default', baseUrl })));
  assert.deepEqual(seen, ['https://c.test']); await f.tick(); assert.equal(f.calls.length, 1); assert.equal(f.calls[0].url, 'https://c.test/models');
  f.manager.dispose();
});

test('native settings initialization and refresh callbacks never persist or discover (no DOM)', async () => {
  const { providerSettings } = require('../src/quick-ask/provider-settings');
  const f = fixture(), host = { settings: f.store, current: () => f.store.values(), app: {}, quickAskIntegration: { providers: f.manager } };
  let changes = 0;
  class Control {
    constructor() { this.value = ''; this.inputEl = { setAttribute() {}, addEventListener() {} }; this.selectEl = { empty() {} }; }
    onChange(callback) { this.change = callback; return this; }
    setValue(value) { this.value = value; if (this.change) { changes++; this.change(value); } return this; }
    getValue() { return this.value; }
    addOption() { return this; } setDisabled() { return this; } setPlaceholder() { return this; }
    setIcon() { return this; } setTooltip() { return this; } onClick() { return this; } setButtonText() { return this; }
  }
  const rows = providerSettings(host, Control).flatMap(group => group.items);
  const effortRows = rows.filter(row => row.name === 'Available reasoning levels');
  assert.equal(effortRows.length, 1);
  // The effort popover uses click handlers. This harness only renders controls
  // that can emit native onChange callbacks during programmatic refresh.
  const rendered = new Map();
  for (const row of rows.filter(row => !effortRows.includes(row))) {
    const setting = { settingEl: { isConnected: true, style: {} }, controlEl: { createSpan() {} }, setErrorMessage() {}, setDesc() {} };
    for (const method of ['addText', 'addDropdown', 'addExtraButton', 'addButton', 'addToggle']) setting[method] = callback => { callback(new Control()); return setting; };
    row.render(setting);
    rendered.set(row.name, setting);
  }
  await flush(); await f.tick();
  assert.ok(changes > 0, 'the native-style programmatic callbacks actually ran');
  assert.equal(f.calls.length, 0); assert.equal(f.timers.size, 0); assert.equal(f.notices.length, 0);
  assert.equal(activeProvider(f.store.values().quickAsk).name, null);
  await f.manager.run({ type: 'rename', id: 'default', name: 'Saved' });
  await f.tick(); assert.equal(f.calls.length, 0); assert.equal(f.notices.length, 0);
  f.manager.dispose();
});

test('switching presets without a cache-capable model shows no effort switch and does not redraw the tab', async () => {
  const { providerSettings } = require('../src/quick-ask/provider-settings');
  const f = fixture();
  let updates = 0, preset;
  const host = { settings: f.store, current: () => f.store.values(), app: {}, quickAskIntegration: { providers: f.manager }, update() { updates++; } };
  const rows = providerSettings(host, class {}).flatMap(group => group.items);
  assert.ok(!rows.some(row => row.name === 'Keep the cache when changing GPT-6 effort'));
  const presetRow = rows.find(row => row.name === 'Base URL preset');
  const setting = { settingEl: { isConnected: true }, addDropdown(callback) {
    callback({ addOption() { return this; }, onChange(change) { preset = change; return this; }, setValue() { return this; } });
    return setting;
  } };
  presetRow.render(setting);
  preset('OpenAI'); await flush();
  assert.equal(f.store.values().quickAsk.baseUrl, 'https://api.openai.com/v1');
  assert.equal(updates, 0);
  preset('DeepSeek'); await flush();
  assert.equal(f.store.values().quickAsk.baseUrl, 'https://api.deepseek.com');
  assert.equal(updates, 0);
  f.manager.dispose();
});

test('the prompt cache switch shows only where OpenAI offers a 12-hour cache', async () => {
  const { providerSettings } = require('../src/quick-ask/provider-settings');
  const f = fixture({ baseUrl: 'https://api.openai.com/v1', secretId: 'key', model: 'gpt-6.3-astra' });
  let updates = 0;
  const host = { settings: f.store, current: () => f.store.values(), app: {}, quickAskIntegration: { providers: f.manager }, update() { updates++; } };
  const rows = providerSettings(host, class {}).flatMap(group => group.items);
  const row = rows.find(item => item.name === 'Extend prompt cache');
  assert.equal(row.desc, t('en', 'providers.extendedCacheHelp'));
  assert.equal(row.visible(), true);
  const pick = async (action, shown, renders) => {
    assert.equal(await f.manager.run({ id: 'default', ...action }), true);
    assert.equal(row.visible(), shown);
    assert.equal(updates, renders);
  };
  // Changes made elsewhere are only read when the tab renders.
  await pick({ type: 'model-edit', modelId: 'gpt-6.3-astra', patch: { protocol: 'chat-completions' } }, false, 0);
  await pick({ type: 'model-edit', modelId: 'gpt-6.3-astra', patch: { protocol: 'responses' } }, true, 0);

  let choose;
  const models = rows.find(item => item.name === t('en', 'providers.models'));
  await f.manager.run({ type: 'model-add', id: 'default', modelId: 'gpt-5.4' });
  await f.manager.run({ type: 'model-add', id: 'default', modelId: 'gpt-5.6-sol' });
  row.visible();
  const setting = { settingEl: { isConnected: true }, setDesc() {}, addButton(callback) {
    callback({ setButtonText() { return this; }, onClick() { return this; }, setDisabled() { return this; } });
  }, addDropdown(callback) {
    callback({ selectEl: { empty() {} }, addOption() { return this; }, setValue() { return this; }, onChange(change) { choose = change; return this; } });
  } };
  models.render(setting);
  choose('gpt-6.3-astra'); await flush();
  assert.equal(updates, 0, 'moving between supported models does not re-render');
  choose('gpt-5.4'); await flush();
  assert.equal(updates, 1);
  assert.equal(row.visible(), false);
  choose('gpt-5.6-sol'); await flush();
  assert.equal(updates, 2);
  assert.equal(row.visible(), true);
  f.manager.dispose();
});

test('the prompt cache switch is saved per connection, off by default', async () => {
  const { providerSettings } = require('../src/quick-ask/provider-settings');
  const { providerExtendedCache } = require('../src/quick-ask/provider-profiles');
  const f = fixture({ baseUrl: 'https://api.openai.com/v1', secretId: 'key', model: 'gpt-6.3-astra' });
  const host = { settings: f.store, current: () => f.store.values(), app: {}, quickAskIntegration: { providers: f.manager }, update() {} };
  const row = providerSettings(host, class {}).flatMap(group => group.items).find(item => item.name === 'Extend prompt cache');
  let toggle;
  row.render({ settingEl: { isConnected: true }, addToggle(callback) {
    // Like the native control, a programmatic change also reports itself.
    toggle = { value: false, onChange(change) { this.change = change; return this; },
      setValue(value) { if (value !== this.value) { this.value = value; this.change(value); } return this; } };
    callback(toggle);
  } });
  const saved = () => f.store.values().quickAsk;
  const flags = () => Object.fromEntries(saved().providerProfiles.map(profile => [profile.id, profile.extendedCache]));
  assert.equal(toggle.value, false);
  const session = sessionConfigSnapshot(saved());
  assert.equal(providerExtendedCache(session, saved()), false);
  toggle.setValue(true); await flush();
  assert.deepEqual(flags(), { default: true });
  assert.equal(providerExtendedCache(session, saved()), true, 'an existing session follows its connection');
  assert.equal(Object.hasOwn(sessionConfigSnapshot(saved()), 'extendedCache'), false);
  await f.manager.run({ type: 'add', id: 'two', name: 'Second' });
  assert.deepEqual(flags(), { default: true, two: false });
  assert.equal(toggle.value, false, 'the switch shows the connection being edited');
  assert.equal(providerExtendedCache(session, saved()), true);
  await f.manager.run({ type: 'select', id: 'default' });
  assert.equal(toggle.value, true);
  assert.deepEqual(flags(), { default: true, two: false });
  const reopened = normalizeQuickAskSettings(JSON.parse(JSON.stringify(saved())));
  assert.deepEqual(reopened.providerProfiles.map(profile => profile.extendedCache), [true, false]);
  await f.manager.run({ type: 'connection', id: 'default', secretId: 'other' });
  assert.equal(providerExtendedCache(session, saved()), false, 'a changed connection no longer matches the old session');
  for (const extendedCache of [undefined, 'true', 1, null]) {
    assert.equal(normalizeQuickAskSettings({ providerProfiles: [{ id: 'a', extendedCache }] }).providerProfiles[0].extendedCache, false);
  }
  f.manager.dispose();
});

test('editing the context window on the settings page saves it on the selected model', async () => {
  const { providerSettings } = require('../src/quick-ask/provider-settings');
  const f = fixture(), host = { settings: f.store, current: () => f.store.values(), app: {}, quickAskIntegration: { providers: f.manager } };
  class Control {
    constructor() { this.value = ''; this.inputEl = { setAttribute() {} }; }
    onChange(callback) { this.change = callback; return this; }
    setValue(value) { this.value = value; return this; }
    getValue() { return this.value; }
  }
  const row = providerSettings(host, Control).flatMap(group => group.items).find(item => item.name === 'Context window tokens');
  let input = null, error = null;
  const setting = { settingEl: { isConnected: true }, controlEl: { createSpan() {} }, setErrorMessage(message) { error = message; },
    addText(callback) { input = new Control(); callback(input); return setting; } };
  row.render(setting);
  const capacity = () => selectedModel(activeProvider(f.store.values().quickAsk)).contextWindowTokens;
  // A user edit, not a refresh: the callback runs outside the sync guard.
  input.change('128.5');
  await flush();
  assert.equal(error, '');
  assert.equal(capacity(), 128500);
  input.change('');
  await flush();
  assert.equal(capacity(), null, 'clearing disables automatic compaction');
  input.change('16.384');
  await flush();
  assert.notEqual(error, '');
  assert.equal(capacity(), null, 'an invalid capacity is not saved');
  f.manager.dispose();
});

test('the image switch shows the effective value and its source for the selected model', async () => {
  const { providerSettings } = require('../src/quick-ask/provider-settings');
  const f = fixture(), host = { settings: f.store, current: () => f.store.values(), app: {}, quickAskIntegration: { providers: f.manager } };
  const rows = providerSettings(host, class {}).flatMap(group => group.items);
  const at = rows.findIndex(item => item.name === 'Supports images');
  assert.equal(rows[at - 1].name, 'Context window tokens');
  let toggle, desc;
  const setting = { settingEl: { isConnected: true }, setDesc(value) { desc = value; }, addToggle(callback) {
    // Like the native control, a programmatic change also reports itself.
    toggle = { value: false, onChange(change) { this.change = change; return this; },
      setValue(value) { if (value !== this.value) { this.value = value; this.change(value); } return this; } };
    callback(toggle);
  } };
  rows[at].render(setting);
  const id = activeProvider(f.store.values().quickAsk).id;
  const model = () => selectedModel(activeProvider(f.store.values().quickAsk));
  const shows = (value, source) => assert.deepEqual([toggle.value, desc], [value, t('en', `providers.supportsImages${source}`)]);
  for (const [modelId, value] of [['gpt-5', true], ['my-model', false]]) {
    await f.manager.run({ type: 'model-add', id, modelId });
    shows(value, 'Default');
    assert.equal(model().supportsImages, undefined, 'showing a default does not save it');
  }
  toggle.setValue(true);
  await flush();
  shows(true, 'User');
  assert.equal(model().supportsImages, true);
  await f.manager.run({ type: 'model-select', id, modelId: 'gpt-5' });
  shows(true, 'Default');
  f.manager.dispose();
});

test('typing a decimal capacity keeps the decimal point across a save between keystrokes', async () => {
  const { providerSettings } = require('../src/quick-ask/provider-settings');
  const f = fixture(), host = { settings: f.store, current: () => f.store.values(), app: {}, quickAskIntegration: { providers: f.manager } };
  class Control {
    constructor() { this.value = ''; this.inputEl = { setAttribute() {} }; }
    onChange(callback) { this.change = callback; return this; }
    setValue(value) { this.value = value; return this; }
    getValue() { return this.value; }
  }
  const row = providerSettings(host, Control).flatMap(group => group.items).find(item => item.name === 'Context window tokens');
  let input = null;
  const setting = { settingEl: { isConnected: true }, controlEl: { createSpan() {} }, setErrorMessage() {},
    addText(callback) { input = new Control(); callback(input); return setting; } };
  row.render(setting);
  const capacity = () => selectedModel(activeProvider(f.store.values().quickAsk)).contextWindowTokens;
  // Each keystroke is one input event; each valid value saves and refreshes the row.
  let text = '';
  for (const key of '128.5') {
    text += key;
    input.value = text;
    input.change(text);
    await flush(); await flush();
    text = input.getValue();
  }
  assert.equal(input.getValue(), '128.5');
  assert.equal(capacity(), 128500);
  // A saved value that the text does not mean is still shown.
  await f.manager.run({ type: 'model-edit', id: activeProvider(f.store.values().quickAsk).id,
    modelId: activeProvider(f.store.values().quickAsk).selectedModelId, patch: { contextWindowTokens: 64000 } });
  await flush();
  assert.equal(input.getValue(), '64');
  f.manager.dispose();
});

test('an unrelated refresh keeps an incomplete capacity while the field has focus', async () => {
  const { providerSettings } = require('../src/quick-ask/provider-settings');
  const f = fixture(), host = { settings: f.store, current: () => f.store.values(), app: {}, quickAskIntegration: { providers: f.manager } };
  const doc = { activeElement: null };
  class Control {
    constructor() { this.value = ''; this.inputEl = { setAttribute() {}, ownerDocument: doc }; }
    onChange(callback) { this.change = callback; return this; }
    setValue(value) { this.value = value; return this; }
    getValue() { return this.value; }
  }
  const row = providerSettings(host, Control).flatMap(group => group.items).find(item => item.name === 'Context window tokens');
  let input = null;
  const setting = { settingEl: { isConnected: true }, controlEl: { createSpan() {} }, setErrorMessage() {},
    addText(callback) { input = new Control(); callback(input); return setting; } };
  row.render(setting);
  const id = () => activeProvider(f.store.values().quickAsk).id;
  const modelId = () => activeProvider(f.store.values().quickAsk).selectedModelId;
  assert.equal(input.getValue(), '200');
  doc.activeElement = input.inputEl;
  input.value = '1';
  input.change('1');
  // Too small to save; discovery or a rename finishing refreshes the row.
  await f.manager.run({ type: 'rename', id: id(), name: 'Renamed' });
  await flush();
  assert.equal(input.getValue(), '1');
  // A change of the saved value is shown even while focused.
  await f.manager.run({ type: 'model-edit', id: id(), modelId: modelId(), patch: { contextWindowTokens: 64000 } });
  await flush();
  assert.equal(input.getValue(), '64');
  // Without focus, a refresh restores the saved value over incomplete text.
  input.value = '1';
  doc.activeElement = null;
  await f.manager.run({ type: 'rename', id: id(), name: 'Again' });
  await flush();
  assert.equal(input.getValue(), '64');
  f.manager.dispose();
});

test('a session keeps its own unconfigured capacity and falls back only when it has none', () => {
  const current = { baseUrl: 'https://one.test/v1', secretId: 'one', model: 'a', contextWindowTokens: 64000 };
  assert.equal(sessionContextWindow({ contextWindowTokens: null }, current), null, 'an explicit null means no configured capacity');
  assert.equal(sessionContextWindow({ contextWindowTokens: 128000 }, current), 128000);
  assert.equal(sessionContextWindow({ model: 'a' }, current), 64000, 'a snapshot without the field uses current settings');
  assert.equal(sessionContextWindow(undefined, current), 64000);
  assert.equal(sessionContextWindow({ model: 'a' }, { ...current, contextWindowTokens: null }), null);
});

test('provider search mode is a manual two-choice preference, defaults to mixed and survives export', () => {
  const { providerSearchMode } = require('../src/quick-ask/provider-profiles');
  const settings = normalizeQuickAskSettings({baseUrl:'https://one.test/v1',secretId:'one',model:'gpt-5'});
  assert.equal(activeProvider(settings).searchMode,'mixed');
  const before=sessionConfigSnapshot(settings);
  act(settings,{type:'search-mode',id:'default',searchMode:'independent'});
  assert.equal(providerSearchMode(before,settings),'independent','same existing connection adopts the next-question setting');
  const snapshot=sessionConfigSnapshot(settings);
  assert.equal(snapshot.providerSearchMode,'independent');
  assert.equal(redactQuickAskSettings(settings).providerProfiles[0].searchMode,'independent');
  const exported=redactQuickAskSettings(snapshot);
  assert.equal(exported.providerProfileId,'default');assert.equal(exported.providerSearchMode,'independent');
  act(settings,{type:'add',id:'two',name:'Second'});
  assert.equal(activeProvider(settings).searchMode,'mixed');
  assert.equal(providerSearchMode(snapshot,settings),'independent','active profile does not control another connection');
  act(settings,{type:'connection',id:'default',baseUrl:'https://changed.test/v1'});
  assert.equal(providerSearchMode(snapshot,settings),'independent','changed connection cannot retarget the old session');
  act(settings,{type:'search-mode',id:'two',searchMode:'auto'});
  assert.equal(activeProvider(settings).searchMode,'mixed','no auto mode is persisted');
});

test('changing search mode does not start discovery or send a capability probe', async () => {
  const f=fixture();
  assert.equal(await f.manager.run({type:'search-mode',id:'default',searchMode:'independent'}),true);
  await f.tick();
  assert.equal(f.calls.length,0);assert.equal(f.timers.size,0);
  assert.equal(activeProvider(f.store.values().quickAsk).searchMode,'independent');
  f.manager.dispose();
});

test('unloaded session configuration has a safe mixed default without adopting the active connection', () => {
  const {providerSearchMode}=require('../src/quick-ask/provider-profiles');
  const settings=normalizeQuickAskSettings({});
  act(settings,{type:'search-mode',id:'default',searchMode:'independent'});
  assert.equal(providerSearchMode(null,settings),'mixed');
  assert.equal(providerSearchMode(undefined,settings),'mixed');
});

test('refresh updates default and provider windows but preserves edits, including 200K and blank', async () => {
  const f = fixture();
  const model = () => selectedModel(activeProvider(f.store.values().quickAsk));
  const refresh = async context_window => {
    f.responses.push({ status: 200, json: { data: [{ id: 'old', context_window }] } });
    await f.manager.refresh();
  };
  const edit = patch => f.manager.run({ type: 'model-edit', id: 'default', modelId: 'old', patch });
  assert.equal(model().contextWindowSource, 'default');
  await refresh(200000);
  assert.equal(model().contextWindowSource, 'provider');
  await edit({ protocol: 'chat-completions' });
  await refresh(1000000);
  assert.deepEqual(model(), { id: 'old', protocol: 'chat-completions', contextWindowTokens: 1000000, contextWindowSource: 'provider', supportsImagesSource: 'default' });
  await refresh(undefined);
  assert.equal(model().contextWindowTokens, 1000000);
  for (const contextWindowTokens of [200000, 128000, null]) {
    await edit({ contextWindowTokens });
    await refresh(64000);
    assert.equal(model().contextWindowTokens, contextWindowTokens);
    assert.equal(model().contextWindowSource, 'user');
  }
  await f.manager.run({ type: 'model-add', id: 'default', modelId: 'manual' });
  assert.deepEqual(model(), { id: 'manual', protocol: 'chat-completions', contextWindowTokens: 200000, contextWindowSource: 'default', supportsImagesSource: 'default' });
});

test('legacy model windows infer their source once and keep it through refresh and reload', () => {
  const models = [200000, 32000, null].map((contextWindowTokens, i) => ({ id: String(i), contextWindowTokens }));
  const settings = normalizeQuickAskSettings({ providerProfiles: [{ id: 'p', models }] });
  const windows = saved => activeProvider(saved).models.map(m => [m.contextWindowTokens, m.contextWindowSource]);
  assert.deepEqual(windows(settings), [[200000, 'default'], [32000, 'user'], [null, 'user']]);
  act(settings, { type: 'discovered', id: 'p', baseUrl: '', secretId: '',
    models: ['0', '1', '2', 'new'].map(id => ({ id, contextWindowTokens: 64000 })) });
  const reloaded = normalizeQuickAskSettings(JSON.parse(JSON.stringify(settings)));
  assert.deepEqual(windows(reloaded), [[64000, 'provider'], [32000, 'user'], [null, 'user'], [64000, 'provider']]);
  assert.equal(reloaded.contextWindowTokens, 64000);
  applyQuickAskPatch(reloaded, { contextWindowTokens: 64000 });
  assert.equal(selectedModel(activeProvider(reloaded)).contextWindowSource, 'user');
});

test('only the same model on one matching connection supplies the window', () => {
  const config = { baseUrl: 'https://one.test', secretId: 'key', model: 'saved', contextWindowTokens: 96000 };
  const profile = { id: 'one', baseUrl: config.baseUrl, secretId: 'key', models: [
    { id: 'active', contextWindowTokens: 32000 }, { id: 'saved', contextWindowTokens: null },
  ] };
  const settings = { providerProfiles: [profile] };
  assert.equal(sessionContextWindow(config, settings), null);
  profile.models[1].contextWindowTokens = 64000;
  assert.equal(sessionContextWindow(config, settings), 64000);
  settings.providerProfiles.push({ ...profile, id: 'alias' });
  assert.equal(sessionContextWindow(config, settings), 96000);
  assert.equal(sessionContextWindow({ ...config, contextWindowTokens: null }, settings), null);
  const identified = { ...config, providerProfileId: 'one' };
  assert.equal(sessionContextWindow(identified, settings), 64000);
  profile.models.pop();
  assert.equal(sessionContextWindow(identified, settings), 96000);
  profile.models.push({ id: 'saved', contextWindowTokens: 128000 });
  profile.secretId = 'replaced';
  assert.equal(sessionContextWindow(identified, settings), 96000);
});

test('official GPT-6.3 Astra offers only the efforts it accepts and supports effort updates', () => {
  const { providerReasoningEfforts, supportsEffortUpdates } = require('../src/quick-ask/provider-adapter');
  const config = { protocol: 'responses', baseUrl: 'https://api.openai.com/v1', model: 'gpt-6.3-astra' };
  assert.deepEqual(providerReasoningEfforts(config, {}), ['low', 'medium', 'high', 'xhigh', 'max']);
  assert.equal(supportsEffortUpdates(config), true);
  const relay = { ...config, baseUrl: 'https://relay.test/v1' };
  assert.ok(providerReasoningEfforts(relay, {}).includes('none'), 'relays keep every choice');
  assert.equal(supportsEffortUpdates(relay), false);
});

test('image input matches whole model IDs, one prefix, dated snapshots and relay versions', () => {
  const { supportsImages } = require('../src/quick-ask/provider-compat');
  const known = [
    'gpt-6-cyber', 'gpt-6.1-terra', 'gpt-6-2-astra', 'gpt-6.3-astra', 'gpt-5', 'gpt-5-mini',
    'gpt-5.1-codex-max', 'gpt-5-2-pro', 'gpt-5.3-chat-latest', 'gpt-5-4-nano', 'gpt-5.5-pro',
    'gpt-5.6-luna', 'gpt-4.1-mini', 'gpt-4o-mini', 'gpt-4-turbo', 'o1', 'o3-pro', 'o4-mini',
    'claude-fable-5-2', 'claude-mythos-preview', 'claude-mythos-5', 'claude-opus-4.8',
    'claude-sonnet-4-6', 'claude-opus-5.6', 'claude-haiku-4-5', 'claude-haiku-5.5',
    'gemini-2.0-flash-lite', 'gemini-2-5-pro', 'gemini-3-pro-preview', 'gemini-3-flash', 'gemini-3.1-flash-lite',
    'gemini-3.5-flash', 'gemini-3-6-flash', 'gemini-3.8-flash', 'gemini-4-neon', 'gemini-helium',
    'deepseek-flash', 'deepseek-v4-flash', 'deepseek-v4-flash-vision-exp',
  ];
  for (const id of known) {
    assert.equal(supportsImages(id), true, id);
    assert.equal(supportsImages('relay/' + id.toUpperCase() + '-2026-12-27'), true, id);
    assert.equal(supportsImages('relay/' + id + '-20261227'), true, id);
    assert.equal(supportsImages(id, false), false);
  }
  for (const id of ['unknown', 'a/b/gpt-5', 'not-gpt-5', 'o1-mini', 'o3-mini', 'o1-preview',
    'gpt-6.2-cyber', 'gpt-4', 'gpt-4-turbo-preview', 'gpt-oss', 'gpt-5.6', 'gpt-5.3-codex-spark',
    'gpt-5-search-api', 'gpt-4o-search-preview', 'claude-sonnet-4-5', 'claude-opus-4-1', 'claude-opus-4',
    'claude-sonnet-4', 'gemini-flash-latest', 'deepseek-v4-pro', 'deepseek-chat', 'deepseek-reasoner']) {
    assert.equal(supportsImages(id), false, id);
    assert.equal(supportsImages(id, true), true);
  }
});

test('old models get live defaults and discovery preserves only explicit choices', async () => {
  for (const id of ['gpt-5', 'custom']) {
    const f = fixture({ baseUrl: 'https://one.test/v1', secretId: 'key-one', model: id });
    const config = sessionConfigSnapshot(f.store.values().quickAsk);
    const saved = () => normalizeQuickAskSettings(JSON.parse(JSON.stringify(f.store.values().quickAsk)));
    const model = () => selectedModel(activeProvider(saved()));
    assert.equal(model().supportsImagesSource, 'default');
    assert.ok(!Object.hasOwn(model(), 'supportsImages'));
    assert.equal(sessionSupportsImages(config, saved()), id === 'gpt-5');
    for (const value of [false, true]) {
      await f.manager.run({ type: 'model-edit', id: 'default', modelId: id, patch: { supportsImages: value } });
      f.responses.push({ status: 200, json: { data: [{ id, supportsImages: !value }, { id: 'new', supportsImages: true }] } });
      await f.manager.refresh();
      assert.equal(model().supportsImagesSource, 'user');
      assert.equal(sessionSupportsImages(config, saved()), value);
      assert.equal(sessionSupportsImages({ ...config, model: 'new' }, saved()), false);
      assert.ok(!JSON.stringify(sessionConfigSnapshot(saved())).includes('supportsImages'));
      assert.equal(sessionSupportsImages(config, redactQuickAskSettings(saved())), value);
    }
  }
});

test('image support follows the session connection even when another profile is selected', () => {
  const profile = { id: 'p', baseUrl: 'https://one.test/v1', secretId: 'key', models: [
    { id: 'gpt-5', supportsImages: false }, { id: 'custom', supportsImages: true },
  ] };
  const settings = { providerProfiles: [{ ...profile, id: 'other', models: [{ id: 'custom' }] }, profile] };
  const config = { baseUrl: profile.baseUrl, secretId: 'key', model: 'custom' };
  assert.equal(sessionSupportsImages(config, settings), false);
  assert.equal(sessionSupportsImages({ ...config, providerProfileId: 'p' }, settings), true);
  assert.equal(sessionSupportsImages({ ...config, providerProfileId: 'p', secretId: 'changed' }, settings), false);
  assert.equal(sessionSupportsImages({ ...config, model: 'gpt-5' }, settings), true);
  assert.equal(sessionSupportsImages(config, { providerProfiles: [profile] }), true);
});
