const { Plugin, PluginSettingTab, SecretComponent, Notice, editorInfoField } = require('obsidian');
const { createQuickAsk } = require('../../src/quick-ask/index');
const { observeWindowDocuments } = require('../../src/window-events');
const { quickAskPage } = require('../../src/quick-ask/settings-ui');
const { quickAskControlValue, quickAskControlPatch } = require('../../src/quick-ask/settings-controls');
const { QuickAskSettings } = require('./settings-store');
const { registerReleaseNotes } = require('./release-notes-ui');
const { t } = require('../../src/quick-ask/i18n');

class QuickAskSettingsTab extends PluginSettingTab {
  constructor(app, plugin, showChangelog) {
    super(app, plugin);
    this.showChangelog = showChangelog;
    this.settings = plugin.settings;
    this.quickAskIntegration = plugin.quickAsk;
  }
  current() { return this.settings.values(); }
  getControlValue(key) {
    return key === 'language' ? this.current().language : quickAskControlValue(this.current(), key);
  }
  async setControlValue(key, value) {
    const patch = key === 'language' ? { language: value } : { quickAsk: quickAskControlPatch(key, value) };
    await this.settings.update(patch);
    if (key === 'quickAsk.enable' || key === 'quickAsk.selectionAskButton') this.quickAskIntegration.syncEnabled();
    if (key === 'quickAsk.toolConcurrency') this.quickAskIntegration.refreshToolConcurrency();
    if (key.startsWith('quickAsk.display.') || key.startsWith('quickAsk.webSearch.') || key === 'language') this.quickAskIntegration.refreshAppearance();
    // Keep the custom capacity input mounted while the user types.
    if (key !== 'quickAsk.contextWindowTokens') this.update();
  }
  getSettingDefinitions() {
    const chinese = this.current().language === 'zh-CN';
    return [{
      name: chinese ? '界面语言' : 'Interface language',
      control: { type: 'dropdown', key: 'language', options: { en: 'English', 'zh-CN': '简体中文' } },
    }, {
      name: chinese ? '从 Scholar Workbench 切换' : 'Switching from Scholar Workbench',
      desc: chinese
        ? '建议关闭 Scholar Workbench 内置的快速提问。两者独立保存会话；可使用数据导出／导入迁移会话，并重新选择 API 密钥和模型。'
        : 'Disable Quick Ask inside Scholar Workbench when switching. History is stored separately; use Export/Import to transfer sessions and select your API secret and model again.',
    }, ...quickAskPage(this, SecretComponent).items, {
      name: t(this.settings, 'updates.changelog'),
      render: setting => {
        setting.addButton(button => button.setButtonText(t(this.settings, 'updates.view')).onClick(this.showChangelog));
      },
    }];
  }
}

module.exports = class QuickAskPlugin extends Plugin {
  async onload() {
    const saved = await this.loadData();
    this.settings = new QuickAskSettings(saved, data => this.saveData(data));
    this.quickAsk = createQuickAsk({
      plugin: this,
      getSettings: () => this.settings.values(),
      observeWindowDocuments,
      loadEditorModules: () => ({ EditorView: require.desktop('@codemirror/view').EditorView, editorInfoField }),
    });
    this.quickAsk.sync();
    const showChangelog = registerReleaseNotes(this, saved?.lastSeenReleaseNotesVersion);
    const tab = new QuickAskSettingsTab(this.app, this, showChangelog);
    this.addSettingTab(tab);
    void this.quickAsk.refreshStorageSummary().then(() => tab.update()).catch(error => {
      console.error('Quick Ask: storage summary failed', error);
      new Notice(this.settings.values().language === 'zh-CN' ? '快速提问：无法读取会话存储信息。' : 'Quick Ask: could not read session storage information.');
    });
  }
};
