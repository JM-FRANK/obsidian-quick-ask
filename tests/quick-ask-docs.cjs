// quick-ask-suite: portable
// The public technical documents name modules, tests, record kinds and other
// documents. These checks keep those references true as the code changes. The
// documents are written for the standalone repository, so links resolve from
// its docs/ directory, whichever repository this suite runs in.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { KNOWN_RECORD_KINDS, isSupportedSession, hasUnknownSchema } = require('../src/quick-ask/sessions');
const { declaration } = require('../src/quick-ask/session-format');

const ROOT = path.resolve(__dirname, '..');
// The standalone repository records its upstream source; the upstream does not.
const STANDALONE = fs.existsSync(path.join(ROOT, 'upstream.json'));
const DOCS = STANDALONE ? 'docs' : 'release/quick-ask/docs';
const TECHNICAL = ['architecture.md', 'session-format.md', 'context-and-cache.md', 'context-and-cache_zh.md'];
// Built locally, never committed in either repository.
const GENERATED = new Set(['THIRD_PARTY_NOTICES.md']);
const ROOT_FILES = new Set(['README.md', 'README_zh.md', 'CONTRIBUTING.md', 'CHANGELOG.md', 'LICENSE', 'NOTICE']);

// Loading turns stored history events into item records, so the reader's own
// list covers only the kinds that remain after that step.
const STORED_KINDS = new Set([...KNOWN_RECORD_KINDS, 'history/input', 'history/output']);

const read = name => fs.readFileSync(path.join(ROOT, DOCS, name), 'utf8');
// Fenced code is example text, not a reference.
const prose = text => text.replace(/^```[\s\S]*?^```/gm, '');
const codeSpans = text => [...prose(text).matchAll(/`([^`\n]+)`/g)].map(match => match[1]);
const links = text => [...prose(text).matchAll(/\]\(([^)\s]+)\)/g)].map(match => match[1])
  .filter(target => !/^[a-z]+:/i.test(target));

function publishedAdrs() {
  if (STANDALONE) return null;
  const groups = JSON.parse(fs.readFileSync(path.join(ROOT, 'release/quick-ask/adr-list.json'), 'utf8'));
  return new Set(Object.values(groups).flat());
}

// Where a path of the standalone repository lives in this checkout, or null
// when it would not be published there.
function locate(standalonePath) {
  if (STANDALONE) return standalonePath;
  if (standalonePath === 'docs/adr/README.md') return 'release/quick-ask/adr-list.json';
  if (standalonePath.startsWith('docs/adr/')) {
    return publishedAdrs().has(standalonePath.slice('docs/adr/'.length)) ? standalonePath : null;
  }
  if (standalonePath.startsWith('docs/')) return `release/quick-ask/${standalonePath}`;
  if (ROOT_FILES.has(standalonePath)) return `release/quick-ask/${standalonePath}`;
  return standalonePath;
}

// GitHub's heading anchors: lower case, punctuation dropped, spaces to hyphens.
function anchors(markdown) {
  return new Set([...prose(markdown).matchAll(/^#{1,6} (.+)$/gm)]
    .map(match => match[1].trim().toLowerCase().replace(/[^\p{L}\p{N}\s_-]/gu, '').replace(/\s/g, '-')));
}

test('every module and test the technical documents name exists', () => {
  const sources = fs.readdirSync(path.join(ROOT, 'src/quick-ask'));
  for (const name of TECHNICAL) {
    for (const span of codeSpans(read(name))) {
      if (/^[\w-]+(\*)?[\w-]*\.js$/.test(span)) {
        const pattern = new RegExp(`^${span.replace('.', '\\.').replace('*', '[\\w-]+')}$`);
        assert.ok(sources.some(file => pattern.test(file)), `${name} names a missing module: ${span}`);
      } else if (/^(src|release|tests|scripts)\/[\w./-]+$/.test(span)) {
        assert.ok(fs.existsSync(path.join(ROOT, span)), `${name} names a missing path: ${span}`);
      }
      const suite = /^(?:tests\/)?(quick-ask-[\w-]+\.cjs)$/.exec(span)?.[1];
      if (suite) {
        const file = path.join(ROOT, 'tests', suite);
        assert.ok(fs.existsSync(file), `${name} names a missing test: ${span}`);
        assert.match(fs.readFileSync(file, 'utf8'), /^\/\/ quick-ask-suite: portable\s*$/m,
          `${name} names a test the standalone repository does not have: ${span}`);
      }
    }
  }
});

test('links in the technical documents resolve in the standalone repository', () => {
  for (const name of TECHNICAL) {
    for (const target of links(read(name))) {
      const [file, anchor] = target.split('#');
      const standalonePath = file ? path.posix.normalize(path.posix.join('docs', file)) : `docs/${name}`;
      if (GENERATED.has(standalonePath)) continue;
      const local = locate(standalonePath);
      assert.ok(local && fs.existsSync(path.join(ROOT, local)), `${name} links to an unpublished file: ${target}`);
      if (anchor) {
        assert.ok(anchors(fs.readFileSync(path.join(ROOT, local), 'utf8')).has(anchor), `${name} links to a missing heading: ${target}`);
      }
    }
  }
});

test('the session format lists exactly the record kinds the reader knows', () => {
  const text = read('session-format.md');
  const section = text.split('### Record kinds\n')[1].split(/\n#{2,3} /)[0];
  const listed = new Set();
  for (const row of section.split('\n').filter(line => line.startsWith('| `'))) {
    for (const [, kind] of row.split('|')[1].matchAll(/`([^`]+)`/g)) listed.add(kind);
  }
  assert.deepEqual([...listed].sort(), [...STORED_KINDS].sort());
  // Every record kind mentioned anywhere is one the reader knows.
  for (const name of TECHNICAL) {
    for (const span of codeSpans(read(name))) {
      if (/^(turn|item|history|context|compaction|session|search)\/[a-z-]+$/.test(span)) {
        assert.ok(STORED_KINDS.has(span), `${name} names an unknown record kind: ${span}`);
      }
    }
  }
});

test('the session format header versions match what the reader accepts', () => {
  const text = read('session-format.md');
  const rows = [...text.matchAll(/^\| (\d+) \| (Responses|Chat Completions|Anthropic Messages) session,? (never edited|after its first)/gm)];
  assert.ok(rows.length > 0, 'the header version table is missing');
  let highest = 0;
  for (const [, version, protocol] of rows) {
    const schemaVersion = Number(version);
    const header = { schemaVersion, config: { protocol: { Responses: 'responses', 'Chat Completions': 'chat-completions', 'Anthropic Messages': 'anthropic-messages' }[protocol] } };
    assert.equal(isSupportedSession({ header, version: schemaVersion }), true, `version ${version} for ${protocol}`);
    highest = Math.max(highest, schemaVersion);
  }
  assert.equal(hasUnknownSchema({ version: highest }), false);
  assert.equal(hasUnknownSchema({ version: highest + 1 }), true, 'a version the table omits is still accepted');
});

test('the session format shows the feature declaration new sessions start with', () => {
  const { kind, payload } = declaration(0);
  const examples = [...read('session-format.md').matchAll(/^```json\n(\{"seq".*\})\n```/gm)].map(match => JSON.parse(match[1]));
  assert.deepEqual(examples.find(record => record.kind === kind)?.payload, payload);
});

test('the English and Chinese context and cache documents keep the same structure', () => {
  const english = read('context-and-cache.md');
  const chinese = read('context-and-cache_zh.md');
  const levels = text => [...prose(text).matchAll(/^(#{1,6}) /gm)].map(match => match[1].length);
  assert.deepEqual(levels(chinese), levels(english), 'heading structure differs');
  // Each language links its own versions of shared pages and their headings.
  const targets = text => [...new Set(links(text).map(target => target.split('#')[0].replace(/_zh\.md$/, '.md')))].sort();
  assert.deepEqual(targets(chinese), targets(english), 'link targets differ');
  const spans = text => [...new Set(codeSpans(text))].sort();
  assert.deepEqual(spans(chinese), spans(english), 'code spans differ');
});

test('published source and tests do not cite internal tickets or specifications', () => {
  const sources = fs.readdirSync(path.join(ROOT, 'src/quick-ask')).map(name => `src/quick-ask/${name}`);
  const suites = fs.readdirSync(path.join(ROOT, 'tests')).filter(name => /^quick-ask-.*\.cjs$/.test(name)).map(name => `tests/${name}`);
  for (const name of [...sources, ...suites]) {
    if (!/\.(js|cjs|css)$/.test(name)) continue;
    const text = fs.readFileSync(path.join(ROOT, name), 'utf8');
    if (name.startsWith('tests/') && !/^\/\/ quick-ask-suite: portable\s*$/m.test(text)) continue;
    assert.doesNotMatch(text, /\bQA-\d+|\.scratch\/|\bspec\.md\b/, `${name} cites a document the standalone repository does not have`);
  }
});
