// quick-ask-suite: portable
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { QuickAskSessionStore, parseLog, replayRecords, isWritableSession } = require('../src/quick-ask/sessions');
const { NEUTRAL_HISTORY, declaration, encodeItem, decodeItem, sessionViews } = require('../src/quick-ask/session-format');
const { createConversation } = require('../src/quick-ask/conversation');
const { protocolFor, messageText } = require('../src/quick-ask/protocol');
const { createContextTracker } = require('../src/quick-ask/tracking');
const { buildExport, planImport, serializeLog, createPreservedCopy } = require('../src/quick-ask/portability');
const { conversationFromRecords } = require('../src/quick-ask/conversation-messages');
const { historyPageStart } = require('../src/quick-ask/history-window');
const { prepareExploration } = require('../src/quick-ask/selection-transfer');
const { renderTurn } = require('../src/quick-ask/prompt-renderer');
const { citedAnswer } = require('../src/quick-ask/web-search');
const { buildGeminiSearchBody } = require('../src/quick-ask/gemini-search');

const config = { baseUrl:'https://example.test/v1', model:'gpt-5', secretId:'test', contextWindowTokens:null };
const draft = { version:1, composer:'ask', pending:{ files:[], selections:[] }, images:[] };
const id = 'history';
const jsonl = values => values.map(v => JSON.stringify(v) + '\n').join('');
const line = (seq, kind, payload) => ({ seq, kind, payload });
const header = (settings = config) => ({ kind:'header', sessionId:id, config:settings,
  ...(settings.protocol ? { schemaVersion: settings.protocol === 'responses' ? 1 : 2 } : {}) });
const legacy = settings => jsonl([header(settings)]);
const copy = value => JSON.parse(JSON.stringify(value));
const scheduler = { now: () => 123, delay: (ms, f) => setTimeout(f,ms), cancelDelay:clearTimeout,
  frame: f => setTimeout(f,0), cancelFrame:clearTimeout };

function fixture(text, respond = null, images = null) {
  const files = new Map(), requests = [], commits = [];
  const adapter = {
    exists: async key => files.has(key), mkdir: async () => {}, read: async key => files.get(key),
    list: async () => ({ files:[...files.keys()].filter(p => p.endsWith('.jsonl')) }),
    write: async (key,value) => files.set(key,value),
    append: async (key,value) => files.set(key, files.get(key) + value),
    process: async (key,update) => files.set(key,update(files.get(key))),
  };
  const store = new QuickAskSessionStore({ pluginData:{ dataAdapter:adapter }, scheduler, onCommitted: sid => commits.push(sid) });
  const path = store.adapterPathFor(id);
  if (text) files.set(path,text);
  const vault = { normalizePath: p => p, resolveRole: () => 'markdown' };
  const tracker = createContextTracker({ vault });
  const runtime = createConversation({ sessionStore:store, tracker, getSettings:()=>({ quickAsk:config }),
    environment:{ vault,scheduler,images: images ?? { readForSend:async paths=>paths.map(path=>({ path, sha256:'a'.repeat(64), size:3, url:'data:image/png;base64,YWJj' })) },secrets:{resolve:()=> 'fixture'}, network:{
      async fetch(_, {body}) {
        requests.push(body);
        if (respond) return respond(requests.length, JSON.parse(body));
        return { status:200, body: [
          'event: response.created\ndata: {"response":{"id":"ok"}}\n\n',
          'event: response.completed\ndata: {"response":{"id":"ok","output":[{"type":"message","role":"assistant","content":[{"type":"output_text","text":"ok"}]}]}}\n\n',
        ] };
      },
    } } });
  return { store, files, path, adapter, runtime, tracker, requests, commits, text: () => files.get(path) };
}

test('a missing protocol defaults to Responses and only a preflighted start upgrades a legacy log', async () => {
  const f = fixture(legacy());
  const { runtime, store } = f;
  await runtime.load(id);
  assert.equal(f.text(), legacy());
  assert.equal((await runtime.send(id,'q',{images:['../bad.png']})).status, 'failed');
  assert.equal((await runtime.send(id,'q',{rendererVersion:0})).status,'failed');
  await store.rename(id,'untouched');
  await store.append(id,'context/file-removed',{path:'a.md',wasSent:false});
  await store.append(id,'compaction/start',{});
  await runtime.recover(id);
  assert.equal((await runtime.configure(id,{systemPrompt:'updated'})).status,'committed');
  const before = f.text();
  assert.equal(parseLog(before).version,3);
  assert.ok(!before.includes(NEUTRAL_HISTORY));
  assert.equal((await runtime.send(id,'ask',{editDraft:draft})).status,'complete');
  assert.ok(f.text().startsWith(before));
  const lines = parseLog(f.text()).records.slice(parseLog(before).nextSeq);
  assert.deepEqual(lines.slice(0,2).map(r => r.kind), ['session/features','turn/started']);
  assert.deepEqual(lines[0].payload,{features:[NEUTRAL_HISTORY],minVersion:'1.2.0'});
  assert.deepEqual(lines.find(r=>r.kind==='history/input').payload.event.blocks.map(u=>u.purpose),['searchState','question']);
  assert.equal((await runtime.withdraw(id)).status,'committed');
  assert.deepEqual(runtime.stateFor(id).items,[]);
  assert.deepEqual(runtime.stateFor(id).restoredDraft,draft);
  assert.equal((await runtime.send(id,'again')).status,'complete');
  assert.equal(parseLog(f.text()).records.filter(r=>r.kind==='session/features').length,1);
});

test('a 1.1.x GPT-6 session upgrades on send and replays the effort update in the same prefix', async () => {
  const options = { ...config, protocol: 'responses', baseUrl: 'https://api.openai.com/v1', model: 'gpt-6.2-sol' };
  const wire = protocolFor(options);
  const before = jsonl([
    header(options),
    line(0, 'turn/started', { turnId: 'old', question: 'First', config: options, reasoningEffort: 'high', reasoningAnchor: 'high' }),
    line(1, 'turn/accepted', { turnId: 'old' }),
    line(2, 'item/input', { item: wire.userMessage('First') }),
    line(3, 'item/output', { item: wire.assistantMessage('Answer') }),
    line(4, 'turn/finished', { turnId: 'old', state: 'complete', text: 'Answer' }),
  ]);
  const f = fixture(before);
  await f.runtime.load(id);
  f.runtime.setReasoningEffort(id, 'low');
  assert.equal(f.text(), before);
  assert.equal((await f.runtime.send(id, 'Second')).status, 'complete');
  assert.ok(f.text().startsWith(before));
  const added = parseLog(f.text()).records.slice(5);
  assert.equal(added[0].kind, 'session/features');
  assert.ok(added[0].payload.features.includes(NEUTRAL_HISTORY));
  const [update] = added.find(r => r.kind === 'history/input').payload.event.blocks;
  assert.equal(update.kind, 'effort');
  assert.equal(update.effort, 'low');
  const first = JSON.parse(f.requests[0]);
  assert.equal(first.reasoning.effort, 'high');
  assert.deepEqual(first.input.filter(item => item.type === 'configuration_update'),
    [{ type: 'configuration_update', reasoning: { effort: 'low' } }]);

  const reopened = fixture(f.text());
  await reopened.runtime.load(id);
  assert.equal(reopened.runtime.reasoningEffort(id), 'low');
  assert.equal((await reopened.runtime.send(id, 'Third')).status, 'complete');
  const next = JSON.parse(reopened.requests[0]);
  assert.deepEqual(next.reasoning, first.reasoning);
  assert.deepEqual(next.input.slice(0, first.input.length), first.input);
  assert.equal(next.input.filter(item => item.type === 'configuration_update').length, 1);
});

test('preflight rejects oversized input before any format change', async () => {
  const before = legacy({ ...config, protocol:'chat-completions',contextWindowTokens:17000 });
  const f = fixture(before);
  await f.runtime.load(id);
  const result = await f.runtime.send(id,'test '.repeat(20000));
  assert.ok(result.blocked);
  assert.equal(f.text(),before);
  assert.equal(f.requests.length,0);
});

test('a first continuation detects concurrent edits and failed process, then repairs torn declarations once', async () => {
  const f = fixture(legacy() + '{"seq":0,"kind":');
  const start = () => f.store.append(id,'turn/started',{turnId:'next'});
  const process = f.adapter.process;
  f.adapter.process = async () => { throw Error('disk full'); };
  await assert.rejects(start(),/disk full/);
  assert.equal(f.commits.length,0);
  assert.equal(parseLog(f.text()).tornTail,true);
  f.adapter.process = async (key,update) => {
    f.files.set(key,legacy() + jsonl([line(0,'session/renamed',{title:'external'})]));
    return process(key,update);
  };
  await assert.rejects(start(),/changed/);
  assert.equal(parseLog(f.text()).title,'external');
  f.adapter.process = process;
  f.files.set(f.path,f.text() + '{"seq":1');
  const both = await Promise.allSettled([start(),start()]);
  assert.deepEqual(both.map(x=>x.status),['fulfilled','rejected']);
  assert.equal(f.commits.length,1);
  assert.deepEqual(parseLog(f.text()).records.map(r=>r.seq),[0,1,2]);
  const torn = fixture(legacy() + jsonl([declaration(0)]) + '{"seq":1,');
  await torn.store.append(id,'turn/started',{turnId:'again'});
  assert.deepEqual(parseLog(torn.text()).records.map(r=>r.kind),['session/features','turn/started']);
});

test('unknown features are never rewritten, including a declaration arriving during upgrade', async () => {
  const f = fixture(legacy());
  const future = line(0,'session/features',{features:['future'],minVersion:'2.0'});
  const raw = legacy() + jsonl([future,line(1,'future/event',{position:0})]);
  f.adapter.process = async (key,update) => { f.files.set(key,raw); update(raw); };
  await assert.rejects(f.store.append(id,'turn/started',{}),/changed/);
  assert.equal(f.text(),raw);
  const log = parseLog(raw);
  assert.ok(!isWritableSession(log));
  const exported = buildExport({sessions:[{ id,...log }]}).sessions[0];
  assert.deepEqual(exported.records,log.records);
  await f.store.importSession({...exported,id:'foreign',title:'collision'});
  assert.deepEqual((await f.store.readLog('foreign')).records,log.records);
});

for (const protocol of ['responses','chat-completions']) {
  test(protocol + ' mixed history, physical mirror and neutral export with a collision', async () => {
    const options = { ...config,protocol }, wire = protocolFor(options);
    const old = legacy(options) + jsonl([line(0,'item/input',{item:wire.userMessage('legacy')})]);
    const f = fixture(old);
    const mirror = new Map(), writes = [], appends = [];
    const vault = { readText:async p=>mirror.get(p),writeText:async (p,s)=>{writes.push(s); mirror.set(p,s);},
      appendText:async (p,s)=>{appends.push(s); mirror.set(p,mirror.get(p)+s);} };
    const backup = createPreservedCopy({ vault,getSettings:()=>({preservedCopy:{enabled:true,directory:'backup'}}) });
    const sync = async () => backup.syncSession({id,...await f.store.readLog(id)});
    await sync();
    f.store.onCommitted = sync;
    const append = (kind,payload) => f.store.append(id,kind,payload);
    await append('turn/started',{turnId:'second',config:{...options,secretValue:'never-save'}});
    assert.deepEqual(appends[0].trim().split('\n').map(s=>JSON.parse(s).kind),['session/features','turn/started']);
    await append('item/input',{items:[wire.userMessage('now')]});
    await append('item/output',{item:wire.assistantMessage('answer')});
    await append('turn/finished',{turnId:'second',config:{...options,apiKey:'never-save'}});
    const key = backup.backupPaths().sessions+'/'+id+'.jsonl';
    assert.equal(writes.length,1);
    assert.ok(f.text().startsWith(old));
    assert.doesNotMatch(f.text(), /never-save/);
    assert.equal(mirror.get(key),serializeLog(parseLog(old).header,parseLog(f.text()).records));
    await f.store.commitEdit(id,'session/configured',{config:{...options,secret:'never-save'},portable:false});
    const log = parseLog(f.text());
    assert.equal(log.version, protocol==='responses'?3:4);
    assert.equal(writes.length,2);
    assert.equal(mirror.get(key),serializeLog(log.header,log.records));
    const before = f.text();
    const [exported] = buildExport({ sessions:[{id,...log}] }).sessions;
    assert.equal(f.text(),before);
    assert.equal(exported.records[0].kind,'session/features');
    assert.deepEqual(exported.records.map(r=>r.seq),exported.records.map((_,i)=>i));
    const eventKinds = records => records.filter(r=>r.payload.event).map(r=>r.kind);
    assert.deepEqual(eventKinds(log.records),['history/input','history/output']);
    assert.deepEqual(eventKinds(parseLog(mirror.get(key)).records),eventKinds(log.records));
    assert.deepEqual(eventKinds(exported.records),['history/input','history/input','history/output']);
    assert.equal(exported.records[1].payload.event.kind,'input');
    assert.equal(exported.records[3].payload.event.kind,'input');
    assert.ok(exported.records[1].payload.event.blocks);
    for (const {payload} of [...log.records,...exported.records].filter(r=>r.payload.event)) {
      assert.ok(!Object.hasOwn(payload,'items') && !Object.hasOwn(payload,'item'));
    }
    const [plan] = planImport({ localIds:[id],backupSessions:[exported] });
    f.store.onCommitted = null;
    await f.store.importSession({...exported,...plan});
    const imported = await f.store.readLog(plan.id);
    assert.equal(f.text(),before);
    assert.equal(imported.header.sessionId,plan.id);
    assert.deepEqual(eventKinds(imported.records),eventKinds(exported.records));
    assert.deepEqual(replayRecords(imported).filter(r=>r.kind.startsWith('item/')).map(r=>r.kind),
      ['item/input','item/input','item/output']);
    assert.deepEqual((await f.runtime.load(plan.id)).state.items.map(messageText),['legacy','now','answer']);
    for (const [name, source] of [['old',parseLog(old)],['mixed',log]]) {
      await f.store.importSession({ id:name,header:source.header,records:source.records,title:source.title });
      assert.deepEqual((await f.runtime.load(name)).state.items.map(messageText),name==='old'?['legacy']:['legacy','now','answer']);
    }
  });
}

test('an opaque Responses tool_result reopens and replays unchanged', async () => {
  const f = fixture();
  await f.store.createSession({ id, config });
  await f.store.append(id, 'item/output', { item: { type: 'vendor_item', data: 'opaque' } });
  const old = fixture(f.text().replace('"vendor_item"', '"tool_result"'));
  await old.runtime.load(id);
  assert.equal((await old.runtime.send(id, 'next')).status, 'complete');
  assert.deepEqual(JSON.parse(old.requests[0]).input.find(item => item.type === 'tool_result'),
    { type: 'tool_result', data: 'opaque' });
});

test('only non-reconstructible items carry replay, and contradictions block requests', async () => {
  const message = protocolFor(config).assistantMessage('answer');
  assert.equal(encodeItem(message,config).replay,undefined);
  const opaque = { id:'msg',...message,phase:'final_answer' };
  const encoded = encodeItem(opaque,config);
  assert.deepEqual(decodeItem(copy(encoded),config),opaque);
  assert.deepEqual(encoded.replay.fields, { id:'msg', phase:'final_answer' });
  assert.equal(encodeItem({role:'assistant',type:'message',content:message.content},config).replay,undefined);
  for (const key of ['baseUrl','secretId','model','protocol'])
    assert.throws(()=>decodeItem(encoded,{...config,[key]:'other'}),/Invalid/);
  const f = fixture();
  await f.store.createSession({id,config});
  await f.store.append(id,'item/output',{item:opaque});
  const parsed = parseLog(f.text());
  const { runtime } = f;
  await runtime.load(id);
  for (const tamper of [u=>u.replay.v++, u=>u.replay.origin.model='wrong',u=>u.parts[0].text=42,
    u=>u.replay.fields.content=[],u=>delete u.replay.fields]) {
    const records = copy(parsed.records);
    tamper(records[1].payload.event.blocks[0]);
    f.files.set(f.path,jsonl([parsed.header,...records]));
    await assert.rejects(runtime.load(id));
    assert.equal((await runtime.send(id,'blocked')).status,'read-only');
    assert.equal(f.requests.length,0);
  }
  assert.throws(()=>sessionViews(parsed.header,parsed.records.slice(1)),/Invalid/);
});

test('display slots never grant access, change prices or overwrite accepted batch indices', async () => {
  const wire = protocolFor(config);
  const transfer = prepareExploration({ path:'note.md',turns:[{quote:'q',question:null,answer:'a'}] },'q');
  const items = [{type:'configuration_update',reasoning:{effort:'high'}},wire.userMessage('search'),
    wire.userMessage(transfer.text),wire.userMessage('ask')];
  const f = fixture();
  await f.store.createSession({id,config});
  await f.store.append(id,'turn/started',{turnId:'t',editDraft:draft});
  await f.store.append(id,'item/input',{ items,searchState:{index:1,enabled:true},images:['a.png'],
    explorations:[{index:2,path:transfer.path,turns:transfer.turns}] });
  await f.store.append(id,'turn/finished',{turnId:'t'});
  const {state} = await f.runtime.load(id);
  const price = state.lastOccupancy;
  const log = parseLog(f.text()), p = log.records[2].payload;
  assert.deepEqual(p.event.blocks.map(u=>u.purpose),[undefined,'searchState','exploration','question']);
  assert.ok(!Object.hasOwn(p,'items'));
  // Preview builds wrote a legacy display copy alongside the input event.
  log.records[2].kind = 'item/input';
  p.items = [wire.userMessage('wrong'.repeat(1000))];
  f.files.set(f.path,jsonl([log.header,...log.records]));
  const reopened = fixture(f.text());
  const loaded = await reopened.runtime.load(id);
  assert.deepEqual(loaded.state.items,items);
  assert.deepEqual(loaded.state.lastOccupancy,price);
  assert.equal(loaded.state.searchStates.get(loaded.state.items[1]),true);
  assert.deepEqual(reopened.tracker.allowlist(),['note.md']);
  assert.equal(loaded.state.authorizedImagePaths.has('a.png'),true);
  assert.equal((await reopened.runtime.withdraw(id)).draft.pending.explorations[0].text,transfer.text);
  assert.deepEqual(reopened.tracker.allowlist(),[]);
  assert.equal(reopened.runtime.stateFor(id).authorizedImagePaths.size,0);
  // A plausible transfer in the display copy cannot authorize its path.
  p.items = items;
  p.event.blocks[2].parts[0].text = 'plain text';
  const forged = fixture(jsonl([log.header,...log.records]));
  await forged.runtime.load(id);
  assert.deepEqual(forged.tracker.allowlist(),[]);
});

test('cuts survive multiple portable switches, consecutive omissions and later unknown items', async () => {
  const f = fixture(), options = { ...config,protocol:'responses' };
  await f.store.createSession({id,config:options});
  const add = (kind,payload) => f.store.append(id,kind,payload);
  const change = model => f.store.commitEdit(id,'session/configured',{config:{...options,model},portable:true});
  const checkpoint = async to => {
    const range = {from:0,to};
    const fields = {range,shadowedIds:Array.from({length:to+1},(_,i)=>'item-'+i)};
    await add('compaction/start',fields);
    await add('compaction/checkpoint',{...fields,checkpoint:{framed:'summary'}});
    await add('compaction/end',{ok:true,range});
  };
  const input = text => protocolFor(config).userMessage(text);
  await add('item/input',{items:[input('')],images:['image.png']});
  await add('item/input',{item:input('old')});
  for (const type of ['reasoning','configuration_update','compaction','web_search_call'])
    await add('item/output',{item:{type,id:type}});
  await add('item/output',{item:{type:'future'}});
  await change('second');
  await checkpoint(0);
  await add('item/output',{item:{type:'reasoning',id:'new'}});
  await change('m');
  await checkpoint(1);
  await add('item/input',{item:input('tail')});
  const log = parseLog(f.text());
  const brackets = log.records.filter(r=>r.kind.startsWith('compaction/'));
  assert.deepEqual(brackets.map(r=>r.payload.boundary),[6,6,6,8,8,8].map(event=>({event,through:1})));
  assert.deepEqual(brackets[4].payload.shadowedIds,['item-0','item-1']);
  assert.deepEqual((await f.runtime.load(id)).state.compactedItems,[input('tail')]);
  brackets[4].payload.boundary.event--;
  assert.throws(()=>replayRecords(log),/Invalid/);
});

test('only a complete successful bracket activates the opaque replacement', async () => {
  const f = fixture();
  await f.store.createSession({id,config});
  const add = (kind,payload) => f.store.append(id,kind,payload);
  const range = {from:0,to:0};
  const providerOutput = [{type:'compaction',encrypted_content:'opaque'}];
  await add('item/input',{item:protocolFor(config).userMessage('old')});
  await add('compaction/start',{range});
  await add('compaction/checkpoint',{range,checkpoint:{providerOutput},providerOutput});
  const record = parseLog(f.text()).records.at(-1);
  assert.deepEqual(record.payload.official.fields.output[0],providerOutput[0]);
  assert.ok(!record.payload.providerOutput && !record.payload.checkpoint.providerOutput);
  assert.equal((await f.runtime.load(id)).state.compactedSurface,null);
  await add('compaction/end',{ok:true,range});
  await add('compaction/start',{range});
  await add('compaction/checkpoint',{range,checkpoint:{framed:'discard'}});
  await add('compaction/end',{ok:false,range});
  const {state} = await f.runtime.load(id);
  assert.deepEqual(state.compactedSurface.providerOutput,providerOutput);
  assert.deepEqual(state.compactedSurface.checkpoint.providerOutput,providerOutput);
});

test('UTF-16 selection offsets and UTF-8 Gemini grounding parts survive serialization', () => {
  const additions = [{ kind:'file',path:'n.md',text:'😀a 汉' },
    { kind:'selection',path:'n.md',from:4,to:5,text:'汉',startLine:1,startColumn:4,lineOrigin:'current' }];
  const items = renderTurn({mutations:additions,question:'look',rendererVersion:6});
  const log = parseLog(legacy() + jsonl([line(0,'turn/started',{turnId:'t',additions,rendererVersion:6}),
    line(1,'item/input',{items})]));
  const exported = buildExport({sessions:[{id,...log}]}).sessions[0];
  assert.equal(exported.records[2].payload.event.blocks[0].purpose,'context');
  assert.deepEqual(replayRecords(copy(exported))[1].payload.additions,additions);
  const cfg = {...config,model:'gemini-3-flash',protocol:'chat-completions'};
  const native = {role:'assistant',content:'汉🌍',extra_content:{google:{
    nativeContent:{role:'model',parts:[{thought:true,text:'think'},{text:'汉🌍',thoughtSignature:'s'}]},
    groundingMetadata:{groundingChunks:[{web:{uri:'https://example.org'}}],groundingSupports:[
      {segment:{partIndex:1,startIndex:3,endIndex:7,text:'🌍'},groundingChunkIndices:[0]}]},
    finishReason:'STOP'},other:'kept'}};
  const restored = decodeItem(copy(encodeItem(native,cfg)),cfg);
  const body = m => buildGeminiSearchBody({model:cfg.model,messages:[m]});
  assert.equal(JSON.stringify(body(restored)),JSON.stringify(body(native)));
  assert.equal(citedAnswer(native.content,[restored]),'汉🌍[1](https://example.org/)');
});

test('tool activity, process, usage and the display window retain their own coordinates', async () => {
  const f = fixture();
  await f.store.createSession({id,config});
  const add = (kind,payload) => f.store.append(id,kind,payload);
  for (let i=0;i<10;i++) {
    const turnId = 't'+i;
    await add('turn/started',{turnId,editDraft:draft,processVersion:1});
    await add('item/input',{items:[protocolFor(config).userMessage('question '+i)]});
    if (i===8) {
      const call = {turnId,batchId:'local',callId:'a',name:'get-full-file',arguments:{path:'a.md'}};
      await add('turn/tool-started',{...call,status:'running'});
      await add('turn/process',{turnId,version:1,steps:[{kind:'tool',id:'step-0',order:0,groupId:'t8:local',callId:'a'}]});
      await add('turn/tool-finished',{...call,status:'complete',summary:{characters:10}});
    }
    await add('item/output',{item:protocolFor(config).assistantMessage('answer')});
    await add('turn/usage',{source:'stream',attemptId:'one',usage:{total_tokens:1}});
    await add('turn/finished',{turnId,text:'answer',usageSamples:[{source:'terminal',attemptId:'one',usage:{total_tokens:4}}]});
  }
  await f.runtime.load(id);
  await f.runtime.withdraw(id);
  const {state,parsed} = await f.runtime.load(id);
  assert.equal(state.sessionUsage.total(),40);
  assert.equal(state.items.length,18);
  const messages = conversationFromRecords(parsed.records);
  assert.equal(messages[historyPageStart(messages)].text,'question 1');
  assert.equal(messages.find(m=>m.kind==='process').steps[0].call.summary.characters,10);
  assert.equal(parsed.nextSeq,parseLog(f.text()).nextSeq);
  assert.ok(parsed.records.length < parsed.nextSeq);
});

test('corrupt new fields never fall back to display or permit any repair or edit', async () => {
  const wire = protocolFor(config);
  const payload = { event:{kind:'input',origin:{...config,protocol:'responses'},blocks:null},
    items:[wire.userMessage('display only')] };
  for (const invalid of [
    line(1,'item/input',payload),
    line(1,'history/input',payload),
    line(1,'history/input',{items:payload.items}),
    line(1,'history/input',{event:{...payload.event,kind:'assistant',blocks:[]}}),
    line(1,'turn/started',{config:{...config,protocol:'chat-completions'}}),
    line(1,'session/configured',{config:{...config,protocol:'chat-completions'}}),
    line(1,'item/output',{layout:'item',units:[encodeItem({type:'future'},{...config,model:'other'})]}),
  ]) {
    const text = legacy()+jsonl([declaration(0),invalid])+'{"seq":2';
    const f = fixture(text);
    await assert.rejects(f.runtime.load(id));
    await assert.rejects(f.store.rename(id,'changed'));
    await assert.rejects(f.store.append(id,'context/file-removed',{path:'a.md'}));
    await assert.rejects(f.store.commitEdit(id,'session/configured',{config}));
    assert.equal(f.text(),text);
  }
});

test('future envelopes are display-only and an unknown snapshot cannot be silently stripped', async () => {
  const future = line(0,'session/features',{features:['future'],minVersion:'1.3.0'});
  const records = [future,line(1,'item/input',{layout:'future',units:[{replay:{v:2}}],
    items:[{role:'user',content:'display'}],images:['private.png']})];
  const f = fixture(legacy()+jsonl(records));
  const {state,parsed} = await f.runtime.load(id);
  assert.equal(state.readOnly,true);
  assert.equal(state.authorizedImagePaths.size,0);
  assert.equal(conversationFromRecords(parsed.records)[0].text,'display');
  assert.equal((await f.runtime.send(id,'blocked')).status,'read-only');
  records.push(line(2,'turn/started',{config:{...config,futureMode:true}}));
  const source = {id:'unknown',header:header(),records};
  assert.throws(()=>buildExport({sessions:[source]}),/unknown/);
  await assert.rejects(f.store.importSession(source),/unknown/);
});

test('manual compaction after withdrawal records the current cut without changing effective ownership', async () => {
  const f = fixture();
  await f.store.createSession({id,config});
  await f.store.append(id,'item/input',{item:protocolFor(config).userMessage('kept')});
  await f.store.append(id,'turn/started',{turnId:'removed'});
  await f.store.append(id,'turn/finished',{turnId:'removed'});
  await f.store.commitEdit(id,'session/withdrawn',{turnId:'removed',draft});
  for (const kind of ['compaction/start','compaction/checkpoint','compaction/end'])
    await f.store.append(id,kind,{range:{from:0,to:0},ok:true,checkpoint:{framed:'summary'}});
  assert.deepEqual(parseLog(f.text()).records.slice(-3).map(r=>r.payload.boundary),Array(3).fill({event:1,through:1}));
  assert.equal((await f.runtime.load(id)).state.compactedSurface,null);
});

async function afterWithdrawal(count = 1) {
  const f = fixture(legacy({...config,baseUrl:'https://api.openai.com/v1'}));
  await f.runtime.load(id);
  const turns = [];
  for (const question of ['earlier '.repeat(1000),'keep',...Array(count).fill('withdraw')]) {
    const result = await f.runtime.send(id,question,{editDraft:draft});
    assert.equal(result.status,'complete');
    turns.push(result.turnId);
  }
  for (let i=0;i<count;i++) assert.equal((await f.runtime.withdraw(id)).status,'committed');
  await f.store.rename(id,'renamed');
  f.requests.length = 0;
  return {...f,owner:turns[1]};
}

function checkOwner(log, owner) {
  const bracket = log.records.filter(r=>r.kind.startsWith('compaction/'));
  assert.deepEqual(bracket.map(r=>r.kind),['compaction/start','compaction/checkpoint','compaction/end']);
  assert.deepEqual(bracket.map(r=>r.payload.turnId),[owner,owner,owner]);
}

test('manual compaction after withdrawal survives reload, export, import and the preserved copy', async () => {
  const f = await afterWithdrawal();
  const result = await f.runtime.compactNow(id);
  assert.equal(result.status,'committed');
  assert.equal(f.requests.length,1);
  assert.match(f.requests[0],/Produce one consolidated checkpoint/);
  assert.doesNotMatch(f.requests[0],/withdraw/);
  const log = {id,...parseLog(f.text())};
  checkOwner(log,f.owner);
  let mirror;
  const backup = createPreservedCopy({vault:{readText:async()=>null,writeText:async(_,text)=>{mirror=text;}},
    getSettings:()=>({preservedCopy:{enabled:true,directory:'backup'}})});
  await backup.syncSession(log);
  checkOwner(parseLog(mirror),f.owner);
  const imported = fixture();
  await imported.store.importSession(buildExport({sessions:[log]}).sessions[0]);
  checkOwner(parseLog(imported.text()),f.owner);
  const reopened = fixture(f.text());
  for (const copy of [f,reopened,imported]) {
    const state = copy === f ? f.runtime.stateFor(id) : (await copy.runtime.load(id)).state;
    assert.deepEqual(state.compactedSurface,result.checkpoint);
    assert.deepEqual(state.compactedItems.map(messageText),['keep','ok']);
    assert.equal((await copy.runtime.send(id,'latest')).status,'complete');
    assert.match(copy.requests.at(-1),/compacted-summary.*keep.*latest/);
    assert.doesNotMatch(copy.requests.at(-1),/earlier earlier|withdraw/);
    assert.equal(copy.requests.at(-1),f.requests.at(-1));
  }
});

test('withdrawing the owner voids the manual checkpoint live and on disk', async () => {
  const f = await afterWithdrawal();
  assert.equal((await f.runtime.compactNow(id)).status,'committed');
  assert.equal((await f.runtime.withdraw(id)).status,'committed');
  checkOwner(parseLog(f.text()),f.owner);
  assert.equal(f.runtime.stateFor(id).compactedSurface,null);
  const {state,parsed} = await fixture(f.text()).runtime.load(id);
  assert.equal(state.compactedSurface,null);
  assert.deepEqual(state.items,f.runtime.stateFor(id).items);
  assert.ok(!parsed.records.some(r=>r.kind.startsWith('compaction/')));
  await f.runtime.send(id,'again');
  assert.match(f.requests.at(-1),/earlier earlier/);
  assert.doesNotMatch(f.requests.at(-1),/compacted-summary/);
});

test('two consecutive withdrawals leave the last effective turn as owner', async () => {
  const f = await afterWithdrawal(2);
  assert.equal((await f.runtime.compactNow(id)).status,'committed');
  checkOwner(parseLog(f.text()),f.owner);
  assert.deepEqual((await fixture(f.text()).runtime.load(id)).state.compactedSurface,f.runtime.stateFor(id).compactedSurface);
});

test('with all turns withdrawn even a compactable legacy prefix cannot start a request', async () => {
  const wire = protocolFor(config);
  const f = fixture(legacy({...config,baseUrl:'https://api.openai.com/v1'})+jsonl([
    line(0,'item/input',{items:[wire.userMessage('older '.repeat(1000)),wire.userMessage('recent')]})]));
  await f.runtime.load(id);
  await f.runtime.send(id,'withdraw',{editDraft:draft});
  assert.equal((await f.runtime.withdraw(id)).status,'committed');
  const before = f.text();
  assert.equal((await f.runtime.compactNow(id)).status,'skipped');
  assert.equal((await f.runtime.compactSession(f.runtime.stateFor(id))).status,'skipped');
  assert.equal(f.requests.length,1);
  assert.equal(f.text(),before);
});

test('proactive compaction after withdrawal runs inside the newly started turn', async () => {
  const f = await afterWithdrawal();
  assert.equal((await f.runtime.configure(id,{contextWindowTokens:18000})).status,'committed');
  f.runtime.stateFor(id).inputTokensUnsupported = true;
  const result = await f.runtime.send(id,'latest',{editDraft:draft});
  assert.equal(result.status,'complete');
  const log = parseLog(f.text());
  const start = log.records.findLast(r=>r.kind==='turn/started');
  assert.ok(start.seq < log.records.find(r=>r.kind==='compaction/start').seq);
  checkOwner(log,start.payload.turnId);
  assert.match(f.requests.at(-1),/compacted-summary.*keep.*latest/);
  const {state} = await fixture(f.text()).runtime.load(id);
  assert.deepEqual(state.compactedSurface,f.runtime.stateFor(id).compactedSurface);
  assert.deepEqual(state.compactedItems,f.runtime.stateFor(id).compactedItems);
  assert.equal((await f.runtime.withdraw(id)).status,'committed');
  assert.equal(f.runtime.stateFor(id).compactedSurface,null);
});

test('interruption recovery closes the bracket with its original effective owner', async () => {
  const f = await afterWithdrawal();
  await f.store.append(id,'compaction/start',{turnId:f.owner,range:{from:0,to:1},trigger:'manual'});
  const reopened = fixture(f.text());
  assert.equal((await reopened.runtime.recover(id)).status,'interrupted');
  const end = parseLog(reopened.text()).records.at(-1);
  assert.equal(end.kind,'compaction/end');
  assert.equal(end.payload.turnId,f.owner);
  assert.equal((await reopened.runtime.recover(id)).status,'clean');
  assert.equal(reopened.requests.length,0);
});

test('an unclosed compaction owned by a withdrawn turn does not block the next compaction', async () => {
  const { CompactionTransaction } = require('../src/quick-ask/compaction');
  const options = {...config,protocol:'responses',baseUrl:'https://api.openai.com/v1'};
  const reply = () => {
    const result = response([protocolFor(config).assistantMessage('ok')]);
    result.body.splice(1,0,'event: response.output_text.delta\ndata: {"delta":"ok"}\n\n');
    return result;
  };
  const f = fixture(legacy(options),reply);
  await f.runtime.load(id);
  for (const question of ['earlier '.repeat(1000),'keep','withdraw'])
    assert.equal((await f.runtime.send(id,question,{editDraft:draft})).status,'complete');
  assert.equal((await f.runtime.withdraw(id)).status,'committed');
  const tx = new CompactionTransaction({sessionStore:f.store,sessionId:id,config:options});
  await tx.start({range:{from:0,to:1},mode:'fallback',trigger:'manual'});
  const reopened = fixture(f.text(),reply);
  assert.equal((await reopened.runtime.recover(id)).status,'clean');
  assert.equal((await reopened.runtime.send(id,'latest')).status,'complete');
  const result = await reopened.runtime.compactNow(id);
  assert.equal(result.status,'committed');
  assert.deepEqual((await reopened.runtime.load(id)).state.compactedSurface,result.checkpoint);
});

test('two stores cannot repair the same declared torn start or upgrade stale history', async () => {
  const f = fixture(legacy() + jsonl([declaration(0)]) + '{"seq":1,');
  const other = new QuickAskSessionStore({ pluginData: { dataAdapter: f.adapter }, scheduler });
  const starts = await Promise.allSettled([f.store,other].map(store => store.append(id,'turn/started',{turnId:'race'})));
  assert.equal(starts.filter(s=>s.status==='fulfilled').length,1);
  assert.equal(parseLog(f.text()).nextSeq,2);
  const raw = legacy() + jsonl([line(0,'turn/started',{turnId:'old',editDraft:draft}),
    line(1,'item/input',{item:protocolFor(config).userMessage('old content')}),
    line(2,'turn/finished',{turnId:'old'})]);
  for (const replacement of [raw.replace('old content','new content'),raw+jsonl([line(3,'session/withdrawn',{turnId:'old',draft})])]) {
    const stale = fixture(raw);
    await stale.runtime.load(id);
    stale.files.set(stale.path,replacement);
    assert.equal((await stale.runtime.send(id,'next')).error.code,'SESSION_RELOAD');
    assert.equal(stale.text(),replacement);
    assert.equal(stale.requests.length,0);
    await stale.runtime.load(id);
    assert.equal((await stale.runtime.send(id,'again')).status,'complete');
    assert.doesNotMatch(stale.requests[0],/old content/);
  }
});

test('reject an unknown schema before redaction, feature insertion or renumbering', () => {
  const source = {id, header:{...header(),schemaVersion:5},records:[
    line(0,'future/data',{}),line(1,'future/pointer',{toSeq:0})]};
  const original = copy(source);
  assert.throws(()=>buildExport({sessions:[source]}),/schema/);
  assert.deepEqual(source,original);
});

test('compaction fixes the producer at start and refuses switches on either side of the checkpoint', async () => {
  for (const before of [true,false]) {
    const f = fixture();
    await f.store.createSession({id,config});
    await f.store.append(id,'item/input',{item:protocolFor(config).userMessage('before')});
    const range = {from:0,to:0};
    const checkpoint = () => f.store.append(id,'compaction/checkpoint',{range,providerOutput:[{type:'compaction',encrypted_content:'A'}]});
    await f.store.append(id,'compaction/start',{range});
    if (!before) await checkpoint();
    await f.store.commitEdit(id,'session/configured',{portable:true,config:{...config,secretId:'other'}});
    if (before) await assert.rejects(checkpoint,/Invalid/);
    else await assert.rejects(f.store.append(id,'compaction/end',{range,ok:true}),/Invalid/);
    assert.equal((await f.runtime.recover(id)).compactionInterrupted,true);
    assert.equal(f.runtime.stateFor(id).compactedSurface,null);
  }
});

test('switch following a finished turn never reattributes a later producer to the previous turn', async () => {
  const f = fixture();
  await f.store.createSession({id,config});
  await f.store.append(id,'turn/started',{turnId:'first',config});
  await f.store.append(id,'turn/finished',{turnId:'first'});
  const change = secretId => f.store.commitEdit(id,'session/configured',{portable:true,config:{...config,secretId}});
  await change('B');
  await f.store.append(id,'item/output',{item:{type:'reasoning',summary:[],encrypted_content:'B-only'}});
  await change(config.secretId);
  await f.runtime.load(id);
  assert.equal((await f.runtime.send(id,'A')).status,'complete');
  assert.doesNotMatch(f.requests[0],/B-only/);
  await change('B');
  await f.runtime.load(id);
  await f.runtime.send(id,'B');
  assert.match(f.requests[1],/B-only/);
});

test('old incomplete proposal beyond surviving history recovers without activating or rewriting it', async () => {
  const range = {from:0,to:3};
  const raw = legacy()+jsonl([line(0,'item/input',{item:protocolFor(config).userMessage('kept')}),
    line(1,'compaction/start',{range}), line(2,'compaction/checkpoint',{range,checkpoint:{framed:'discard'}})]);
  const f = fixture(raw);
  assert.equal((await f.runtime.recover(id)).compactionInterrupted,true);
  assert.ok(f.text().startsWith(raw));
  assert.ok(!f.text().includes(NEUTRAL_HISTORY));
  assert.equal((await f.runtime.recover(id)).status,'clean');
  await f.runtime.send(id,'after');
  assert.match(f.requests[0],/kept/);
  assert.doesNotMatch(f.requests[0],/discard/);
});

test('logical cuts can split a generation but never a call and its result', async () => {
  const f = fixture();
  await f.store.createSession({id,config});
  const wire = protocolFor(config);
  const [call,result] = wire.toolContinuationItems({calls:[{callId:'c',name:'get-image',arguments:'{}'}],outputs:['failed']});
  const add = (kind,payload) => f.store.append(id,kind,payload);
  await add('item/input',{items:[wire.userMessage('context'),wire.userMessage('question')]});
  await add('item/output',{items:[{type:'reasoning',summary:[]},wire.assistantMessage('before'),call],tool:true});
  await add('item/output',{item:result,tool:true});
  const compact = async to => {
    const range = {from:0,to};
    await add('compaction/start',{range});
    await add('compaction/checkpoint',{range,checkpoint:{framed:'ok'}});
    await add('compaction/end',{ok:true,range});
  };
  await compact(3);
  const log = parseLog(f.text());
  assert.deepEqual(log.records.at(-1).payload.boundary,{event:2,through:2});
  assert.deepEqual((await f.runtime.load(id)).state.compactedItems,[call,result].map(copy));
  await assert.rejects(compact(4),/Invalid/);
  assert.equal((await f.runtime.recover(id)).compactionInterrupted,true);
  assert.equal(f.runtime.stateFor(id).compactedItems.length,2);
});

function response(output, incomplete = false) {
  const response = {id:'r',output,usage:{input_tokens:5,output_tokens:2,total_tokens:7},
    ...(incomplete && {status:'incomplete',incomplete_details:{reason:'max_output_tokens'}})};
  const event = incomplete ? 'response.incomplete' : 'response.completed';
  return { status:200, body:['event: response.created\ndata: {"response":{"id":"r"}}\n\n',
    'event: '+event+'\ndata: '+JSON.stringify({response})+'\n\n'] };
}
async function terminalReply(output, ...deltas) {
  const f = fixture(legacy(), () => {
    const reply = response(output);
    reply.body.splice(1, 0, ...deltas.map(data => 'data: ' + JSON.stringify(data) + '\n\n'));
    return reply;
  });
  await f.runtime.load(id);
  const live = await f.runtime.send(id, 'question');
  const reopened = fixture(f.text());
  await reopened.runtime.load(id);
  const log = await reopened.store.readLog(id);
  const messages = conversationFromRecords(replayRecords(log));
  return { live, answer: messages.at(-1), steps: messages.find(m => m.kind === 'process')?.steps ?? [], records: log.records };
}

test('deltas without item coordinates keep repeated reasoning and commentary unchanged after reload', async () => {
  const { live, answer, steps, records } = await terminalReply([
    { type:'reasoning', id:'a', summary:[{ type:'summary_text', text:'Check' }] },
    { type:'message', id:'b', role:'assistant', phase:'commentary', content:[{ type:'output_text', text:'Looking' }] },
    { type:'reasoning', id:'c', summary:[{ type:'summary_text', text:'Check' }] },
    { type:'message', id:'d', role:'assistant', phase:'final_answer', content:[{ type:'output_text', text:'Done' }] },
  ], { type:'response.reasoning_summary_text.delta', delta:'Check' },
  { type:'response.output_text.delta', delta:'Looking' },
  { type:'response.reasoning_summary_text.delta', delta:'Check' },
  { type:'response.output_text.delta', delta:'Done' });
  const expected = [['reasoning','Check'], ['text','Looking'], ['reasoning','Check'], ['text','Done']];
  const finished = records.find(r => r.kind === 'turn/finished').payload;
  for (const turn of [live, finished]) {
    assert.equal(turn.reasoning, 'CheckCheck');
    assert.equal(turn.text, 'LookingDone');
  }
  assert.deepEqual(live.process.map(s => [s.kind, s.text]), expected);
  assert.deepEqual(records.filter(r => r.kind === 'turn/process').flatMap(r => r.payload.steps), live.process);
  assert.deepEqual(steps, live.process);
  assert.equal(answer.displayText, 'LookingDone');
});

for (const refusal of [false, true]) test('streamed commentary stays separate from a terminal-only ' + (refusal ? 'refusal' : 'answer'), async () => {
  const content = refusal ? { type:'refusal', refusal:'No' } : { type:'output_text', text:'Result' };
  const { live, answer, steps } = await terminalReply([
    { type:'message', role:'assistant', id:'c', phase:'commentary', content:[{ type:'output_text', text:'Looking' }] },
    { type:'message', role:'assistant', id:'m', phase:'final_answer', content:[content] },
  ], { type:'response.output_text.delta', item_id:'c', content_index:0, delta:'Looking' });
  const expected = refusal ? 'No' : 'Result';
  assert.equal(live.text, expected);
  assert.equal(answer.displayText ?? answer.text, expected);
  assert.equal(answer.text, expected);
  assert.deepEqual(steps.map(step => step.text), ['Looking']);
});

test('terminal reasoning precedes the complete answer outside the process, live and reopened', async () => {
  const { live, answer, steps } = await terminalReply([
    { type:'reasoning', id:'rs', summary:[{ type:'summary_text', text:'Summary' }] },
    { type:'message', role:'assistant', id:'m', content:[{ type:'output_text', text:'Answer' }] },
  ], { type:'response.output_text.delta', output_index:1, content_index:0, delta:'Ans' });
  assert.equal(live.text, 'Answer');
  assert.deepEqual(live.process.map(s => [s.kind, s.text]), [['reasoning','Summary'], ['text','Answer']]);
  assert.deepEqual(steps.map(s => [s.kind, s.text]), [['reasoning','Summary']]);
  assert.equal(answer.text, 'Answer');
});

test('recovered reasoning precedes an already recorded hosted search and partial answer', async () => {
  const { live, answer, steps } = await terminalReply([
    { type:'reasoning', id:'rs', summary:[{ type:'summary_text', text:'Summary' }] },
    { type:'web_search_call', id:'w', status:'completed', action:{ query:'example' } },
    { type:'message', role:'assistant', id:'m', content:[{ type:'output_text', text:'Answer' }] },
  ], { type:'response.web_search_call.searching', output_index:1, item_id:'w' },
  { type:'response.output_text.delta', output_index:2, content_index:0, delta:'Ans' });
  assert.deepEqual(live.process.map(s => s.kind), ['reasoning','tool','text']);
  assert.deepEqual(steps.map(s => s.kind), ['reasoning','tool']);
  assert.equal(steps[1].call.name, 'web_search');
  assert.equal(answer.text, 'Answer');
});

test('a mixed Responses message uses output text for live display, reopened display and copy', async () => {
  const { live, answer } = await terminalReply([
    { type:'message', role:'assistant', id:'m', content:[
      { type:'output_text', text:'Answer' }, { type:'refusal', refusal:'No' },
    ] },
  ], { type:'response.output_text.delta', item_id:'m', output_index:0, content_index:0, delta:'Answer' });
  assert.equal(live.text, 'Answer');
  assert.equal(live.displayText, 'Answer');
  assert.equal(answer.displayText ?? answer.text, 'Answer');
  assert.equal(answer.text, 'Answer');
});

function chat(delta, finish_reason = 'stop') {
  return { status:200, body:['data: '+JSON.stringify({id:'c',choices:[{index:0,delta,finish_reason}],
    usage:{prompt_tokens:5,completion_tokens:2,total_tokens:7}})+'\n\ndata: [DONE]\n\n'] };
}

for (const protocol of ['responses','chat-completions']) {
  const options = {...config,protocol};
  const wire = protocolFor(options);
  const cc = protocol === 'chat-completions';
  test(protocol+' only dangling effective calls get one unknown outcome and an interrupted summary', async () => {
    const f = fixture();
    await f.store.createSession({id,config:options});
    const add = (kind,payload) => f.store.append(id,kind,payload);
    const calls = ['done','lost','missing'].map(callId=>({callId,name:'get-full-file',arguments:'{}'}));
    const outputs = wire.toolContinuationItems({calls,outputs:['body','x','y']});
    const assistant = cc ? [{role:'assistant',content:null,tool_calls:calls.map(({callId,name,arguments:args})=>
      ({type:'function',id:callId,function:{name,arguments:args}}))}] : outputs.filter(i=>i.type==='function_call');
    await add('turn/started',{turnId:'withdrawn'});
    await add('item/output',{items:assistant,tool:true});
    await add('turn/finished',{turnId:'withdrawn'});
    await f.store.commitEdit(id,'session/withdrawn',{turnId:'withdrawn',draft});
    await add('turn/started',{turnId:'t',processVersion:1});
    await add('turn/tool-started',{turnId:'t',callId:'activity',name:'get-image'});
    if (!cc) await add('item/output',{item:{type:'web_search_call',id:'hosted',status:'completed'}});
    await add('item/output',{items:assistant,tool:true});
    await add('item/output',{item:outputs.find(i=>i.role==='tool'||i.type==='function_call_output'),tool:true});
    assert.equal((await f.runtime.recover(id)).status,'interrupted');
    const repaired = f.text();
    assert.equal((await f.runtime.recover(id)).status,'clean');
    assert.equal(f.text(),repaired);
    const {state,parsed} = await f.runtime.load(id);
    const repairs = state.items.filter(i=>/TOOL_OUTCOME_UNKNOWN/.test(i.content ?? i.output));
    assert.deepEqual(repairs.map(i=>i.call_id ?? i.tool_call_id),['lost','missing']);
    const callsShown = conversationFromRecords(parsed.records).find(m=>m.kind==='process').steps.map(s=>s.call);
    for (const call of callsShown.filter(c=>['lost','missing'].includes(c.callId))) assert.equal(call.status,'interrupted');
    assert.equal(callsShown.find(c=>c.callId==='done').status,'complete');
    assert.equal((await f.runtime.configure(id,{model:'other'})).status,'committed');
  });

  test(protocol+' empty truncation keeps 1.1.x accounting and replay behavior', async () => {
    const f = fixture(legacy(options),()=>cc ? chat({role:'assistant'},'length') : response([],true));
    await f.runtime.load(id);
    const answer = await f.runtime.send(id,'truncate');
    assert.equal(answer.status,'incomplete');
    const { state } = await f.runtime.load(id);
    assert.equal(state.sessionUsage.total(),7);
    assert.deepEqual(state.items.filter(i=>i.role==='assistant'),cc ? [wire.assistantMessage('')] : []);
  });
}

for (const protocol of ['responses','chat-completions']) {
  const options = {...config,protocol}, cc = protocol === 'chat-completions';
  const wire = protocolFor(options);
  const reply = () => cc ? chat({role:'assistant',reasoning_content:'thought',refusal:'declined'}) : response([
    {type:'reasoning',id:'rs',encrypted_content:'cipher',summary:[]},
    {id:'first',phase:'commentary',...wire.assistantMessage('one')},
    {type:'web_search_call',id:'hosted',status:'completed',action:{query:'example'}},
    {status:'completed',phase:'final_answer',id:'last',role:'assistant',type:'message',content:[
      {text:'two',type:'output_text',annotations:[{type:'url_citation',url:'https://example.org/',start_index:0,end_index:3}]}]},
  ]);
  test(protocol+' multi-turn bytes and display survive live, switched, reopened and imported histories', async () => {
    const old = legacy(options)+jsonl([line(0,'item/input',{item:wire.userMessage('legacy')})]);
    const live = fixture(old,reply);
    await live.runtime.load(id);
    let prefix = [];
    for (const question of ['first','second','third']) {
      assert.equal((await live.runtime.send(id,question)).status,'complete');
      const body = JSON.parse(live.requests.at(-1));
      const input = body.input ?? body.messages;
      assert.equal(JSON.stringify(input.slice(0,prefix.length)),JSON.stringify(prefix));
      prefix = input;
      const reopened = fixture(live.text(),reply);
      const {state} = await reopened.runtime.load(id);
      assert.equal(JSON.stringify(state.items),JSON.stringify(live.runtime.stateFor(id).items));
    }
    const saved = parseLog(live.text());
    const outputs = saved.records.filter(r=>r.kind==='history/output');
    assert.equal(outputs.length,3);
    assert.ok(outputs.every(r=>r.payload.event.kind==='assistant'));
    const records = replayRecords(saved);
    const expanded = records.filter(r=>r.seq===outputs[0].seq);
    assert.equal(expanded.length,cc?1:4);
    assert.ok(expanded.every(r=>r.payload.item));
    const messages = conversationFromRecords(records);
    assert.ok(messages.some(m=>cc ? m.text==='declined' : m.displayText?.includes('example.org')));
    const frozen = live.text();
    const exported = buildExport({sessions:[{id,...saved}]}).sessions[0];
    await live.runtime.send(id,'same');
    const next = live.requests.at(-1);
    for (const variant of ['reload','switch','import']) {
      const f = fixture(variant==='import'?undefined:frozen,reply);
      if (variant==='import') await f.store.importSession({...copy(exported),title:saved.title});
      await f.runtime.load(id);
      if (variant==='switch') {
        await f.store.createSession({id:'other',config:options});
        await f.runtime.load('other');
        await f.store.setActive(id);
      }
      const {parsed} = await f.runtime.load(id);
      assert.deepEqual(conversationFromRecords(parsed.records),messages);
      await f.runtime.send(id,'same');
      assert.equal(f.requests.at(-1),next);
    }
  });

  test(protocol+' two tool rounds commit one event per answer and pair results independently', async () => {
    const f = fixture(legacy(options),n=>{
      if (n>2) return reply();
      const calls = ['a','b'].map((letter,index)=>({id:letter+n,index,type:'function',
        function:{name:'read-text-file',arguments:'{"path":"missing.md"}'}}));
      return cc ? chat({role:'assistant',content:'intermediate',tool_calls:calls},'tool_calls')
        : response([wire.assistantMessage('intermediate'),...calls.map(c=>({type:'function_call',call_id:c.id,...c.function}))]);
    });
    await f.runtime.load(id);
    assert.equal((await f.runtime.send(id,'read')).status,'complete');
    assert.equal(f.requests.length,3);
    const saved = parseLog(f.text());
    const outputs = saved.records.filter(r=>r.kind==='history/output');
    assert.deepEqual(outputs.map(r=>r.payload.event.kind),['assistant','result','result','assistant','result','result','assistant']);
    assert.ok(outputs.slice(0,-1).every(r=>r.payload.tool));
    const names = outputs.flatMap(r => r.payload.event.blocks ?? []).flatMap(block => block.parts ?? [block])
      .filter(part => part.kind === 'call').map(part => part.name);
    assert.deepEqual(names, Array(4).fill('read-text-file'));
    const reopened = fixture(f.text(),reply);
    const {state,parsed} = await reopened.runtime.load(id);
    assert.equal(JSON.stringify(state.items),JSON.stringify(f.runtime.stateFor(id).items));
    const process = conversationFromRecords(parsed.records).find(m=>m.kind==='process');
    assert.equal(process.steps.filter(s=>s.call?.name==='read-text-file').length,4);
    await f.runtime.send(id,'next');
    await reopened.runtime.send(id,'next');
    assert.equal(f.requests.at(-1),reopened.requests.at(-1));
    const input = body => JSON.parse(body)[cc?'messages':'input'];
    for (let n=1;n<4;n++) {
      const prefix = input(f.requests[n-1]);
      assert.equal(JSON.stringify(input(f.requests[n]).slice(0,prefix.length)),JSON.stringify(prefix));
    }
  });
}

test('one batch preserves effort, search, context, two exploration cards and an image-only question', async () => {
  const options = {...config,protocol:'responses'};
  const f = fixture();
  await f.store.createSession({id,config:options});
  const additions = [{kind:'file',path:'source.md',text:'abcd'},
    {kind:'selection',path:'source.md',text:'bc',from:1,to:3,startLine:1,startUnit:1}];
  const user = protocolFor(options).userMessage;
  const [context] = renderTurn({mutations:additions,question:'',rendererVersion:10});
  const transfers = ['first.md','second.md'].map(path=>prepareExploration({path,turns:[{quote:'q',question:null,answer:'a'}]},'q'));
  const items = [{type:'configuration_update',reasoning:{effort:'high'}},user('search'),context,
    ...transfers.map(t=>user(t.text)),user('')];
  await f.store.append(id,'turn/started',{turnId:'batch',config:options,editDraft:draft,additions,rendererVersion:10});
  await f.store.append(id,'item/input',{items,images:['figure.png'],searchState:{index:1,enabled:true},
    explorations:transfers.map(({path,turns},i)=>({index:i+3,path,turns}))});
  await f.store.append(id,'turn/finished',{turnId:'batch'});
  const {state,parsed} = await f.runtime.load(id);
  assert.deepEqual(state.items,items.slice(0,-1));
  assert.equal(state.searchStates.get(state.items[1]),true);
  const messages = conversationFromRecords(parsed.records);
  assert.deepEqual(messages.filter(m=>m.kind==='exploration').map(m=>m.path),transfers.map(t=>t.path));
  assert.deepEqual(messages.at(-1).images,['figure.png']);
  assert.equal(messages.at(-1).selections[0].text,'bc');
  assert.ok(transfers.every(t=>f.tracker.allowlist().includes(t.path)));
  const result = await f.runtime.withdraw(id);
  assert.equal(result.draft.pending.explorations.length,2);
  assert.equal(state.authorizedImagePaths.size,0);
  assert.deepEqual(f.tracker.allowlist(),[]);
});

test('late recovery attaches to the producing turn before a switch and keeps physical export order', async () => {
  const a = {...config,protocol:'responses'}, b = {...a,secretId:'b'};
  const wire = protocolFor(a);
  const [call] = wire.toolContinuationItems({calls:[{callId:'lost',name:'get-full-file',arguments:'{}'}]});
  const log = legacy(a)+jsonl([line(0,'turn/started',{turnId:'a',config:a}),
    line(1,'item/output',{tool:true,item:call}),line(2,'turn/finished',{turnId:'a',state:'interrupted'}),
    line(3,'session/configured',{config:b,portable:true}),line(4,'turn/started',{turnId:'b',config:b}),
    line(5,'item/input',{items:[wire.userMessage('later')]}),line(6,'turn/finished',{turnId:'b'})]);
  const f = fixture(log);
  await f.runtime.recover(id);
  assert.ok(f.text().startsWith(log));
  assert.equal(parseLog(f.text()).nextSeq,8);
  assert.equal((await f.runtime.send(id,'now')).status,'complete');
  assert.match(f.requests[0],/lost.*TOOL_OUTCOME_UNKNOWN.*later/);
  const exported = buildExport({sessions:[{id,...parseLog(f.text())}]}).sessions[0];
  const copy = fixture();
  await copy.store.importSession({...exported,title:exported.header.title});
  assert.equal((await copy.runtime.recover(id)).status,'clean');
  assert.match(JSON.stringify(copy.runtime.stateFor(id).items),/lost.*TOOL_OUTCOME_UNKNOWN.*later/);
});

test('official checkpoint, citations, image references and search display survive A to B to A', async () => {
  const options = {...config,protocol:'responses'};
  const f = fixture();
  await f.store.createSession({id,config:options});
  const wire = protocolFor(options);
  const add = (kind,payload) => f.store.append(id,kind,payload);
  const change = secretId => f.runtime.configure(id,{secretId});
  await add('item/input',{item:wire.userMessage('earlier question')});
  const range = {from:0,to:0};
  await add('compaction/start',{range});
  await add('compaction/checkpoint',{range,providerOutput:[{type:'compaction',encrypted_content:'A-checkpoint'}]});
  await add('compaction/end',{range,ok:true});
  await add('turn/started',{turnId:'t',config:options,processVersion:1});
  await add('item/input',{items:[wire.userMessage('show')],images:['img.png']});
  const [call,result] = wire.toolContinuationItems({calls:[{callId:'pic',name:'get-image',arguments:'{"path":"img.png"}'}],outputs:['image']});
  await add('item/output',{items:[{type:'reasoning',summary:[],encrypted_content:'A-reasoning'},call],tool:true});
  await add('item/output',{item:result,imagePaths:['img.png'],tool:true});
  await add('item/output',{items:[{type:'web_search_call',status:'completed',action:{query:'query'}},
    {type:'message',role:'assistant',phase:'final_answer',content:[{type:'output_text',text:'fact',
      annotations:[{type:'url_citation',url:'https://example.org/',start_index:0,end_index:4}]}]}]});
  await add('turn/finished',{turnId:'t',state:'complete',text:'fact'});
  const display = async () => conversationFromRecords((await f.runtime.load(id)).parsed.records);
  const original = await display();
  assert.match(JSON.stringify(original),/example.org/);
  assert.equal((await change('B')).status,'committed');
  assert.deepEqual(await display(),original);
  await f.runtime.send(id,'on B');
  assert.doesNotMatch(f.requests.at(-1),/A-checkpoint|A-reasoning|web_search_call|example.org/);
  assert.match(f.requests.at(-1),/earlier question/);
  assert.match(f.requests.at(-1),/data:image/);
  assert.equal((await change(config.secretId)).status,'committed');
  await f.runtime.send(id,'on A');
  assert.match(f.requests.at(-1),/A-checkpoint.*A-reasoning.*data:image.*web_search_call.*example.org/);
  assert.doesNotMatch(f.requests.at(-1),/earlier question/);
  assert.doesNotMatch(f.text(),/data:image/);
});

test('a persisted manual summary uses the same active tail live, after reopening and after resequencing', async () => {
  const options = {...config,protocol:'responses',baseUrl:'https://api.openai.com/v1',model:'gpt-6.2-sol'};
  const wire = protocolFor(options);
  const old = legacy(options)+jsonl([line(0,'item/input',{item:wire.userMessage('long file '.repeat(1000))}),
    line(1,'item/output',{item:{type:'reasoning',summary:[]}}),
    line(2,'item/output',{item:wire.assistantMessage('earlier')})]);
  const f = fixture(old,()=>{
    const result = response([wire.assistantMessage('ok')]);
    result.body.splice(1,0,'event: response.output_text.delta\ndata: {"delta":"ok"}\n\n');
    return result;
  });
  await f.runtime.load(id);
  await f.runtime.send(id,'keep me');
  const result = await f.runtime.compactNow(id);
  assert.equal(result.status,'committed');
  const saved = parseLog(f.text());
  const boundary = saved.records.at(-1).payload.boundary;
  assert.ok(boundary.event && boundary.through);
  const exported = buildExport({sessions:[{id,...saved}]}).sessions[0];
  assert.deepEqual(exported.records.at(-1).payload.boundary,boundary);
  await f.runtime.send(id,'next');
  const next = f.requests.at(-1);
  assert.match(next,/compacted-summary.*keep me/);
  assert.doesNotMatch(next,/long file long file/);
  for (const source of [saved,exported]) {
    const reopened = fixture(jsonl([source.header,...source.records]));
    await reopened.runtime.load(id);
    await reopened.runtime.send(id,'next');
    assert.equal(reopened.requests[0],next);
  }
});

test('sidecars cannot substitute ordinary content or impersonate the producer of a citation or checkpoint', async () => {
  const f = fixture();
  await f.store.createSession({id,config});
  const native = {type:'message',role:'assistant',content:[{type:'output_text',text:'answer',
    annotations:[{type:'url_citation',url:'https://example.org/'}]}]};
  await f.store.append(id,'item/output',{item:native});
  const range = {from:0,to:0};
  await f.store.append(id,'compaction/start',{range});
  await f.store.append(id,'compaction/checkpoint',{range,providerOutput:[{type:'compaction',encrypted_content:'A'}]});
  await f.store.append(id,'compaction/end',{range,ok:true});
  const log = parseLog(f.text());
  const event = log.records[1].payload.event;
  assert.equal(event.blocks[0].replay,undefined);
  assert.deepEqual(event.blocks[0].parts[0].replay.fields,{annotations:native.content[0].annotations});
  for (const mutate of [
    records=>records[1].payload.event.origin.secretId='B',
    records=>records[1].payload.event.blocks[0].parts[0].replay.origin.model='other',
    records=>records[1].payload.event.blocks[0].parts[0].replay.fields.text='spoof',
    records=>records[2].payload.producer.baseUrl='other',
    records=>records[3].payload.official.v++,
    records=>records[3].payload.official.origin.secretId='B',
  ]) {
    const records = copy(log.records);
    mutate(records);
    assert.throws(()=>replayRecords({...log,records}),/Invalid/);
  }
});

// 1.1.2 stopped between the assistant batch and its last result. After
// restart, 1.1.4 compacted without writing synthetic results to the log.
function compactedGap(protocol, mode, batches, extraTurn) {
  const baseUrl = mode==='official' ? 'https://relay.example/v1' : 'https://api.openai.com/v1';
  const settings = {...config,protocol,baseUrl,contextWindowTokens:200000};
  const wire = protocolFor(settings), records = [], at = '2026-12-01T00:00:00.000Z';
  const add = (kind,payload) => records.push({seq:records.length,at,kind,payload});
  const search = wire.userMessage('<web_search enabled="false" />');
  const history = [];
  function turn(turnId, question, ids, answered, interrupted) {
    add('turn/started',{turnId,config:settings,processVersion:1,question,additions:[],webSearch:false,
      searchExecution:'mixed',nextSearchEnabled:false,reasoningEffort:'high',reasoningAnchor:'high',rendererVersion:interrupted?10:11});
    if (!history.length) add('session/renamed',{title:question});
    add('turn/response-created',{turnId,responseId:protocol==='responses'?'r':'c',stored:false});
    add('turn/accepted',{turnId});
    const items = history.length ? [wire.userMessage(question)] : [search,wire.userMessage(question)];
    add('item/input',{items,...(!history.length && {searchState:{index:0,enabled:false}})});
    history.push(...items);
    const output = (item,tool=true) => {
      add('item/output',{item,...(tool && {tool})});
      history.push(item);
    };
    const fn = {name:'get-image',arguments:'{}'};
    const error = 'Image unavailable or not authorized in this session.';
    const activity = callId => ({turnId,batchId:'local-0',callId,name:fn.name,arguments:{}});
    const step = (order,value) => add('turn/process',{turnId,version:1,steps:[{...value,order,id:'step-'+order}]});
    for (const [i,callId] of ids.entries()) {
      step(i,{kind:'tool',groupId:turnId+':local-0',callId});
      add('turn/tool-started',{...activity(callId),status:'queued'});
    }
    for (const key of ids) add('turn/tool-started',{...activity(key),status:'running'});
    for (const key of ids) add('turn/tool-finished',{...activity(key),status:'failed',summary:{error}});
    if (ids.length && protocol==='chat-completions') {
      output({role:'assistant',content:null,tool_calls:ids.map(id=>({id,type:'function',function:fn}))});
    } else {
      for (const call_id of ids) output({type:'function_call',id:'fc_'+call_id,call_id,...fn,status:'completed'});
    }
    if (answered) output(protocol==='responses' ? {type:'function_call_output',call_id:ids[0],output:error}
      : {role:'tool',tool_call_id:ids[0],content:error});
    if (interrupted) {
      add('turn/finished',{turnId,state:'interrupted',text:'',error:{code:'INTERRUPTED',message:'The turn was interrupted before it finished'}});
    } else {
      step(ids.length,{kind:'text',text:'answer'});
      output(wire.assistantMessage('answer'),false);
      add('turn/finished',{turnId,config:settings,state:'complete',usageSamples:[],occupancyAnchor:null,
        text:'answer',reasoning:'',error:null,sources:[],searchSuggestions:[],searchStatuses:[],displayText:'answer'});
    }
  }
  for (const [i,ids] of batches.entries()) turn('old'+i,'summarized '+i,ids,ids[0]==='done',true);
  if (extraTurn) turn('middle','also summarized',[],false,false);
  const range = {from:0,to:history.length-1};
  turn('recent','recent '.repeat(200),['lost'],true,false);
  const tail = history.slice(range.to+1);
  const fields = {range,mode,trigger:'manual',shadowedIds:Array.from({length:range.to+1},(_,i)=>'item-'+i),
    estimatedBefore:1000,provider:settings.baseUrl,model:settings.model};
  const providerOutput = mode==='official' ? [{type:'compaction',encrypted_content:'X'}] : null;
  const checkpoint = providerOutput ? {providerOutput} : {framed:require('../src/quick-ask/compaction').frameSummary('## Goal\nsummary')};
  add('compaction/start',{...fields,startedAt:at});
  add('compaction/checkpoint',{kind:'checkpoint',...fields,estimatedAfter:50,usage:null,providerOutput,checkpoint,references:[]});
  add('compaction/end',{ok:true,estimatedBefore:1000,estimatedAfter:50,range,mode});
  return {text:jsonl([{...header(settings),createdAt:at,title:''},...records]),tail,
    expected:[...(providerOutput ?? [wire.userMessage(checkpoint.framed)]),...tail,search,wire.userMessage('next')]};
}

test('withdrawing the checkpoint owner repairs a newly exposed 1.1.x call before resend', async () => {
  const { text } = compactedGap('responses', 'fallback', [['lost']], false);
  const { header, records } = parseLog(text);
  records.findLast(r => r.kind === 'turn/started').payload.editDraft = draft;
  const f = fixture(jsonl([header, ...records]));
  assert.equal((await f.runtime.recover(id)).status, 'clean');
  assert.doesNotMatch(f.text(), /TOOL_OUTCOME_UNKNOWN/);
  assert.equal((await f.runtime.withdraw(id)).status, 'committed');
  assert.equal(f.runtime.snapshot(id).status, 'interrupted');
  const repair = parseLog(f.text()).records.at(-1);
  assert.equal(repair.kind, 'item/output');
  assert.equal(repair.payload.turnId, 'old0');
  assert.match(repair.payload.item.output, /TOOL_OUTCOME_UNKNOWN/);
  assert.equal((await f.runtime.send(id, draft.composer)).status, 'complete');
  const { input } = JSON.parse(f.requests[0]);
  const call = input.findIndex(item => item.type === 'function_call');
  assert.ok(call >= 0);
  assert.deepEqual(input[call + 1], repair.payload.item);
  assert.equal(input[call + 1].call_id, input[call].call_id);
});

test('export before recovery keeps a 1.1.4 cut between an unanswered call and commentary', async () => {
  const settings = {...config,protocol:'responses',contextWindowTokens:20000};
  const wire = protocolFor(settings);
  const call = {type:'function_call',id:'fc_c',call_id:'c',name:'get-image',arguments:'{}',status:'completed'};
  const text = wire.assistantMessage('commentary'), recent = 'recent '.repeat(3160);
  const tail = [text,wire.userMessage(recent),wire.assistantMessage('answer')];
  for (const answered of [true,false]) {
    // With a 3200-token budget, 1.1.4 chooseRetainedTail keeps three items.
    // With a real result, selectCompactionRange backs up to before the call.
    const range = {from:0,to:answered ? 0 : 1};
    const records = [];
    const add = (kind,payload) => records.push(line(records.length,kind,payload));
    add('turn/started',{turnId:'first',question:'first',config:settings});
    add('item/input',{items:[wire.userMessage('first')]});
    add('item/output',{tool:true,item:call});
    add('item/output',{tool:true,item:text});
    if (answered) add('item/output',{tool:true,item:{type:'function_call_output',call_id:'c',output:'ok'}});
    add('turn/finished',{turnId:'first',state:'interrupted',text:'commentary'});
    add('turn/started',{turnId:'last',question:recent,config:settings});
    add('item/input',{items:[tail[1]]});
    add('item/output',{item:tail[2]});
    add('turn/finished',{turnId:'last',state:'complete',text:'answer'});
    add('compaction/start',{range,mode:'fallback'});
    add('compaction/checkpoint',{range,mode:'fallback',checkpoint:{framed:'summary'}});
    add('compaction/end',{range,mode:'fallback',ok:true});
    const original = fixture(jsonl([header(settings),...records]));
    const exported = buildExport({sessions:[{id,header:header(settings),records}]}).sessions[0];
    if (answered) assert.deepEqual(exported.records.find(r=>r.kind==='history/output').payload.event.blocks.map(b=>b.kind),['call','message']);
    const imported = fixture();
    await imported.store.importSession(exported);
    for (const f of [original,imported]) {
      assert.equal((await f.runtime.recover(id)).status,'clean');
      const {state} = await fixture(f.text()).runtime.load(id);
      assert.deepEqual(state.compactedItems,answered ? state.items.slice(1) : tail);
    }
  }
});

for (const [protocol,mode] of [['responses','official'],['responses','fallback'],['chat-completions','fallback']]) {
  test(protocol+' '+mode+' preserves the 1.1.4 cut across late repairs, export and reload', async () => {
    for (const batches of [[['lost']],[['lost','other']],[['done','lost']],[['lost'],['other']]]) {
      const {text,tail,expected} = compactedGap(protocol,mode,batches,batches.length>1);
      const original = fixture(text);
      assert.deepEqual((await original.runtime.load(id)).state.compactedItems,tail);
      const imported = fixture();
      await imported.store.importSession(buildExport({sessions:[{id,...parseLog(text)}]}).sessions[0]);
      for (const f of [original,imported]) {
        assert.equal((await f.runtime.recover(id)).status,'clean');
        const saved = f.text();
        const reopened = fixture(saved,(_,body)=>body.messages ? chat({role:'assistant',content:'ok'}) :
          response([protocolFor(config).assistantMessage('ok')]));
        assert.equal((await reopened.runtime.recover(id)).status,'clean');
        assert.equal(reopened.text(),saved);
        const state = reopened.runtime.stateFor(id);
        assert.deepEqual(state.compactedItems,tail);
        assert.ok(!state.items.some(i=>/TOOL_OUTCOME_UNKNOWN/.test(i.content ?? i.output)));
        assert.equal((await reopened.runtime.send(id,'next',{editDraft:draft})).status,'complete');
        const body = JSON.parse(reopened.requests.at(-1));
        assert.deepEqual((body.input ?? body.messages).filter(i=>i.role!=='system'),expected);
        assert.equal((await reopened.runtime.withdraw(id)).status,'committed');
        assert.deepEqual(state.compactedItems,tail);
        assert.equal((await reopened.runtime.send(id,'again')).status,'complete');
        assert.equal((await reopened.runtime.compactSession(state,{fallbackOnly:true})).status,'committed');
        assert.equal((await reopened.runtime.configure(id,{model:'other'})).error.code,'HISTORY_INCOMPATIBLE');
        const copy = fixture();
        await copy.store.importSession(buildExport({sessions:[{id,...parseLog(reopened.text())}]}).sessions[0]);
        assert.deepEqual((await copy.runtime.load(id)).state.compactedItems.map(messageText),['again','ok']);
      }
    }
  });

  test(protocol+' '+mode+' still rejects a cut before a real result in a partially answered batch', () => {
    const {text} = compactedGap(protocol,mode,[['done','lost']],false);
    const log = parseLog(text);
    for (const record of log.records.slice(-3)) record.payload.range.to--;
    assert.throws(()=>replayRecords(log),{code:'HISTORY_INCOMPATIBLE'});
  });
}

test('successive cuts and whole export allow the same completed tool id in different turns', async () => {
  const wire = protocolFor(config);
  const pair = wire.toolContinuationItems({calls:[{callId:'c',name:'get-full-file',arguments:'{}'}],outputs:['ok']});
  const records = [];
  const add = (kind,payload) => records.push(line(records.length,kind,payload));
  for (const turnId of ['one','two','three']) {
    add('turn/started',{turnId,config});
    add('item/input',{item:wire.userMessage(turnId)});
    if (turnId !== 'three') for (const item of pair) add('item/output',{item,tool:true});
    add('item/output',{item:wire.assistantMessage('ok')});
    add('turn/finished',{turnId});
    if (turnId === 'one') continue;
    const range = {from:0,to:turnId === 'two' ? 3 : 7};
    add('compaction/start',{range});
    add('compaction/checkpoint',{range,checkpoint:{framed:turnId}});
    add('compaction/end',{range,ok:true});
  }
  const old = fixture(legacy()+jsonl(records));
  const live = fixture();
  await live.store.createSession({id,config});
  for (const {kind,payload} of records) await live.store.append(id,kind,payload);
  const sessions = [old,live].map(f=>({id,...parseLog(f.text())}));
  for (const log of [...sessions,...buildExport({sessions}).sessions]) {
    const {state} = await fixture(jsonl([log.header,...log.records])).runtime.load(id);
    assert.deepEqual(state.compactedItems.map(messageText),['three','ok']);
  }
  const split = copy(records);
  for (const r of split.slice(-3)) r.payload.range.to = 5;
  assert.throws(()=>replayRecords({header:header(),records:split}),/Invalid/);
});

test('a declared session cannot upgrade a restored legacy file from stale state', async () => {
  const f = fixture();
  await f.store.createSession({id,config});
  const input = text => ({item:protocolFor(config).userMessage(text)});
  await f.store.append(id,'item/input',input('stale'));
  await f.runtime.load(id);
  const restored = legacy()+jsonl([line(0,'item/input',input('restored'))]);
  f.files.set(f.path,restored);
  assert.equal((await f.runtime.send(id,'next')).error?.code,'SESSION_RELOAD');
  assert.equal(f.text(),restored);
  assert.equal(f.requests.length,0);
  await f.runtime.load(id);
  assert.equal((await f.runtime.send(id,'next')).status,'complete');
  assert.match(f.requests[0],/restored/);
  assert.doesNotMatch(f.requests[0],/stale/);
});

test('a competing compaction cannot leave a rejected checkpoint active', async () => {
  const { CompactionTransaction } = require('../src/quick-ask/compaction');
  const f = fixture();
  await f.store.createSession({id,config});
  await f.store.append(id,'item/input',{item:protocolFor(config).userMessage('old')});
  const other = new QuickAskSessionStore({pluginData:{dataAdapter:f.adapter},scheduler});
  const tx = sessionStore => new CompactionTransaction({sessionStore,sessionId:id,config});
  const a = tx(f.store), b = tx(other);
  const options = {range:{from:0,to:0},mode:'fallback',estimatedBefore:100};
  await a.start(options);
  await assert.rejects(b.start(options),/Invalid/);
  const result = await a.commit({checkpoint:{framed:'A'},estimatedAfter:10});
  assert.equal(result.status,'committed');
  assert.deepEqual((await f.runtime.load(id)).state.compactedSurface,result.checkpoint);
});

test('retrieve writes legacy output lines and advances the first-send guard only for its own changes', async () => {
  const wire = protocolFor(config);
  const raw = legacy()+jsonl([line(0,'turn/started',{turnId:'t',config}),
    line(1,'turn/response-created',{turnId:'t',responseId:'r',stored:true}),
    line(2,'item/input',{items:[wire.userMessage('q')]})]);
  const output = [{type:'reasoning',summary:[]},wire.assistantMessage('retrieved')];
  for (const external of [false,true]) {
    const f = fixture(raw);
    const recovered = await f.runtime.recover(id,{retrieve:async()=>{
      if (external) await new QuickAskSessionStore({pluginData:{dataAdapter:f.adapter},scheduler}).rename(id,'outside');
      return {status:'completed',text:'retrieved',output};
    }});
    assert.equal(recovered.status,'complete');
    const log = parseLog(f.text());
    assert.deepEqual(log.records.filter(r=>r.kind==='item/output').map(r=>r.payload.item),output);
    assert.ok(!f.text().includes(NEUTRAL_HISTORY));
    const send = await f.runtime.send(id,'next');
    if (external) assert.equal(send.error.code,'SESSION_RELOAD');
    else {
      assert.equal(send.status,'complete');
      assert.match(f.requests[0],/retrieved/);
    }
  }
});

test('retrieve of hosted search and its process steps allows the first legacy continuation', async () => {
  const wire = protocolFor(config);
  const f = fixture(legacy()+jsonl([line(0,'turn/started',{turnId:'t',config,processVersion:1}),
    line(1,'turn/response-created',{turnId:'t',responseId:'r',stored:true}),
    line(2,'item/input',{items:[wire.userMessage('q')]})]));
  const output = [{type:'web_search_call',id:'hosted',status:'completed'},wire.assistantMessage('retrieved')];
  const result = await f.runtime.recover(id,{retrieve:async()=>({status:'completed',text:'retrieved',output})});
  assert.equal(result.status,'complete');
  const {records} = parseLog(f.text());
  for (const kind of ['turn/tool-finished','turn/process']) assert.ok(records.some(r=>r.kind===kind));
  assert.deepEqual(records.filter(r=>r.kind==='item/output').map(r=>r.payload.item),output);
  assert.ok(!f.text().includes(NEUTRAL_HISTORY));
  const sent = await f.runtime.send(id,'next');
  assert.equal(sent.status,'complete',sent.error?.code);
  assert.match(f.requests[0],/web_search_call.*retrieved/);
});

for (const mode of ['filtered','mixed','incomplete','failed','stopped']) {
  test('Responses commits missing outcomes before the next request for '+mode+' calls', async () => {
    const call = {type:'function_call',call_id:'c',name:['filtered','mixed'].includes(mode)?'mystery':'read-text-file',arguments:'{}'};
    const wire = protocolFor(config);
    const reply = () => response([wire.assistantMessage('ok')]);
    const f = fixture(legacy(),n=>{
      if (n > 1) return reply();
      if (mode === 'mixed') return response([call,{...call,call_id:'known',name:'read-text-file'}]);
      if (mode === 'filtered' || mode === 'incomplete') return response([call],mode === 'incomplete');
      return {status:200,body:(async function* () {
        yield response([]).body[0];
        yield 'event: response.output_item.done\ndata: '+JSON.stringify({output_index:0,item:call})+'\n\n';
        if (mode === 'stopped') await f.runtime.stop(id);
        throw Error('stream lost');
      })()};
    });
    await f.runtime.load(id);
    const result = await f.runtime.send(id,'read');
    assert.equal(result.status,['filtered','mixed'].includes(mode)?'complete':mode);
    const text = f.text();
    const outcomes = items => items.filter(i=>i.type==='function_call_output' && i.output.includes('TOOL_OUTCOME_UNKNOWN'));
    assert.deepEqual(outcomes(f.runtime.stateFor(id).items).map(i=>i.call_id),['c']);
    assert.ok(text.indexOf('TOOL_OUTCOME_UNKNOWN') < text.indexOf('turn/finished'));
    if (mode === 'mixed') assert.equal(outcomes(JSON.parse(f.requests[1]).input).length,1);
    const reopened = fixture(text,reply);
    assert.equal((await reopened.runtime.recover(id)).status,'clean');
    assert.equal(reopened.text(),text);
    for (const run of [f,reopened]) assert.equal((await run.runtime.send(id,'next')).status,'complete');
    assert.equal(f.requests.at(-1),reopened.requests[0]);
  });
}

test('legacy Responses recovery indexes the callId alias before the item id', async () => {
  const item = {type:'function_call',id:'fc_id',callId:'alias',name:'mystery',arguments:'{}'};
  const log = legacy()+jsonl([line(0,'turn/started',{turnId:'t',config}),
    line(1,'item/output',{item}),line(2,'turn/finished',{turnId:'t',state:'incomplete'})]);
  const f = fixture(log);
  assert.equal((await f.runtime.recover(id)).status,'clean');
  const tools = f.runtime.stateFor(id).items;
  assert.deepEqual(tools.map(item=>item.call_id),['alias','alias']);
  assert.match(tools[1].output,/TOOL_OUTCOME_UNKNOWN/);
  const reopened = fixture(f.text());
  assert.equal((await reopened.runtime.recover(id)).status,'clean');
  assert.equal(reopened.text(),f.text());
});

test('Responses backfills the committed callId alias once, with identical live and reopened requests', async () => {
  const call = {type:'function_call',id:'fc_id',callId:'alias',name:'mystery',arguments:'{}'};
  const reply = () => response([protocolFor(config).assistantMessage('ok')]);
  const f = fixture(legacy(),n=>n===1 ? response([call],true) : reply());
  await f.runtime.load(id);
  assert.equal((await f.runtime.send(id,'read')).status,'incomplete');
  const reopened = fixture(f.text(),reply);
  assert.equal((await f.runtime.send(id,'next')).status,'complete');
  const tools = JSON.parse(f.requests[1]).input.filter(item=>item.type.startsWith('function_call'));
  assert.deepEqual(tools.map(item=>item.call_id),['alias','alias']);
  assert.match(tools[1].output,/TOOL_OUTCOME_UNKNOWN/);
  const before = reopened.text();
  assert.equal((await reopened.runtime.recover(id)).status,'clean');
  assert.equal(reopened.text(),before);
  assert.equal((await reopened.runtime.send(id,'next')).status,'complete');
  assert.equal(reopened.requests[0],f.requests[1]);
});

test('an empty terminal output keeps confirmed unknown calls alongside executed calls', async () => {
  const calls = ['read-text-file','mystery'].map((name,i)=>({
    type:'function_call',id:'fc'+i,call_id:'c'+i,name,arguments:'{}',
  }));
  const first = response([]);
  first.body.splice(1,0,...calls.map((item,output_index)=>
    'data: '+JSON.stringify({type:'response.output_item.done',output_index,item})+'\n\n'));
  const f = fixture(legacy(),n=>n===1 ? first : response([protocolFor(config).assistantMessage('ok')]));
  await f.runtime.load(id);
  assert.equal((await f.runtime.send(id,'read')).status,'complete');
  assert.equal(f.requests.length,2);
  const tools = items => items.filter(i=>i.type.startsWith('function_call'));
  const batch = tools(JSON.parse(f.requests[1]).input);
  assert.deepEqual(batch.slice(0,2),calls);
  assert.deepEqual(batch.slice(2).map(i=>i.call_id),['c0','c1']);
  assert.doesNotMatch(batch[2].output,/TOOL_OUTCOME_UNKNOWN/);
  assert.match(batch[3].output,/TOOL_OUTCOME_UNKNOWN/);
  const reopened = fixture(f.text());
  assert.equal((await reopened.runtime.recover(id)).status,'clean');
  assert.deepEqual(tools(reopened.runtime.stateFor(id).items),batch);
});

test('a partial terminal output matches call_id before its shifted array index', async () => {
  const a = {type:'function_call',id:'fc_a',call_id:'a',name:'read-text-file',arguments:'{}'};
  const b = {type:'function_call',call_id:'b',name:'mystery',arguments:'{}'};
  const first = response([b]);
  first.body.splice(1,0,...[a,{...b,id:'fc_b'}].map((item,output_index)=>
    'data: '+JSON.stringify({type:'response.output_item.done',output_index,item})+'\n\n'));
  const f = fixture(legacy(),n=>n===1 ? first : response([protocolFor(config).assistantMessage('ok')]));
  await f.runtime.load(id);
  assert.equal((await f.runtime.send(id,'read')).status,'complete');
  assert.equal(f.requests.length,2);
  const tools = items => items.filter(i=>i.type.startsWith('function_call'));
  const batch = tools(JSON.parse(f.requests[1]).input);
  assert.deepEqual(batch.filter(i=>i.type==='function_call').map(i=>i.call_id).sort(),['a','b']);
  const results = batch.filter(i=>i.type==='function_call_output');
  assert.equal(results.length,2);
  assert.doesNotMatch(results.find(i=>i.call_id==='a').output,/TOOL_OUTCOME_UNKNOWN/);
  assert.match(results.find(i=>i.call_id==='b').output,/TOOL_OUTCOME_UNKNOWN/);
  const reopened = fixture(f.text());
  assert.equal((await reopened.runtime.recover(id)).status,'clean');
  assert.deepEqual(tools(reopened.runtime.stateFor(id).items),batch);
});

test('an accepted overflow settles usage and backfills confirmed calls without resubmitting', async () => {
  const item = {type:'function_call',id:'fc',call_id:'c',name:'read-text-file',arguments:'{}'};
  const failure = {error:{code:'CONTEXT_OVERFLOW'},output:[],usage:{input_tokens:18,output_tokens:2,total_tokens:20}};
  const f = fixture(legacy({...config,baseUrl:'https://api.openai.com/v1'}),n=>n===3 ? {status:200,body:[response([]).body[0],
    'data: '+JSON.stringify({type:'response.output_item.done',output_index:0,item})+'\n\n',
    'data: '+JSON.stringify({type:'response.failed',response:failure})+'\n\n',
  ]} : response([protocolFor(config).assistantMessage('ok')]));
  await f.runtime.load(id);
  for (const question of ['older '.repeat(1000),'recent']) await f.runtime.send(id,question);
  const result = await f.runtime.send(id,'unique question');
  assert.equal(f.requests.length,3);
  assert.equal(result.status,'failed');
  assert.equal(result.accepted,true);
  assert.equal(result.error.code,'CONTEXT_OVERFLOW');
  const reopened = fixture(f.text());
  await reopened.runtime.load(id);
  for (const run of [f,reopened]) {
    assert.equal(run.runtime.snapshot(id).sessionUsage,34);
    const items = run.runtime.stateFor(id).items;
    assert.equal(items.filter(i=>messageText(i)==='unique question').length,1);
    const tools = items.filter(i=>i.type.startsWith('function_call'));
    assert.deepEqual(tools.map(i=>i.call_id),['c','c']);
    assert.match(tools[1].output,/TOOL_OUTCOME_UNKNOWN/);
  }
});

test('arguments.done with only an output index confirms the original call before a stream error', async () => {
  const item = {type:'function_call',id:'fc',call_id:'c',name:'read-text-file',arguments:''};
  const args = '{"path":"x.md"}';
  const f = fixture(legacy(),()=>({status:200,body:[response([]).body[0],...[
    {type:'response.output_item.added',output_index:0,item},
    {type:'response.function_call_arguments.done',output_index:0,arguments:args},
    {type:'error',error:{message:'lost'}},
  ].map(data=>'data: '+JSON.stringify(data)+'\n\n')]}));
  await f.runtime.load(id);
  assert.equal((await f.runtime.send(id,'read')).status,'failed');
  const tools = f.runtime.stateFor(id).items.filter(i=>i.type.startsWith('function_call'));
  assert.deepEqual(tools.map(i=>i.call_id),['c','c']);
  assert.equal(tools[0].arguments,args);
  assert.match(tools[1].output,/TOOL_OUTCOME_UNKNOWN/);
});

test('a stream error preserves only completed calls, never partial argument deltas', async () => {
  const call = {type:'function_call',id:'fc',call_id:'partial',name:'read-text-file',status:'in_progress'};
  const frame = (event,data) => 'event: '+event+'\ndata: '+JSON.stringify(data)+'\n\n';
  const f = fixture(legacy(),n=>n>1 ? response([]) : {status:200,body:[
    response([]).body[0],
    frame('response.output_item.done',{output_index:0,item:{...call,id:'done',call_id:'kept',status:'completed',arguments:'{}'}}),
    frame('response.output_item.added',{output_index:1,item:call}),
    frame('response.function_call_arguments.delta',{output_index:1,item_id:'fc',delta:'{"path":'}),
    frame('error',{error:{code:'server_error',message:'stream lost'}}),
  ]});
  await f.runtime.load(id);
  assert.equal((await f.runtime.send(id,'read')).status,'failed');
  assert.doesNotMatch(f.text(),/"partial"/);
  const reopened = fixture(f.text());
  assert.equal((await reopened.runtime.recover(id)).status,'clean');
  assert.equal(reopened.text(),f.text());
  const live = f.runtime.snapshot(id), restored = reopened.runtime.snapshot(id);
  const activities = snapshot => snapshot.toolGroups.flatMap(group=>group.calls.map(call=>
    [group.id,call.callId,call.name,call.arguments,call.status,call.summary]));
  assert.deepEqual(activities(live),activities(restored));
  assert.equal(live.toolGroups[0].calls[0].status,'interrupted');
  assert.deepEqual(live.process,restored.process);
  assert.deepEqual(live.process.map(step=>[step.kind,step.groupId,step.callId]),[['tool',live.toolGroups[0].id,'kept']]);
  for (const run of [f,reopened]) {
    assert.equal((await run.runtime.send(id,'next')).status,'complete');
    const tools = JSON.parse(run.requests.at(-1)).input.filter(item=>item.type.startsWith('function_call'));
    assert.deepEqual(tools.map(item=>item.call_id),['kept','kept']);
    assert.match(tools[1].output,/TOOL_OUTCOME_UNKNOWN/);
  }
});

test('unrecognized legacy fields do not identify a draft format', async () => {
  const item = protocolFor(config).userMessage('usable');
  for (const fields of [{layout:'compact'},{layout:'items'},{units:[]},{cut:{},replacement:'other'}]) {
    const f = fixture(legacy()+jsonl([line(0,'item/input',{item,...fields})]));
    assert.deepEqual((await f.runtime.load(id)).state.items,[item]);
    assert.equal((await f.runtime.send(id,'next')).status,'complete');
  }
});

for (const level of ['record','event','block','part','checkpoint']) {
  test('ignorable '+level+' extensions stay out of replay, pairing and requests', async () => {
    const wire = protocolFor(config);
    const f = fixture();
    await f.store.createSession({id,config});
    await f.store.append(id,'item/input',{items:[wire.userMessage('search'),wire.userMessage('question')],
      searchState:{index:0,enabled:true}});
    const [call,result] = wire.toolContinuationItems({calls:[{callId:'c',name:'get-image',arguments:'{}'}],outputs:['ok']});
    await f.store.append(id,'item/output',{items:[wire.assistantMessage('working'),call],tool:true});
    await f.store.append(id,'item/output',{item:result,tool:true});
    const log = parseLog(f.text());
    const extra = {kind:'future',parts:[{kind:'call',callId:'fake'}],text:'not in history',replay:{v:9}};
    if (level==='record') log.records.push(line(4,'future/record',extra));
    if (level==='event') log.records.push(line(4,'item/output',{event:extra,item:wire.assistantMessage('not in history')}));
    if (level==='block') {
      log.records[1].payload.event.blocks.unshift(extra);
      log.records[1].payload.searchState.index++;
      log.records[2].payload.event.blocks.push(extra);
    }
    if (level==='part') {
      log.records[2].payload.event.blocks[0].parts.push(extra);
      log.records[3].payload.event.result.parts.unshift(extra);
    }
    if (level==='checkpoint') log.records.push(line(4,'compaction/start',{cut:'future',replacement:[]}),
      line(5,'compaction/end',{ok:false}));
    const raw = jsonl([log.header,...log.records]);
    const reader = fixture(raw);
    assert.equal((await reader.runtime.recover(id)).status,'clean');
    const {state,parsed} = await reader.runtime.load(id);
    assert.equal(reader.text(),raw);
    assert.equal(state.readOnly,false);
    assert.equal(state.searchStates.get(state.items[0]),true);
    assert.deepEqual(state.items.slice(2),[wire.assistantMessage('working'),call,result].map(copy));
    assert.doesNotMatch(JSON.stringify(parsed.records),/not in history/);
    assert.equal((await reader.runtime.send(id,'continue')).status,'complete');
    assert.doesNotMatch(reader.requests[0],/not in history|fake|TOOL_OUTCOME_UNKNOWN/);
  });
}

for (const protocol of ['responses', 'chat-completions']) {
  test(protocol + ' retained images survive restart, export, switches and edits with permanent per-occurrence decisions', async () => {
    const { prepareImages } = require('../src/quick-ask/images');
    const cfg = { ...config, protocol };
    const source = new Map();
    const path = 'figures/a.png';
    const bytes = n => Uint8Array.of(137,80,78,71,13,10,26,10,n);
    const sent = [], reads = [];
    function open(f) {
      return createConversation({ sessionStore: f.store, tracker: f.tracker, getSettings: () => ({ quickAsk: cfg }),
        environment: { scheduler, secrets: { resolve: () => 'fixture' },
          images: { readForSend: (paths, options) => prepareImages(paths, {
            stat: async key => source.has(key) ? { size: 9 } : null,
            readBinary: async key => { reads.push(key); if (source.get(key) === 'error') throw Error('temporary'); return source.get(key); },
          }, options) },
          network: { async fetch(_, { body }) {
            sent.push({ body, log: parseLog(f.text()) });
            const response = protocol === 'responses'
              ? 'event: response.created\ndata: {"response":{"id":"ok"}}\n\nevent: response.completed\ndata: {"response":{"id":"ok","output":[]}}\n\n'
              : 'data: {"choices":[{"index":0,"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n';
            return { status: 200, body: [response] };
          } },
        } });
    }
    const f = fixture();
    await f.store.createSession({ id, config: cfg });
    const runtime = open(f);
    await runtime.load(id);
    source.set(path, bytes(1));
    const options = { images: [path], editDraft: { ...draft, composer: '', images: [path] } };
    assert.equal((await runtime.send(id, '', options)).status, 'complete');
    const saved = parseLog(f.text());
    const at = saved.records.findIndex(r => r.kind === 'history/input');
    assert.deepEqual(saved.records[at-1].payload, { features: ['retained-images-v1'], minVersion: '1.2.0' });
    const retained = saved.records[at].payload.retainedImages;
    assert.equal(retained[0].size, 9);
    assert.equal(retained[0].path, path);
    assert.match(retained[0].sha256, /^[a-f0-9]{64}$/);
    assert.equal(isWritableSession({ ...saved, records: saved.records.filter((_, index) => index !== at-1) }), false);
    const fresh = fixture(f.text()), reopened = open(fresh);
    const { state } = await reopened.load(id);
    assert.deepEqual(state.items, runtime.stateFor(id).items);
    assert.equal((await runtime.send(id, 'Next', { editDraft: draft })).status, 'complete');
    assert.equal((await reopened.send(id, 'Next', { editDraft: draft })).status, 'complete');
    assert.equal(sent.at(-1).body, sent.at(-2).body);
    assert.match(sent.at(-1).body, /data:image/);
    assert.equal((await runtime.withdraw(id)).status, 'committed');
    assert.equal((await runtime.configure(id, { model: 'gpt-4o' })).status, 'committed');
    assert.equal((await runtime.send(id, 'Edited', { editDraft: draft })).status, 'complete');
    assert.match(sent.at(-1).body, /data:image/);
    const count = sent.length;
    source.set(path, 'error');
    const failed = await runtime.send(id, 'Retry');
    assert.equal(failed.status, 'failed');
    assert.equal(failed.error.code, 'IMAGE_READ');
    assert.equal(sent.length, count);
    assert.ok(!f.text().includes('session/images'));
    source.set(path, bytes(2));
    assert.equal((await runtime.send(id, 'Retry', options)).status, 'complete');
    const changed = '[Image omitted: "figures/a.png" has changed since it was sent. Call get-image to view the current version.]';
    const revisions = log => log.records.filter(r => r.kind === 'session/images').flatMap(r => r.payload.changes);
    assert.equal(revisions(sent.at(-1).log)[0].placeholder, changed, 'already durable when fetch begins');
    assert.equal(sent.at(-1).body.match(/data:image/g).length, 1, 'new occurrence survives');
    assert.equal((await runtime.withdraw(id)).status, 'committed');
    assert.equal((await runtime.configure(id, { systemPrompt: 'another role' })).status, 'committed');
    source.set(path, bytes(1));
    const previous = reads.length;
    await runtime.send(id, 'Keep the decision');
    assert.equal(reads.length, previous);
    assert.match(sent.at(-1).body, /has changed since it was sent/);
    assert.doesNotMatch(sent.at(-1).body, /data:image/);
    assert.equal(revisions(parseLog(f.text())).length, 1);
    assert.equal(parseLog(f.text()).records.filter(r => r.payload?.features?.includes('retained-images-v1')).length, 1);

    const exported = buildExport({ sessions: [{ id, ...saved }] });
    assert.doesNotMatch(JSON.stringify(exported), /data:image/);
    const imported = fixture(), next = open(imported);
    await imported.store.importSession(exported.sessions[0]);
    await next.load(id);
    source.clear();
    await next.send(id, 'Where?');
    const missing = '[Image omitted: "figures/a.png" could not be found.]';
    assert.equal(revisions(sent.at(-1).log)[0].placeholder, missing);
    source.set(path, bytes(1));
    await next.load(id);
    await next.send(id, 'Still missing');
    assert.equal(revisions(sent.at(-1).log).length, 1);
    assert.doesNotMatch(sent.at(-1).body, /data:image/);
    assert.match(sent.at(-1).body, /could not be found/);
  });
}

test('replay keeps retained images on the last user message before a trailing non-user item', async () => {
  const f = fixture();
  const { userMessage } = protocolFor(config);
  await f.store.createSession({ id, config });
  await f.store.append(id, 'turn/started', { turnId: 'one' });
  await f.store.append(id, 'item/input', {
    items: [userMessage('Context'), userMessage('Question'), { type: 'future-input' }],
    images: ['fig.png'], retainedImages: [{ path: 'fig.png', sha256: 'a'.repeat(64), size: 3 }],
  });
  await f.store.append(id, 'turn/finished', { turnId: 'one', state: 'complete' });
  await f.runtime.load(id);
  assert.equal((await f.runtime.send(id, 'Continue')).status, 'complete');
  const { input } = JSON.parse(f.requests[0]);
  const illustrated = input.filter(item => item.content?.some(part => part.type === 'input_image'));
  assert.deepEqual(illustrated.map(item => item.content.map(part => part.text ?? part.type)),
    [['Question', 'fig.png', 'input_image']]);
  assert.ok(input.some(item => item.type === 'future-input'));
});

test('an old image-only question stays absent while an old tool is pinned just once', async () => {
  const wire = protocolFor(config);
  const [call, result] = wire.toolContinuationItems({ calls: [{ callId: 'c', name: 'get-image', arguments: '{}' }], outputs: ['Image read.'] });
  const text = legacy() + jsonl([
    line(0, 'turn/started', { turnId: 'old', question: '' }),
    line(1, 'item/input', { items: [wire.userMessage('')], images: ['old.png'] }),
    line(2, 'item/output', { tool: true, item: call }),
    line(3, 'item/output', { tool: true, item: result, imagePaths: ['fig.png'] }),
    line(4, 'turn/finished', { turnId: 'old', state: 'complete' }),
  ]);
  const f = fixture(text);
  assert.equal((await f.runtime.load(id)).state.items.length, 2);
  assert.equal(f.text(), text);
  await f.runtime.send(id, 'continue');
  assert.equal(f.requests[0].match(/data:image/g).length, 1);
  const changes = () => parseLog(f.text()).records.filter(r => r.kind === 'session/images').flatMap(r => r.payload.changes);
  assert.deepEqual(changes()[0].ref, { path: 'fig.png', sha256: 'a'.repeat(64), size: 3 });
  await f.runtime.load(id);
  await f.runtime.send(id, 'again');
  assert.equal(changes().length, 1);
  assert.equal(f.requests[1].match(/data:image/g).length, 1);
});

test('image-only questions count in new checkpoint coordinates and withdrawal removes their checkpoint', async () => {
  const f = fixture();
  await f.store.createSession({ id, config });
  await f.runtime.load(id);
  await f.runtime.send(id, '', { images: ['a.png'], editDraft: { ...draft, images: ['a.png'] } });
  const live = f.runtime.stateFor(id);
  const last = live.items.length - 1;
  const range = { from: 0, to: last };
  const turnId = live.turn.turnId;
  await f.store.append(id, 'compaction/start', { turnId, range });
  await f.store.append(id, 'compaction/checkpoint', { turnId, range, checkpoint: { framed: 'Summary' } });
  await f.store.append(id, 'compaction/end', { turnId, range, ok: true });
  const { state } = await f.runtime.load(id);
  assert.equal(state.items.length, last + 1);
  assert.equal(state.compactedItems.length, 0);
  assert.ok(state.authorizedImagePaths.has('a.png'));
  assert.equal((await f.runtime.withdraw(id)).status, 'committed');
  assert.equal(state.items.length, 0);
  assert.equal(state.compactedSurface, null);
  assert.equal(state.authorizedImagePaths.size, 0);
});

function oldImageResults(...batches) {
  const [call, result] = protocolFor(config).toolContinuationItems({
    calls: [{ callId: 'call_0', name: 'get-image', arguments: '{}' }], outputs: ['Image read.'] });
  return legacy() + jsonl([
    line(0, 'turn/started', { turnId: 'old', question: 'inspect' }),
    line(1, 'item/input', { items: [protocolFor(config).userMessage('inspect')] }),
    ...batches.flatMap((imagePaths, i) => [
      line(2*i + 2, 'item/output', { tool: true, item: call }),
      line(2*i + 3, 'item/output', { tool: true, item: result, imagePaths }),
    ]),
    line(2*batches.length + 2, 'turn/finished', { turnId: 'old', state: 'complete' }),
  ]);
}

const imageChanges = f => parseLog(f.text()).records.filter(r => r.kind === 'session/images').flatMap(r => r.payload.changes);

test('repeated tool ids in legacy history pin every image in result order and reopen', async () => {
  const f = fixture(oldImageResults(['a.png', 'b.png'], ['c.png']));
  await f.runtime.load(id);
  assert.equal((await f.runtime.send(id, 'continue')).status, 'complete');
  assert.deepEqual(imageChanges(f).map(c => [JSON.parse(c.target), c.ref.path]),
    ['a.png', 'b.png', 'c.png'].map((path, i) => [['old', 'call_0', i], path]));
  await f.runtime.load(id);
  assert.equal((await f.runtime.send(id, 'again')).status, 'complete');
  assert.equal(imageChanges(f).length, 3);
  assert.equal(f.requests[1].match(/data:image/g).length, 3);
});

test('two live tool rounds keep the provider id and their own bytes, including on replay', async () => {
  let reads = 0;
  const f = fixture(legacy(), n => response(n <= 2 ? [{ type: 'function_call', call_id: 'call_0',
    id: 'fc' + n, name: 'get-image', arguments: '{"path":"a.png"}' }] : []), {
    readForSend: async ([path]) => {
      const version = Math.min(++reads, 3);
      return [{ path, size: 3, sha256: String(version).repeat(64), url: 'data:image/png;base64,AAA' + version }];
    },
  });
  await f.runtime.load(id);
  assert.equal((await f.runtime.send(id, 'inspect', { images: ['a.png'] })).status, 'complete');
  const tools = body => JSON.parse(body).input.filter(item => item.type === 'function_call_output');
  assert.deepEqual(tools(f.requests[2]).map(item => [item.call_id, item.output[1].image_url]),
    [2, 3].map(n => ['call_0', 'data:image/png;base64,AAA' + n]));
  assert.equal(reads, 3);
  await f.runtime.load(id);
  assert.equal((await f.runtime.send(id, 'again')).status, 'complete');
  const [first, second] = tools(f.requests[3]);
  assert.match(first.output[1].text, /has changed/);
  assert.match(second.output[1].image_url, /AAA3$/);
  await f.runtime.load(id);
  assert.equal((await f.runtime.send(id, 'once more')).status, 'complete');
  assert.deepEqual(tools(f.requests[4]), [first, second]);
});

test('invalid, oversized and empty legacy results are changed, while I/O failures are retryable', async () => {
  const { prepareImages, IMAGE_MAX_BYTES } = require('../src/quick-ask/images');
  let failed = true;
  const f = fixture(oldImageResults(['bad.png', 'big.png', 'empty.png']), null, {
    readForSend: (paths, options) => prepareImages(paths, {
      stat: async path => ({ size: path === 'big.png' ? IMAGE_MAX_BYTES + 1 : path === 'empty.png' ? 0 : 1 }),
      readBinary: async () => { if (failed) throw Error('I/O'); return Uint8Array.of(1); },
    }, options),
  });
  await f.runtime.load(id);
  assert.equal((await f.runtime.send(id, 'inspect')).error.code, 'IMAGE_READ');
  assert.deepEqual(imageChanges(f), []);
  failed = false;
  assert.equal((await f.runtime.send(id, 'retry')).status, 'complete');
  assert.equal(f.requests[0].match(/has changed/g).length, 3);
  assert.equal(imageChanges(f).length, 3);
});

test('inaccessible imported references recover by content or become permanently missing without a read', async () => {
  const { createImageFiles } = require('../src/quick-ask/image-files');
  const { imageHash } = require('../src/quick-ask/images');
  const bytes = Uint8Array.of(137,80,78,71,13,10,26,10,1);
  const paths = ['a', 'b'].map(name => '.old/plugins/quick-ask/quick-ask/image-cache/' + name + '.png');
  const original = fixture(legacy(), null, { readForSend: async () => Promise.all(paths.map(async (path, i) =>
    ({ path, size: bytes.length, sha256: i ? 'b'.repeat(64) : await imageHash(bytes), url: 'data:image/png;base64,AAAA' }))) });
  await original.runtime.load(id);
  await original.runtime.send(id, 'inspect', { images: paths });
  const reads = [];
  const f = fixture(original.text(), null, createImageFiles({
    readable: path => path === 'moved.png', files: () => [{ path: 'moved.png', stat: { size: bytes.length } }],
    adapter: { stat: async path => { reads.push(path); return { size: bytes.length }; }, readBinary: async () => bytes },
  }));
  await f.runtime.load(id);
  assert.equal((await f.runtime.send(id, 'continue')).status, 'complete');
  assert.deepEqual([...new Set(reads)], ['moved.png']);
  assert.match(f.requests[0], /data:image/);
  assert.equal(imageChanges(f).length, 1);
  assert.ok(imageChanges(f)[0].placeholder.includes(paths[1] + '" could not be found'));
});

for (const failure of ['log', 'index']) test('a failed image ' + failure + ' commit requires replay before retry', async () => {
  let missing = false;
  const f = fixture(legacy(), null, { readForSend: async paths => missing ? [] :
    paths.map(path => ({ path, size: 3, sha256: 'a'.repeat(64), url: 'data:image/png;base64,AAAA' })) });
  await f.runtime.load(id);
  await f.runtime.send(id, 'inspect', { images: ['a.png'] });
  await f.runtime.send(id, 'next');
  missing = true;
  const method = failure === 'index' ? 'write' : 'process';
  const original = f.adapter[method];
  f.adapter[method] = async (key, update) => {
    if (key === f.store.indexPath || update(f.text()).includes('"session/images"')) throw Error('disk full');
    return original(key, update);
  };
  const result = failure === 'index' ? await f.runtime.compactNow(id) : await f.runtime.send(id, 'retry');
  f.adapter[method] = original;
  assert.equal(result.status, 'failed');
  assert.equal(result.error.code, 'SESSION_RELOAD');
  assert.equal(imageChanges(f).length, failure === 'index' ? 1 : 0);
  assert.equal((await f.runtime.send(id, 'retry')).error?.code, 'SESSION_RELOAD');
  assert.equal((await f.runtime.compactNow(id)).error?.code, 'SESSION_RELOAD');
  assert.equal(f.requests.length, 2);
  await f.runtime.load(id);
  assert.equal((await f.runtime.send(id, 'retry')).status, 'complete');
  assert.match(f.requests.at(-1), /could not be found/);
  assert.equal(imageChanges(f).length, 1);
});

test('a short or long read cannot permanently change a retained image', async () => {
  const { prepareImages } = require('../src/quick-ask/images');
  let size = 9;
  const f = fixture(legacy(), null, {
    readForSend: (paths, options) => prepareImages(paths, {
      stat: async () => ({ size: 9 }),
      readBinary: async () => Uint8Array.of(137,80,78,71,13,10,26,10,1,2).slice(0, size),
    }, options),
  });
  await f.runtime.load(id);
  await f.runtime.send(id, 'inspect', { images: ['a.png'] });
  for (size of [8, 10, 0]) {
    assert.equal((await f.runtime.send(id, 'retry')).error?.code, 'IMAGE_READ');
    assert.deepEqual(imageChanges(f), []);
  }
  assert.equal(f.requests.length, 1);
  size = 9;
  assert.equal((await f.runtime.send(id, 'retry')).status, 'complete');
  assert.match(f.requests.at(-1), /data:image/);
});

test('switching checks inline images in imported legacy input even without a turn ID', async () => {
  for (const protocol of ['responses', 'chat-completions']) {
    const settings = { ...config, protocol };
    const item = protocolFor(settings).imageMessage('Look', [{ url: 'data:image/png;base64,YWJj' }]);
    const f = fixture(jsonl([header(settings), line(0, 'item/input', { items: [item] })]));
    await f.runtime.load(id);
    const before = f.text();
    assert.equal((await f.runtime.configure(id, { model: 'o3-mini' })).error.code, 'HISTORY_HAS_IMAGES');
    assert.equal(f.text(), before);
  }
});

for (const protocol of ['responses', 'chat-completions', 'anthropic-messages']) {
  test(protocol + ' renames only the file calls in native and neutral history during replay', () => {
    const config = { protocol }, name = 'get-full-file';
    const input = { path: 'get-full-file.md' }, args = JSON.stringify(input);
    const output = '1 | get-full-file';
    const call = protocol === 'responses'
      ? { type: 'function_call', call_id: 'c', name, arguments: args }
      : protocol === 'chat-completions'
        ? { role: 'assistant', content: null, reasoning_content: name,
          tool_calls: [{ id: 'c', type: 'function', function: { name, arguments: args } }],
          extra_content: { google: { nativeContent: { role: 'model', parts: [
            { functionCall: { id: 'c', name, args: input }, thoughtSignature: name },
          ] } } } }
        : { type: 'anthropic_message', role: 'assistant', content: [
          { type: 'thinking', thinking: name, signature: 'signed' },
          { type: 'tool_use', id: 'c', name, input },
        ] };
    const result = protocolFor(config).toolContinuationItems({ calls: [{ name, callId: 'c' }], outputs: [output] }).at(-1);
    const features = protocol === 'anthropic-messages' ? [NEUTRAL_HISTORY, 'anthropic-messages-v1'] : [NEUTRAL_HISTORY];
    const records = [declaration(0, null, features),
      line(1, 'turn/started', { turnId: 'old' }),
      line(2, 'item/output', { item: call, tool: true }), line(3, 'item/output', { item: result, tool: true })];
    const expected = copy(call);
    if (protocol === 'responses') expected.name = 'read-text-file';
    else if (protocol === 'chat-completions') {
      expected.tool_calls[0].function.name = 'read-text-file';
      expected.extra_content.google.nativeContent.parts[0].functionCall.name = 'read-text-file';
    } else expected.content[1].name = 'read-text-file';
    const native = protocol === 'anthropic-messages' ? records : records.slice(1);
    for (const log of [native, sessionViews({ config }, records).neutral]) {
      const original = copy(log);
      const { replay, neutral } = sessionViews({ config }, log);
      assert.deepEqual(replay.slice(-2).map(r => r.payload.item), [expected, result]);
      assert.deepEqual(log, original);
      assert.doesNotMatch(JSON.stringify(neutral), /read-text-file/);
    }
  });
}
