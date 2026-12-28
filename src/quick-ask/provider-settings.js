const { PROTOCOL_NAMES, BASE_URL_PRESETS, activeProvider, selectedModel } = require('./provider-profiles');
const { REASONING_LEVELS, visibleReasoningEfforts } = require('./reasoning');
const { contextWindowControlTokens, validContextWindowControl, quickAskControlValue } = require('./settings-controls');
const { baseUrlError, normalizeBaseUrl } = require('./settings');
const { t } = require('./i18n');
const { isOfficialOpenAI } = require('./provider-adapter');
const { supportsImages } = require('./provider-compat');

function renderEffortPicker(setting, { profile, tr, run, watch, manager }) {
  setting.settingEl.classList.add('scholar-quick-ask-effort-setting');
  const title = tr('providers.visibleReasoningEfforts');
  let trigger;
  setting.addButton(button => {
    trigger = button.buttonEl;
    trigger.classList.add('scholar-quick-ask-effort-trigger');
    button.setDisabled(!manager);
  });
  const summary = trigger.createSpan({ cls: 'scholar-quick-ask-effort-summary' });
  const count = trigger.createSpan({ cls: 'scholar-quick-ask-effort-count' });
  const panel = setting.controlEl.createDiv({ cls: 'scholar-quick-ask-effort-menu',
    attr: { popover: 'auto', role: 'group', 'aria-label': title } });
  trigger.popoverTargetElement = panel;

  // CSS anchors keep the menu aligned as the settings page scrolls. Older
  // Chromium versions with popovers use the trigger's position on opening.
  panel.addEventListener('beforetoggle', event => {
    const view = trigger.ownerDocument.defaultView;
    if (event.newState !== 'open' || view.CSS.supports('position-area: block-end span-inline-start')) return;
    const rect = trigger.getBoundingClientRect();
    const below = view.innerHeight - rect.bottom;
    const above = rect.top;
    const flip = below < 256 && above > below;
    panel.style.right = `${Math.max(8, view.innerWidth - rect.right)}px`;
    panel.style.top = flip ? 'auto' : `${rect.bottom + 4}px`;
    panel.style.bottom = flip ? `${view.innerHeight - rect.top + 4}px` : 'auto';
    panel.style.maxHeight = `${Math.max(0, (flip ? above : below) - 12)}px`;
  });
  setting.controlEl.addEventListener('keydown', event => {
    if (event.key !== 'Escape' || !panel.matches(':popover-open')) return;
    event.preventDefault();
    event.stopPropagation();
    panel.hidePopover();
    trigger.focus();
  });

  let connectionId, available;
  const rows = Object.entries(REASONING_LEVELS).map(([effort, label], index) => {
    const row = panel.createEl('button', { attr: { type: 'button', role: 'checkbox' } });
    if (index === 0) row.setAttribute('autofocus', '');
    row.createSpan({ cls: 'scholar-quick-ask-effort-check', text: '✓', attr: { 'aria-hidden': 'true' } });
    row.createSpan({ text: label });
    row.addEventListener('click', () => {
      const checked = available.has(effort);
      if (checked && available.size === 1) return;
      if (checked) available.delete(effort);
      else available.add(effort);
      render();
      void run({ type: 'reasoning-visibility', id: connectionId, effort, visible: !checked });
    });
    return { effort, label, row };
  });
  function render() {
    const labels = [];
    for (const { effort, label, row } of rows) {
      const checked = available.has(effort);
      if (checked) labels.push(label);
      row.setAttribute('aria-checked', String(checked));
      row.setAttribute('aria-disabled', String(checked && available.size === 1));
    }
    const all = labels.length === rows.length;
    const full = all ? tr('providers.allReasoningEfforts') : labels.join(' · ');
    summary.textContent = full;
    count.textContent = tr('providers.selectedReasoningEfforts', { count: labels.length });
    trigger.dataset.count = all ? 'all' : String(labels.length);
    trigger.setAttribute('aria-label', `${title}: ${full}`);
  }
  watch(setting, () => {
    const current = profile();
    if (connectionId !== current.id && panel.matches(':popover-open')) panel.hidePopover();
    connectionId = current.id;
    available = new Set(visibleReasoningEfforts(current.hiddenReasoningEfforts));
    render();
  });
}

// One-way (ADR 0028): turning it on asks first, and once on it cannot be turned
// off. Whether the row shows is its item's `visible`, not this renderer.
function renderEffortUpdates(setting, { host, tr }) {
  const enabled = host.current().quickAsk.effortUpdates === true;
  setting.setDesc(tr(enabled ? 'settings.quickAsk.effortUpdates.descOn' : 'settings.quickAsk.effortUpdates.desc'));
  setting.addToggle(toggle => {
    toggle.setValue(enabled).setDisabled(enabled);
    if (enabled) return;
    toggle.onChange(async value => {
      if (!value) return;
      toggle.setValue(false);
      const confirmed = await host.quickAskIntegration?.environment?.ui?.confirm(tr('settings.quickAsk.effortUpdates.confirm'),
        { title: tr('settings.quickAsk.effortUpdates.name'), confirmText: tr('settings.quickAsk.effortUpdates.turnOn') });
      if (confirmed === true) await host.setControlValue('quickAsk.effortUpdates', true);
    });
  });
}

function providerSettings(host, SecretComponent) {
  const manager = host.quickAskIntegration?.providers;
  const values = () => host.current().quickAsk;
  const profile = () => activeProvider(values());
  const tr = (key, args) => t(host.settings, key, args);
  const name = item => item.name ?? tr('providers.default');
  let syncing = false;
  // Obsidian evaluates `visible` only when the tab renders. When an action
  // moves the current connection on or off the official OpenAI address, the
  // tab renders again so the GPT-6 effort row follows it.
  let official = isOfficialOpenAI(profile().baseUrl);
  const isOfficial = () => (official = isOfficialOpenAI(profile().baseUrl));
  const run = action => syncing ? Promise.resolve(false) : manager?.run(action).then(saved => {
    if (isOfficialOpenAI(profile().baseUrl) !== official) host.update();
    return saved;
  });
  function watch(setting, callback) {
    const refresh = () => {
      syncing = true;
      try { callback(); } finally { syncing = false; }
    };
    refresh(); manager?.watch(setting.settingEl, refresh);
    return refresh;
  }
  const presets = Object.entries(BASE_URL_PRESETS);
  let addressInput, refreshPreset;
  const connectionItems = [
    { name: tr('providers.current'), desc: tr('providers.newSessionsOnly'), render: setting => {
      let dropdown, remove;
      setting.addDropdown(input => {
        dropdown = input;
        input.onChange(id => { void run({ type: 'select', id }); });
      });
      setting.addExtraButton(button => {
        remove = button;
        button.setIcon('trash-2').setTooltip(tr('providers.delete')).onClick(async () => {
          const current = profile();
          if (await host.quickAskIntegration.environment.ui.confirm(tr('providers.deleteConfirm', { name: name(current) }))) await run({ type: 'delete', id: current.id });
        });
      });
      watch(setting, () => {
        dropdown.selectEl.empty();
        for (const item of values().providerProfiles) dropdown.addOption(item.id, name(item));
        dropdown.setValue(profile().id);
        remove.setDisabled(values().providerProfiles.length < 2);
      });
    } },
    { name: tr('providers.name'), desc: tr('providers.nameHelp'), render: setting => {
      let input, showing;
      setting.addText(control => { input = control; });
      setting.addButton(button => button.setButtonText(tr('profiles.rename')).onClick(() => { void run({ type: 'rename', id: profile().id, name: input.getValue() }); }));
      setting.addButton(button => button.setButtonText(tr('profiles.add')).onClick(() => { void run({ type: 'add', id: `provider-${globalThis.crypto.randomUUID()}`, name: input.getValue() }); }));
      watch(setting, () => {
        const current = profile(), signature = JSON.stringify([current.id, current.name]);
        if (showing !== signature) input.setValue(name(current));
        showing = signature;
      });
    } },
    { name: tr('providers.baseUrlPreset'), desc: tr('providers.baseUrlPresetHelp'), render: setting => {
      let input;
      setting.addDropdown(control => {
        input = control;
        control.addOption('', tr('providers.customBaseUrl'));
        for (const [preset] of presets) control.addOption(preset, preset);
        control.onChange(preset => {
          if (syncing) return;
          if (preset) void run({ type: 'base-url-preset', id: profile().id, preset });
          else addressInput?.inputEl.focus();
        });
      });
      refreshPreset = watch(setting, () => {
        const { baseUrl } = profile();
        input.setValue(presets.find(([, url]) => url === baseUrl)?.[0] ?? '');
      });
    } },
    { name: tr('settings.quickAsk.baseUrl.name'), desc: tr('providers.connectionHelp'), render: setting => {
      let input, showingId;
      setting.addText(control => {
        input = addressInput = control;
        control.setPlaceholder(tr('settings.quickAsk.baseUrl.example')).onChange(baseUrl => {
          if (syncing) return;
          setting.setErrorMessage(baseUrlError(normalizeBaseUrl(baseUrl)) ? tr('settings.quickAsk.validation.baseUrl') : '');
        });
        // Commit the address when editing finishes, so a pause while typing a
        // different hostname cannot send the saved key to a partial hostname.
        control.inputEl.addEventListener('blur', () => {
          const baseUrl = normalizeBaseUrl(control.getValue());
          if (baseUrl !== profile().baseUrl) void run({ type: 'connection', id: profile().id, baseUrl });
          else refreshPreset?.();
        });
      });
      watch(setting, () => {
        const current = profile();
        const editing = showingId === current.id && input.inputEl.ownerDocument?.activeElement === input.inputEl;
        if (!editing && input.getValue() !== current.baseUrl) input.setValue(current.baseUrl);
        showingId = current.id;
        setting.setErrorMessage(baseUrlError(normalizeBaseUrl(input.getValue())) ? tr('settings.quickAsk.validation.baseUrl') : '');
      });
    } },
    { name: tr('settings.quickAsk.secret.name'), desc: tr('settings.quickAsk.secret.desc'), render: setting => {
      const input = new SecretComponent(host.app, setting.controlEl);
      input.onChange(secretId => { void run({ type: 'connection', id: profile().id, secretId: secretId ?? '' }); });
      watch(setting, () => {
        input.setValue(profile().secretId);
        setting.setErrorMessage(profile().secretId ? '' : tr('settings.quickAsk.validation.required'));
      });
    } },
    { name: tr('search.executionMode'), desc: tr('search.executionModeHelp'), render: setting => {
      let input;
      setting.addDropdown(control => {
        input = control;
        control.addOption('mixed', tr('search.mixed')).addOption('independent', tr('search.independent'));
        control.onChange(searchMode => { void run({ type: 'search-mode', id: profile().id, searchMode }); });
      });
      watch(setting, () => input.setValue(profile().searchMode));
    } },
    { name: tr('providers.visibleReasoningEfforts'), render: setting => {
      renderEffortPicker(setting, { profile, tr, run, watch, manager });
    } },
    { name: tr('settings.quickAsk.effortUpdates.name'), visible: isOfficial, render: setting => {
      renderEffortUpdates(setting, { host, tr });
    } },
  ];
  const modelItems = [
    { name: tr('providers.models'), desc: tr('providers.discoveryHelp'), render: setting => {
      let dropdown, refresh;
      setting.addDropdown(control => {
        dropdown = control;
        control.onChange(modelId => { void run({ type: 'model-select', id: profile().id, modelId }); });
      });
      setting.addButton(button => {
        refresh = button;
        button.setButtonText(tr('providers.refresh')).onClick(() => { void manager?.refresh(); });
      });
      watch(setting, () => {
        const current = profile();
        dropdown.selectEl.empty();
        for (const model of current.models) dropdown.addOption(model.id, model.id || tr('providers.chooseModel'));
        dropdown.setValue(current.selectedModelId);
        const status = manager?.status(current.id) ?? 'providers.discoveryHelp';
        setting.setDesc(tr(status));
        refresh.setDisabled(status === 'providers.discovering');
      });
    } },
    { name: tr('providers.manualModel'), desc: tr('providers.manualHelp'), render: setting => {
      let input, remove;
      setting.addText(control => { input = control; });
      setting.addButton(button => button.setButtonText(tr('providers.useModel')).onClick(() => {
        void run({ type: 'model-add', id: profile().id, modelId: input.getValue() });
      }));
      setting.addExtraButton(button => {
        remove = button;
        button.setIcon('trash-2').setTooltip(tr('providers.removeModel')).onClick(() => { void run({ type: 'model-delete', id: profile().id, modelId: profile().selectedModelId }); });
      });
      let showing;
      watch(setting, () => {
        const current = profile(), signature = JSON.stringify([current.id, current.selectedModelId]);
        if (showing !== signature) input.setValue(current.selectedModelId);
        showing = signature;
        remove.setDisabled(!current.selectedModelId);
      });
    } },
    { name: tr('settings.quickAsk.protocol.name'), desc: tr('providers.modelSettings'), render: setting => {
      let input;
      setting.addDropdown(control => {
        input = control;
        for (const [value, label] of Object.entries(PROTOCOL_NAMES)) control.addOption(value, label);
        control.onChange(protocol => { void run({ type: 'model-edit', id: profile().id, modelId: profile().selectedModelId, patch: { protocol } }); });
      });
      watch(setting, () => input.setValue(selectedModel(profile()).protocol));
    } },
    { name: tr('settings.quickAsk.contextWindow.name'), desc: `${tr('providers.modelWindow')} ${tr('settings.quickAsk.contextWindow.desc')}`, render: setting => {
      let input, shown = null;
      setting.addText(control => {
        input = control;
        control.inputEl.setAttribute('aria-label', `${tr('settings.quickAsk.contextWindow.name')} (K)`);
        control.onChange(value => {
          if (syncing) return;
          const valid = validContextWindowControl(value);
          setting.setErrorMessage(valid ? '' : tr('settings.quickAsk.validation.contextWindow'));
          if (valid) void run({ type: 'model-edit', id: profile().id, modelId: profile().selectedModelId, patch: { contextWindowTokens: contextWindowControlTokens(value) } });
        });
      });
      setting.controlEl.createSpan({ text: 'K' });
      watch(setting, () => {
        const current = profile();
        const tokens = selectedModel(current).contextWindowTokens;
        const text = quickAskControlValue({ quickAsk: { contextWindowTokens: tokens } }, 'quickAsk.contextWindowTokens');
        // An unrelated refresh, such as model discovery finishing, keeps what
        // the reader is typing, even an incomplete "1" on the way to "128.5".
        // A different model, connection or saved value still shows.
        const key = `${current.id}\n${current.selectedModelId}`;
        const editing = input.inputEl.ownerDocument?.activeElement === input.inputEl && shown?.key === key && shown.tokens === tokens;
        shown = { key, tokens };
        // Keep text that already means the saved value, such as "128." while
        // typing "128.5"; rewriting it would drop the decimal point.
        if (!editing && input.getValue() !== text && contextWindowControlTokens(input.getValue()) !== tokens) input.setValue(text);
        setting.setErrorMessage(validContextWindowControl(input.getValue()) ? '' : tr('settings.quickAsk.validation.contextWindow'));
      });
    } },
    { name: tr('providers.supportsImages'), desc: tr('providers.supportsImagesDefault'), render: setting => {
      let input;
      setting.addToggle(control => {
        input = control;
        control.onChange(value => { void run({ type: 'model-edit', id: profile().id, modelId: profile().selectedModelId, patch: { supportsImages: value } }); });
      });
      watch(setting, () => {
        const model = selectedModel(profile());
        input.setValue(supportsImages(model.id, model.supportsImages));
        setting.setDesc(tr(model.supportsImagesSource === 'user' ? 'providers.supportsImagesUser' : 'providers.supportsImagesDefault'));
      });
    } },
  ];
  return [
    { type: 'group', heading: tr('providers.connectionGroup'), items: connectionItems },
    { type: 'group', heading: tr('providers.modelGroup'), items: modelItems },
  ];
}

module.exports = { providerSettings };
