#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
// Downstream directories whose every file must be exported. A file there that
// no export lists was added downstream and has not been imported. The release
// check keeps its own copy of this scan, because it runs standalone.
const SOURCE_DIRECTORIES = ['src', 'tests', 'scripts', 'release/quick-ask', 'docs/adr'];
function unregisteredFiles(root, registered) {
  const found = [];
  const walk = folder => {
    const directory = path.join(root, folder);
    if (!fs.existsSync(directory)) return;
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      if (entry.name === 'node_modules') continue;
      const name = `${folder}/${entry.name}`;
      if (entry.isDirectory()) walk(name);
      else if (!registered.has(name)) found.push(name);
    }
  };
  for (const folder of SOURCE_DIRECTORIES) walk(folder);
  return found.sort();
}

// The latest downstream commit that is a synchronization: its upstream.json
// lists every file it records with exactly the recorded bytes. A commit that
// merely touched upstream.json is not one, so it cannot hide earlier changes.
function verifiedSync(destination) {
  const run = args => execFileSync('git', ['-C', destination, ...args], { stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 64 * 1024 * 1024 });
  let candidates;
  try {
    // Only the destination's own repository, never one that merely contains it.
    if (fs.realpathSync(run(['rev-parse', '--show-toplevel']).toString().trim()) !== fs.realpathSync(destination)) return null;
    candidates = run(['log', '--format=%H', '--', 'upstream.json']).toString().split('\n').filter(Boolean);
  } catch { return null; }
  for (const commit of candidates) {
    try {
      const record = JSON.parse(run(['show', `${commit}:upstream.json`]).toString());
      if (record.schemaVersion !== 1 || !record.files || hash(JSON.stringify(record.files)) !== record.sourceTreeSha256) continue;
      if (Object.entries(record.files).every(([name, expected]) => hash(run(['show', `${commit}:${name}`])) === expected)) return { commit, record };
    } catch { /* Not a synchronization; keep looking. */ }
  }
  return null;
}

// Downstream files whose changes since the last synchronization were all
// imported upstream: every downstream commit that touched them is named by a
// Quick-Ask-Downstream trailer between that synchronization's upstream commit
// and the new one. Review fixes made while importing then pass without forcing.
function importedFiles({ destination, source, base, commit, names }) {
  const imported = new Set();
  if (!base || names.length === 0) return imported;
  try {
    const run = (cwd, args) => execFileSync('git', ['-C', cwd, ...args], { stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 32 * 1024 * 1024 }).toString();
    const trailers = new Set(run(source, ['log', '--format=%(trailers:key=Quick-Ask-Downstream,valueonly)', `${base.record.upstreamCommit}..${commit}`])
      .split(/\s+/).filter(Boolean));
    for (const name of names) {
      if (run(destination, ['status', '--porcelain', '--', name]).trim()) continue;
      const commits = run(destination, ['log', '--format=%H', `${base.commit}..HEAD`, '--', name]).split('\n').filter(Boolean);
      if (commits.length && commits.every(sha => trailers.has(sha))) imported.add(name);
    }
  } catch { /* Without both histories, nothing counts as imported. */ }
  return imported;
}

// The files a commit exports, keyed by downstream path. Each carries the
// upstream path it comes from, or null when the exporter generates it, so a
// downstream change can be mapped back upstream.
function managedFiles({ source, ref, worktree = false }) {
  const git = args => execFileSync('git', ['-C', source, ...args], { maxBuffer: 32 * 1024 * 1024 });
  const commit = git(['rev-parse', '--verify', `${ref}^{commit}`]).toString().trim();
  const available = new Set(git(['ls-tree', '-r', '--name-only', commit]).toString().trim().split('\n'));
  const read = name => worktree ? fs.readFileSync(path.join(source, name)) : git(['show', `${commit}:${name}`]);
  if (worktree) {
    for (const directory of ['src/quick-ask', 'release/quick-ask']) {
      // Rebuild this allowlist from disk, including deletions since the selected
      // commit (for example preview-only modules removed from stable main).
      for (const name of available) if (name.startsWith(`${directory}/`)) available.delete(name);
      const walk = folder => {
        for (const entry of fs.readdirSync(path.join(source, folder), { withFileTypes: true })) {
          if (entry.name === 'node_modules') continue;
          const name = `${folder}/${entry.name}`;
          if (entry.isDirectory()) walk(name);
          else if (entry.isFile()) available.add(name);
        }
      };
      walk(directory);
    }
    // Preview suites come from the working tree, including untracked additions
    // and deletions. Commit exports continue using the selected tree exactly.
    for (const name of available) {
      if (/^tests\/quick-ask-.*\.cjs$/.test(name)) available.delete(name);
    }
    for (const entry of fs.readdirSync(path.join(source, 'tests'), { withFileTypes: true })) {
      if (entry.isFile() && /^quick-ask-.*\.cjs$/.test(entry.name)) available.add(`tests/${entry.name}`);
    }
  }
  const pkg = JSON.parse(read('release/quick-ask/package.json'));
  const manifest = JSON.parse(read('release/quick-ask/manifest.json'));
  if (pkg.version !== manifest.version) throw new Error('Quick Ask package and manifest versions differ');
  // Which suites travel with the plugin is derived from each file's own
  // "// quick-ask-suite:" marker, so a new portable suite ships without editing
  // any list. The scan stays inline because the bootstrap runs this file
  // standalone from a temporary directory, where a sibling require would fail.
  const suiteMarker = /^\/\/ quick-ask-suite: (portable|local|manual)\s*$/m;
  const suites = [...available]
    .filter(name => /^tests\/quick-ask-.*\.cjs$/.test(name))
    .sort()
    .map(name => ({ name, source: read(name).toString() }));
  const unmarked = suites.filter(entry => !suiteMarker.test(entry.source)).map(entry => entry.name);
  if (unmarked.length > 0) throw new Error(`Quick Ask suite markers are missing: ${unmarked.join(', ')}`);
  const tests = suites.filter(entry => /^\/\/ quick-ask-suite: portable\s*$/m.test(entry.source)).map(entry => entry.name);
  // README images travel by explicit name, never by directory, so a stray file
  // under assets/ is not published. Each is copied to the downstream root and
  // kept in the release/quick-ask/ mirror that downstream re-exports read.
  const readmeAssets = ['assets/video-cover.jpg', 'assets/selection-exploration.gif', 'assets/context-control.gif', 'assets/model-and-role.png', 'assets/rich-answers.png'];
  const managed = new Map();
  const put = (name, from, bytes = read(from)) => managed.set(name, { bytes, from });
  for (const name of ['src/quick-ask/pdf-layout-008/index.mjs', 'tests/fixtures/quick-ask-pdf/images.pdf',
    'tests/fixtures/quick-ask-pdf/images.json', 'tests/fixtures/quick-ask-pdf/.gitattributes']) {
    if (worktree ? fs.existsSync(path.join(source, name)) : available.has(name)) put(name, name);
  }
  for (const name of [...available].sort()) {
    if (name.startsWith('release/quick-ask/docs/adr/')) throw new Error('Maintain Quick Ask ADRs only in docs/adr/');
    if (name.startsWith('src/quick-ask/') && /\.(js|css)$/.test(name) ||
        name.startsWith('release/quick-ask/') && (/\.(js|cjs|json|md|yml|png)$/.test(name) || ['release/quick-ask/LICENSE', 'release/quick-ask/NOTICE'].includes(name) ||
          readmeAssets.some(asset => name === `release/quick-ask/${asset}`))) put(name, name);
  }
  for (const name of ['scripts/quick-ask-runtime.cjs', 'scripts/quick-ask-export.cjs', 'scripts/quick-ask-release.cjs', 'scripts/quick-ask-suites.cjs', 'src/window-events.js', ...tests]) {
    put(name, name);
  }
  // The offline DOM that portable suites share. An older ref may predate it.
  if (available.has('tests/dom-shim.cjs')) put('tests/dom-shim.cjs', 'tests/dom-shim.cjs');
  for (const name of ['package-lock.json', 'manifest.json', 'versions.json', 'README.md', 'README_zh.md', 'ui-showcase.png', 'CHANGELOG.md']) {
    put(name, `release/quick-ask/${name}`);
  }
  // Contribution guides and GitHub templates. An older ref may predate them.
  if (available.has('release/quick-ask/CONTRIBUTING.md')) put('CONTRIBUTING.md', 'release/quick-ask/CONTRIBUTING.md');
  for (const name of [...available].filter(name => name.startsWith('release/quick-ask/github/') && /\.(md|yml)$/.test(name))) {
    put(name.replace('release/quick-ask/github/', '.github/'), name);
  }
  // An older ref may predate an image; only an image its README shows is required.
  const readmes = `${read('release/quick-ask/README.md')}\n${read('release/quick-ask/README_zh.md')}`;
  for (const name of readmeAssets) {
    if (available.has(`release/quick-ask/${name}`)) put(name, `release/quick-ask/${name}`);
    else if (readmes.includes(name)) throw new Error(`Quick Ask README image is missing: release/quick-ask/${name}`);
  }
  // The standalone test script discovers portable suites when it runs, so a
  // contributed suite is tested before it is imported.
  put('package.json', 'release/quick-ask/package.json');
  for (const name of [...available].filter(name => name.startsWith('release/quick-ask/docs/') && name.endsWith('.md'))) {
    put(name.replace('release/quick-ask/', ''), name);
  }
  // The release tree carries the reviewed list, so old revisions and worktree
  // previews each use their own publication scope. ADRs have no release mirror.
  const adrList = 'release/quick-ask/adr-list.json';
  if (available.has(adrList)) {
    const groups = JSON.parse(read(adrList));
    const index = ['# Quick Ask architecture decisions', '',
      'Each record explains a design choice and its consequences. The numbers follow the original decision log, so gaps are expected.'];
    const numbers = new Set();
    for (const [topic, records] of Object.entries(groups)) {
      if (!records.length) continue;
      index.push('', `## ${topic}`, '');
      for (const file of records) {
        const id = /^(\d{4})-[a-z0-9-]+\.md$/.exec(file)?.[1];
        if (!id || numbers.has(id)) throw new Error(`Invalid or duplicate Quick Ask ADR: ${file}`);
        numbers.add(id);
        const name = `docs/adr/${file}`;
        if (worktree ? !fs.lstatSync(path.join(source, name), { throwIfNoEntry: false })?.isFile() : !available.has(name))
          throw new Error(`Missing Quick Ask ADR: ${name}`);
        const bytes = read(name);
        const heading = bytes.toString().split('\n', 1)[0].trim();
        if (!heading.startsWith(`# ADR ${id} — `)) throw new Error(`Unexpected ADR heading: ${name}`);
        put(name, name, bytes);
        index.push(`- [${heading.slice(2)}](${file})`);
      }
    }
    put('docs/adr/README.md', null, Buffer.from(index.join('\n') + '\n'));
  }
  for (const name of ['verify.yml', 'release.yml', 'sync.yml']) put(`.github/workflows/${name}`, `release/quick-ask/workflows/${name}`);
  if (available.has('release/quick-ask/LICENSE') || worktree && fs.existsSync(path.join(source, 'release/quick-ask/LICENSE'))) {
    put('LICENSE', 'release/quick-ask/LICENSE');
  }
  if (available.has('release/quick-ask/NOTICE')) put('NOTICE', 'release/quick-ask/NOTICE');
  put('.gitignore', null, Buffer.from('node_modules/\n.npm-cache/\ndist/\n/main.js\n/styles.css\n/THIRD_PARTY_NOTICES.md\n/temp/\n/coverage/\n/.env\n/.env.*\n!/.env.example\n!/.env.sample\n/credentials.txt\n/temp_key.txt\n'));
  return { commit, managed };
}

// A downstream file may differ from the last synchronized version only when its
// change has been imported upstream: it already matches the incoming version,
// or every downstream commit that changed it is named by an imported commit.
// Any other difference, and any source file no export lists, stops the sync
// unless forced, so an unimported change is never overwritten silently.
function exportQuickAsk({ source, ref, out, worktree = false, force = false }) {
  const { commit, managed: files } = managedFiles({ source, ref, worktree });
  const managed = new Map([...files].map(([name, entry]) => [name, entry.bytes]));
  const sourceHashes = Object.fromEntries([...managed].map(([name, bytes]) => [name, hash(bytes)]));
  const provenance = {
    schemaVersion: 1,
    upstreamCommit: commit,
    preview: worktree,
    sourceTreeSha256: hash(JSON.stringify(sourceHashes)),
    files: sourceHashes,
  };
  const destination = path.resolve(out);
  const sourceDirectory = path.resolve(source);
  if (destination === sourceDirectory || sourceDirectory.startsWith(destination + path.sep)) throw new Error('Export destination cannot contain the source repository');
  let previous = null;
  if (fs.existsSync(destination) && fs.readdirSync(destination).some(name => name !== '.git')) {
    const marker = path.join(destination, 'upstream.json');
    if (!fs.existsSync(marker)) throw new Error('Refusing to overwrite a directory without Quick Ask provenance');
    previous = JSON.parse(fs.readFileSync(marker, 'utf8'));
    if (previous.schemaVersion !== 1 || !previous.files) throw new Error('Unsupported provenance schema');
    // In a Git checkout, compare against the last verified synchronization
    // rather than an upstream.json that a later commit may have edited.
    const base = verifiedSync(destination);
    if (base) previous = base.record;
    const drift = [];
    for (const [name, expected] of Object.entries(previous.files)) {
      if (path.posix.isAbsolute(name) || name.split('/').some(part => part === '..' || part === '.git')) throw new Error('Unsafe managed path');
      const file = path.join(destination, name);
      if (fs.existsSync(file) && fs.lstatSync(file).isSymbolicLink()) throw new Error('Export cannot follow symlinks');
      const actual = fs.existsSync(file) ? hash(fs.readFileSync(file)) : null;
      // Removed downstream and upstream alike, or changed to the incoming bytes.
      if (actual !== expected && actual !== (Object.hasOwn(sourceHashes, name) ? sourceHashes[name] : null)) drift.push(name);
    }
    for (const name of managed.keys()) {
      const file = path.join(destination, name);
      if (!Object.hasOwn(previous.files, name) && fs.existsSync(file) && hash(fs.readFileSync(file)) !== sourceHashes[name]) drift.push(name);
    }
    const imported = importedFiles({ destination, source: sourceDirectory, base, commit, names: drift });
    drift.splice(0, drift.length, ...drift.filter(name => !imported.has(name)));
    const extra = unregisteredFiles(destination, new Set([...Object.keys(previous.files), ...managed.keys()]));
    if ((drift.length || extra.length) && !force) {
      throw new Error(`Downstream edit detected: ${[...drift, ...extra].join(', ')}. Import the downstream change upstream first, or pass --force to overwrite it.`);
    }
    // Forced: files no export lists are removed with the rest of the overwrite.
    for (const name of extra) fs.unlinkSync(path.join(destination, name));
  }
  // Reject symlink parents before any writes.
  for (const name of managed.keys()) {
    let current = destination;
    for (const part of ['.', ...name.split('/')]) {
      current = path.join(current, part);
      if (fs.existsSync(current) && fs.lstatSync(current).isSymbolicLink()) throw new Error('Export cannot follow symlinks');
    }
  }
  fs.mkdirSync(destination, { recursive: true });
  for (const name of Object.keys(previous?.files ?? {})) {
    if (!managed.has(name) && fs.existsSync(path.join(destination, name))) fs.unlinkSync(path.join(destination, name));
  }
  for (const [name, bytes] of managed) {
    fs.mkdirSync(path.dirname(path.join(destination, name)), { recursive: true });
    fs.writeFileSync(path.join(destination, name), bytes);
  }
  fs.writeFileSync(path.join(destination, 'upstream.json'), JSON.stringify(provenance, null, 2) + '\n');
  return provenance;
}
if (require.main === module) {
  const args = process.argv.slice(2);
  const option = name => { const at = args.indexOf(name); return at < 0 ? null : args[at + 1]; };
  const source = option('--source');
  const ref = option('--ref');
  const out = option('--out');
  if (!source || !ref || !out) throw new Error('Usage: --source <local upstream checkout> --ref <commit/tag> --out <directory> [--worktree (preview only)] [--force]');
  // The downstream is only a launcher. Use the selected upstream revision's
  // exporter so newly introduced files/rules take effect on the first sync.
  if (fs.existsSync(path.resolve(__dirname, '..', 'upstream.json'))) {
    const resolvedSource = path.resolve(source);
    const commit = execFileSync('git', ['-C', resolvedSource, 'rev-parse', '--verify', `${ref}^{commit}`], { encoding: 'utf8' }).trim();
    const code = args.includes('--worktree')
      ? fs.readFileSync(path.join(resolvedSource, 'scripts/quick-ask-export.cjs'))
      : execFileSync('git', ['-C', resolvedSource, 'show', `${commit}:scripts/quick-ask-export.cjs`]);
    const temp = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'quick-ask-exporter-'));
    try {
      const launcher = path.join(temp, 'export.cjs');
      fs.writeFileSync(launcher, code);
      execFileSync(process.execPath, [launcher, ...args], { stdio: 'inherit' });
    } finally { fs.rmSync(temp, { recursive: true, force: true }); }
  } else {
    const result = exportQuickAsk({ source: path.resolve(source), ref, out, worktree: args.includes('--worktree'), force: args.includes('--force') });
    console.log(`Exported ${result.upstreamCommit}${result.preview ? ' (uncommitted preview; cannot release)' : ''}`);
  }
}
module.exports = { exportQuickAsk, managedFiles, unregisteredFiles };
