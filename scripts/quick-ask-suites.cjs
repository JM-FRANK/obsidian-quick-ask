#!/usr/bin/env node
// Quick Ask test suites are derived from the files themselves, never listed.
//
// Every tests/quick-ask-*.cjs declares where it belongs with its first line:
//
//   // quick-ask-suite: portable  pure logic; runs in this repository and ships
//                                with the standalone plugin, which runs it too
//   // quick-ask-suite: local     runs in this repository only, because it needs
//                                the Scholar host module or this repo's layout
//   // quick-ask-suite: manual    requires a real UI or a separate integration
//                                environment. Offline DOM tests belong in
//                                portable or local and run automatically.
//
// A file without a marker is an error, so a new suite can never be silently
// skipped by the documented verification path or left out of the export.
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..');
const TESTS_DIRECTORY = path.join(ROOT, 'tests');
const FILE_PATTERN = /^quick-ask-.*\.cjs$/;
const EXPORT_PATTERN = /^tests\/quick-ask-.*\.cjs$/;
const MARKER = /^\/\/ quick-ask-suite: (portable|local|manual)\s*$/m;
const KINDS = Object.freeze(['portable', 'local', 'manual']);
const NODE_TEST_ARGS = Object.freeze(['--test', '--test-concurrency=1']);

function classify(source) {
  const match = MARKER.exec(source);
  return match ? match[1] : null;
}

// `entries` are { name, source } pairs named relative to the repository root,
// so the exporter can classify the files at any git ref rather than only the
// working tree.
function suitesFrom(entries) {
  const suites = { portable: [], local: [], manual: [], unmarked: [] };
  for (const entry of entries) {
    const kind = classify(entry.source);
    (kind === null ? suites.unmarked : suites[kind]).push(entry.name);
  }
  for (const kind of KINDS) suites[kind].sort();
  suites.unmarked.sort();
  return suites;
}

function suitesFromDisk() {
  return suitesFrom(fs.readdirSync(TESTS_DIRECTORY)
    .filter(name => FILE_PATTERN.test(name))
    .map(name => ({ name: `tests/${name}`, source: fs.readFileSync(path.join(TESTS_DIRECTORY, name), 'utf8') })));
}

// What `npm run test:quick-ask-core` runs: everything the repository can verify
// without driving the real app (offline DOM doubles are fine).
function runnableSuites(suites) {
  return [...suites.portable, ...suites.local].sort();
}

// What the standalone plugin runs: only the suites that travel with it.
function exportedSuites(suites) {
  return [...suites.portable];
}

function commandFor(files) {
  return ['node', ...NODE_TEST_ARGS, ...files].join(' ');
}

function requireMarkers(suites) {
  if (suites.unmarked.length === 0) return;
  throw new Error(`Every tests/quick-ask-*.cjs needs a "// quick-ask-suite: ${KINDS.join('|')}" marker. Missing: ${suites.unmarked.join(', ')}`);
}

function run(suites = suitesFromDisk()) {
  requireMarkers(suites);
  const result = spawnSync(process.execPath, [...NODE_TEST_ARGS, ...runnableSuites(suites)], { cwd: ROOT, stdio: 'inherit' });
  return result.status ?? 1;
}

module.exports = {
  ROOT,
  FILE_PATTERN,
  EXPORT_PATTERN,
  MARKER,
  KINDS,
  classify,
  suitesFrom,
  suitesFromDisk,
  runnableSuites,
  exportedSuites,
  commandFor,
  requireMarkers,
  run,
};

if (require.main === module) {
  const suites = suitesFromDisk();
  try {
    requireMarkers(suites);
  } catch (error) {
    console.error(error.message);
    process.exit(1);
  }
  const option = process.argv[2] ?? '--run';
  if (option === '--run') process.exit(run(suites));
  // The standalone package runs the portable suites it finds, so a suite added
  // there runs before it is imported upstream.
  if (option === '--run-portable') {
    const result = spawnSync(process.execPath, [...NODE_TEST_ARGS, ...exportedSuites(suites)], { cwd: ROOT, stdio: 'inherit' });
    process.exit(result.status ?? 1);
  }
  if (option === '--export-command') {
    console.log(commandFor(exportedSuites(suites)));
    process.exit(0);
  }
  if (option === '--json') {
    console.log(JSON.stringify(suites, null, 2));
    process.exit(0);
  }
  console.error(`Unknown option: ${option}`);
  process.exit(2);
}
