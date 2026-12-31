// quick-ask-suite: portable
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createImageHistory } = require('../src/quick-ask/image-tool-results');
const { createImageTurn } = require('../src/quick-ask/image-selection');
const { imageRef } = require('../src/quick-ask/session-format');
const { protocolFor } = require('../src/quick-ask/protocol');
const image = (path, size = 3) => ({ path, size, sha256: 'a'.repeat(64), url: 'data:image/png;base64,YWJj' });

for (const id of ['responses', 'chat-completions']) {
  const protocol = protocolFor({ protocol: id });
  function result(callId) {
    return protocol.toolContinuationItems({ calls: [{ callId, name: 'get-image', arguments: '{}' }], outputs: ['Image read.'] }).at(-1);
  }

  test(`${id}: projection preserves canonical text, original paths and complete tool batches`, async () => {
    const registry = createImageHistory(), a = result('a'), b = result('b');
    registry.remember(a, ['a.png'], 'one');
    registry.remember(b, ['b.png'], 'one');
    const items = [a, b, protocol.assistantMessage('Done')];
    const original = JSON.stringify(items), reads = [], changes = [];
    const options = { protocol, allowlist: new Set(['a.png', 'b.png']), commit: batch => changes.push(...batch),
      source: { readForSend: async ([path]) => { reads.push(path); return [image(path)]; } } };
    const projected = await registry.materialize(items, options);
    assert.deepEqual(reads, ['a.png', 'b.png']);
    assert.equal(changes.length, 2);
    assert.deepEqual(changes.map(change => change.ref), ['a.png', 'b.png'].map(path => imageRef(image(path))));
    assert.equal(JSON.stringify(items), original);
    if (id === 'responses') {
      assert.deepEqual(projected[0].output.map(part => part.type), ['input_text', 'input_image']);
      assert.equal(projected.length, 3);
    } else {
      assert.deepEqual(projected.map(item => item.role), ['tool', 'tool', 'user', 'assistant']);
      assert.equal(projected[2].content.filter(part => part.type === 'image_url').length, 2);
    }
    const copy = { ...a };
    registry.copy(a, copy);
    options.source = { readForSend: async () => [], recover: async () => image('renamed.png') };
    assert.deepEqual(await registry.materialize([copy, b, items[2]], options), projected);
    assert.equal(changes.length, 2);
  });

  test(`${id}: authorization, transient I/O, cancellation and failed commits cannot omit an image`, async () => {
    const registry = createImageHistory(), a = result('a'), changes = [];
    registry.remember(a, ['a.png'], 'one', [imageRef(image('a.png'))]);
    const options = { protocol, allowlist: new Set(), commit: batch => changes.push(...batch),
      source: { readForSend: async () => { throw Error('I/O failure'); } } };
    assert.match(JSON.stringify(await registry.materialize([a], options)), /not authorized/);
    options.allowlist.add('a.png');
    await assert.rejects(registry.materialize([a], options), /IMAGE_READ/);
    const controller = new AbortController();
    options.source.readForSend = async () => { controller.abort(); return []; };
    await assert.rejects(registry.materialize([a], { ...options, signal: controller.signal }), /abort/i);
    await assert.rejects(registry.materialize([a], { ...options, commit() { throw Error('disk full'); } }), /disk full/);
    assert.equal(changes.length, 0);
    options.source.readForSend = async () => [image('a.png')];
    assert.match(JSON.stringify(await registry.materialize([a], options)), /data:image/);
  });

  test(`${id}: 100 occurrences fit, the 101st evicts oldest to 75 once and protects current tools`, async () => {
    const registry = createImageHistory(), changes = [], items = [];
    const turn = createImageTurn('current');
    const data = image('a.png');
    let reads = 0;
    for (let n = 0; n < 101; n++) {
      const item = result(String(n));
      items.push(item);
      registry.remember(item, [data.path], n === 100 ? 'current' : 'old', [imageRef(data)]);
    }
    const call = { callId: '100' };
    assert.equal(turn.accept(call, data), true);
    turn.bindResult(call);
    const options = { protocol, allowlist: new Set([data.path]), turn, commit: batch => changes.push(...batch),
      source: { readForSend: async () => { reads++; return [data]; } } };
    await registry.materialize(items.slice(0, 100), options);
    assert.equal(changes.length, 0);
    const wire = JSON.stringify(await registry.materialize(items, options));
    assert.equal((wire.match(/data:image/g) ?? []).length, 75);
    assert.equal(changes.length, 26);
    assert.deepEqual(changes.map(change => JSON.parse(change.target)[1]), items.slice(0, 26).map((_, n) => String(n)));
    assert.equal(changes[0].placeholder, '[Image omitted: "a.png" was removed to stay within the request size limit. Call get-image to view it again.]');
    assert.equal(JSON.stringify(await registry.materialize(items, options)), wire);
    assert.equal(changes.length, 26);
    assert.equal(reads, 1);
  });
}

test('base64 padding, byte hysteresis and the hard cap for this question and its tools', async () => {
  const protocol = protocolFor({ protocol: 'responses' });
  const registry = createImageHistory(), changes = [];
  const sizes = [8_437_500, 8_437_500, 16_875_000];
  const images = sizes.map((size, i) => image(i + '.png', size));
  const items = images.map((data, i) => {
    const item = protocol.userMessage('question');
    registry.remember(item, [data.path], String(i), [imageRef(data)]);
    return item;
  });
  const options = { protocol, allowlist: new Set(images.map(data => data.path)), commit: batch => changes.push(...batch),
    source: { readForSend: async ([path]) => images.filter(data => data.path === path) } };
  await registry.materialize(items, options);
  assert.equal(changes.length, 0);
  await registry.materialize(items, { ...options, pendingImages: [image('new.png', 1)] });
  assert.equal(changes.length, 2, 'one extra byte takes 4 bytes of base64, so removing just one would exceed 33.75 MB');
  const turn = createImageTurn('current', images);
  assert.equal(turn.accept({ callId: 'tool' }, image('new.png', 1)), false);
  assert.throws(() => createImageTurn('t', [...images, image('new.png', 1)]), /IMAGE_TOTAL/);
  const many = createImageTurn('t');
  for (let i = 0; i < 100; i++) assert.equal(many.accept({ callId: 'call_0' }, image('a.png')), true);
  assert.equal(many.accept({ callId: 'call_0' }, image('a.png')), false);
});

test('an overflowing new get-image call yields a text error without granting the path', async () => {
  const { createToolExecutor } = require('../src/quick-ask/tool');
  const tool = createToolExecutor({ images: { readForSend: async ([path]) => [image(path)] },
    vault: { readText: async () => '![Figure](fig.png)' } });
  const question = tool.createQuestionState({ model: 'gpt-5', documentAllowlist: ['note.md'] });
  question.imageTurn = createImageTurn('t', [image('a.png', 16_875_000), image('b.png', 16_875_000)]);
  const result = await tool.executeCall({ name: 'get-image', callId: 'c', arguments: { sourcePath: 'note.md', path: 'fig.png' } }, { question });
  assert.equal(result.ok, false);
  assert.match(result.output, /45 MB/);
  assert.equal(question.imageAllowlist.size, 0);
});

test('verify and trim before encoding, reuse only surviving bytes across projections', async () => {
  const { prepareImages } = require('../src/quick-ask/images');
  const protocol = protocolFor({ protocol: 'responses' });
  const turn = createImageTurn('now'), history = createImageHistory();
  const encodes = [], paths = ['wrong-hash.png', 'wrong-size.png', 'old.png', 'keep.png', 'tail.png'];
  const data = Uint8Array.of(137,80,78,71,13,10,26,10,1);
  const source = {
    stat: async () => ({ size: data.length }),
    readBinary: async path => data.with(-1, paths.indexOf(path)),
    encodeBase64: bytes => { encodes.push(bytes.at(-1)); return 'AAAA'; },
  };
  const refs = (await prepareImages(paths, source)).map(imageRef);
  encodes.length = 0;
  refs[0].sha256 = 'a'.repeat(64);
  refs[1].size++;
  const items = paths.map((path, i) => {
    const item = protocol.userMessage('figure');
    history.remember(item, [path], String(i), [refs[i]]);
    return item;
  });
  const changes = [];
  const options = { protocol, turn, active: items, allowlist: new Set(paths),
    source: { readForSend: (keys, opts) => prepareImages(keys, source, opts) },
    commit: batch => changes.push(...batch) };
  // Force count eviction without allocating a large image. Several occurrences share one file.
  for (let i = 0; i < 98; i++) {
    const item = protocol.userMessage('repeat');
    history.remember(item, [paths[3]], 'repeat' + i, [refs[3]]);
    items.splice(3, 0, item);
  }
  await history.materialize(items.slice(0, -1), options);
  assert.deepEqual(encodes, [3]);
  assert.equal(changes.length, 28);
  assert.deepEqual([...turn.reads.keys()], paths.slice(3));
  await history.materialize(items, options);
  assert.deepEqual(encodes, [3, 4]);
});

test('a later I/O failure cannot leave rejected bytes in the turn cache', async () => {
  const history = createImageHistory(), protocol = protocolFor({ protocol: 'responses' });
  const item = protocol.userMessage('inspect'), turn = createImageTurn('now');
  const paths = ['changed.png', 'unreadable.png'];
  history.remember(item, paths, 'old', paths.map(path => imageRef(image(path))));
  await assert.rejects(history.materialize([item], { protocol, turn, allowlist: new Set(paths),
    source: { readForSend: async ([path]) => {
      if (path === paths[1]) throw Error('disk');
      return [image(path, 4)];
    } },
  }), /IMAGE_READ/);
  assert.equal(turn.reads.size, 0);
});

test('parallel PDF reads allocate the remaining automatic regions in call order', async () => {
  const turn = createImageTurn('t');
  const region = n => image('x.pdf#page=' + n + '-r2');
  const pages = Array.from({ length: 49 }, (_, i) => ({ number: i + 1, kind: 'text', text: '',
    regions: [{ id: 'r2', box: [0, 0, 10, 10] }], marks: [{ at: 0, region: 'r2', type: 'formula', labels: [] }],
    images: [{ part: 'r2', image: region(i + 1) }] }));
  turn.selectPdfs([{ path: 'x.pdf', content: 'full', totalPages: 49, pages }], true);
  assert.equal(turn.regionSlots(), 1);
  assert.equal(turn.regionSlots(true), 51);
  const rendered = [];
  async function read(call, n, explicit = false) {
    try {
      await call.ready;
      if (!turn.regionSlots(explicit)) return false;
      rendered.push(n);
      return turn.acceptRegion(region(n), explicit);
    } finally { call.finish(); }
  }
  const first = turn.queueRegionCall(), cancelled = turn.queueRegionCall(), last = turn.queueRegionCall();
  const later = read(last, 51);
  cancelled.finish();
  assert.equal(await read(first, 50), true);
  assert.equal(await later, false);
  assert.deepEqual(rendered, [50]);
  assert.equal(turn.acceptRegion(region(50)), true);
  for (let n = 51; n <= 100; n++) assert.equal(await read(turn.queueRegionCall(), n, true), true);
  assert.equal(await read(turn.queueRegionCall(), 101, true), false);
  assert.equal(rendered.at(-1), 100);
  const full = createImageTurn('t', [image('a.png', 16875000), image('b.png', 16875000)]);
  assert.equal(full.regionSlots(true), 0);
});
