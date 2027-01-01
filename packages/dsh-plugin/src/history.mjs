import {isDeepStrictEqual} from 'node:util';
import {check, MemoryError, noSecrets, object} from './domain.mjs';
import {createOwnerWorkspaceDiscovery, currentFormat, identifier, rootHeader, uint} from './history-workspaces.mjs';
import {privateHeader} from './incognito.mjs';
import {finalAssistantSeqs} from './learning/final-step.mjs';
import {EXTRACTION_CONTEXT_BOUNDS,selectExtractionContext} from './extraction-context.mjs';

// Read bounded pages through DSH 0.3's read-only persistence handle.
const READ_SIZE = 256;
const MAX_EVENTS = 65_536;
const MAX_FILE_BYTES = 128 * 1024 * 1024;
const MAX_TURN_EVENTS = 2_048;
const MAX_TURN_BYTES = 64_000;
const MAX_MESSAGES = 32;
const MAX_BLOCKS = 256;
const MAX_PAGE_BYTES = 256 * 1024 - 1024; // leave room for the page envelope and cursor
const MAX_LIST_SCAN = 128;
export const OMITTED = /\[(?:redacted|omitted|truncated|secret removed|content removed)\]|<\s*(?:redacted|omitted|truncated)\s*>/iu;
export const SECRET = /(?:gh[pousr]_[\da-z]{20,}|github_pat_[\da-z_]{22,}|xox[baprs]-[\da-z-]{12,}|(?:AKIA|ASIA)[\dA-Z]{16}|eyJ[\w-]{6,}\.eyJ[\w-]{6,}\.[\w-]{8,}|\b(?:api[ _-]?key|access[ _-]?token|client[ _-]?secret|password)\s*[:=]\s*['"]?[^\s'"<>]{6,})/iu;
const IMPORT_TYPES = new Set(['session/import', 'session/imported', 'session/import-start', 'session/import-end']);
const NON_TEXT_BLOCKS = new Set(['reasoning', 'image', 'file', 'tool-call', 'tool-addition', 'tool-removal']);
const omitted = value => value?.omitted === true || value?.redacted === true || value?.truncated === true || value?.hidden === true || value?.visibility === 'hidden';
const markedSecret = value => value?.secret === true || value?.sensitive === true;
const fail = code => { throw new MemoryError(code); };

function optionsFor(options, keys) {
  check(object(options) && Object.keys(options).every(key => key === 'signal' || keys.includes(key)) &&
    (options.signal === undefined || options.signal instanceof AbortSignal), 'history_invalid_options');
  options.signal?.throwIfAborted();
  return options;
}

function encodeCursor(fields) {
  return Buffer.from(JSON.stringify(fields)).toString('base64url');
}

function decodeCursor(cursor, scope, fields) {
  if (cursor === undefined || cursor === null) return null;
  check(typeof cursor === 'string' && cursor.length <= 1024 && /^[A-Za-z0-9_-]+$/u.test(cursor), 'history_invalid_cursor');
  let tuple;
  try { tuple = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')); }
  catch { fail('history_invalid_cursor'); }
  check(Array.isArray(tuple) && tuple.length === scope.length + fields &&
    scope.every((part, index) => tuple[index] === part) && encodeCursor(tuple) === cursor, 'history_invalid_cursor');
  return tuple.slice(scope.length);
}

function pageLimit(value, fallback, max) {
  if (value === undefined) return fallback;
  check(uint(value) && value > 0 && value <= max, 'history_invalid_options');
  return value;
}

async function storage(call, signal) {
  signal?.throwIfAborted();
  try { return await call(signal === undefined ? undefined : {signal}); }
  catch (error) {
    signal?.throwIfAborted();
    if (error?.name === 'SessionPersistenceNotFoundError') fail('history_session_unavailable');
    if (error?.name === 'SessionFormatUnsupportedError') fail('history_session_ineligible');
    if (error?.name === 'SessionPersistenceCorruptionError') fail('history_log_invalid');
    // Do not expose backend error strings, which may contain internal paths or raw log fields.
    fail('history_storage_unavailable');
  }
}

export function importedEvent(event) {
  if (IMPORT_TYPES.has(event.type) || (event.type === 'session/end-seed' &&
    (event.data?.inherited === true || event.data?.imported === true))) return true;
  // The installed DeepSeek Chat importer stores a root native header, with this
  // synthetic assistant source or, for rejected/incomplete replies, an export error code.
  if (event.type === 'assistant/message') {
    const {source} = event.data?.message ?? {};
    return source?.kind === 'model' && source.provider === 'deepseek-chat-export' && source.model === 'deepseek-chat-export';
  }
  const reason = event.data?.reason;
  return event.type === 'turn/end' && reason?.kind === 'error' &&
    typeof reason.error?.code === 'string' && reason.error.code.startsWith('DEEPSEEK_EXPORT_');
}

function transcript(firstSeq) {
  return {firstSeq, bytes:0, blocks:0, error:null, entries:[], messages:[]};
}

function beginTurn(event, prelude) {
  return {...(prelude ?? transcript(event.seq)), turn:event.data.turn, fromSeq:event.seq, startTime:event.time};
}

// Automatic replay has its own whole-log bound. Never use the owner preview's
// message/byte cutoffs to decide whether a late veto was present.
export function collect(turn, event, replay=false) {
  if (turn.error) return;
  if (!replay && event.seq - turn.firstSeq >= MAX_TURN_EVENTS) {
    turn.error = 'history_turn_too_large';
    return;
  }
  const role = event.type === 'user/message' ? 'user' : event.type === 'assistant/message' ? 'assistant' : null;
  // The original append-origin transcript (not the current model surface) keeps
  // messages the user saw even if a later operation replaces them for the model.
  if (!role || event.surfaceOp !== 'append' || (event.sourceEventSeqs?.length ?? 0) > 0) return;
  const message = role === 'user' ? event.data : event.data?.message;
  check(object(message) && message.role === role && object(message.source) && Array.isArray(message.content), 'history_log_invalid');
  if (message.source.kind !== (role === 'user' ? 'user' : 'model')) return;
  if (role === 'assistant') check(event.data.turn === turn.turn, 'history_log_invalid');
  if (omitted(event) || omitted(event.data) || omitted(message) || event.data.interrupted === true) {
    turn.error = 'history_turn_omitted';
    return;
  }
  if (markedSecret(event) || markedSecret(event.data) || markedSecret(message)) {
    turn.error = 'history_turn_secret';
    return;
  }
  if (!replay && message.content.length > MAX_BLOCKS - turn.blocks) {
    turn.error = 'history_turn_too_large';
    return;
  }
  turn.blocks += message.content.length;
  const blocks = [];
  for (const block of message.content) {
    check(object(block) && typeof block.type === 'string', 'history_log_invalid');
    if (NON_TEXT_BLOCKS.has(block.type)) continue;
    if (markedSecret(block)) { turn.error = 'history_turn_secret'; return; }
    if (block.type !== 'text' || omitted(block) || typeof block.text !== 'string') {
      turn.error = 'history_turn_omitted';
      return;
    }
    if (!replay && block.text.length >= MAX_TURN_BYTES) { turn.error = 'history_turn_too_large'; return; }
    turn.bytes += Buffer.byteLength(block.text, 'utf8') + 1;
    if (turn.bytes > (replay ? MAX_FILE_BYTES : MAX_TURN_BYTES)) { turn.error = 'history_turn_too_large'; return; }
    blocks.push(block.text);
  }
  if (!blocks.length) return;
  if (!replay && turn.messages.length >= MAX_MESSAGES) { turn.error = 'history_turn_too_large'; return; }
  const joined = blocks.join('\n');
  // Check both forms: exact blocks are also returned, and a credential may
  // straddle block boundaries without containing an actual newline.
  for (const text of [joined, blocks.join('')]) {
    if (OMITTED.test(text)) { turn.error = 'history_turn_omitted'; return; }
    try { noSecrets(text); }
    catch (error) {
      if (error?.code !== 'secret_evidence') throw error;
      turn.error = 'history_turn_secret';
      return;
    }
    if (SECRET.test(text)) { turn.error = 'history_turn_secret'; return; }
  }
  turn.messages.push({seq:event.seq, time:event.time, role, blocks});
  // Host review evidence only attests direct user statements. Assistant text is
  // readable in original, but cannot authorize review proposals via entries.
  if (role === 'user' && joined.trim()) turn.entries.push({seq:event.seq, time:event.time, text:joined});
}

// A full owner preview can overflow before the review budget ever sees a
// turn. Retry only that preview, retaining all privacy vetoes and user limits.
function compactPreview(initial, events, end) {
  const selected = finalAssistantSeqs([...events, end]);
  const turn = initial;
  for (const event of events) {
    if (event.type === 'assistant/message' && !selected.has(event.seq)) {
      const checkOnly = beginTurn(events[0]);
      collect(checkOnly, event, true);
      if (checkOnly.error) turn.error = checkOnly.error;
    } else {
      collect(turn, event);
    }
    if (turn.error) break;
  }
  return turn;
}

function completion(turn, event, sessionId) {
  if (event.data.reason.kind !== 'completed') return {error:'history_turn_not_completed', unneeded:true};
  if (event.seq - turn.firstSeq + 1 > MAX_TURN_EVENTS) return {error:'history_turn_too_large'};
  if (turn.error) return {error:turn.error};
  if (!turn.entries.length) return {error:'history_turn_omitted', unneeded:true};
  const value = {kind:'idle-review', sessionId, turn:turn.turn, fromSeq:turn.fromSeq, throughSeq:event.seq,
    startTime:turn.startTime, endTime:event.time, entries:turn.entries, original:{messages:turn.messages}};
  const size = Buffer.byteLength(JSON.stringify(value), 'utf8') + 1;
  // JSON escaping and the duplicated user evidence can exceed the raw text size.
  return size > MAX_PAGE_BYTES ? {error:'history_turn_too_large'} : {value, size};
}

/** Parse persisted session events using history.mjs turn-boundary rules and return completed turns. */
export function completedTurnsFromEvents(events) {
  const completed = new Map();
  let inTurn = null;
  for (let i = 0; i < events.length; i++) {
    const ev = events[i];
    check(object(ev) && uint(ev.seq) && ev.seq === i && uint(ev.time) && typeof ev.type === 'string' && ev.type.length > 0, 'history_log_invalid');
    if (importedEvent(ev)) fail('history_session_ineligible');
    if (ev.type === 'turn/start') {
      check(!inTurn && uint(ev.data?.turn), 'history_log_invalid');
      inTurn = {turn: ev.data.turn, startSeq: ev.seq};
    } else if (ev.type === 'turn/end') {
      check(inTurn && ev.data?.turn === inTurn.turn && typeof ev.data.reason?.kind === 'string', 'history_log_invalid');
      if (ev.data.reason.kind === 'completed') {
        completed.set(inTurn.turn, {turn: inTurn.turn, startSeq: inTurn.startSeq, throughSeq: ev.seq});
      }
      inTurn = null;
    }
  }
  return completed;
}

/** Ordinary reads remain bound to the configured native workspace; owner history uses a separate Host grant. */
export function createHistoryReader({workspaceRegistry, sessionPersistence, workspaces, registeredOnly=false, cachedTitle}) {
  // The proof travels with the exact Host review object, not with its serialized data.
  const evidenceSnapshots = new WeakMap();
  // Bound memory by the total number of stored summaries and turn coordinates.
  const summaryCache = new Map();
  const observedTurns = new Map();

  function recordObservedTurn(workspaceId, sessionId, turn, startSeq, throughSeq, completed) {
    if (!identifier(workspaceId) || !identifier(sessionId) || !uint(turn) || !uint(startSeq) || !uint(throughSeq) || startSeq > throughSeq) return;
    const key = `${workspaceId}\0${sessionId}`;
    let table = observedTurns.get(key);
    if (!table) {
      table = new Map();
      observedTurns.set(key, table);
    }
    const prev = table.get(turn);
    if (!prev) {
      table.set(turn, {startSeq, throughSeq, completed});
    } else if (prev.startSeq !== startSeq || prev.throughSeq !== throughSeq || prev.completed !== completed) {
      table.set(turn, {startSeq, throughSeq, completed: false});
    }
  }
  const summaryBudget = 100_000;
  let summaryCost = 0;
  function rememberSummary(key, record) {
    const cost = value => 1 + value.summary.eligible.length;
    const previous = summaryCache.get(key);
    if (previous) summaryCost -= cost(previous);
    summaryCache.delete(key);
    summaryCache.set(key, record);
    summaryCost += cost(record);
    while (summaryCost > summaryBudget) {
      const [oldest, value] = summaryCache.entries().next().value;
      summaryCost -= cost(value);
      summaryCache.delete(oldest);
    }
  }

  function binding(workspaceId) {
    check(identifier(workspaceId) && object(workspaces) && Object.hasOwn(workspaces, workspaceId), 'history_workspace_unavailable');
    const nativeId = workspaces[workspaceId]?.nativeWorkspaceId;
    check(identifier(nativeId) && Object.values(workspaces).filter(value => value?.nativeWorkspaceId === nativeId).length === 1, 'history_workspace_unavailable');
    let registry;
    try { registry = workspaceRegistry.list(); }
    catch { fail('history_workspace_unavailable'); }
    check(Array.isArray(registry), 'history_workspace_unavailable');
    const matches = registry.filter(value => value?.id === nativeId);
    const workspace = matches[0];
    check(matches.length === 1 && nativeId === workspaceId && Array.isArray(workspace.sessionIds), 'history_workspace_unavailable');
    return {workspaceId, nativeId, ids:workspace.sessionIds, registry};
  }

  function refresh(grant) {
    if (grant.discovery) return grant.discovery.refresh(grant);
    const latest = binding(grant.workspaceId);
    check(latest.nativeId === grant.nativeId, 'history_workspace_unavailable');
    return latest;
  }

  function member(grant, sessionId) {
    if (grant.discovery) return grant.discovery.member(grant, sessionId);
    return !workspaceRegistry.archivedSessionIds?.includes(sessionId) && grant.ids.includes(sessionId) && grant.registry.reduce((count, workspace) =>
      count + (Array.isArray(workspace?.sessionIds) ? workspace.sessionIds.filter(id => id === sessionId).length : 0), 0) === 1;
  }

  function requireMember(grant, sessionId) {
    check(member(refresh(grant), sessionId), 'history_session_unavailable');
  }

  function eligible(header, grant, sessionId) {
    return rootHeader(header, sessionId) && (!grant.discovery || grant.discovery.matchesHeader(grant, header));
  }

  async function stat(sessionId, signal) {
    check(typeof sessionPersistence?.stat === 'function', 'history_storage_unavailable');
    const snapshot = await storage(options => sessionPersistence.stat(sessionId, options), signal);
    signal?.throwIfAborted();
    return snapshot;
  }

  async function checkedStat(grant, sessionId, signal) {
    requireMember(grant, sessionId);
    const snapshot = await stat(sessionId, signal);
    requireMember(grant, sessionId);
    check(snapshot, 'history_session_unavailable');
    check(currentFormat(snapshot) && eligible(snapshot.header, grant, sessionId), 'history_session_ineligible');
    return snapshot;
  }

  function sameSnapshot(current, initial) {
    return current.revision === initial.revision && current.formatStatus === initial.formatStatus &&
      current.eventCount === initial.eventCount && current.sizeBytes === initial.sizeBytes &&
      isDeepStrictEqual(current.header, initial.header);
  }

  async function requireUnchangedSnapshot(grant, sessionId, signal, initial) {
    const current = await checkedStat(grant, sessionId, signal);
    check(sameSnapshot(current, initial), 'history_session_changed');
  }

  const cursorScope = (kind, grant) => [grant.discovery ? `owner-history-${kind}-v1` : `history-${kind}-v1`, grant.workspaceId, grant.nativeId];

  async function list(discovery, workspaceId, options = {}) {
    const {limit, cursor, signal} = optionsFor(options, ['limit','cursor']);
    const count = pageLimit(limit, 20, 50);
    const grant = discovery ? await discovery.bind(workspaceId, signal) : binding(workspaceId);
    const scope = cursorScope('sessions', grant);
    const anchor = decodeCursor(cursor, scope, 1);
    const ids = Array.from(new Set(grant.ids.filter(identifier)));
    const offset = anchor === null ? 0 : ids.indexOf(anchor[0]) + 1;
    check(anchor === null || identifier(anchor[0]) && offset > 0, 'history_invalid_cursor');
    const sessions = [];
    let index = offset;
    for (; index < ids.length && index - offset < MAX_LIST_SCAN; index++) {
      const sessionId = ids[index];
      if (!member(refresh(grant), sessionId)) continue;
      let snapshot;
      try { snapshot = await stat(sessionId, signal); }
      catch (error) {
        if (discovery && !signal?.aborted && ['history_session_unavailable', 'history_session_ineligible'].includes(error?.code)) continue;
        throw error;
      }
      if (!snapshot || !currentFormat(snapshot) || !eligible(snapshot.header, grant, sessionId)) continue;
      if (!member(refresh(grant), sessionId)) continue;
      if (sessions.length === count) break;
      sessions.push({sessionId, createdAt:snapshot.header.createdAt, ...(privateHeader(snapshot.header) && {incognito:true})});
    }
    const latest = refresh(grant);
    const next = ids[index - 1];
    check(index >= ids.length || latest.ids.includes(next), 'history_invalid_cursor');
    return {sessions:sessions.filter(item => member(latest, item.sessionId)),
      nextCursor:index >= ids.length ? null : encodeCursor([...scope, next])};
  }

  async function scan(grant, sessionId, signal, onTurn, onEvent, observed, reviewPreview = false) {
    observed ??= await checkedStat(grant, sessionId, signal);
    check(!privateHeader(observed.header), 'forbidden');
    requireMember(grant, sessionId);
    // Public read handles cannot pin a revision. Bracket each read with metadata
    // observations and refuse observed changes; this is not an atomic file snapshot.
    const ownerRead = Boolean(grant.discovery);
    const snapshot = ownerRead ? structuredClone(observed) : observed;
    if (ownerRead) check(typeof snapshot.revision === 'string' && snapshot.revision.length > 0, 'history_storage_unavailable');
    for (const size of [snapshot.eventCount, snapshot.sizeBytes]) {
      check(size === undefined || uint(size), 'history_log_invalid');
    }
    check((snapshot.eventCount ?? 0) <= MAX_EVENTS && (snapshot.sizeBytes ?? 0) <= MAX_FILE_BYTES, 'history_log_too_large');
    check(typeof sessionPersistence.open === 'function', 'history_storage_unavailable');
    const handle = await storage(options => sessionPersistence.open(sessionId, 'read', options), signal);
    check(handle && typeof handle.close === 'function', 'history_storage_unavailable');
    try {
      signal?.throwIfAborted();
      requireMember(grant, sessionId);
      check(handle.id === sessionId && handle.access === 'read' && handle.inheritedEventCount === 0 &&
        eligible(handle.header, grant, sessionId) && handle.header.createdAt === snapshot.header.createdAt, 'history_session_ineligible');
      check(isDeepStrictEqual(handle.header, snapshot.header), 'history_session_changed');
      let offset = 0;
      let turn, prelude, initial, events;
      while (true) {
        if (ownerRead) {
          await requireUnchangedSnapshot(grant, sessionId, signal, snapshot);
          requireMember(grant, sessionId);
        }
        const length = Math.min(READ_SIZE, MAX_EVENTS - offset + 1);
        const result = await storage(options => handle.read(offset, length, options), signal);
        if (ownerRead) await requireUnchangedSnapshot(grant, sessionId, signal, snapshot);
        signal?.throwIfAborted();
        requireMember(grant, sessionId);
        check(Array.isArray(result?.events) && result.events.length <= length, 'history_log_invalid');
        for (const event of result.events) {
          check(offset < MAX_EVENTS, 'history_log_too_large');
          check(object(event) && uint(event.seq) && event.seq === offset && uint(event.time) &&
            typeof event.type === 'string' && event.type.length > 0, 'history_log_invalid');
          offset++;
          if (importedEvent(event)) fail('history_session_ineligible');
          onEvent?.(event);
          if (event.type === 'session/end-seed') prelude = undefined;
          if (event.type === 'turn/start') {
            check(!turn && uint(event.data?.turn), 'history_log_invalid');
            turn = beginTurn(event, prelude);
            if (reviewPreview) {
              initial = {...turn, entries:[...turn.entries], messages:[...turn.messages]};
              events = [event];
            }
            prelude = undefined;
          } else if (event.type === 'turn/end') {
            check(turn && event.data?.turn === turn.turn && typeof event.data.reason?.kind === 'string', 'history_log_invalid');
            recordObservedTurn(grant.workspaceId, sessionId, turn.turn, turn.fromSeq, event.seq, event.data.reason.kind === 'completed');
            if (reviewPreview && completion(turn, event, sessionId).error === 'history_turn_too_large' && event.seq - turn.firstSeq < MAX_TURN_EVENTS) {
              turn = compactPreview(initial, events, event);
            }
            onTurn(turn, event);
            initial = events = undefined;
            turn = undefined;
          } else if (turn) {
            if (events && events.length < MAX_TURN_EVENTS) events.push(event);
            collect(turn, event);
          }
          else if (event.type === 'user/message' && event.data?.source?.kind === 'user' && event.surfaceOp === 'append' &&
            (event.sourceEventSeqs?.length ?? 0) === 0) {
            // Automatic capture also assigns directly appended prelude since
            // the previous close to the next turn. Keep the actual start seq.
            prelude ??= transcript(event.seq);
            collect(prelude, event);
          }
        }
        if (result.events.length < length) break;
      }
      check(offset >= (snapshot.eventCount ?? 0), 'history_log_invalid');
    } finally {
      await storage(() => handle.close());
    }
    signal?.throwIfAborted();
    if (ownerRead) await requireUnchangedSnapshot(grant, sessionId, signal, snapshot);
    signal?.throwIfAborted();
    requireMember(grant, sessionId);
    return snapshot;
  }

  async function preview(discovery, workspaceId, sessionId, options = {}) {
    const {limit, cursor, signal} = optionsFor(options, ['limit','cursor']);
    check(identifier(sessionId), 'history_invalid_options');
    const count = pageLimit(limit, 5, 10);
    const grant = discovery ? await discovery.bind(workspaceId, signal) : binding(workspaceId);
    const scope = [...cursorScope('turns', grant), sessionId];
    const anchor = decodeCursor(cursor, scope, 2);
    check(anchor === null || anchor.every(uint), 'history_invalid_cursor');
    let foundAnchor = anchor === null;
    let hasMore = false;
    let bytes = 0;
    const turns = [];
    await scan(grant, sessionId, signal, (turn, event) => {
      if (!foundAnchor) {
        if (turn.turn === anchor[0] && event.seq === anchor[1]) foundAnchor = Boolean(completion(turn, event, sessionId).value);
        return;
      }
      if (hasMore) return;
      const {value, size} = completion(turn, event, sessionId);
      if (!value) return;
      if (turns.length >= count || bytes + size > MAX_PAGE_BYTES) { hasMore = true; return; }
      turns.push(value);
      bytes += size;
    }, undefined, undefined, true);
    check(foundAnchor, 'history_invalid_cursor');
    const last = turns.at(-1);
    return {turns, nextCursor:hasMore && last ? encodeCursor([...scope, last.turn, last.throughSeq]) : null};
  }

  async function readTurn(discovery, workspaceId, sessionId, selection) {
    const {turn, throughSeq, startSeq, signal, contextTurns, contextMaxTokens} = optionsFor(selection, ['turn','throughSeq','startSeq','contextTurns','contextMaxTokens']);
    // A foreground origin recorded while its turn was open has no end yet. It
    // locates the exact open turn by the original start sequence; only a
    // completed, eligible turn whose start matches may supply the real end.
    const explicitThrough = throughSeq !== undefined && throughSeq !== null;
    check(identifier(sessionId) && uint(turn) &&
      (explicitThrough ? uint(throughSeq) : uint(startSeq)), 'history_invalid_options');
    if (contextTurns !== undefined || contextMaxTokens !== undefined) {
      check(uint(contextTurns) && uint(contextMaxTokens) &&
        contextTurns <= EXTRACTION_CONTEXT_BOUNDS.previousTurns[1] &&
        contextMaxTokens <= EXTRACTION_CONTEXT_BOUNDS.maxTokens[1], 'history_invalid_options');
    }
    const grant = discovery ? await discovery.bind(workspaceId, signal) : binding(workspaceId);
    let match, prior = [];
    const snapshot = await scan(grant, sessionId, signal, (current, event) => {
      if (turn === current.turn && (explicitThrough ? throughSeq === event.seq : startSeq === current.fromSeq)) {
        match = completion(current, event, sessionId);
        return;
      }
      if (contextTurns === undefined || contextTurns === 0 || contextMaxTokens === 0 || current.turn >= turn) return;
      const completed = completion(current, event, sessionId);
      if (!completed.value) return;
      prior.push({turn: current.turn, messages: completed.value.original.messages.map(message => ({
        role: message.role, text: message.blocks.join('\n'),
      }))});
      if (prior.length > contextTurns) prior.shift();
    });
    if (!match?.value) fail(match?.error ?? 'history_turn_not_found');
    const value = contextTurns === undefined ? match.value : {...match.value,
      context: selectExtractionContext(prior, {previousTurns: contextTurns, maxTokens: contextMaxTokens})};
    if (discovery) evidenceSnapshots.set(value, {grant, sessionId, snapshot});
    return value;
  }

  async function inspect(discovery, workspaceId, sessionId, options = {}) {
    const {signal} = optionsFor(options, []);
    check(identifier(sessionId), 'history_invalid_options');
    const grant = discovery ? await discovery.bind(workspaceId, signal) : binding(workspaceId);
    return (await inspectSummary(grant, sessionId, signal)).summary;
  }

  async function inspectSummary(grant, sessionId, signal, observed) {
    observed ??= await checkedStat(grant, sessionId, signal);
    const eligible = [];
    let unneeded = 0, excluded = 0, title = null;
    const blockedReasons = {omitted:0, secret:0, tooLarge:0};
    if (privateHeader(observed.header)) {
      // Only a DSH projection, never a fallback scan of the conversation.
      try { readTitle({type:'session/title',data:{title:cachedTitle?.(observed.header)}}); } catch { title=null; }
      return {snapshot:observed,summary:{sessionId,createdAt:observed.header.createdAt,title,incognito:true,eligible,unneeded,excluded,blockedReasons}};
    }
    const snapshot = await scan(grant, sessionId, signal, (turn, event) => {
      const result = completion(turn, event, sessionId);
      if (result.value) eligible.push({turn:turn.turn, startSeq:turn.fromSeq, throughSeq:event.seq});
      else if (result.unneeded) unneeded++;
      else {
        excluded++;
        if (result.error === 'history_turn_omitted') blockedReasons.omitted++;
        if (result.error === 'history_turn_secret') blockedReasons.secret++;
        if (result.error === 'history_turn_too_large') blockedReasons.tooLarge++;
      }
    }, readTitle, observed, true);
    function readTitle(event) {
      if (event.type !== 'session/title') return;
      title = null;
      const value = event.data?.title;
      if (typeof value !== 'string' || value.length > 8192 || omitted(event) || omitted(event.data) ||
        markedSecret(event) || markedSecret(event.data) || SECRET.test(value) || OMITTED.test(value)) return;
      try { noSecrets(value); } catch (error) {
        if (error?.code !== 'secret_evidence') throw error;
        return;
      }
      const display = value.replace(/[\p{Cc}\p{Cf}]/gu, ' ').replace(/\s+/gu, ' ').trim();
      if (display && display !== sessionId) title = Array.from(display).slice(0, 160).join('');
    }
    return {snapshot, summary:{sessionId, createdAt:snapshot.header.createdAt, title, eligible, unneeded, excluded, blockedReasons}};
  }

  async function inspectCoverage(grant, sessionId, signal) {
    check(identifier(sessionId), 'history_invalid_options');
    signal?.throwIfAborted();
    const observed = await checkedStat(grant, sessionId, signal);
    const key = JSON.stringify([grant.workspaceId, sessionId]);
    let record = summaryCache.get(key);
    if (!record || !sameSnapshot(observed, record.snapshot)) {
      record = await inspectSummary(grant, sessionId, signal, observed);
    }
    signal?.throwIfAborted();
    requireMember(grant, sessionId);
    rememberSummary(key, record);
    return structuredClone(record.summary);
  }

  function sessionIds(workspaceId) {
    const grant = binding(workspaceId);
    const counts = new Map();
    for (const workspace of grant.registry) {
      if (!Array.isArray(workspace?.sessionIds)) continue;
      for (const id of workspace.sessionIds) if (identifier(id)) counts.set(id, (counts.get(id)??0)+1);
    }
    return grant.ids.filter(id => counts.get(id) === 1);
  }

  function assertMembership(workspaceId, sessionId) {
    check(identifier(sessionId), 'history_invalid_options');
    requireMember(binding(workspaceId), sessionId);
  }

  async function readRawEvents(workspaceId, sessionId, options = {}) {
    const {startSeq = 0, throughSeq, signal} = optionsFor(options, ['startSeq', 'throughSeq', 'allowOpen']);
    check(identifier(sessionId) && uint(startSeq) && (throughSeq === undefined || (uint(throughSeq) && throughSeq >= startSeq)), 'history_invalid_options');
    const grant = binding(workspaceId);
    const observed = await checkedStat(grant, sessionId, signal);
    check(!privateHeader(observed.header), 'forbidden');
    requireMember(grant, sessionId);
    for (const size of [observed.eventCount, observed.sizeBytes]) {
      check(size === undefined || uint(size), 'history_log_invalid');
    }
    check((observed.eventCount ?? 0) <= MAX_EVENTS && (observed.sizeBytes ?? 0) <= MAX_FILE_BYTES, 'history_log_too_large');
    check(typeof sessionPersistence.open === 'function', 'history_storage_unavailable');
    const handle = await storage(opts => sessionPersistence.open(sessionId, 'read', opts), signal);
    check(handle && typeof handle.close === 'function', 'history_storage_unavailable');
    const events = [];
    let offset = 0;
    try {
      signal?.throwIfAborted();
      requireMember(grant, sessionId);
      check(handle.id === sessionId && handle.access === 'read' && handle.inheritedEventCount === 0 &&
        eligible(handle.header, grant, sessionId) && !privateHeader(handle.header) && handle.header.createdAt === observed.header.createdAt, 'history_session_ineligible');
      while (true) {
        if (throughSeq !== undefined && offset > throughSeq) break;
        const remaining = throughSeq !== undefined ? Math.min(READ_SIZE, throughSeq - offset + 1) : READ_SIZE;
        const length = Math.min(remaining, MAX_EVENTS - offset + 1);
        if (length <= 0) break;
        const result = await storage(opts => handle.read(offset, length, opts), signal);
        signal?.throwIfAborted();
        requireMember(grant, sessionId);
        check(Array.isArray(result?.events) && result.events.length <= length, 'history_log_invalid');
        for (const event of result.events) {
          check(offset < MAX_EVENTS, 'history_log_too_large');
          check(object(event) && uint(event.seq) && event.seq === offset && uint(event.time) &&
            typeof event.type === 'string' && event.type.length > 0, 'history_log_invalid');
          offset++;
          if (importedEvent(event)) fail('history_session_ineligible');
          events.push(event);
        }
        if (result.events.length < length) break;
      }
      if (throughSeq === undefined) check(offset >= (observed.eventCount ?? 0), 'history_log_invalid');
    } finally {
      await storage(() => handle.close());
    }
    signal?.throwIfAborted();
    requireMember(grant, sessionId);
    let inTurn = null;
    for (const ev of events) {
      if (ev.type === 'turn/start' && uint(ev.data?.turn)) {
        inTurn = {turn: ev.data.turn, startSeq: ev.seq};
      } else if (ev.type === 'turn/end' && inTurn && ev.data?.turn === inTurn.turn && typeof ev.data?.reason?.kind === 'string') {
        recordObservedTurn(workspaceId, sessionId, inTurn.turn, inTurn.startSeq, ev.seq, ev.data.reason.kind === 'completed');
        inTurn = null;
      }
    }
    return {sessionId, revision: observed.revision ?? String(offset), events, eventCount: offset};
  }

  function assertCompletedTurns(workspaceId, sessionId, turns) {
    check(identifier(sessionId), 'history_invalid_options');
    const grant = binding(workspaceId);
    requireMember(grant, sessionId);
    const seen = observedTurns.get(`${workspaceId}\0${sessionId}`);
    check(seen, 'scope_changed');
    for (const t of turns) {
      const rec = seen.get(t.turn);
      check(rec && rec.completed === true && rec.startSeq === t.startSeq && rec.throughSeq === t.throughSeq, 'scope_changed');
    }
  }

  const methods = discovery => ({list:list.bind(null, discovery), preview:preview.bind(null, discovery),
    readTurn:readTurn.bind(null, discovery), inspect:inspect.bind(null, discovery)});

  // Only trusted Host code may provide this live synchronous predicate. It must verify a local owner,
  // not a request field, a remoteAccess.allows capability, or the existence of a configured workspace.
  function forLocalOwner(isLocalOwner) {
    const discovery = createOwnerWorkspaceDiscovery({workspaceRegistry, workspaces, registeredOnly,
      isLocalOwner, listSnapshots(signal) {
        check(typeof sessionPersistence?.list === 'function' && typeof sessionPersistence?.stat === 'function', 'history_storage_unavailable');
        return storage(options => sessionPersistence.list(options), signal);
      }});
    return {...methods(discovery),
      async coverageScan(key, options = {}) {
        const {signal} = optionsFor(options, []);
        const grant = await discovery.bind(key, signal);
        signal?.throwIfAborted();
        const latest = discovery.refresh(grant);
        return {sessionIds:grant.ids.filter(id => discovery.member(latest, id)),
          inspect:sessionId => inspectCoverage(grant, sessionId, signal)};
      },
      async listWorkspaces(options = {}) { return discovery.listWorkspaces(optionsFor(options, []).signal); },
      async resolveWorkspace(key, options = {}) {
        const {signal} = optionsFor(options, []);
        const grant = await discovery.bind(key, signal);
        signal?.throwIfAborted();
        return discovery.resolvedWorkspace(grant);
      },
      async sessionIds(key, options = {}) {
        const {signal} = optionsFor(options, []);
        const grant = await discovery.bind(key, signal);
        signal?.throwIfAborted();
        const latest = discovery.refresh(grant);
        return grant.ids.filter(id => discovery.member(latest, id));
      },
      async assertMembership(key, sessionId, options = {}) {
        const {signal} = optionsFor(options, []);
        check(identifier(sessionId), 'history_invalid_options');
        const grant = await discovery.bind(key, signal);
        await checkedStat(grant, sessionId, signal);
        signal?.throwIfAborted();
        requireMember(grant, sessionId);
      },
      async assertEvidenceCurrent(key, sessionId, review, options = {}) {
        const {signal} = optionsFor(options, []);
        const pin = evidenceSnapshots.get(review);
        check(pin?.grant.discovery === discovery && pin.grant.workspaceId === key && pin.sessionId === sessionId,
          'history_unavailable');
        const latest = await discovery.bind(key, signal);
        requireMember(pin.grant, sessionId);
        await requireUnchangedSnapshot(latest, sessionId, signal, pin.snapshot);
        signal?.throwIfAborted();
        requireMember(pin.grant, sessionId);
      },
    };
  }

  return {...methods(null), sessionIds, assertMembership, readRawEvents, assertCompletedTurns, forLocalOwner,
    async listWorkspaces() { fail('history_owner_required'); }};
}
