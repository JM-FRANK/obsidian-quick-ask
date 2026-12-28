// The disk format is independent of the request libraries. The replay view
// reconstructs the source protocol before any connection or Context projection.
const { isUserMessage, isMessage, messageText, isToolOutput, responsesCallId, callsFromItem, toolOutputId } = require('./protocol');
const { pdfImages, pdfSummary } = require('./pdf-input');
const { imagePaths } = require('./images');
const { effectiveRecords } = require('./session-editing');
const { acceptedExplorations } = require('./selection-transfer');
const { renderContextEnvelope } = require('./prompt-renderer');
const { compactionCoordinates, isStructurallyBalanced } = require('./compaction');

/**
 * @typedef {'responses'|'chat-completions'|'anthropic-messages'} Protocol
 * @typedef {'none'|'low'|'medium'|'high'|'xhigh'|'max'} Effort
 * @typedef {Record<string,unknown>} JsonObject
 * @typedef {{protocol?:Protocol,baseUrl?:string,model?:string,secretId?:string,
 *   providerProfileId?:string,providerProfileName?:string|null,providerSearchMode?:'mixed'|'independent',
 *   systemProfileId?:string|null,systemProfileName?:string|null,systemPrompt?:string,
 *   contextWindowTokens?:number|null,language?:string,createdAt?:string|null,
 *   configurationVersion?:number,reasoningEffort?:Effort}} Config
 * @typedef {{kind:'header',schemaVersion?:1|2|3|4|5,sessionId:string,createdAt?:string,title?:string,config:Config}} Header
 * @typedef {{protocol:Protocol,baseUrl:string|null,model:string|null,secretId:string|null}} Origin
 * A physical seq counts every JSONL event after the header from zero. A
 * turnId owns a question, possibly several generations and tool batches.
 * An assistant event is ONE generation. A message groups its own ordered
 * parts (including Chat reasoning, refusal and calls). Expansion emits one
 * compatibility item/output per top-level block, in order, sharing seq.
 * Only the compatibility array uses native item positions. Input indices
 * address the original batch before filtering, and Step.order is local
 * to the process. Neither is a log position.
 *
 * @typedef {{v:1,origin:Origin,fields:JsonObject}} Replay
 * @typedef {{kind:'call',callId:string,name:string,args:string|JsonObject,replay?:Replay}} Call
 * @typedef {{kind:'text'|'refusal'|'thinking',text:string,topLevel?:true}|{kind:'image',url:string,detail?:string}|
 *   {kind:'unknownPart'}|Call} Part
 * @typedef {{kind:'message',role:'user'|'assistant'|'system'|'developer',
 *   purpose?:'question'|'context'|'searchState'|'exploration',
 *   parts:(Part & {replay?:Replay})[],empty?:true}} Message
 * @typedef {{kind:'reasoning',summary:string[]}|{kind:'effort',effort?:Effort}|
 *   {kind:'hostedSearch',status?:string}|{kind:'opaque'|'compaction'}} Extension
 * @typedef {{kind:'result',callId:string,parts:Part[]}} Result
 * @typedef {(Message|Extension|Call|Result)&{replay?:Replay}} Block
 * @typedef {{kind:'input'|'assistant',origin:Origin,blocks:Block[]}|
 *   {kind:'result',origin:Origin,result:Result}} HistoryEvent
 * @typedef {{path:string,text:string,from:number|null,to:number|null,id?:string,
 *   startLine?:number|null,startColumn?:number|null,startUnit?:number|null,lineOrigin?:'current'|'capture'}|
 *   {path:string,text:string,page:number,endPage?:number,id?:string}} Selection
 * @typedef {{kind:'file',path:string,text:string}|{kind:'diff',path:string,diff:string,rawText:string,projection:string}|
 *   {kind:'reference'|'deleted',path:string}|{kind:'renamed',oldPath:string,newPath:string}|
 *   ({kind:'selection'}&Selection)} Mutation
 * @typedef {{quote:string|null,question:string|null,answer:string,parent?:number,skeleton?:boolean}} BranchTurn
 * @typedef {{path:string}|{sourceKind:'sidebar',sessionId:string,messageKey:string,messageNumber:number,
 *   sessionTitle:string,explorationId:string,nodeIds:number[]}} TransferSource
 * @typedef {TransferSource & {turns:BranchTurn[],text:string}} Transfer
 * @typedef {TransferSource & {index:number,turns:BranchTurn[]}} TransferRef
 * @typedef {{version:1,composer:string,pending:{files:{path:string}[],selections:Selection[],
 *   images?:string[],explorations?:Transfer[]},images:string[]}} Draft
 * @typedef {{systemPrompt:string,rendererVersion:number}} SystemPrompt
 * @typedef {{rendered:string,additions:Mutation[],rendererVersion:number}} ContextEnvelope
 * @typedef {{path:string,sha256:string,size:number,storedPath?:string}} ImageRef
 * @typedef {{path:string,content:'full'|'outline'|'pages',pages:number[]}} PdfSummary
 * @typedef {{number:number,kind:'text',text:string}|{number:number,kind:'image',
 *   images:{part:null|'top'|'bottom',image?:ImageRef,referenceOnly?:true}[]}} PdfPage
 * @typedef {{path:string,totalPages:number,content:'full'|'outline'|'pages',outline?:string|null,pages:PdfPage[]}} PdfInput
 * @typedef {{target:string,ref?:ImageRef,placeholder?:string}} ImageChange
 * @typedef {{pdfs?:PdfInput[],pdfIndex?:number,unreadTo?:number,retainedImages?:ImageRef[],items?:JsonObject[],item?:JsonObject,tool?:boolean,images?:string[],imagePaths?:string[],
 *   searchState?:{index:number,enabled:boolean},explorations?:TransferRef[]}} LegacyItems
 * @typedef {LegacyItems & {event:HistoryEvent,recovered?:true,turnId?:string}} ItemPayload
 * @typedef {{url:string,title:string,snippet?:string}} Source
 * @typedef {{provider:string,status:string,code?:string|null,query?:string}} SearchStatus
 * @typedef {{turnId:string,query:string,sources:Source[]}&SearchStatus} SearchResult
 * @typedef {{code:string,message:string,status?:number|null,hint?:string}} Failure
 * @typedef {{source:string,usage:JsonObject,attemptId?:string,scope?:'search'}} Sample
 * @typedef {{version:1,inputTokens:number,localTokens:number,imageKeys:string[],transientImages:number}} Anchor
 * @typedef {{offset:number,text:string,before:string,after:string}} ExplorationQuote
 * @typedef {{nodeId:number,parentId:number|null,kind:'selection'|'question',quote:ExplorationQuote|null}} ExplorationNode
 * @typedef {{kind:'note',path:string}|({kind:'sidebar',sessionId:string,messageKey:string}&
 *   ({conversation:string,selection:string}|{frozen:false,text:string,before:string,after:string}))} ExplorationSource
 * @typedef {{activeId:number,nodes:{scroll:number,draft:string,draftQuote:ExplorationQuote|null}[],
 *   geometry?:{left:number,top:number,width:number,height:number},treeOpen:boolean,selectedIds:number[],
 *   sourcePosition?:{mode:string,top:number,left:number,line?:number}|null,config?:Config}} ExplorationView
 * @typedef {Partial<ExplorationNode>&{turnId:string,config?:Config,editDraft?:Draft,processVersion?:1,question:string,
 *   images?:string[],pdfs?:PdfSummary[],removedPdfPages?:number,additions?:Mutation[],webSearch?:boolean,searchExecution?:'mixed'|'independent',
 *   nextSearchEnabled?:boolean,reasoningEffort?:Effort,reasoningAnchor?:Effort,rendererVersion?:number}} Started
 * @typedef {{turnId:string,config?:Config,state:string,text:string,reasoning?:string,error?:Failure|null,
 *   incompleteReason?:'refusal',refusalExplanation?:string,suggestions?:string[],
 *   usageSamples?:Sample[],occupancyAnchor?:Anchor|JsonObject|null,sources?:Source[],searchSuggestions?:string[],
 *   searchStatuses?:SearchStatus[],displayText?:string}} Finished
 * @typedef {{id:string,order:number}&({kind:'text'|'reasoning',text:string}|{kind:'tool',groupId:string,callId:string})} Step
 * @typedef {{path?:string,error?:string,image?:true,characters?:number,pages?:number[],matches?:number,skipped?:number,sources?:Source[],reason?:'limit'|'context'}} ToolSummary
 * @typedef {{turnId:string,batchId:string|number,callId:string,name:string,status:string,arguments?:string|JsonObject,
 *   provider?:string,server?:boolean,summary?:ToolSummary}} ToolActivity
 * @typedef {{from:number,to:number}} LegacyRange
 * Boundary = one-based effective history event and number of semantic
 * blocks included in that event. (0,0) precedes all history. A cut may
 * split an input batch or generation, never a call from its result.
 * It ignores lifecycle events, so export resequencing cannot move it.
 * @typedef {{event:number,through:number}} Boundary
 * @typedef {{turnId?:string,range:LegacyRange,boundary?:Boundary,producer?:Origin,mode:'official'|'fallback',trigger:string,shadowedIds:string[],
 *   estimatedBefore:number,provider:string|null,model:string|null}} Bracket
 * @typedef {Bracket & {kind:'checkpoint',estimatedAfter:number,usage:Sample[]|JsonObject|null,
 *   references?:string[],checkpoint?:{framed?:string,providerOutput?:JsonObject[]},framed?:string,
 *   providerOutput?:JsonObject[]|null,official?:Replay}} Checkpoint
 * @typedef {{turnId?:string,ok:boolean,range:LegacyRange|null,boundary?:Boundary,estimatedBefore?:number,estimatedAfter?:number,
 *   mode?:string,error?:Failure|null,interrupted?:true,usage?:Sample[]|JsonObject}} BracketEnd
 *
 * @typedef {{
 *   'context/file-added':{path:string,text:string},
 *   'context/file-updated':{path:string,observedRawText:string},
 *   'context/file-diff':{path:string,diff:string},
 *   'context/file-renamed':{oldPath:string,newPath:string},
 *   'context/file-deleted':{path:string,wasSent:boolean,reason?:string},
 *   'context/file-removed':{path:string,wasSent:boolean},
 *   'context/selection-added':Selection,
 *   'context/selection-removed':JsonObject,
 *   'context/file-reference':{path:string},
 *   'context/tool-baseline':{path:string,text:string},
 *   'item/input':ItemPayload|LegacyItems,
 *   'item/output':ItemPayload|LegacyItems,
 *   'history/input':ItemPayload,
 *   'history/output':ItemPayload,
 *   'exploration/source':ExplorationSource,
 *   'exploration/asked':ExplorationNode & {turnId:string,question:string,config:Config,additions?:Mutation[]},
 *   'exploration/view':ExplorationView,
 *   'exploration/suggestions':{turnId:string,suggestions:string[],model?:string|null,usageSamples?:Sample[]},
 *   'turn/started':Started,
 *   'turn/response-created':{turnId:string,responseId:string|null,stored?:boolean},
 *   'turn/accepted':{turnId:string},
 *   'turn/process':{turnId:string,version:1,steps:Step[]},
 *   'turn/tool-started':ToolActivity,
 *   'turn/tool-finished':ToolActivity,
 *   'turn/finished':Finished,
 *   'turn/usage':Sample,
 *   'compaction/start':Bracket & {startedAt:string},
 *   'compaction/checkpoint':Checkpoint,
 *   'compaction/end':BracketEnd,
 *   'session/thinking-discarded':{origin:Origin},
 *   'session/images':{changes:ImageChange[]},
 *   'session/renamed':{title:string},
 *   'session/search-state':{enabled:boolean},
 *   'session/features':{features:string[],minVersion?:string},
 *   'session/configured':{config:Config,portable:boolean},
 *   'session/withdrawn':{turnId:string,draft:Draft},
 *   'search/result':SearchResult,
 * }} Payloads
 * @typedef {{[K in keyof Payloads]:{seq:number,at?:string,kind:K,payload:Payloads[K]}}[keyof Payloads]} KnownRecord
 * @typedef {{seq:number,at?:string,kind:string,payload?:unknown}} UnknownRecord
 * @typedef {{kind:'switch',turnId?:string,change:'model'|'role',model?:string,effort?:Effort|null,
 *   connection?:string|null,profileId?:string|null,profileName?:string|null}} DisplaySwitch
 * @typedef {{kind:'quick-ask-index',activeSessionId:string|null,sessions:{id:string,title:string,
 *   created:string|null,lastActivity:string|null,order:number,running?:boolean,unread?:boolean}[]}} Index
 * @typedef {{kind:'quick-ask-export',exportedAt:string,settings:JsonObject,index:Index,
 *   sessions:{id:string,header:Header,records:(KnownRecord|UnknownRecord)[]}[]}} ExportData
 */

const ANTHROPIC_MESSAGES = 'anthropic-messages-v1';
const NEUTRAL_HISTORY = 'neutral-history-v1';
const MIXED_PROTOCOLS = 'mixed-protocols-v1';
const PDF_INPUT = 'pdf-input-v1';
function declaresPdfs(record) {
  return record.kind === 'session/features' && Array.isArray(record.payload?.features)
    && record.payload.features.includes(PDF_INPUT);
}
const RETAINED_IMAGES = 'retained-images-v1';

function declaresImages(record) {
  return record.kind === 'session/features' && Array.isArray(record.payload?.features)
    && record.payload.features.includes(RETAINED_IMAGES);
}

// Turn and call ids survive export resequencing, projection and withdrawal.
// The null call id covers attachments followed by the envelope's page images.
// Providers can restart call ids in each batch. Count images across all
// results for that id in log order, including results without retained refs.
function imageTarget(turnId, callId, index, targets) {
  let key = JSON.stringify([turnId, callId, index]);
  while (callId != null && targets?.has(key)) key = JSON.stringify([turnId, callId, ++index]);
  return key;
}

function imageRef({ path, sha256, size, storedPath }) {
  return { path, sha256, size, ...(storedPath && { storedPath }) };
}

function checkImage(ref, path, page = false) {
  check(ref?.path === path && typeof ref.sha256 === 'string' && /^[a-f0-9]{64}$/.test(ref.sha256)
    && Number.isSafeInteger(ref.size) && ref.size > 0);
  imagePaths(page ? [ref.storedPath] : [path, ref.storedPath ?? path]);
}

// Like note paths, PDF paths may contain characters that image paths reject.
function checkPdfSummary(pdf) {
  check(typeof pdf?.path === 'string' && /\.pdf$/i.test(pdf.path) && !/[\r\n\0]/.test(pdf.path)
    && pdf.path.split('/').every(part => part && part !== '.' && part !== '..'));
  check(pdf.outline === undefined && pdf.totalPages === undefined);
  check(['full', 'outline', 'pages'].includes(pdf.content) && Array.isArray(pdf.pages)
    && (pdf.content === 'outline') === (pdf.pages.length === 0));
  check(pdf.pages.every((number, i) => Number.isSafeInteger(number) && number > (pdf.pages[i - 1] ?? 0)));
}

function checkPdf(pdf, summary) {
  check(pdf?.path === summary.path && pdf.content === summary.content
    && Number.isSafeInteger(pdf.totalPages) && pdf.totalPages > 0
    && Array.isArray(pdf.pages) && pdf.pages.length === summary.pages.length);
  if (pdf.content === 'full') check(pdf.outline === undefined);
  else if (pdf.content === 'outline' || pdf.outline !== undefined) check(pdf.outline === null || typeof pdf.outline === 'string');
  for (const [i, page] of pdf.pages.entries()) {
    check(page?.number === summary.pages[i] && page.number <= pdf.totalPages);
    if (page.kind === 'text') {
      check(typeof page.text === 'string' && page.images === undefined);
      continue;
    }
    check(page.kind === 'image' && page.text === undefined && Array.isArray(page.images));
    if (!page.images.length) continue; // The question did not permit image input.
    const parts = page.images.length === 1 ? [null] : ['top', 'bottom'];
    check(page.images.length === parts.length);
    for (const [j, entry] of page.images.entries()) {
      check(entry?.part === parts[j]);
      if (entry.referenceOnly === true) check(entry.image === undefined);
      else {
        const path = pdf.path + '#page=' + page.number + (entry.part ? '-' + entry.part : '');
        check(entry.referenceOnly === undefined && entry.image?.path === path && entry.image.url === undefined);
        checkImage(entry.image, path, true);
      }
    }
  }
}

function declaration(seq, at, feature = NEUTRAL_HISTORY) {
  return { seq, ...(at && { at }), kind: 'session/features',
    payload: { features: Array.isArray(feature) ? feature : [feature], minVersion: '1.2.0' } };
}
function declaresNeutral(record) {
  return record.kind === 'session/features' && Array.isArray(record.payload?.features)
    && record.payload.features.includes(NEUTRAL_HISTORY);
}
function declaresMixed(record) {
  return record.kind === 'session/features' && Array.isArray(record.payload?.features)
    && record.payload.features.includes(MIXED_PROTOCOLS);
}
function check(condition) {
  if (!condition) throw Object.assign(new Error('Invalid Quick Ask history'), { code: 'HISTORY_INCOMPATIBLE' });
}
function origin(config) {
  return { protocol: config?.protocol ?? 'responses', baseUrl: config?.baseUrl ?? null,
    model: config?.model ?? null, secretId: config?.secretId ?? null };
}

// Config is a session snapshot. Never copy a provider's credentials or an
// entire settings object into a turn, an export or a preserved copy.
const CONFIG_FIELDS = new Set(['protocol', 'baseUrl', 'model', 'secretId', 'systemPrompt',
  'systemProfileId', 'systemProfileName', 'providerProfileId', 'providerProfileName',
  'providerSearchMode', 'contextWindowTokens', 'language', 'createdAt', 'configurationVersion', 'reasoningEffort']);
function sessionConfig(config) {
  if (!config) return config;
  return Object.fromEntries(Object.entries(config).filter(([key, value]) =>
    CONFIG_FIELDS.has(key) && (value == null || ['string','number','boolean'].includes(typeof value))));
}
const CONFIG_RECORDS = new Set(['turn/started', 'turn/finished', 'session/configured']);
function snapshotRecord(record) {
  if (!CONFIG_RECORDS.has(record.kind) || !record.payload?.config) return record;
  check(record.payload.config.protocol == null || typeof record.payload.config.protocol === 'string');
  return { ...record, payload: { ...record.payload, config: sessionConfig(record.payload.config) } };
}

function object(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function sameSource(actual, expected) {
  return object(actual) && ['protocol','baseUrl','model','secretId'].every(key =>
    (actual[key] === null || typeof actual[key] === 'string') && actual[key] === expected[key]);
}

function bound(block, source, fields) {
  if (Object.values(fields).some(value => value !== undefined)) block.replay = { v: 1, origin: source, fields };
  return block;
}

function extras(block, source) {
  if (!Object.hasOwn(block, 'replay')) return {};
  const replay = block.replay;
  check(replay?.v === 1 && sameSource(replay.origin, source) && object(replay.fields));
  return replay.fields;
}

// Private fields may extend a native object, never replace semantic content.
function extend(native, fields) {
  for (const key of Object.keys(fields)) check(!Object.hasOwn(native, key));
  return { ...native, ...fields };
}

function encodeParts(content, source) {
  if (content == null) return [];
  if (typeof content === 'string') return [{ kind: 'text', text: content }];
  check(Array.isArray(content));
  return content.map(part => {
    const { type, ...fields } = part;
    if (['input_text','output_text','text',undefined].includes(type) && typeof part.text === 'string') {
      const { text, ...extra } = fields;
      if (extra.annotations?.length === 0) delete extra.annotations;
      return bound({ kind: 'text', text }, source, extra);
    }
    if (type === 'refusal') {
      const { refusal, ...extra } = fields;
      return bound({ kind: 'refusal', text: refusal }, source, extra);
    }
    if (type === 'input_image' || type === 'image_url') {
      const { image_url, detail, ...extra } = fields;
      const image = type === 'image_url' ? image_url : { url: image_url, detail };
      return bound({ kind: 'image', url: image.url,
        ...(image.detail && image.detail !== 'auto' && { detail: image.detail }) }, source, extra);
    }
    return bound({ kind: 'unknownPart' }, source, { native: part });
  });
}

function knownPart(part) {
  check(object(part) && typeof part.kind === 'string');
  return ['text','image','refusal','unknownPart','thinking','call'].includes(part.kind);
}

function decodeParts(parts, source, assistant = false, scalar = false) {
  const chat = source.protocol === 'chat-completions';
  if (scalar && parts.length === 1 && parts[0].kind === 'text' && !Object.hasOwn(parts[0], 'replay')) {
    check(typeof parts[0].text === 'string');
    return parts[0].text;
  }
  return parts.map(part => {
    const fields = extras(part, source);
    if (part.kind === 'unknownPart') {
      check(object(fields.native));
      return fields.native;
    }
    if (part.kind === 'image') {
      check(typeof part.url === 'string');
      const detail = part.detail ? { detail: part.detail } : {};
      return extend(chat ? { type: 'image_url', image_url: { url: part.url, ...detail } }
        : { type: 'input_image', image_url: part.url, ...detail }, fields);
    }
    check(typeof part.text === 'string');
    if (part.kind === 'refusal') return extend({ type: 'refusal', refusal: part.text }, fields);
    check(part.kind === 'text');
    return extend({ type: chat ? 'text' : assistant ? 'output_text' : 'input_text', text: part.text }, fields);
  });
}

// A Messages generation is a single ordered message. The readable part
// survives independently of the signature or opaque redaction it accompanies.
function encodeAnthropicMessage(item, source) {
  const parts = item.content.map(block => {
    const { type, ...fields } = block;
    if (type === 'tool_use') {
      const { id, name, input, ...extra } = fields;
      return bound({ kind: 'call', callId: id, name, args: input }, source, extra);
    }
    if (type === 'thinking') {
      const { thinking, ...extra } = fields;
      return bound({ kind: 'thinking', text: thinking }, source, extra);
    }
    if (type === 'redacted_thinking') return bound({ kind: 'thinking', text: '' }, source, fields);
    check(type === 'text' && typeof fields.text === 'string');
    return { kind: 'text', text: fields.text };
  });
  return { kind: 'message', role: item.role, parts };
}

function decodeAnthropicMessage(block, source) {
  const { role, parts } = block;
  check(['user', 'assistant'].includes(role) && Array.isArray(parts));
  const content = parts.filter(knownPart).map(part => {
    const fields = extras(part, source);
    if (part.kind === 'call') {
      check(role === 'assistant' && typeof part.callId === 'string' && typeof part.name === 'string' && object(part.args));
      return extend({ type: 'tool_use', id: part.callId, name: part.name, input: part.args }, fields);
    }
    check(typeof part.text === 'string');
    if (part.kind === 'thinking') {
      check(role === 'assistant');
      if (typeof fields.data === 'string') return extend({ type: 'redacted_thinking' }, fields);
      check(typeof fields.signature === 'string' && fields.signature.length);
      return extend({ type: 'thinking', thinking: part.text }, fields);
    }
    check(part.kind === 'text');
    return extend({ type: 'text', text: part.text }, fields);
  });
  return { type: 'anthropic_message', role, content };
}

function encodeMessage(item, source) {
  const { type, role, content, tool_calls, refusal, reasoning_content, reasoning, ...fields } = item;
  const parts = [];
  for (const [alias, value] of Object.entries({ reasoning_content, reasoning })) {
    if (typeof value === 'string') parts.push(bound({ kind: 'thinking', text: value }, source, { alias }));
    else if (value != null) fields[alias] = value;
  }
  parts.push(...encodeParts(content, source));
  if (typeof refusal === 'string') parts.push({ kind: 'refusal', text: refusal, topLevel: true });
  for (const call of tool_calls ?? []) {
    const { id, type, function: fn, ...extra } = call;
    if (type && type !== 'function') extra.callType = type;
    const { name, arguments: args, ...details } = fn ?? {};
    if (Object.keys(details).length) extra.function = details;
    parts.push(bound({ kind: 'call', callId: id, name, args }, source, extra));
  }
  if (fields.annotations?.length === 0) delete fields.annotations;
  if (fields.status === 'completed') delete fields.status;
  return bound({ kind: 'message', role, parts, ...(content == null && { empty: true }) }, source, fields);
}

function decodeMessage(block, source, fields) {
  const chat = source.protocol === 'chat-completions';
  const { role } = block;
  check(Array.isArray(block.parts) && typeof role === 'string');
  const parts = [], calls = [], attributes = {};
  for (const part of block.parts) {
    if (!knownPart(part)) continue;
    if (part.kind === 'thinking') {
      const { alias } = extras(part, source);
      check(['reasoning_content','reasoning'].includes(alias) && typeof part.text === 'string');
      attributes[alias] = part.text;
    } else if (part.kind === 'call') {
      const { function: details, callType, ...extra } = extras(part, source);
      calls.push(extend({ id: part.callId, type: callType ?? 'function',
        function: extend({ name: part.name, arguments: part.args }, details ?? {}) }, extra));
    } else if (part.kind === 'refusal' && part.topLevel) {
      check(typeof part.text === 'string' && !Object.hasOwn(part, 'replay'));
      attributes.refusal = part.text;
    } else parts.push(part);
  }
  check(!block.empty || !parts.length);
  const content = block.empty ? null : decodeParts(parts, source, role === 'assistant', chat);
  check(!['type','tool_calls','refusal'].some(key => Object.hasOwn(fields, key)));
  return extend({ ...(!chat && { type: 'message' }), role, content, ...attributes,
    ...(calls.length && { tool_calls: calls }) }, fields);
}

/** @returns {Block} */
function encodeItem(item, config) {
  check(object(item));
  const source = origin(config);
  const chat = source.protocol === 'chat-completions';
  if (source.protocol === 'anthropic-messages') {
    if (item.type === 'anthropic_message') return encodeAnthropicMessage(item, source);
    check(item.type === 'anthropic_tool_result' && typeof item.content === 'string');
    return { kind: 'result', callId: item.tool_use_id, parts: encodeParts(item.content, source) };
  }
  if (isMessage(item) || (!item.type && item.role === 'developer')) return encodeMessage(item, source);
  if (isToolOutput(item)) {
    const { type, role, call_id, tool_call_id, content, output, ...fields } = item;
    return bound({ kind: 'result', callId: tool_call_id ?? call_id ?? item.id,
      parts: encodeParts(chat ? content : output, source) }, source, fields);
  }
  if (!chat) {
    const { type, ...fields } = item;
    switch (type) {
      case 'function_call': {
        const { call_id, name, arguments: args, ...extra } = fields;
        return bound({ kind: 'call', callId: responsesCallId(item), name, args }, source, extra);
      }
      case 'reasoning': {
        const { summary, ...extra } = fields;
        const texts = (summary ?? []).map(part => part.text);
        if (summary?.some(part => part.type !== 'summary_text' || Object.keys(part).length !== 2))
          extra.summary = summary.map(({ text, ...rest }) => rest);
        return bound({ kind: 'reasoning', summary: texts }, source, extra);
      }
      case 'web_search_call': {
        const { status, ...extra } = fields;
        return bound({ kind: 'hostedSearch', status }, source, extra);
      }
      case 'configuration_update': {
        const { reasoning, ...extra } = fields;
        const { effort, ...rest } = reasoning ?? {};
        if (Object.keys(rest).length) extra.reasoning = rest;
        return bound({ kind: 'effort', effort }, source, extra);
      }
      case 'compaction': return bound({ kind: 'compaction' }, source, fields);
    }
  }
  return bound({ kind: 'opaque' }, source, { native: item });
}

function knownBlock(block) {
  check(object(block) && typeof block.kind === 'string');
  return ['message','result','call','reasoning','hostedSearch','effort','compaction','opaque'].includes(block.kind);
}

// Ordinary replay skips future blocks. A protocol switch cannot claim to
// have converted them, so inspect the original events before committing it.
function checkConversion(records, protocol) {
  let turnId;
  for (const { kind, payload } of effectiveRecords(records)) {
    if (kind === 'turn/started') turnId = payload.turnId;
    if (!['history/input','history/output','item/input','item/output'].includes(kind)) continue;
    const event = payload?.event;
    if (!['input','assistant','result'].includes(event?.kind) || event.origin.protocol === protocol) continue;
    const blocks = event.kind === 'result' ? [event.result] : event.blocks;
    if (blocks.some(block => !knownBlock(block) || block.parts?.some(part => !knownPart(part))))
      throw Object.assign(new Error('HISTORY_INCOMPATIBLE'), { turnId });
  }
}

function decodeItem(block, config) {
  if (!knownBlock(block)) return null;
  const source = origin(config);
  const fields = extras(block, source);
  if (source.protocol === 'anthropic-messages') {
    if (block.kind === 'message') return extend(decodeAnthropicMessage(block, source), fields);
    check(block.kind === 'result' && typeof block.callId === 'string' && Array.isArray(block.parts));
    const content = decodeParts(block.parts.filter(knownPart), source, false, true);
    check(typeof content === 'string');
    return extend({ type: 'anthropic_tool_result', tool_use_id: block.callId, content }, fields);
  }
  switch (block.kind) {
    case 'message': return decodeMessage(block, source, fields);
    case 'result': {
      check(Array.isArray(block.parts));
      const value = decodeParts(block.parts.filter(knownPart), source, false, true);
      return extend(source.protocol === 'chat-completions'
        ? { role: 'tool', tool_call_id: block.callId, content: value }
        : { type: 'function_call_output', call_id: block.callId, output: value }, fields);
    }
    case 'call': return extend({ type: 'function_call', call_id: block.callId,
      name: block.name, arguments: block.args }, fields);
    case 'reasoning': {
      const { summary, ...extra } = fields;
      check(Array.isArray(block.summary) && (!summary || summary.length === block.summary.length));
      return extend({ type: 'reasoning', summary: block.summary.map((text, i) =>
        extend({ text }, summary?.[i] ?? { type: 'summary_text' })) }, extra);
    }
    case 'hostedSearch': return extend({ type: 'web_search_call', status: block.status }, fields);
    case 'effort': {
      const { reasoning, ...extra } = fields;
      return extend({ type: 'configuration_update', reasoning: extend({ effort: block.effort }, reasoning ?? {}) }, extra);
    }
    case 'compaction': return extend({ type: 'compaction' }, fields);
    case 'opaque':
      check(object(fields.native) && !isMessage(fields.native) && !isToolOutput(fields.native));
      return fields.native;
    default: check(false);
  }
}

function canonicalItem(item, config) {
  return decodeItem(encodeItem(item, config), config);
}

function itemsOf(payload) {
  return payload.items ?? (payload.item ? [payload.item] : []);
}

// Old readers skip both history kinds. In particular, 1.1.0 assumes
// every item/output has an item and would crash without a placeholder.
function storedEvent(record) {
  const { item, items, ...payload } = record.payload;
  return { ...record, kind: record.kind === 'item/input' ? 'history/input' : 'history/output', payload };
}

function encodeEvent(record, source, turn) {
  const { item, items, ...metadata } = record.payload ?? {};
  const batch = itemsOf(record.payload ?? {});
  const blocks = batch.map(native => encodeItem(native, source));
  const input = record.kind === 'item/input';
  const result = !input && blocks.length === 1 && blocks[0].kind === 'result';
  const event = result ? { kind: 'result', origin: source, result: blocks[0] }
    : { kind: input ? 'input' : 'assistant', origin: source, blocks };
  const payload = { ...metadata, event };
  if (input) {
    const last = batch.findLastIndex(isUserMessage);
    const transfers = new Set(acceptedExplorations(record.payload).map(t => t.index));
    for (const [index, native] of batch.entries()) {
      const block = blocks[index];
      if (isUserMessage(native)) {
        if (metadata.searchState?.index === index) block.purpose = 'searchState';
        else if (transfers.has(index)) block.purpose = 'exploration';
        else if ((turn?.additions?.length || metadata.pdfs) && (index !== last || !items) &&
            messageText(native) === renderContextEnvelope(turn.additions, { rendererVersion: turn.rendererVersion ?? 1 }))
          block.purpose = 'context';
        else if (index === last) block.purpose = 'question';
      }
    }
  }
  return { ...record, payload };
}

function decodeEvent(record, source) {
  const { event, item, items, ...metadata } = record.payload;
  check(sameSource(event?.origin, source));
  if (record.kind === 'item/input') {
    check(event.kind === 'input' && Array.isArray(event.blocks));
    const batch = event.blocks.map(block => decodeItem(block, source));
    if (batch.includes(null)) {
      // Batch references address the original slots, before unknown blocks
      // are omitted from the compatibility projection.
      const remap = entry => Number.isInteger(entry?.index) && batch[entry.index]
        ? [{ ...entry, index: batch.slice(0, entry.index).filter(Boolean).length }] : [];
      if (metadata.pdfs) metadata.pdfIndex = remap({ index: metadata.pdfIndex })[0]?.index;
      if (metadata.searchState) metadata.searchState = remap(metadata.searchState)[0];
      if (Array.isArray(metadata.explorations)) metadata.explorations = metadata.explorations.flatMap(remap);
      if (!batch.some(Boolean)) return [];
    }
    return [{ ...record, source, payload: { ...metadata, items: batch.filter(Boolean) } }];
  }
  const result = event.kind === 'result';
  check(result ? event.result?.kind === 'result' : event.kind === 'assistant' && Array.isArray(event.blocks));
  return (result ? [event.result] : event.blocks).flatMap(block => {
    check(result || block?.kind !== 'result');
    const item = decodeItem(block, source);
    return item ? [{ ...record, source, payload: { ...metadata, item } }] : [];
  });
}

function sourceConfig(header, config) {
  // Before mixed sessions, snapshots could omit the header's protocol.
  check(object(config));
  const protocol = config?.protocol ?? header?.config?.protocol ?? 'responses';
  check(['responses', 'chat-completions', 'anthropic-messages'].includes(protocol));
  return config?.protocol ? config : { ...config, protocol };
}

// The legacy writer emitted consecutive output lines per generation. Only
// coalesce adjacent fragments with identical ownership and no other metadata.
// Preserve their original physical identities when reading the source log.
function fragment(record) {
  const p = record?.payload;
  return record?.kind === 'item/output' && p?.item && !isToolOutput(p.item)
    && Object.keys(p).every(key => ['item', 'tool', 'turnId'].includes(key));
}

function encodeCheckpoint(payload, source) {
  const { providerOutput, checkpoint, ...rest } = payload;
  const output = providerOutput ?? checkpoint?.providerOutput;
  if (!Array.isArray(output)) return payload;
  const { providerOutput: nested, ...body } = checkpoint ?? {};
  return { ...rest, checkpoint: body, official: { v: 1, origin: source, fields: { output } } };
}

function decodeCheckpoint(payload, source) {
  if (!Object.hasOwn(payload, 'official')) return payload;
  const { official, ...rest } = payload;
  const { output } = extras({ replay: official }, source);
  check(Array.isArray(output) && !Object.hasOwn(rest, 'providerOutput') && !rest.checkpoint?.providerOutput);
  return { ...rest, providerOutput: output, checkpoint: { ...rest.checkpoint, providerOutput: output } };
}

// Recovery writes at the physical tail, even if more turns have since
// arrived. Reattach only these explicit results to their original batch.
// Validation below still decodes each event once, against that producer.
function orderRepairs(records) {
  const sibling = ({ kind, payload }) => {
    if (kind !== 'item/output') return false;
    if (payload.event) return payload.event.kind === 'result';
    return isToolOutput(payload.item) || callsFromItem(payload.item).length > 0;
  };
  const repair = r => r.kind === 'item/output' && r.payload?.recovered === true &&
    (!r.payload.event || ['input','assistant','result'].includes(r.payload.event.kind));
  if (!records.some(repair)) return records;
  const targets = new Map(), after = new Map(), ordered = [];
  let turnId, declared = false;
  const key = (turn, id) => JSON.stringify([turn, id]);
  for (const record of records) {
    const { kind, payload: p = {} } = record;
    if (declaresNeutral(record)) declared = true;
    if (kind === 'turn/started') turnId = p.turnId;
    if (repair(record)) {
      const callId = p.event ? p.event.result?.callId : toolOutputId(p.item);
      const batch = targets.get(key(p.turnId, callId));
      check(batch !== undefined && (!p.event || (declared && p.event.kind === 'result')));
      // Keep all sibling calls ahead of results. The old writer sometimes
      // put a batch of Responses calls on consecutive lines.
      let end = batch;
      while (end + 1 < ordered.length && sibling(ordered[end + 1])) end++;
      if (!after.has(end)) after.set(end, []);
      after.get(end).push(record);
      continue;
    }
    ordered.push(record);
    if (kind !== 'item/output') continue;
    const calls = !p.event ? itemsOf(p).flatMap(callsFromItem) : p.event.kind !== 'assistant' ? []
      : p.event.blocks.flatMap(block => block.kind === 'call' ? [block]
        : block.kind === 'message' ? block.parts.filter(part => part.kind === 'call') : []);
    for (const call of calls) targets.set(key(p.turnId ?? turnId, call.callId), ordered.length - 1);
  }
  return ordered.flatMap((record,index) => [record,...(after.get(index) ?? [])]);
}

// Evaluate the old inclusive range using the omissions at this switch.
// Keep the translation to a native slice offset entirely in memory.
function position(range, items, prefix, positions) {
  if (range?.from !== 0 || !Number.isSafeInteger(range.to) || range.to < -1) return null;
  const end = compactionCoordinates(items, prefix).toFull(range.to) + 1;
  return positions[end] ? { boundary: positions[end], end } : null;
}

// 1.1.0 counted each preview input slot and one slot per preview output.
// A cut cannot cross an event that reader never saw. Only the contiguous
// visible prefix has a safe mapping to a full-history prefix.
function displayPosition(range, display, full, prefix, positions) {
  if (range?.from !== 0 || !Number.isSafeInteger(range.to) || range.to < -1) return null;
  const end = display.ends[compactionCoordinates(display.items, display.prefix).toFull(range.to) + 1];
  if (end === undefined) return null;
  const to = compactionCoordinates(full, prefix).toStored(end - 1);
  const cut = position({ from: 0, to }, full, prefix, positions);
  return cut?.end === end ? { ...cut, to } : null;
}

function sameBoundary(actual, expected) {
  return actual?.event === expected.event && actual.through === expected.through;
}

// Tool ids belong to a turn. A later checkpoint can cover several turns
// whose providers independently chose the same id.
function balancedThrough(items, starts, end) {
  return starts.every((start, i) => start >= end ||
    isStructurallyBalanced(items.slice(start, Math.min(starts[i + 1] ?? end, end))));
}

// One walk per parsed snapshot. Validation consumes the same expansion as
// replay. When appending, the proposed event participates in this walk and
// only its encoding escapes. No mutable projection survives between writes.
function sessionViews(header, records, { writing = null, validateOnly = false, expectedConfig } = {}) {
  // Restore both compatibility kinds before filtering or ordering repairs.
  // History records have no 1.1.0 slots, even if an extension adds item/items.
  records = records.map(record => {
    if (record.kind !== 'history/input' && record.kind !== 'history/output') return record;
    check(record.payload?.event);
    const { item, items, ...payload } = record.payload;
    const kind = record.kind === 'history/input' ? 'item/input' : 'item/output';
    const projected = { ...record, kind, payload };
    if (record === writing) writing = projected;
    return projected;
  });
  const live = new Set(effectiveRecords(records));
  const physical = records;
  records = orderRepairs(records);
  const neutral = [], replay = [], full = [], positions = [{ event: 0, through: 0 }];
  const turnStarts = [0], mapped = new Set();
  const display = { items: [], ends: [0], prefix: 0, certain: true };
  let config = sourceConfig(header, header?.config ?? {}), turn, declared = false, portablePrefix = 0;
  const messages = config.protocol === 'anthropic-messages';
  if (messages) check(records.length && declaresNeutral(records[0]) && records[0].payload.features.includes(ANTHROPIC_MESSAGES));
  let imagesDeclared = false, pdfsDeclared = false, mixed = false;
  const imageSlots = new Map();
  let ordinal = 0, open = null, preservePhysical = false, lastTurnId;
  for (let i = 0; i < records.length; i++) {
    const record = records[i];
    const { kind, payload = {} } = record;
    const active = live.has(record);
    const pending = record === writing;
    declared ||= declaresNeutral(record);
    if (declaresMixed(record)) {
      mixed = true;
      portablePrefix = 0;
    }
    imagesDeclared ||= declaresImages(record);
    pdfsDeclared ||= declaresPdfs(record);
    if (payload.pdfs !== undefined && ['turn/started', 'item/input', 'item/output'].includes(kind)) {
      check(pdfsDeclared && declared && Array.isArray(payload.pdfs) && payload.pdfs.length);
      if (kind === 'turn/started') {
        check(typeof payload.turnId === 'string' && payload.turnId.length);
        payload.pdfs.forEach(checkPdfSummary);
      }
    }
    if (kind === 'session/thinking-discarded')
      check(config.protocol === 'anthropic-messages' && sameSource(payload.origin, origin(config)));
    if (kind === 'session/images') {
      check(imagesDeclared && Array.isArray(payload.changes) && payload.changes.length);
      for (const { target, ref, placeholder } of payload.changes) {
        const slot = imageSlots.get(target);
        check(slot && !slot.omitted && Boolean(ref) !== Boolean(placeholder));
        if (ref) {
          check(!slot.pinned);
          checkImage(ref, slot.path);
          slot.pinned = true;
        } else {
          check(typeof placeholder === 'string');
          slot.omitted = true;
        }
      }
    }
    let stored = record, decoded = [record];
    // Legacy replay took its source from the start of the turn, never its finish.
    const snapshot = CONFIG_RECORDS.has(kind) && (mixed || kind !== 'turn/finished') && payload.config
      ? sourceConfig(header, payload.config) : null;
    if (mixed && snapshot && snapshot !== payload.config && snapshot.protocol !== 'responses')
      decoded = [{ ...record, payload: { ...payload, config: snapshot } }];
    if (kind === 'session/configured') {
      if (!mixed && payload.portable === true && config.protocol === 'responses') {
        portablePrefix = full.length;
        display.prefix = display.items.length;
      }
      check(snapshot && (snapshot.protocol === config.protocol || mixed));
      config = snapshot;
      turn = null;
      if (open && !sameSource(origin(config), open.source)) open.changed = true;
    } else if (snapshot) {
      if (mixed) check(sameSource(origin(snapshot), origin(config)));
      else check(snapshot.protocol === config.protocol);
    }
    if (kind === 'turn/started') {
      if (active) {
        turnStarts.push(full.length);
        lastTurnId = payload.turnId;
      }
      turn = payload;
    }
    if (kind === 'item/input' || kind === 'item/output') {
      // Before a switch the turn could have its own model, address or key.
      const source = origin(!mixed && turn?.config ? sourceConfig(header, turn.config) : config);
      if (pending && expectedConfig) check(sameSource(origin(expectedConfig), source));
      // The unreleased draft paired an explicit layout with its unit array.
      if (declared && !payload.event && Array.isArray(payload.units)) {
        const draft = payload.layout === 'items' || (payload.layout === 'item' && payload.units.length === 1)
          || (payload.layout === 'empty' && !payload.units.length);
        check(!draft || !payload.units.every(unit => typeof unit?.kind === 'string'));
      }
      const start = i;
      if (Object.hasOwn(payload, 'event')) {
        check(typeof payload.event?.kind === 'string');
        if (!['input','assistant','result'].includes(payload.event.kind)) {
          // Stop extending the 1.1.0 mapping at the first uncertain slot.
          if (active) display.certain = false;
          if (!validateOnly || pending) neutral.push(storedEvent(record));
          continue;
        }
        check(declared || payload.recovered === true);
      } else {
        if (fragment(record) && !pending) {
          while (records[i + 1] !== writing && fragment(records[i + 1]) &&
              records[i + 1].payload.tool === payload.tool && records[i + 1].payload.turnId === payload.turnId &&
              live.has(records[i + 1]) === active) i++;
        }
        const batch = i === start ? record : { ...record, payload: { ...payload,
          items: records.slice(start, i + 1).map(r => r.payload.item) } };
        stored = encodeEvent(batch, source, turn);
      }
      if (kind === 'item/input' && (turn?.pdfs || payload.pdfs || payload.pdfIndex !== undefined)) {
        check(turn?.pdfs && payload.pdfs?.length === turn.pdfs.length && (payload.turnId ?? turn.turnId) === turn.turnId);
        payload.pdfs.forEach((pdf, index) => checkPdf(pdf, turn.pdfs[index]));
        const index = payload.pdfIndex, blocks = stored.payload.event.blocks;
        check(Number.isSafeInteger(index) && index >= 0 && index < blocks.length - 1
          && blocks[index]?.kind === 'message' && blocks[index].purpose === 'context' && blocks[index].role === 'user'
          && blocks.slice(index + 1).some(block => block.role === 'user' && block.purpose === 'question')
          && blocks[index].parts.length === 1 && blocks[index].parts[0].kind === 'text'
          && blocks[index].parts[0].text === renderContextEnvelope(turn.additions, { rendererVersion: turn.rendererVersion }));
      }
      decoded = decodeEvent(stored, source);
      const input = kind === 'item/input';
      const paths = input ? payload.images : payload.imagePaths ?? payload.images;
      const refs = payload.retainedImages;
      const item = decoded[0]?.payload.item;
      const tool = !input && payload.tool === true && isToolOutput(item);
      if (!input && payload.pdfs) {
        const [pdf] = payload.pdfs;
        check(tool && turn?.turnId && (payload.turnId ?? turn.turnId) === turn.turnId && stored.payload.event.kind === 'result'
          && payload.pdfs.length === 1 && !paths && !refs && (item.output ?? item.content) === ''
          && pdf?.content === 'pages' && pdf.outline === undefined && Array.isArray(pdf.pages));
        const summary = pdfSummary(pdf);
        checkPdfSummary(summary);
        checkPdf(pdf, summary);
        check(summary.pages.every((number, i) => number === summary.pages[0] + i));
        if (payload.unreadTo !== undefined) check(Number.isSafeInteger(payload.unreadTo)
          && payload.unreadTo > summary.pages.at(-1) && payload.unreadTo <= pdf.totalPages);
      }
      if (payload.pdfs) {
        for (const [i, { image }] of pdfImages(payload.pdfs).entries()) {
          const target = imageTarget(turn.turnId, tool ? toolOutputId(item) : null, (refs?.length ?? 0) + i, imageSlots);
          check(imagesDeclared && !imageSlots.has(target));
          imageSlots.set(target, { path: image.path, pinned: true });
        }
      }
      if (refs !== undefined) {
        check(imagesDeclared && Array.isArray(refs) && refs.length && Array.isArray(paths) && refs.length === paths.length);
        check(input ? decoded[0]?.payload.items.some(isUserMessage) : tool && decoded.length === 1);
        refs.forEach((ref, index) => checkImage(ref, paths[index]));
      }
      if ((refs || tool) && Array.isArray(paths)) {
        paths.forEach((path, index) => {
          const target = imageTarget(payload.turnId ?? turn?.turnId, tool ? toolOutputId(item) : null, index, imageSlots);
          if (refs) check(!imageSlots.has(target));
          imageSlots.set(target, { path, pinned: Boolean(refs) });
        });
      }
      if (active && payload.event) {
        const visible = kind === 'item/input'
          ? Array.isArray(payload.items) && payload.items.length === payload.event.blocks.length &&
            decoded[0]?.payload.items.length === payload.items.length
          : payload.item && decoded.length;
        if (!visible) display.certain = false;
      }
      if (i > start) decoded = decoded.map((r, index) => ({ ...records[start + index], source, payload: r.payload }));
      if (active && decoded.length) {
        ordinal++;
        const batch = kind === 'item/input' ? decoded[0].payload.items : decoded.map(r => r.payload.item);
        const question = batch.findLastIndex(isUserMessage);
        for (const [index, item] of batch.entries()) {
          if (kind === 'item/input' && index === question && payload.images?.length && !refs && !messageText(item)) continue;
          full.push(item);
          positions.push({ event: ordinal, through: index + 1 });
          if (display.certain && (!payload.event || kind === 'item/input' || index === batch.length - 1)) {
            display.items.push(payload.event ? {} : item);
            display.ends.push(full.length);
          }
        }
      }
    } else if (['compaction/start','compaction/checkpoint','compaction/end'].includes(kind)) {
      const start = kind === 'compaction/start', end = kind === 'compaction/end';
      const source = start || !open ? origin(config) : open.source;
      if (pending && expectedConfig) check(sameSource(origin(expectedConfig), source));
      if (start) {
        // A second writer must not stage a checkpoint that the first
        // writer can activate before the second writer's end is rejected.
        if (pending && expectedConfig) check(!open?.active);
        if (pending && payload.turnId != null) check(payload.turnId === lastTurnId);
        const rollback = declared && !pending && !Object.hasOwn(payload, 'producer') && !Object.hasOwn(payload, 'boundary');
        open = { source, changed: false, active, cuts: [], rollback, seq: record.seq };
      }
      if (pending && !start && (!end || payload.ok)) {
        check(!open?.changed);
        if (expectedConfig) check(open && (!end || open.checkpoint !== undefined));
      }
      if (Object.hasOwn(payload, 'producer')) check(declared && sameSource(payload.producer, source));
      if (Object.hasOwn(payload, 'official')) check(declared && kind === 'compaction/checkpoint');
      if (Object.hasOwn(payload, 'boundary')) check(declared && payload.range);
      let value = start ? { ...payload, producer: source } : payload;
      if (kind === 'compaction/checkpoint') {
        if (!Object.hasOwn(payload, 'official')) value = encodeCheckpoint(payload, source);
        if (open) open.checkpoint = { active, range: payload.range, seq: record.seq };
      }
      const rollback = open?.rollback && !pending;
      if (rollback) check(!Object.hasOwn(payload, 'boundary') && !Object.hasOwn(payload, 'official'));
      let cut, inactive = false;
      if (payload.range && (active || pending)) {
        cut = rollback ? displayPosition(payload.range, display, full, portablePrefix, positions)
          : position(payload.range, full, portablePrefix, positions);
        if (cut && !Object.hasOwn(payload, 'boundary')) value = { ...value, boundary: cut.boundary };
        if (open) open.cuts.push({ cut, claimed: value.boundary });
      }
      if (end) {
        // A failed/unclosed proposal has no effect, including old proposals
        // outside what survived a crash. Validate only before activation.
        if (payload.ok === true && open?.active && open.checkpoint?.active && active) {
          const first = open.cuts[0]?.cut;
          const valid = !open.changed && open.checkpoint.range && first &&
            open.cuts.every(({ cut, claimed }) => cut && sameBoundary(claimed, cut.boundary) && cut.end === first.end) &&
            balancedThrough(full, turnStarts, first.end);
          if (!valid && rollback) {
            inactive = true;
            // Coalescing earlier legacy fragments could move an unsafe
            // display cut onto a valid boundary in the exported copy.
            preservePhysical = true;
          } else {
            check(valid);
            // Every nonempty rollback range starts at zero. Once a 1.2
            // checkpoint replaces that prefix, raw slots cannot prove that
            // 1.1.0 saw the replacement (notably the output in official).
            if (declared && !rollback && first.end > 0) {
              display.ends.length = 1;
              display.certain = false;
            }
            if (rollback && !validateOnly) {
              mapped.add(open.seq);
              mapped.add(open.checkpoint.seq);
              mapped.add(record.seq);
            }
          }
        }
        open = null;
      }
      stored = { ...record, payload: value };
      if (rollback && cut && !inactive && cut.to !== payload.range.to) {
        // A neutral export uses full-history coordinates for the same cut.
        stored.payload = { ...value, range: { ...payload.range, to: cut.to },
          ...(payload.shadowedIds && { shadowedIds: Array.from({ length: cut.to + 1 }, (_, i) => 'item-' + i) }) };
      }
      decoded = [{ ...record, source, active, historyEnd: cut?.end, inactive,
        payload: kind === 'compaction/checkpoint' ? decodeCheckpoint(value, source) : value }];
    }
    if (!validateOnly || pending) {
      neutral.push(kind === 'item/input' || kind === 'item/output' ? storedEvent(stored) : stored);
      replay.push(...decoded);
    }
  }
  if (records !== physical) neutral.sort((a,b) => a.seq - b.seq);
  if (preservePhysical && !validateOnly) {
    // Keep native fragments and unsafe brackets at their physical positions.
    // Safe 1.1.0 brackets still need their converted cuts when the preview
    // slots they used disappear, even if another bracket was unsafe.
    const converted = new Map(neutral.filter(r => mapped.has(r.seq)).map(r => [r.seq, r]));
    const preserved = physical.map(record => {
      if (['item/input','item/output'].includes(record.kind) && record.payload?.event) return storedEvent(record);
      return converted.get(record.seq) ?? record;
    });
    return { neutral: preserved, replay, preservePhysical };
  }
  return { neutral, replay, preservePhysical };
}

function encodeAppend(header, records, record, expectedConfig) {
  const { neutral, replay } = sessionViews(header, [...records, record], { writing: record, validateOnly: true, expectedConfig });
  return { record: records.some(declaresNeutral) ? neutral[0] : record, replay };
}

module.exports = { PDF_INPUT, declaresPdfs, ANTHROPIC_MESSAGES, RETAINED_IMAGES, declaresImages, imageTarget, imageRef, NEUTRAL_HISTORY, declaration, declaresNeutral, MIXED_PROTOCOLS, declaresMixed, sessionConfig, snapshotRecord,
  encodeItem, decodeItem, canonicalItem, sessionViews, encodeAppend, sourceConfig, checkConversion, origin };
