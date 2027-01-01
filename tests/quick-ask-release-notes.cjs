// quick-ask-suite: portable
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { execFileSync } = require('node:child_process');
const { createRequire } = require('node:module');
const notes = require('../src/quick-ask/release-notes');
const { releaseTagFor, releaseNoticePlan, noticesBetween, changelogBetween } = notes;
const { t } = require('../src/quick-ask/i18n');
const CHANGELOG = fs.readFileSync(require.resolve('../release/quick-ask/CHANGELOG.md'), 'utf8');

const silent = { remember: true, show: false };
const unchanged = { remember: false, show: false };
const popup = { remember: true, show: true };

test('standalone build embeds the complete changelog without a release API dependency', () => {
  const out = fs.mkdtempSync(path.join(__dirname, 'release-notes-'));
  try {
    execFileSync(process.execPath, [require.resolve('../release/quick-ask/build.cjs'), '--out', out], { stdio: 'inherit' });
    const source = fs.readFileSync(path.join(out, 'main.js'), 'utf8');
    const context = { module: {} };
    vm.runInNewContext(source.replace("return load('release/quick-ask/main');", "return load('src/quick-ask/release-notes');"), context);
    assert.equal(context.module.exports.CHANGELOG, CHANGELOG);
    assert.equal(source.includes('api.github.com/repos/JM-FRANK/obsidian-quick-ask/releases'), false);
  } finally {
    fs.rmSync(out, { recursive: true, force: true });
  }
});

test('first use records the installed tag silently and invalid builds never overwrite it', () => {
  for (const saved of [undefined, null, '', 'invalid']) assert.deepEqual(releaseNoticePlan('1.1.1', saved), silent);
  assert.deepEqual(releaseNoticePlan('invalid', '1.0.8'), unchanged);
  assert.deepEqual(releaseNoticePlan('1.1.1', '1.1.1'), unchanged);
});

test('patch upgrades and downgrades reset the baseline silently', () => {
  assert.deepEqual(releaseNoticePlan('1.1.1', '1.1.0'), silent);
  assert.deepEqual(releaseNoticePlan('1.1.0', '1.1.1'), silent);
  assert.deepEqual(releaseNoticePlan('1.0.8', '1.1.1'), silent);
  assert.deepEqual(releaseNoticePlan('1.9.9', '1.10.0'), silent);
  assert.deepEqual(noticesBetween('1.1.0', '1.1.1'), []);
});

test('minor and major upgrades show even without a matching important notice', () => {
  assert.deepEqual(releaseNoticePlan('1.1.1', '1.0.8'), popup);
  assert.deepEqual(releaseNoticePlan('1.10.0', '1.9.9'), popup);
  assert.deepEqual(releaseNoticePlan('2.0.0', '1.0.8'), popup);
  assert.deepEqual(noticesBetween('1.1.0', '1.2.0', []), []);
});

test('crossed minor notices exclude the starting minor and include the destination across major versions', () => {
  const entries = ['1.1', '1.2', '1.9', '1.10', '2.0', '2.1'].map(minor => ({ minor }));
  assert.deepEqual(noticesBetween('1.1.4', '2.0.0-alpha.1', entries).map(entry => entry.minor),
    ['1.2', '1.9', '1.10', '2.0']);
  assert.deepEqual(noticesBetween('1.9.1', '1.10.2', entries), [{ minor: '1.10' }]);
  const notices = noticesBetween('1.0.8', '1.1.1');
  assert.equal(notices.length, 1);
  assert.match(t('en', notices[0].key), /1\.0\.x cannot open upgraded conversations.*back up/);
  assert.match(t('zh-CN', notices[0].key), /1\.0\.x 无法打开已升级的会话.*备份/);
});

test('upgrading to 1.2 shows its notice, after the 1.1 notice when that minor was skipped', () => {
  const keys = (from, to) => noticesBetween(from, to).map(notice => notice.key);
  assert.deepEqual(keys('1.1.4', '1.2.0'), ['updates.notice.1.2']);
  assert.deepEqual(keys('1.0.8', '1.2.0'), ['updates.notice.1.1', 'updates.notice.1.2']);
  assert.deepEqual(keys('1.2.0', '1.2.1'), []);
  assert.match(t('en', 'updates.notice.1.2'), /“Supports images”[^]*read-only[^]*New in 1\.2/);
  assert.match(t('zh-CN', 'updates.notice.1.2'), /“支持图片”[^]*只能查看[^]*1\.2 新功能/);
});

test('preview tags retain numeric candidate and stage ordering, with popups only across minors', () => {
  assert.equal(releaseTagFor('1.1.0'), '1.1.0');
  assert.equal(releaseTagFor('1.1.0', '1.1.0-beta.2'), '1.1.0-beta.2');
  assert.throws(() => releaseTagFor('1.0.7', '1.1.0-beta.2'), /match the manifest/);
  assert.deepEqual(releaseNoticePlan('1.1.0-alpha.1', '1.0.8'), popup);
  const tags = ['1.1.0-alpha.1', '1.1.0-beta.2', '1.1.0-beta.10', '1.1.0-rc.1', '1.1.0'];
  for (let index = 1; index < tags.length; index++) {
    assert.deepEqual(releaseNoticePlan(tags[index], tags[index - 1]), silent);
    assert.deepEqual(releaseNoticePlan(tags[index - 1], tags[index]), silent);
  }
  const markdown = tags.map(tag => '## ' + tag + ' — Preview').join('\n\n');
  assert.equal(changelogBetween(markdown, tags[0], tags[4]), markdown.slice(markdown.indexOf('## 1.1.0-beta.2')));
  assert.equal(changelogBetween(markdown, tags[2], tags[4]), '## 1.1.0-rc.1 — Preview\n\n## 1.1.0 — Preview');
});

test('changelog slices keep heading, body and source order for the open-closed version range', () => {
  const sections = ['1.11.0', '1.10.0', '1.9.10', '1.9.9', '1.8.0']
    .map(version => '## ' + version + ' — Title\r\n\r\n### Added\r\n\r\n- 中文 **update**');
  const markdown = '# Changelog\r\n\r\n' + sections.join('\r\n\r\n');
  assert.equal(changelogBetween(markdown, '1.9.9', '1.10.0'), sections.slice(1, 3).join('\n\n'));
  assert.equal(changelogBetween(markdown, '1.9.9', '1.10.0-beta.2'), sections.slice(1, 3).join('\n\n'));
  assert.equal(changelogBetween(markdown, '1.7.9', '1.8.0'), sections.at(-1));
  assert.equal(changelogBetween(markdown, '1.9.10', '1.9.11'), '');
  assert.equal(changelogBetween(markdown, '1.10.0', '1.9.9'), '');
});

test('a legacy version seeds the first plan only, even when it matches the installed tag', () => {
  assert.deepEqual(releaseNoticePlan('1.1.1', null, '1.0.8'), popup);
  assert.deepEqual(releaseNoticePlan('1.1.1', null, '1.1.1'), silent);
  assert.deepEqual(releaseNoticePlan('1.1.1', '1.1.1', '1.0.8'), unchanged);
  assert.deepEqual(releaseNoticePlan('1.1.1', '1.0.8', '1.1.1'), popup);
});

// Load the standalone shell with just the host and unrelated sidebar stubbed.
function loadShellModule(name, overrides) {
  const filename = require.resolve('../release/quick-ask/' + name);
  const localRequire = createRequire(filename);
  const module = { exports: {} };
  vm.runInNewContext(fs.readFileSync(filename, 'utf8'), {
    module, require: id => overrides[id] ?? localRequire(id),
  }, { filename });
  return module.exports;
}

async function start(device, saved = {}, version = '1.1.1') {
  const modals = [];
  const obsidian = {
    Plugin: class {}, PluginSettingTab: class { update() {} },
    Component: class { load() {} unload() {} },
    Modal: class {
      blocks = [];
      modalEl = { addClass() {} };
      titleEl = { setText() {} };
      contentEl = {
        createDiv: () => ({}), empty() {},
        createEl: (tag, options) => { if (tag === 'a') this.link = options.attr.href; },
      };
      open() { modals.push(this); this.onOpen(); }
      close() { this.onClose(); }
    },
    MarkdownRenderer: { async render(app, markdown) { modals.at(-1).blocks.push(markdown); } },
  };
  const ui = loadShellModule('release-notes-ui', { obsidian, '../../src/quick-ask/release-notes': { ...notes, CHANGELOG } });
  const Plugin = loadShellModule('main', {
    obsidian, './release-notes-ui': ui,
    '../../src/quick-ask/index': { createQuickAsk: () => ({ sync() {}, async refreshStorageSummary() {} }) },
  });
  const plugin = new Plugin();
  Object.assign(plugin, {
    app: { ...device, workspace: { onLayoutReady: ready => ready() } },
    manifest: { version }, loadData: () => saved, saveData: data => { plugin.disk = data; },
    register: cleanup => { plugin.cleanup = cleanup; },
    addCommand: command => { plugin.command = command; },
    addSettingTab: tab => { plugin.tab = tab; },
  });
  await plugin.onload();
  return { plugin, modals };
}

test('each device records first use, patches and downgrades without saving plugin settings', async () => {
  let local;
  const writes = [];
  const device = {
    loadLocalStorage: () => local,
    saveLocalStorage(key, tag) { writes.push(tag); local = tag; },
  };
  for (const version of ['1.1.0', '1.1.1', '1.1.1', '1.0.8']) {
    const { plugin, modals } = await start(device, {}, version);
    assert.equal(modals.length, 0);
    assert.equal(plugin.disk, undefined);
  }
  assert.deepEqual(writes, ['1.1.0', '1.1.1', '1.0.8']);
  assert.equal((await start(device)).modals.length, 1);
  assert.equal((await start({ loadLocalStorage: () => null })).modals.length, 0);
});

test('on layout ready the standalone shell migrates once and renders the notice above the expanded range', async () => {
  const values = new Map();
  const device = { loadLocalStorage: key => values.get(key), saveLocalStorage: (key, value) => values.set(key, value) };
  const legacy = { language: 'zh-CN', lastSeenReleaseNotesVersion: '1.0.8' };
  const { plugin, modals } = await start(device, legacy);
  assert.deepEqual([...values.values()], ['1.1.1']);
  assert.equal(modals.length, 1);
  assert.equal(modals[0].blocks.length, 2);
  assert.match(modals[0].blocks[0], /编辑已有会话前请留意/);
  assert.equal(modals[0].blocks[1], CHANGELOG.slice(CHANGELOG.indexOf('## 1.1.1 '), CHANGELOG.indexOf('## 1.0.8 ')).trim());
  assert.equal(plugin.disk, undefined);
  await plugin.settings.update({ quickAsk: { display: { showUsage: false } } });
  // No longer written, but kept untouched for older versions (ADR 0025).
  assert.equal(plugin.disk.lastSeenReleaseNotesVersion, '1.0.8');
  assert.equal(plugin.disk.language, 'zh-CN');
  assert.equal(plugin.disk.quickAsk.display.showUsage, false);
  assert.equal((await start(device, legacy)).modals.length, 0);
});

test('command and bottom settings button both show the full offline history without storage APIs', async () => {
  for (const [language, name, label] of [['en', 'Changelog', 'View'], ['zh-CN', '更新日志', '查看']]) {
    const { plugin, modals } = await start({}, { language });
    assert.equal(modals.length, 0);
    assert.equal(plugin.command.id, 'show-release-notes');
    assert.equal(plugin.command.name, language === 'en' ? 'View release notes' : '查看更新说明');
    plugin.command.callback();
    const row = plugin.tab.getSettingDefinitions().at(-1);
    assert.equal(row.name, name);
    const button = { setButtonText(text) { this.label = text; return this; }, onClick(callback) { this.click = callback; } };
    row.render({ addButton: setup => setup(button) });
    assert.equal(button.label, label);
    button.click({});
    assert.equal(modals.length, 2);
    for (const modal of modals) {
      assert.deepEqual(modal.blocks, [CHANGELOG]);
      assert.equal(modal.link, 'https://github.com/JM-FRANK/obsidian-quick-ask/releases');
    }
    plugin.cleanup();
  }
});
