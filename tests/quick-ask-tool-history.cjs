// quick-ask-suite: portable
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { toolHistory, toolSummary, updateToolGroups } = require('../src/quick-ask/tool-history');
const { conversationFromRecords } = require('../src/quick-ask/conversation-messages');
const { createToolLoop } = require('../src/quick-ask/tool-loop');
const { createToolExecutor } = require('../src/quick-ask/tool');
const { createToolHistoryView } = require('../src/quick-ask/tool-history-view');
const { toolReadPages, renderRemovedPages } = require('../src/quick-ask/pdf-sources');
const { t } = require('../src/quick-ask/i18n');
const { installDom } = require('./dom-shim.cjs');
const record = (kind, payload = {}) => ({ kind, payload });
const begin = id => record('turn/started', { turnId: id });
const started = (id, name = 'get-image') => record('turn/tool-started', { turnId: 't', batchId: 'local-0', callId: id, name, arguments: { path: 'fig.png', sourcePath: null }, status: 'running' });
const ended = (id, summary = { image: true, path: 'fig.png' }) => record('turn/tool-finished', { ...started(id).payload, status: 'complete', summary });
const call = (id, name = 'get-image') => ({ type: 'function_call', call_id: id, name, arguments: JSON.stringify({ path: 'fig.png', sourcePath: null }) });
const output = (id, text = 'Image read: fig.png.') => ({ type: 'function_call_output', call_id: id, output: text });

test('presentation metadata and canonical results reconcile to one ordered call per batch', () => {
  assert.deepEqual(conversationFromRecords(null), []);
  const records = [begin('t'), started('a'), ended('a'), started('b'), ended('b'),
    record('item/output', { item: call('a'), tool: true }), record('item/output', { item: output('a'), tool: true }),
    record('item/output', { item: call('b'), tool: true }), record('item/output', { item: output('b'), tool: true }),
    record('turn/finished', { state: 'complete' })];
  const original = JSON.stringify(records), groups = toolHistory(records);
  assert.equal(groups.length, 1); assert.deepEqual(groups[0].calls.map(call => call.callId), ['a', 'b']);
  assert.ok(groups[0].calls.every(call => call.status === 'complete'));
  assert.equal(JSON.stringify(records), original);
});

for (const name of ['get-full-file', 'read-text-file']) test(name + ' reads keep English and legacy failure statuses', () => {
  const status = text => toolHistory([begin('t'), record('item/output', { item: call('a', name), tool: true }),
    record('item/output', { item: output('a', text), tool: true }), record('turn/finished', { state: 'complete' })])[0].calls[0].status;
  for (const text of ['File not found.', 'File read failed.', 'Context space exhausted; cannot read the full file.',
    '文件不存在', '文件读取失败', '上下文空间不足，无法读取完整文件']) assert.equal(status(text), 'failed', text);
  assert.equal(status('alpha'), 'complete');
});

for (const protocol of ['responses', 'chat-completions']) test(`${protocol}: legacy call/result history renders without file reads or log rewrites`, () => {
  const nativeCall = protocol === 'responses' ? call('a', 'get-full-file') : { role: 'assistant', tool_calls: [{ id: 'a', function: { name: 'get-full-file', arguments: '{"path":"a.md"}' } }] };
  const nativeOutput = protocol === 'responses' ? output('a', 'alpha') : { role: 'tool', tool_call_id: 'a', content: 'alpha' };
  const records = [begin('t'), record('item/input', { item: { role: 'user', content: 'Question' } }),
    record('item/output', { item: nativeCall, tool: true }), record('item/output', { item: nativeOutput, tool: true }),
    record('item/output', { item: { role: 'assistant', content: 'Answer' } }), record('turn/finished', { state: 'complete' })];
  const messages = conversationFromRecords(records);
  assert.deepEqual(messages.map(message => message.kind ?? message.role), ['user', 'tools', 'assistant']);
  assert.equal(messages[1].calls[0].summary.characters, 5);
  assert.equal(JSON.stringify(messages[1]).includes('alpha'), false);
});

test('pending calls become interrupted on restart, cancelled on stop, and retain completed siblings', () => {
  const partial = [begin('t'), started('a'), ended('a'), started('b')];
  assert.deepEqual(toolHistory(partial)[0].calls.map(call => call.status), ['complete', 'interrupted']);
  assert.deepEqual(toolHistory(partial, { runningTurnIds: new Set(['t']) })[0].calls.map(call => call.status), ['complete', 'running']);
  assert.deepEqual(toolHistory([...partial, record('turn/finished', { state: 'stopped' })])[0].calls.map(call => call.status), ['complete', 'cancelled']);
});

test('call IDs stay scoped to their own turn and a failed call never changes a completed earlier turn', () => {
  const groups = toolHistory([begin('t'), started('a'), ended('a'), record('turn/finished', { state: 'complete' }),
    begin('next'), { ...started('a'), payload: { ...started('a').payload, turnId: 'next' } }, record('turn/finished', { state: 'failed' })]);
  assert.equal(groups.length, 2); assert.equal(groups[0].calls[0].status, 'complete');
  assert.equal(groups[1].calls[0].status, 'interrupted');
});

test('new and legacy local search records reconcile sources without another search row', () => {
  const start = started('a', 'web_search'); start.payload.arguments = { query: 'fact' };
  const end = record('turn/tool-finished', { ...start.payload, status: 'complete', summary: { sources: [{ url: 'https://example.org', title: 'Evidence' }] } });
  const records = [begin('t'), start, record('search/result', { query: 'fact', status: 'complete', sources: [{ url: 'https://example.org' }] }), end,
    record('item/output', { item: { ...call('a', 'web_search'), arguments: '{"query":"fact"}' }, tool: true }),
    record('item/output', { item: output('a', '{"ok":true,"sources":[]}'), tool: true })];
  const groups = toolHistory(records); assert.equal(groups.length, 1); assert.equal(groups[0].calls.length, 1);
  assert.equal(groups[0].calls[0].summary.sources[0].title, 'Evidence');
});

test('server search is an observed operation with only returned query/source facts', () => {
  const start = started('server-search', 'web_search'); Object.assign(start.payload, { batchId: 'server', server: true, arguments: {} });
  const end = record('turn/tool-finished', { ...start.payload, status: 'complete', summary: { sources: [] } });
  const groups = toolHistory([begin('t'), start, end,
    record('item/output', { item: { id: 'server-1', type: 'web_search_call', status: 'completed', action: { query: 'returned query' } } }),
    record('turn/finished', { state: 'complete', searchStatuses: [{ status: 'complete' }], sources: [{ url: 'https://example.org' }] })]);
  assert.equal(groups.length, 1); assert.equal(groups[0].calls.length, 1);
  assert.equal(groups[0].calls[0].arguments.query, 'returned query');
  assert.equal(groups[0].calls[0].summary.sources.length, 1);
  const legacy = toolHistory([begin('t'), record('turn/finished', { state: 'complete', searchStatuses: [{ status: 'complete' }], sources: [] })]);
  assert.deepEqual(legacy[0].calls[0].arguments, {});
});

test('legacy search/result preceding native calls is matched by query without duplicate entries', () => {
  const sources = [{ url: 'https://example.org', title: 'Evidence' }];
  const groups = toolHistory([begin('t'), record('search/result', { query: 'fact', provider: 'duckduckgo', status: 'complete', sources }),
    record('item/output', { item: { ...call('a', 'web_search'), arguments: '{"query":"fact"}' }, tool: true }),
    record('item/output', { item: output('a', JSON.stringify({ ok: true, sources })), tool: true }),
    record('turn/finished', { state: 'complete', searchStatuses: [{ status: 'complete' }] })]);
  assert.equal(groups.length, 1); assert.equal(groups[0].calls.length, 1);
  assert.equal(groups[0].calls[0].callId, 'a');
});

test('summaries contain bounded facts and error text, never full document/image payloads or credentials', () => {
  const content = 'secret document text';
  assert.deepEqual(toolSummary('get-full-file', { ok: true, path: 'a.md', output: content }), { path: 'a.md', characters: content.length });
  assert.equal(JSON.stringify(toolSummary('get-image', { ok: true, path: 'a.png', bytes: 'base64', output: 'ok' })).includes('base64'), false);
  const result = updateToolGroups([], { turnId: 't', batchId: '0', callId: 'a', name: 'get-image', arguments: { path: 'a.png', apiKey: 'secret' }, status: 'running' });
  assert.equal(JSON.stringify(result).includes('secret'), false);
  assert.equal(toolSummary('get-image', { ok: false, output: 'x'.repeat(5000) }).error.length, 2000);
  assert.deepEqual(toolSummary('web_search', { ok: false, result: { ok: false, code: 'NETWORK', sources: [] },
    output: '{"untrusted":true,"ok":false,"code":"NETWORK","sources":[]}' }), { error: 'NETWORK' });
});

test('legacy success text containing cancelled and malformed optional metadata do not break the display', () => {
  const legacy = toolHistory([begin('t'), record('item/output', { item: call('a') }),
    record('item/output', { item: output('a', 'Image read: cancelled.png.') })]);
  assert.equal(legacy[0].calls[0].status, 'complete');
  const malformed = ended('a', { sources: {}, characters: -1, path: {}, error: {}, image: 'yes' });
  assert.deepEqual(toolHistory([begin('t'), started('a'), malformed])[0].calls[0].summary, {});
});

test('per-call callbacks bracket execution in order without changing canonical tool outputs or budget', async () => {
  const facts = [];
  const executor = createToolExecutor({ vault: { readText: async path => { facts.push(`read:${path}`); return 'alpha'; } } });
  const loop = createToolLoop({ executor });
  const question = loop.beginQuestion({ allowlist: ['a.md'] });
  const calls = ['a', 'b'].map(callId => ({ callId, name: 'read-text-file', arguments: { path: 'a.md' } }));
  const result = await loop.runBatch(calls, question, {
    onCallStart: async call => facts.push(`start:${call.callId}`),
    onCallEnd: async (call, _index, result) => facts.push(`end:${call.callId}:${result.ok}`),
  });
  assert.ok(facts.indexOf('start:a') < facts.indexOf('end:a:true'));
  assert.ok(facts.indexOf('start:b') < facts.indexOf('end:b:true'));
  assert.equal(facts.filter(value => value === 'read:a.md').length, 1);
  assert.equal(question.state.reads.size, 1);
  assert.deepEqual(result.items.filter(item => item.type === 'function_call_output').map(item => item.output), Array(2).fill("<quick_ask_context>\n<context_file path=\"a.md\" content_length=\"9\" original_length=\"5\" line_numbers=\"physical\">\n1 | alpha\n</context_file>\n</quick_ask_context>"));
});

test('stopping an in-flight tool records cancellation without reading the next image or exposing image bytes', async () => {
  const controller = new AbortController(), facts = [];
  let reads = 0;
  const executor = createToolExecutor({ images: { readForSend: async ([path]) => {
    reads++; controller.abort(); return [{ path, url: 'data:image/png;base64,SECRET' }];
  } } });
  const loop = createToolLoop({ executor });
  const question = loop.beginQuestion({ model: 'gpt-5', imageAllowlist: ['a.png', 'b.png'] });
  const result = await loop.runBatch(['a', 'b'].map(id => ({ callId: id, name: 'get-image', arguments: { path: `${id}.png` } })), question, {
    signal: controller.signal,
    onCallStart: async call => facts.push(`${call.callId}:running`),
    onCallEnd: async (call, _index, result) => facts.push(`${call.callId}:${result.ok ? 'complete' : controller.signal.aborted ? 'cancelled' : 'failed'}`),
  });
  assert.ok(facts.includes('a:cancelled') && facts.includes('b:cancelled'));
  assert.equal(reads, 1);
  assert.equal(JSON.stringify(result).includes('SECRET'), false);
});

function renderTool(ctx, call, language = 'zh-CN') {
  const dom = installDom();
  ctx.after(() => dom.restore());
  let icon;
  const ui = { createEl: (parent, tag, options) => parent.createEl(tag, options), clear: element => element.empty(),
    setText: (element, value) => element.setText(value), setIcon: (_element, name) => { icon = name; } };
  const view = createToolHistoryView(document.createElement('div'), { ui, translate: (key, values) => t({ language }, key, values) });
  view.element.open = true;
  view.update({ id: 't:0', calls: [{ callId: 'c', summary: {}, ...call }] });
  const content = node => node.children?.length ? node.children.map(content).filter(Boolean).join(' ') : node.textContent;
  const [summary, body] = view.element.children;
  const fields = node => (node.children ?? []).flatMap(child => child.classList.contains('scholar-quick-ask-tool-field')
    ? [child.children.map(content).join(': ')] : fields(child));
  return { icon, line: content(summary), fields: fields(body) };
}

test('a PDF read row shows the requested range until it completes, then the pages read', ctx => {
  const call = { name: 'read-pdf-pages', arguments: { path: 'papers/book.pdf', from: 127, to: 140, as: 'text' } };
  for (const [status, label] of [['queued', '排队中'], ['running', '执行中'], ['cancelled', '已取消'], ['interrupted', '已中断']])
    assert.equal(renderTool(ctx, { ...call, status }).line, `读取 book.pdf 第 127–140 页 ${label}`);
  const done = renderTool(ctx, { ...call, status: 'complete', summary: { path: call.arguments.path, pages: [127, 128, 129, 130], imagePages: [128] } });
  assert.equal(done.icon, 'file-text');
  assert.equal(done.line, '读取 book.pdf 第 127–130 页 完成');
  assert.deepEqual(done.fields, ['路径: papers/book.pdf', '页码: 127–130', '按图片读取: 第 128 页']);
  assert.equal(renderTool(ctx, { ...call, status: 'complete', summary: { pages: [5] } }, 'en').line, 'Read book.pdf page 5 Complete');
  // Pages recorded with an empty image list were not sent.
  const pages = [{ number: 5, kind: 'text' }, { number: 6, kind: 'image', images: [] }, { number: 8, kind: 'image', images: [] }];
  const summary = toolSummary(call.name, { ok: true, path: call.arguments.path, pdf: { pages } });
  assert.deepEqual(summary, { path: call.arguments.path, pages: [5, 6, 8], omittedPages: [6, 8] });
  assert.deepEqual(renderTool(ctx, { ...call, status: 'complete', summary }).fields.slice(1), ['页码: 5–6、8', '未发送图片: 第 6、8 页，模型看不了图片']);
});

test('a PDF search row shows the whole pattern, matching pages and pages not searched', ctx => {
  const pattern = '扳手|扭矩|工具|spanner|wrench|"torque wrench"|' + 'x'.repeat(300);
  const call = { name: 'search-pdf', arguments: { path: 'papers/book.pdf', pattern } };
  assert.equal(renderTool(ctx, { ...call, status: 'running' }).line, `搜索 book.pdf “${pattern}” 执行中`);
  const done = renderTool(ctx, { ...call, status: 'complete', summary: { matches: 3, skipped: 2 } });
  assert.equal(done.line, `搜索 book.pdf “${pattern}” · 3 页匹配 完成`);
  assert.deepEqual(done.fields, ['路径: papers/book.pdf', `正则: ${pattern}`, '结果: 3 页匹配', '未搜索: 2 页没有文字']);
  assert.equal(renderTool(ctx, { ...call, status: 'running' }, 'en').fields[1], `Pattern: ${pattern}`);
});

test('a PDF search recorded with a query keeps its query label', ctx => {
  const call = { name: 'search-pdf', arguments: { path: 'papers/book.pdf', query: '中文 title' } };
  assert.equal(renderTool(ctx, { ...call, status: 'running' }).line, '搜索 book.pdf “中文 title” 执行中');
  const done = renderTool(ctx, { ...call, status: 'complete', summary: { matches: 3, skipped: 2 } });
  assert.equal(done.icon, 'file-search');
  assert.equal(done.line, '搜索 book.pdf “中文 title” · 3 页匹配 完成');
  assert.deepEqual(done.fields, ['路径: papers/book.pdf', '查询词: 中文 title', '结果: 3 页匹配', '未搜索: 2 页没有文字']);
  assert.equal(renderTool(ctx, { ...call, status: 'complete', summary: { matches: 1, skipped: 0 } }, 'en').line,
    'Search book.pdf “中文 title” · 1 matching page Complete');
});

test('PDF failures show their cause, and an image limit is not a call limit', ctx => {
  const call = { name: 'read-pdf-pages', status: 'failed', arguments: { path: 'book.pdf', from: 900, to: 900 } };
  const output = 'Page out of range. This PDF has 12 pages.';
  const failed = renderTool(ctx, { ...call, summary: toolSummary(call.name, { ok: false, output }) });
  assert.equal(failed.line, '读取 book.pdf 第 900 页 失败');
  assert.equal(failed.fields.at(-1), `错误: ${output}`);
  const limited = renderTool(ctx, { ...call, summary: toolSummary(call.name, { ok: false, output: 'x', status: 'limit' }) });
  assert.equal(limited.fields.at(-1), '错误: 这一问的图片超过上限');
});

test('PDF search failures read the same live and rebuilt from the result text', ctx => {
  const invalid = pattern => {
    try { new RegExp(pattern, 'gimu'); } catch (error) { return error.message; }
  };
  const timeout = 'Search timed out. Use a simpler pattern.';
  for (const [pattern, text, zh, en] of [
    // A pattern may contain the words that mark a cancelled call, or look like the engine's own wording.
    ['cancelled(', invalid('cancelled('), '正则写法有误：Unterminated group', 'Invalid pattern: Unterminated group'],
    ['a/gimu: \n(', invalid('a/gimu: \n('), '正则写法有误：Unterminated group', 'Invalid pattern: Unterminated group'],
    ['(.+)+#', timeout, '正则太复杂，搜索超过 2 秒，已停止', 'Pattern too complex; the search was stopped after 2 seconds'],
  ]) {
    const args = { path: 'book.pdf', pattern };
    const live = { name: 'search-pdf', arguments: args, status: 'failed',
      summary: toolSummary('search-pdf', { ok: false, path: 'book.pdf', output: text }) };
    const [{ calls: [rebuilt] }] = toolHistory([begin('t'),
      record('item/output', { item: { ...call('a', 'search-pdf'), arguments: JSON.stringify(args) } }),
      record('item/output', { item: output('a', text) })]);
    assert.equal(live.summary.error, text);
    for (const [language, reason] of [['zh-CN', `错误: ${zh}`], ['en', `Error: ${en}`]]) {
      const shown = renderTool(ctx, live, language);
      assert.equal(shown.fields.at(-1), reason);
      assert.deepEqual(renderTool(ctx, rebuilt, language), shown);
    }
  }
});

test('rebuilt PDF searches read their counts from the first line only', () => {
  const rebuild = text => toolHistory([begin('t'),
    record('item/output', { item: { ...call('a', 'search-pdf'), arguments: '{"path":"book.pdf","pattern":"q"}' } }),
    record('item/output', { item: output('a', text) })])[0].calls[0];
  for (const [text, matches, skipped] of [
    ['1 match.\nPages per matched text: 5 pages have no text 1.\np. 1: 5 pages have no text', 1, 0],
    ['201 matches, first 20 shown. 2 pages have no text and were not searched.\nPages per matched text: wrench 1, 备用 200.\np. 31: wrench', 201, 2],
    ['0 matches. 1 page has no text and was not searched.', 0, 1],
    ['0 matches.', 0, 0],
  ]) {
    const value = rebuild(text);
    assert.deepEqual(rebuild('<quick_ask_context>\n' + text + '\n</quick_ask_context>'), value);
    assert.equal(value.status, 'complete');
    assert.deepEqual(value.summary, { path: '', matches, skipped });
    assert.equal(value.arguments.pattern, 'q');
  }
  assert.equal(rebuild('Cancelled').status, 'cancelled');
});

test('PDF calls without activity records are rebuilt from their results', () => {
  const pdfCall = (id, name, input) => ({ ...call(id, name), arguments: JSON.stringify(input) });
  const [{ calls }] = toolHistory([begin('t'),
    record('item/output', { item: pdfCall('a', 'read-pdf-pages', { path: 'book.pdf', from: 1, to: 9 }) }),
    record('item/output', { item: output('a', ''), pdfs: [{ path: 'book.pdf', pages: [{ number: 1, kind: 'text' }, { number: 2, kind: 'image' }] }] }),
    record('item/output', { item: pdfCall('b', 'search-pdf', { path: 'book.pdf', query: 'q' }) }),
    record('item/output', { item: output('b', '34 matches, first 20 shown. 3 pages have no text and were not searched.\np. 1: q') }),
    record('item/output', { item: pdfCall('c', 'read-pdf-pages', { path: 'x.pdf', from: 1, to: 1 }) }),
    record('item/output', { item: output('c', 'PDF unavailable or not authorized in this session.') }),
    record('item/output', { item: pdfCall('d', 'search-pdf', { path: 'book.pdf', query: 'q' }) }),
    record('item/output', { item: output('d', 'Cancelled') })]);
  assert.deepEqual(calls.map(value => value.status), ['complete', 'complete', 'failed', 'cancelled']);
  assert.deepEqual(calls[0].summary, { path: 'book.pdf', pages: [1, 2], imagePages: [2] });
  assert.deepEqual(calls[1].summary, { path: '', matches: 34, skipped: 3 });
  // Only completed reads of the asked turn add pages to the line under the answer.
  assert.deepEqual(toolReadPages([{ turnId: 't', calls }], 't'), [{ path: 'book.pdf', content: 'pages', pages: [1, 2] }]);
  assert.deepEqual(toolReadPages([{ turnId: 't', calls }], 'other'), []);
});

test('a region read rebuilt without activity records names its page without crediting it', ctx => {
  const args = { path: 'papers/book.pdf', region: 'p8-r2' };
  const [group] = toolHistory([begin('t'),
    record('item/output', { item: { ...call('a', 'read-pdf-region'), arguments: JSON.stringify(args) } }),
    record('item/output', { item: output('a', ''), pdfs: [{ path: args.path, content: 'region', pages: [{ number: 8 }] }] })]);
  assert.deepEqual(toolReadPages([group], 't'), []);
  const done = renderTool(ctx, group.calls[0]);
  assert.equal(done.line, '读取 book.pdf 第 8 页截图 完成');
  assert.deepEqual(done.fields, ['路径: papers/book.pdf', '页码: 8', '结果: 图片读取成功']);
  assert.deepEqual(group.calls[0].summary, { path: args.path, image: true });
});

// The same call as the sidebar shows it live and as it is read back after a restart.
function regionCalls(status, value, region = 'p8-r2') {
  const base = { turnId: 't', batchId: 'local-0', callId: 'a', name: 'read-pdf-region',
    arguments: { path: 'papers/book.pdf', region } };
  const activity = { ...base, status, ...(value && { summary: toolSummary(base.name, value) }) };
  const live = updateToolGroups([], activity).group.calls[0];
  const pending = ['queued', 'running'].includes(status);
  const [{ calls: [replayed] }] = toolHistory([begin('t'), record('turn/tool-started', { ...base, status: 'running' }),
    record(pending ? 'turn/tool-started' : 'turn/tool-finished', activity)], { runningTurnIds: new Set(['t']) });
  return [live, replayed];
}

test('a region read names what was looked at, live and after a restart', ctx => {
  const seen = (caption, page = 8) => ({ ok: true, path: 'papers/book.pdf', region: { page, region: `p${page}-r2`, ...caption } });
  for (const [caption, zh, en] of [
    [{ type: 'figure', labels: ['4'] }, '图 4', 'Figure 4'],
    [{ type: 'table', labels: ['IV'] }, '表 IV', 'Table IV'],
    [{ type: 'formula', labels: ['10'] }, '公式 (10)', 'Formula (10)'],
    [{ type: 'formula', labels: ['10'] }, '公式 (10)', 'Formula (10)'],
    [{ type: 'formula', labels: ['10', '11'] }, '公式 (10)–(11)', 'Formulas (10)–(11)'],
    [{ type: 'figure' }, '插图', 'figure'],
    [{ type: 'table', labels: [] }, '表格', 'table'],
    [{ type: 'formula' }, '公式', 'formula'],
    [{ type: 'paragraph' }, '段落', 'paragraph'],
  ]) for (const value of regionCalls('complete', seen(caption))) {
    const shown = renderTool(ctx, value);
    assert.equal(shown.icon, 'file-text');
    assert.equal(shown.line, `读取 book.pdf 第 8 页${zh} 完成`);
    assert.deepEqual(shown.fields, ['路径: papers/book.pdf', '页码: 8', `区域: ${zh}`, '结果: 图片读取成功']);
    assert.equal(renderTool(ctx, value, 'en').line, `Read book.pdf page 8, ${en} Complete`);
  }
});

test('a region read without a caption yet shows its page in every state', ctx => {
  const failure = { ok: false, path: 'papers/book.pdf', output: 'Region not found. Use a region ID from the page text.' };
  for (const [status, value, zh, en] of [
    ['queued', null, '排队中', 'Queued'], ['running', null, '执行中', 'Running'],
    ['failed', failure, '失败', 'Failed'], ['cancelled', { ...failure, output: 'Cancelled' }, '已取消', 'Cancelled'],
    ['interrupted', null, '已中断', 'Interrupted'],
  ]) for (const call of regionCalls(status, value)) {
    assert.equal(renderTool(ctx, call).line, `读取 book.pdf 第 8 页截图 ${zh}`);
    assert.equal(renderTool(ctx, call, 'en').line, `Read book.pdf page 8, image ${en}`);
    assert.doesNotMatch(JSON.stringify(renderTool(ctx, call)), /r2/);
  }
  // Only a made-up ID, which names no page, is shown as the model wrote it.
  for (const call of regionCalls('failed', failure, 'figure-4')) {
    const shown = renderTool(ctx, call);
    assert.equal(shown.line, '读取 book.pdf 失败');
    assert.deepEqual(shown.fields, ['路径: papers/book.pdf', '区域: figure-4', `错误: ${failure.output}`]);
  }
  for (const call of regionCalls('failed', { ...failure, status: 'limit' }))
    assert.equal(renderTool(ctx, call, 'en').fields.at(-1), 'Error: Too many images for one question');
});

test('the note about removed PDF images fits whole pages and regions', () => {
  const note = (language, count) => {
    let text;
    renderRemovedPages(null, count, { ui: { createEl: (_parent, _tag, options) => { text = options.text; } }, translate: (key, values) => t({ language }, key, values) });
    return text;
  };
  assert.equal(note('zh-CN', 1), '较早的 1 张 PDF 图片已移出上下文，需要时会重新读取');
  assert.equal(note('zh-CN', 3), '较早的 3 张 PDF 图片已移出上下文，需要时会重新读取');
  assert.equal(note('en', 1), '1 earlier PDF image was removed from context and will be read again when needed.');
  assert.equal(note('en', 3), '3 earlier PDF images were removed from context and will be read again when needed.');
});

test('a percent crop shows the requested page and box before and after completion', ctx => {
  const base = { turnId: 't', batchId: 'local-0', callId: 'a', name: 'read-pdf-region',
    arguments: { path: 'papers/book.pdf', page: 8, box: [0, 2.5, 50, 100], region: null } };
  const live = updateToolGroups([], { ...base, status: 'running' }).group.calls[0];
  const [group] = toolHistory([begin('t'), record('turn/tool-started', { ...base, status: 'running' }),
    record('turn/tool-finished', { ...base, status: 'complete', summary: { page: 8, region: 'p8-r1', image: true } })]);
  for (const call of [live, group.calls[0]]) {
    const shown = renderTool(ctx, call);
    assert.match(shown.line, /读取 book.pdf 第 8 页截图/);
    assert.deepEqual(shown.fields.slice(0, 3), ['路径: papers/book.pdf', '页码: 8', '区域: 0%, 2.5%, 50%, 100%']);
  }
});

test('file history uses the same display and raw character count with either tool name', ctx => {
  const restored = (name, text) => toolHistory([begin('t'),
    record('item/output', { item: { ...call('a', name), arguments: '{"path":"a/b/c.md"}' } }),
    record('item/output', { item: output('a', text) })])[0].calls[0];
  const old = restored('get-full-file', 'alpha');
  const current = restored('read-text-file', '<quick_ask_context>\n<context_file path="a/b/c.md" content_length="9" original_length="5" line_numbers="physical">\n1 | alpha\n</context_file>\n</quick_ask_context>');
  assert.deepEqual(current.summary, { characters: 5 });
  assert.deepEqual(renderTool(ctx, current), renderTool(ctx, old));
});
