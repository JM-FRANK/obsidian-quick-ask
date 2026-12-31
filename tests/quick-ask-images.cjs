// quick-ask-suite: portable
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { imageMime, imagePaths, prepareImages, validateImageBatch, imageHash } = require('../src/quick-ask/images');

const PNG = Uint8Array.from([137, 80, 78, 71, 13, 10, 26, 10, 1, 2, 3]);

test('image sources accept supported formats and only safe Vault paths', () => {
  assert.equal(imageMime('论文/FIGURE.PNG'), 'image/png');
  assert.equal(imageMime('a.jpeg'), 'image/jpeg');
  assert.equal(imageMime('a.webp'), 'image/webp');
  for (const path of ['a.gif', 'a.svg', 'a.heic']) assert.equal(imageMime(path), null);
  assert.deepEqual(imagePaths(['a.png', 'a.png', 'b.jpg']), ['a.png', 'b.jpg']);
  for (const path of ['/tmp/a.png', '../a.png', 'a/../b.png', 'C:\\a.png', 'a\n.png'])
    assert.throws(() => imagePaths([path]), /IMAGE_PATH/);
});

test('original bytes are sent as data URLs and reread on explicit retries', async () => {
  let bytes = PNG;
  const source = { stat: async () => ({ size: bytes.length }), readBinary: async () => bytes };
  const first = await prepareImages(['a.png'], source);
  assert.equal(first[0].url, `data:image/png;base64,${Buffer.from(PNG).toString('base64')}`);
  bytes = Uint8Array.from([...PNG, 4]);
  assert.notEqual((await prepareImages(['a.png'], source))[0].url, first[0].url);
  source.stat = async () => null;
  await assert.rejects(prepareImages(['a.png'], source), /IMAGE_MISSING/);
  await assert.rejects(prepareImages(['a.jpg'], { stat: async () => ({ size: PNG.length }), readBinary: async () => PNG }), /IMAGE_FORMAT/);
});

test('byte/count boundaries are inclusive and checked before reading oversized files', async () => {
  const MiB = 1024 * 1024;
  validateImageBatch(Array.from({ length: 20 }, () => ({ size: 10 * MiB })));
  validateImageBatch([{ size: 20 * MiB }]);
  assert.throws(() => validateImageBatch([{ size: 20 * MiB + 1 }]), /IMAGE_SIZE/);
  assert.throws(() => validateImageBatch(Array.from({ length: 21 }, () => ({ size: 1 }))), /IMAGE_COUNT/);
  validateImageBatch(Array.from({ length: 11 }, () => ({ size: 20 * MiB })));
  let reads = 0;
  await assert.rejects(prepareImages(['a.png'], { stat: async () => ({ size: 21 * MiB }), readBinary: async () => { reads++; } }), /IMAGE_SIZE/);
  assert.equal(reads, 0);
});

test('native body validation rejects a signature-only image before base64 encoding', async () => {
  let encodes = 0, validations = 0;
  const source = { stat: async () => ({ size: PNG.length }), readBinary: async () => PNG,
    validate: async (bytes, path) => { validations++; assert.equal(path, 'broken.png'); assert.deepEqual(bytes, PNG); throw new Error('native decoder rejected body'); },
    encodeBase64: () => { encodes++; return 'not used'; } };
  await assert.rejects(prepareImages(['broken.png'], source), error => error.code === 'IMAGE_FORMAT' && error.path === 'broken.png');
  assert.equal(validations, 1); assert.equal(encodes, 0);
  source.validate = async () => { validations++; };
  const valid = await prepareImages(['valid.png'], source);
  assert.equal(validations, 2); assert.equal(encodes, 0); assert.equal(valid[0].size, PNG.length);
  assert.match(valid[0].url, /base64/); assert.equal(encodes, 1);
});

test('asynchronous acquisition commits to its owner, rejects concurrent overflow and never recreates deleted drafts', () => {
  const { appendImageDraft } = require('../src/quick-ask/image-drafts');
  const empty = () => ({ composer: '', pending: { files: [], selections: [] }, images: [] });
  const drafts = new Map([['a', empty()], ['b', { ...empty(), images: Array.from({ length: 20 }, (_, at) => `b${at}.png`) }]]);
  appendImageDraft(drafts, 'a', ['a.png']);
  assert.deepEqual(drafts.get('a').pending.images, ['a.png']);
  assert.equal(drafts.get('b').images.length, 20);
  appendImageDraft(drafts, 'a', Array.from({ length: 19 }, (_, at) => `extra${at}.png`));
  assert.throws(() => appendImageDraft(drafts, 'a', ['too-many.png']), /IMAGE_COUNT/);
  drafts.delete('a');
  assert.equal(appendImageDraft(drafts, 'a', ['late.png']), null);
  assert.equal(drafts.has('a'), false);
});

const { createImageFiles } = require('../src/quick-ask/image-files');
const { resizeImage } = require('../src/quick-ask/image-resize');
const { cleanupImages } = require('../src/quick-ask/image-cleanup');
const { parseLog } = require('../src/quick-ask/sessions');
const directory = 'plugin/quick-ask/image-cache';

function decoder(width, height, results = []) {
  const calls = [];
  const canvas = {
    getContext: () => ({ drawImage() {} }),
    toBlob(done, type, quality) {
      calls.push([canvas.width, canvas.height, type, quality]);
      done(new Blob([results.shift() ?? PNG], { type }));
    },
  };
  return { calls, Blob, document: { createElement: () => canvas },
    createImageBitmap: async () => ({ width, height, close() {} }) };
}

test('resize only above either threshold, preserve aspect, format, JPEG quality and WebP encoding', async () => {
  const png = new Uint8Array(7_000_000);
  png.set(PNG);
  assert.equal(await resizeImage(png, 'a.png', decoder(3000, 3000)), png);
  const owner = decoder(6000, 3000, [new Uint8Array(7_000_001), PNG]);
  assert.deepEqual(await resizeImage(PNG, 'a.png', owner), PNG);
  assert.deepEqual(owner.calls, [[3000,1500,'image/png',1], [2700,1350,'image/png',1]]);
  const large = decoder(1200,800);
  await resizeImage(new Uint8Array(7_000_001), 'big.png', large);
  assert.equal(large.calls.length, 1);
  const jpeg = decoder(4000, 8000, [Uint8Array.of(255,216,255,1)]);
  await resizeImage(PNG, 'a.jpeg', jpeg);
  assert.deepEqual(jpeg.calls, [[1500,3000,'image/jpeg',0.85]]);
  const lossy = Buffer.from('RIFF\x0e\0\0\0WEBPVP8 \x01\0\0\0\0\0');
  const lossless = Buffer.from('RIFF\x0e\0\0\0WEBPVP8L\x01\0\0\0\x2f\0');
  const extended = Buffer.from('RIFF\x20\0\0\0WEBPVP8X\x0a\0\0\0' + '\0'.repeat(10));
  for (const [output, quality] of [[lossy, 0.85], [lossless, 1]]) {
    for (const source of [output, Buffer.concat([extended, output.subarray(12)])]) {
      const webp = decoder(3001, 3001, [output]);
      await resizeImage(source, 'a.webp', webp);
      assert.deepEqual(webp.calls, [[3000,3000,'image/webp',quality]]);
    }
  }
  await assert.rejects(resizeImage(lossless, 'a.webp', decoder(3001, 1, [lossy])), /IMAGE_FORMAT/);
});

test('paste and recovery hash size matches only, share originals or cache one scaled result', async () => {
  const files = new Map([['large.png', Uint8Array.from([...PNG, 4])], ['vault.png', PNG]]);
  const reads = [], writes = [];
  let owner = decoder(500, 500);
  const adapter = {
    stat: async path => files.has(path) ? { size: files.get(path).byteLength } : null,
    readBinary: async path => { reads.push(path); return files.get(path); },
    exists: async path => files.has(path), mkdir() {},
    writeBinary: async (path, data) => { writes.push(path); files.set(path, new Uint8Array(data)); },
  };
  const images = createImageFiles({ directory, adapter, owner: () => owner, readable: () => true,
    files: () => [...files].filter(([path]) => !path.startsWith(directory)).map(([path,data]) => ({ path, stat: { size: data.byteLength } })) });
  const paste = () => images.importFiles([{ size: PNG.length, name: 'a.png', arrayBuffer: async () => PNG.buffer }]);
  assert.deepEqual(await paste(), ['vault.png']);
  const ref = { path: 'old.png', size: PNG.length, sha256: await imageHash(PNG) };
  const recovered = await images.recover(ref);
  assert.equal(recovered.path, ref.path);
  assert.equal(recovered.storedPath, 'vault.png');
  assert.deepEqual(reads, ['vault.png', 'vault.png']);
  assert.equal(writes.length, 0);
  files.delete('vault.png');
  const cached = directory + '/' + ref.sha256 + '.png';
  assert.deepEqual(await paste(), [cached]);
  assert.deepEqual(await paste(), [cached]);
  assert.deepEqual(writes, [cached]);
  const smaller = PNG.slice(0, 9);
  owner = decoder(4000, 3000, [smaller, smaller]);
  const scaled = directory + '/' + await imageHash(smaller) + '.png';
  assert.deepEqual(await paste(), [scaled]);
  const [attachment] = await images.readForSend(['large.png']);
  assert.equal(attachment.path, 'large.png');
  assert.equal(attachment.storedPath, scaled);
  const history = require('../src/quick-ask/image-tool-results').createImageHistory(images.cacheDirectory);
  const protocol = require('../src/quick-ask/protocol').protocolFor({ protocol: 'responses' });
  const items = [protocol.userMessage('')];
  history.stageInput(items, [attachment, ...(await images.readForSend([cached], { exact: true }))]);
  const parts = (await history.materialize(items, { protocol, source: images }))[0].content;
  assert.deepEqual(parts.map(p => p.text ?? p.type), ['large.png', 'input_image', 'input_image']);
  assert.deepEqual(history.estimate(items, protocol).history[0].content.map(p => p.text ?? p.type),
    ['large.png', 'input_image', 'input_image']);
  assert.deepEqual(files.get(scaled), smaller);
  assert.deepEqual(writes, [cached, scaled]);
  assert.equal((await images.readForSend([scaled], { exact: true }))[0].sha256, attachment.sha256);
  assert.equal(owner.calls.length, 2);
  files.set('large.png', PNG);
  assert.deepEqual(await images.inspect(attachment), { path: scaled }, 'the sent copy still stands for a changed original');
});

test('deletion checks all logs and drafts, clear also collects orphans, both stay inside the owned cache', async () => {
  const sessionsDirectory = 'plugin/quick-ask/sessions';
  const own = name => directory + '/' + name + '.png';
  const foreign = ['a.png', '.obsidian/plugins/quick-ask/quick-ask/image-cache/x.png', own('../outside'), own('sub/file')];
  const candidates = [...foreign, own('last'), own('shared'), own('draft'), own('open')];
  const log = (sessionId, images) => parseLog([{ kind: 'header', sessionId, config: {} },
    { seq: 0, kind: 'turn/started', payload: { turnId: 't', images } }].map(value => JSON.stringify(value) + '\n').join(''));
  const removed = [];
  const store = { sessionsDirectory, directory: 'plugin/quick-ask',
    adapterPathFor: id => sessionsDirectory + '/' + id + '.jsonl',
    pluginData: { dataAdapter: {
      list: async path => ({ files: path === directory ? [...candidates, own('orphan')] : [store.adapterPathFor('other')] }),
      remove: async path => removed.push(path),
    } }, readLog: async () => ({ damaged: true }) };
  const args = { store, deleted: log('deleted', candidates), busy: () => false,
    drafts: new Map([[null, { pending: { images: [own('draft')] } }]]), openDrafts: () => [{ images: [own('open')] }] };
  await cleanupImages(args);
  assert.deepEqual(removed, []);
  store.readLog = async () => log('other', [own('shared')]);
  await cleanupImages({ ...args, openDrafts: () => { throw Error('draft unavailable'); } });
  assert.deepEqual(removed, []);
  let checks = 0;
  await cleanupImages({ ...args, busy: () => ++checks > 1 });
  assert.deepEqual(removed, [], 'an import or staged send started while logs were being read');
  store.tails = new Map();
  const read = store.readLog;
  store.readLog = async () => { store.tails.set('new', Promise.resolve()); return read(); };
  await cleanupImages(args);
  assert.deepEqual(removed, [], 'a new session invalidated the ownership scan');
  store.readLog = read;
  await cleanupImages(args);
  assert.deepEqual(removed.splice(0), [own('last')]);
  await cleanupImages({ ...args, deleted: undefined });
  assert.deepEqual(removed, [own('last'), own('orphan')]);
});

test('pasting repairs interrupted cache writes, including same-length corruption', async () => {
  const cached = directory + '/' + await imageHash(PNG) + '.png';
  let content, writes = 0;
  const adapter = {
    exists: async path => path === cached, stat: async () => ({ size: content.length }),
    readBinary: async () => content, mkdir() {},
    writeBinary: async (path, data) => { assert.equal(path, cached); writes++; content = new Uint8Array(data); },
  };
  const files = createImageFiles({ directory, adapter, owner: () => decoder(10, 10), files: () => [] });
  const paste = () => files.importFiles([{ size: PNG.length, name: 'a.png', arrayBuffer: async () => PNG }]);
  for (const broken of [PNG.slice(0, 4), PNG.with(-1, 0), new Uint8Array(PNG.length)]) {
    content = broken;
    assert.deepEqual(await paste(), [cached]);
    assert.deepEqual(content, PNG);
  }
  await paste();
  assert.equal(writes, 3);
  adapter.readBinary = async () => { throw Error('disk'); };
  await assert.rejects(paste(), /IMAGE_READ/);
  assert.equal(writes, 3);
});

for (const host of ['quick-ask', 'scholar-workbench']) test(host + ' protects migrated images on delete and clear', async () => {
  const { QuickAskSessionStore } = require('../src/quick-ask/sessions');
  const other = host === 'quick-ask' ? 'scholar-workbench' : 'quick-ask';
  const root = '.custom/plugins/';
  const sibling = root + other + '/quick-ask/sessions';
  const removed = [];
  let present = true, content;
  const adapter = {
    exists: async path => present && (path === sibling || path === sibling + '/other.jsonl'),
    list: async path => ({ files: path === sibling ? [sibling + '/other.jsonl'] :
      path === store.sessionsDirectory ? [] : [shared, local, outside] }),
    read: async () => { if (!content) throw Error('read failed'); return content; },
    remove: async path => removed.push(path),
  };
  const store = new QuickAskSessionStore({ pluginData: { dataAdapter: adapter, pluginDirectory: root + host } });
  const shared = store.directory + '/image-cache/shared.png', local = store.directory + '/image-cache/local.png';
  const outside = root + other + '/quick-ask/image-cache/foreign.png';
  const log = (sessionId, images) => [ { kind: 'header', sessionId, config: {} },
    { seq: 0, kind: 'turn/started', payload: { turnId: 't', images } } ].map(r => JSON.stringify(r) + '\n').join('');
  const args = { store, drafts: new Map(), busy: () => false, openDrafts: () => [] };
  for (const deleted of [parseLog(log('mine', [shared, local, outside])), undefined]) {
    const run = () => cleanupImages({ ...args, deleted });
    present = true;
    content = log('other', [shared]);
    await run();
    assert.deepEqual(removed.splice(0), [local]);
    for (content of [undefined, 'corrupt\n', log('other', []) + '{"seq":', log('wrong', [])]) {
      await run();
      assert.deepEqual(removed, []);
    }
    present = false;
    await run();
    assert.deepEqual(removed.splice(0), [shared, local]);
  }
});

test('deleting a session without a local cache candidate skips the ownership scan', async () => {
  let scans = 0;
  const store = { directory: 'plugin/quick-ask', pluginData: { dataAdapter: { list() { scans++; } } } };
  const deleted = parseLog('{"kind":"header","sessionId":"gone","config":{}}\n' +
    '{"seq":0,"kind":"turn/started","payload":{"images":["vault.png","plugin/quick-ask/image-cache/sub/a.png"]}}\n');
  await cleanupImages({ store, deleted, busy: () => false });
  assert.equal(scans, 0);
});
