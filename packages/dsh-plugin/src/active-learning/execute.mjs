import {MemoryError, noSecrets, object} from '../domain.mjs';
import {safeFailure} from '../dsh/rpc.mjs';
import {parseActive} from './input.mjs';
import {privateHeader, readOnlyAgent} from '../incognito.mjs';

const WRITE_ACTIONS = new Set(['add', 'observe', 'link']);
const READ_TOOL_NAMES = new Set(['memory_portal_search', 'memory_portal_detail', 'memory_portal_evidence']);
const MAX_HINTS = 5;
const MAX_HINT_EXCERPT = 80;

function isFlagged(value) {
  if (!value || typeof value !== 'object') return false;
  return value.omitted === true ||
    value.redacted === true ||
    value.truncated === true ||
    value.hidden === true ||
    value.visibility === 'hidden' ||
    value.secret === true ||
    value.sensitive === true;
}

/** Only a model-direct call in a model step is a foreground call. Program calls carry
 * `parent`; background and host-initiated calls either lack the identity/step or fail
 * the real foreground authorization. */
function assertNativeCall(exec, name) {
  if (!exec || typeof exec !== 'object' || Array.isArray(exec)) throw new MemoryError('invalid_shape');
  if (!exec.agent || typeof exec.agent !== 'object') throw new MemoryError('agent_required');
  if (exec.parent !== undefined && exec.parent !== null) throw new MemoryError('forbidden');
  if (exec.name !== name) throw new MemoryError('invalid_shape');
  if (
    !exec.definition ||
    typeof exec.definition !== 'object' ||
    exec.definition.name !== name
  ) {
    throw new MemoryError('forbidden');
  }
  if (
    !exec.toolStep ||
    typeof exec.toolStep !== 'object' ||
    typeof exec.toolStep.declares !== 'function' ||
    !Array.isArray(exec.toolStep.declarations)
  ) {
    throw new MemoryError('forbidden');
  }
  let declared = false;
  try {
    declared = exec.toolStep.declares(exec.definition) === true &&
      exec.toolStep.declarations.includes(exec.definition);
  } catch {
    declared = false;
  }
  if (!declared) throw new MemoryError('forbidden');
  if (
    typeof exec.callId !== 'string' || exec.callId.length === 0 ||
    typeof exec.rootCallId !== 'string' || exec.rootCallId.length === 0
  ) {
    throw new MemoryError('invalid_shape');
  }
  if (exec.rootCallId !== exec.callId) throw new MemoryError('forbidden');
  if (typeof exec.token !== 'symbol') throw new MemoryError('invalid_shape');
  if (!(exec.signal instanceof AbortSignal)) throw new MemoryError('invalid_shape');
}

function foregroundKey(exec, grant) {
  const sessionId = grant?.sessionId;
  const startSeq = grant?.startSeq;
  if (
    typeof sessionId !== 'string' || sessionId.length === 0 ||
    sessionId !== exec.agent.session?.id ||
    !Number.isSafeInteger(startSeq) || startSeq < 0
  ) {
    throw new MemoryError('scope_changed');
  }
  return Object.freeze({
    kind: 'foreground',
    sessionId,
    startSeq,
    rootCallId: exec.rootCallId,
    callId: exec.callId,
  });
}

/** The ledger action label is a fixed vocabulary, never raw model text. */
function safeAction(name, args) {
  if (name === 'memory_portal_feedback') return 'feedback';
  if (name === 'memory_portal_write') {
    return object(args) && WRITE_ACTIONS.has(args.action) ? args.action : 'write';
  }
  return 'unknown';
}

function succeededTool(data, message) {
  return !(
    data?.ok === false ||
    message?.isError === true ||
    data?.isError === true ||
    data?.error !== undefined && data?.error !== null ||
    data?.interrupted === true ||
    isFlagged(data) ||
    isFlagged(message)
  );
}

/**
 * Parse only the successes of the real portal read tools in the open turn. A
 * cardId is evidence of a read only when a native tool/call is paired with its
 * successful tool/result of the same callId inside the F-verified turn range,
 * the result is still a model-visible original append whose one-entry source
 * mapping names this exact tool/call (not a replacement or other derivation),
 * and its content is one clean text block.
 */
function readCardReceipts(events, startSeq, visibleNodes) {
  const receipts = new Map();
  if (!Array.isArray(events)) return receipts;
  const calls = new Map();
  for (const event of events) {
    if (!object(event) || !Number.isSafeInteger(event.seq)) continue;
    if (event.seq < startSeq) continue;
    if (event.type === 'turn/start' || event.type === 'turn/end') {
      if (event.seq === startSeq && event.type === 'turn/start') continue;
      break;
    }
    if (event.type === 'tool/call') {
      const data = event.data;
      if (!object(data) || typeof data.callId !== 'string' || data.callId.length === 0) continue;
      if (!READ_TOOL_NAMES.has(data.name) || typeof data.arguments !== 'string') {
        calls.delete(data.callId);
        continue;
      }
      calls.set(data.callId, {
        seq: event.seq,
        argsText: data.arguments,
        omitted: isFlagged(event) || isFlagged(data),
      });
      continue;
    }
    if (event.type !== 'tool/result') continue;
    const data = event.data;
    const message = data?.message;
    if (!object(data) || !object(message)) continue;
    const callId = message.toolCallId;
    if (typeof callId !== 'string' || !calls.has(callId)) continue;
    const call = calls.get(callId);
    calls.delete(callId);
    if (message.role !== 'tool' || message.source?.kind !== 'tool' || message.source?.callId !== callId) continue;
    if (event.surfaceOp !== 'append') continue;
    // Native DSH records each normal tool/result with its paired tool/call seq as
    // the one-entry source mapping. Missing, empty, extra or mismatched mappings
    // are derived/untrusted; only the exact original call pair is accepted.
    if (
      !Array.isArray(event.sourceEventSeqs) ||
      event.sourceEventSeqs.length !== 1 ||
      event.sourceEventSeqs[0] !== call.seq
    ) {
      continue;
    }
    if (!visibleNodes.has(event.seq)) continue;
    if (call.omitted || isFlagged(event) || isFlagged(data) || isFlagged(message) || !succeededTool(data, message)) continue;

    let args;
    try {
      args = JSON.parse(call.argsText);
    } catch {
      continue;
    }
    const domain = args?.domain;
    if (domain !== 'personal' && domain !== 'team') continue;
    if (!Array.isArray(message.content) || message.content.length !== 1) continue;
    const block = message.content[0];
    if (!object(block) || block.type !== 'text' || typeof block.text !== 'string' || isFlagged(block)) continue;
    let page;
    try {
      page = JSON.parse(block.text);
    } catch {
      continue;
    }
    if (!object(page) || !Array.isArray(page.items)) continue;
    for (const item of page.items) {
      if (!object(item) || typeof item.cardId !== 'string' || item.cardId.length === 0) continue;
      if (!Number.isSafeInteger(item.revision) || item.revision < 1) continue;
      receipts.set(item.cardId, {
        domain,
        cardId: item.cardId,
        revision: item.revision,
        seq: event.seq,
      });
    }
  }
  return receipts;
}

function reliableSurfaceNodes(exec) {
  let nodes;
  try {
    nodes = exec.agent?.session?.surface?.nodes;
  } catch {
    nodes = undefined;
  }
  if (!Array.isArray(nodes) || !nodes.every(seq => Number.isSafeInteger(seq) && seq >= 0)) {
    throw new MemoryError('invalid_ref');
  }
  return new Set(nodes);
}

function hasKnownSelector(report) {
  for (const operation of report.operations) {
    if (!Array.isArray(operation.evidence)) continue;
    for (const selector of operation.evidence) {
      if (object(selector) && selector.kind === 'known') return true;
    }
  }
  return false;
}

async function bindKnownEvidence(grant, exec, report) {
  if (!hasKnownSelector(report)) return;
  const session = exec.agent?.session;
  if (!session || session.id !== grant.sessionId) throw new MemoryError('scope_changed');
  let events;
  if (typeof session.readEvents === 'function') events = await session.readEvents(grant.startSeq);
  else if (typeof session.snapshotEvents === 'function') events = session.snapshotEvents(grant.startSeq);
  else throw new MemoryError('history_unavailable');
  grant.assert('read');

  const visibleNodes = reliableSurfaceNodes(exec);
  const receipts = readCardReceipts(events, grant.startSeq, visibleNodes);
  for (const operation of report.operations) {
    if (!Array.isArray(operation.evidence)) continue;
    for (const selector of operation.evidence) {
      if (!object(selector) || selector.kind !== 'known') continue;
      const receipt = receipts.get(selector.ref);
      if (!receipt) throw new MemoryError('invalid_ref');
      grant.bind(selector.ref, {
        type: 'card',
        domain: receipt.domain,
        cardId: receipt.cardId,
        revision: receipt.revision,
      });
    }
  }
}

function clipExcerpt(value) {
  if (typeof value !== 'string' || value.length === 0) return '';
  try {
    noSecrets(value);
  } catch {
    return '[omitted]';
  }
  let excerpt = value;
  if (excerpt.length > MAX_HINT_EXCERPT) {
    let end = MAX_HINT_EXCERPT - 1;
    if (end > 0 && /[\uD800-\uDBFF]/u.test(excerpt[end - 1]) && /[\uDC00-\uDFFF]/u.test(excerpt[end])) end -= 1;
    excerpt = excerpt.slice(0, end) + '…';
  }
  return excerpt;
}

function sanitizedHints(error) {
  if (!Array.isArray(error?.hints)) return [];
  const hints = [];
  for (const hint of error.hints) {
    if (hints.length >= MAX_HINTS) break;
    if (!object(hint) || !Number.isSafeInteger(hint.seq) || hint.seq < 0) continue;
    const excerpt = clipExcerpt(hint.excerpt);
    if (!excerpt) continue;
    hints.push({seq: hint.seq, excerpt});
  }
  return hints;
}

function publicFailure(error, signal) {
  const code = safeFailure(error, signal).error.code;
  const hints = code === 'ambiguous_source' ? sanitizedHints(error) : [];
  const message = hints.length === 0
    ? code
    : `${code}: multiple sources match; use a more specific selector (${hints.map(hint => `seq ${hint.seq}: ${JSON.stringify(hint.excerpt)}`).join('; ')})`;
  const failure = new MemoryError(code);
  failure.message = message;
  if (hints.length > 0) failure.hints = hints;
  return failure;
}

/**
 * Bind foreground learning tools to real native tool executions. F remains the
 * authority for the open root turn, identity, selectors, revisions and commit;
 * this module only derives the L1 key, records attempts, primes known-card
 * bindings from native read receipts, and reports the honest Receipt or a safe
 * error. Evidence and current-turn anchor checks run inside F's receipt-first
 * commitLearning, so an exact replay is never blocked by mutable selectors or
 * revisions. There is no retry queue and no model request here.
 */
export function createExecutor(ports) {
  for (const method of ['authorize', 'noteAttempt', 'failAttempt', 'commitLearning']) {
    if (typeof ports?.[method] !== 'function') throw new TypeError(`createExecutor requires ports.${method}`);
  }

  return async function execute(name, args, exec) {
    assertNativeCall(exec, name);
    const header = exec.agent.session?.header;
    if (header?.origin === 'subagent') throw new MemoryError('scope_changed');
    if (privateHeader(header) || (header?.parentSession && await readOnlyAgent(exec.agent.ctx, exec.agent))) {
      throw new MemoryError('forbidden');
    }
    let grant;
    let key;
    let noted = false;
    try {
      grant = ports.authorize({purpose: 'foreground', exec, signal: exec.signal});
      key = foregroundKey(exec, grant);
      ports.noteAttempt(grant, key, safeAction(name, args));
      noted = true;

      const report = parseActive(name, args);
      await bindKnownEvidence(grant, exec, report);
      // Re-check the same open root turn immediately before handing F the report;
      // commitLearning performs its own final synchronous authorization again and
      // resolves evidence only after its stored-receipt check on the first write.
      grant.assert('write');
      const receipt = await ports.commitLearning(grant, {key, report});
      return JSON.stringify(receipt);
    } catch (error) {
      if (noted) {
        try {
          ports.failAttempt(grant, key, safeFailure(error, exec.signal).error.code);
        } catch {
          // Recording the failure is best effort; F never overwrites committed work.
        }
      }
      throw publicFailure(error, exec.signal);
    }
  };
}
