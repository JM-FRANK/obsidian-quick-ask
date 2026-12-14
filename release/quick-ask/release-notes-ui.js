const { Modal, Component, MarkdownRenderer } = require('obsidian');
const { t } = require('../../src/quick-ask/i18n');
const {
  CHANGELOG, RELEASES_URL, releaseTagFor, releaseNoticePlan, noticesBetween, changelogBetween,
} = require('../../src/quick-ask/release-notes');

const VERSION_KEY = 'quick-ask:lastSeenReleaseNotesVersion';

class ReleaseNotesModal extends Modal {
  constructor(plugin, tag, previousVersion) {
    super(plugin.app);
    this.plugin = plugin;
    this.tag = tag;
    this.previousVersion = previousVersion;
  }
  onOpen() {
    this.modalEl.addClass('scholar-quick-ask-release-notes');
    const settings = this.plugin.settings.values();
    const previous = this.previousVersion;
    this.component = new Component();
    this.component.load();
    this.titleEl.setText(previous ? t(settings, 'updates.title', { version: this.tag }) : t(settings, 'updates.changelog'));
    if (previous) {
      for (const notice of noticesBetween(previous, this.tag)) this.renderMarkdown(t(settings, notice.key));
    }
    this.renderMarkdown(previous ? changelogBetween(CHANGELOG, previous, this.tag) : CHANGELOG);
    this.contentEl.createEl('a', {
      text: t(settings, 'updates.releaseLink'),
      attr: { href: RELEASES_URL, target: '_blank', rel: 'noopener noreferrer' },
    });
  }
  renderMarkdown(markdown) {
    const body = this.contentEl.createDiv({ cls: 'markdown-rendered' });
    void MarkdownRenderer.render(this.plugin.app, markdown, body, '', this.component).catch(() => body.setText(markdown));
  }
  onClose() {
    this.component?.unload();
    this.contentEl.empty();
  }
}

function registerReleaseNotes(plugin, legacyVersion) {
  let active = true;
  let modal = null;
  const tag = releaseTagFor(plugin.manifest.version);
  const open = previousVersion => {
    if (!active) return;
    modal?.close();
    modal = new ReleaseNotesModal(plugin, tag, previousVersion);
    modal.open();
  };
  const showChangelog = () => open();
  plugin.register(() => { active = false; modal?.close(); modal = null; });
  plugin.addCommand({ id: 'show-release-notes', name: t(plugin.settings, 'updates.command'), callback: showChangelog });
  plugin.app.workspace.onLayoutReady(() => {
    if (!active) return;
    const localVersion = plugin.app.loadLocalStorage?.(VERSION_KEY);
    const plan = releaseNoticePlan(tag, localVersion, legacyVersion);
    if (plan.show) open(localVersion ?? legacyVersion);
    if (plan.remember) {
      try { plugin.app.saveLocalStorage?.(VERSION_KEY, tag); }
      catch (error) { console.error('Quick Ask: could not save the release-notes version', error); }
    }
  });
  return showChangelog;
}

module.exports = { registerReleaseNotes };
