import {randomUUID} from 'node:crypto';
import {check, MemoryError, noSecrets, object} from '../domain.mjs';
import {parseReport} from '../learning/operations.mjs';
import {REVIEW_DEFAULTS} from '../review/config.mjs';
import {buildInput} from './context.mjs';
import {createInvestigator} from './investigation.mjs';
import {formatInitialMessage, reviewPrompt, SUBMIT_REVIEW_SCHEMA} from './prompt.mjs';
import {streamStep, toolReply} from './stream.mjs';

const CORRECTABLE_SUBMIT_CODES = new Set([
  'invalid_shape',
  'invalid_share_scope',
  'ambiguous_source',
  'invalid_source',
  'invalid_ref',
  'not_found',
  'secret_evidence',
  'too_large',
  'invalid_kind',
  'invalid_pitfall',
  'invalid_evidence',
  'invalid_text',
]);

const INTERRUPTED_CODES = new Set([
  'request_aborted',
  'scope_changed',
]);

const FATAL_TOOL_CODES = new Set([
  'timeout',
  'request_aborted',
  'scope_changed',
  'blocked',
  'disabled',
  'workspace_excluded',
]);

const PENULTIMATE_REMINDER =
  'Approaching iteration limit: wrap up essential investigation and prepare to call submit_review alone on the next turn (an empty operations array is valid).';

const PLAIN_TEXT_REMINDER =
  'Plain text cannot complete this review. Call submit_review alone with your final report (an empty operations array is valid if nothing durable should be recorded).';

function userMessage(text) {
  return Object.freeze({
    id: randomUUID(),
    role: 'user',
    source: Object.freeze({kind: 'user'}),
    content: Object.freeze([Object.freeze({type: 'text', text})]),
  });
}

function formatError(code, message) {
  return JSON.stringify({error: {code, message}});
}

function safeRefLabel(ref) {
  let label = null;
  if (typeof ref === 'string') {
    label = ref;
  } else if (object(ref) && typeof ref.cardId === 'string') {
    label = typeof ref.domain === 'string' ? `${ref.domain}:${ref.cardId}` : ref.cardId;
  }
  if (!label || label.length > 128) return null;
  try {
    noSecrets(label);
    return label;
  } catch {
    return null;
  }
}

function hasSecretValue(value) {
  if (value === undefined || value === null) return false;
  try {
    noSecrets(value);
    return false;
  } catch (error) {
    return error?.code === 'secret_evidence';
  }
}

function findSecretLocation(raw) {
  if (!object(raw)) return null;
  if (hasSecretValue(raw.summary)) return {field: 'summary'};
  if (!Array.isArray(raw.operations)) return null;
  for (let i = 0; i < raw.operations.length; i++) {
    const op = raw.operations[i];
    if (!object(op)) continue;
    const action = typeof op.action === 'string' ? op.action : undefined;
    for (const field of ['as', 'title', 'content', 'applicability', 'comment', 'description', 'target', 'from', 'to']) {
      if (hasSecretValue(op[field])) return {opIndex: i, action, field};
    }
    if (object(op.pitfall)) {
      for (const pField of ['symptom', 'cause', 'resolution', 'verification']) {
        if (hasSecretValue(op.pitfall[pField])) return {opIndex: i, action, field: `pitfall.${pField}`};
      }
    }
    if (Array.isArray(op.evidence)) {
      for (let j = 0; j < op.evidence.length; j++) {
        if (hasSecretValue(op.evidence[j])) return {opIndex: i, action, field: `evidence[${j}]`};
      }
    }
  }
  return null;
}

function findNotFoundLocation(raw, knownRefs) {
  if (!object(raw) || !Array.isArray(raw.operations)) return null;
  const known = new Set(knownRefs ?? []);
  const aliases = new Set();
  const fallbackCandidates = [];
  for (let i = 0; i < raw.operations.length; i++) {
    const op = raw.operations[i];
    if (!object(op)) continue;
    if (op.action === 'add') {
      if (typeof op.as === 'string' && op.as.length > 0) aliases.add(op.as);
      continue;
    }
    const fields = op.action === 'observe' || op.action === 'feedback'
      ? ['target']
      : op.action === 'link'
        ? ['from', 'to']
        : [];
    for (const field of fields) {
      const ref = op[field];
      if (ref === undefined) continue;
      if (typeof ref === 'string') {
        if (!aliases.has(ref) && !known.has(ref)) {
          return {opIndex: i, action: op.action, field, ref};
        }
      }
      fallbackCandidates.push({opIndex: i, action: op.action, field, ref});
    }
  }
  return fallbackCandidates.length === 1 ? fallbackCandidates[0] : null;
}

function formatSubmitErrorMessage(code, error, rawOrReport, knownRefs) {
  const detail = object(error?.submitDetail) ? error.submitDetail : null;
  if (code === 'secret_evidence') {
    const loc = findSecretLocation(rawOrReport) ?? detail;
    if (loc?.opIndex !== undefined) {
      const opTag = `operations[${loc.opIndex}]${loc.action ? ` (${loc.action})` : ''}`;
      const fieldTag = loc.field ? ` field "${loc.field}"` : '';
      return `secret_evidence: ${opTag}${fieldTag} matched credential/secret detection; remove or rephrase any credential-like text and resubmit.`;
    }
    if (loc?.field) {
      return `secret_evidence: field "${loc.field}" matched credential/secret detection; remove or rephrase any credential-like text and resubmit.`;
    }
    return 'secret_evidence: report content or referenced evidence matched credential/secret detection; remove or rephrase credential-like text and resubmit.';
  }
  if (code === 'not_found') {
    const loc = detail ?? findNotFoundLocation(rawOrReport, knownRefs);
    if (loc?.opIndex !== undefined) {
      const opTag = `operations[${loc.opIndex}]${loc.action ? ` (${loc.action})` : ''}`;
      const fieldTag = loc.field ? ` field "${loc.field}"` : '';
      const rawRef = loc.ref !== undefined
        ? loc.ref
        : loc.field && Array.isArray(rawOrReport?.operations)
          ? rawOrReport.operations[loc.opIndex]?.[loc.field]
          : undefined;
      const refLabel = safeRefLabel(rawRef);
      const refTag = refLabel ? ` ref "${refLabel}"` : '';
      return `not_found: ${opTag}${fieldTag}${refTag} could not be resolved; use a valid issued card ref (M<n>) or earlier add.as alias, or drop this operation and resubmit.`;
    }
    return 'not_found: one or more referenced cards in operations could not be resolved; verify issued card refs (M<n>) or earlier add.as aliases and resubmit.';
  }
  if (code === 'invalid_text' && detail?.reason === 'placeholder') {
    const opTag = detail.opIndex !== undefined
      ? `operations[${detail.opIndex}]${detail.action ? ` (${detail.action})` : ''}`
      : 'add operation';
    return `invalid_text: ${opTag} title/content appear to be meaningless placeholder text; write real durable knowledge from the turn or submit an empty operations array.`;
  }
  if (detail?.opIndex !== undefined) {
    const opTag = `operations[${detail.opIndex}]${detail.action ? ` (${detail.action})` : ''}`;
    const fieldTag = detail.field ? ` field "${detail.field}"` : '';
    return `${code}: ${opTag}${fieldTag} failed validation.`;
  }
  return code;
}

function safeReason(error, fallback = 'review_failed') {
  const code = error?.code;
  if (typeof code === 'string' && /^[\w.-]{1,128}$/u.test(code)) {
    try {
      noSecrets(code);
      return code;
    } catch {
      return fallback;
    }
  }
  return fallback;
}

function countOperations(operations) {
  const counts = {added: 0, observed: 0, feedbacks: 0, relations: 0};
  for (const op of operations) {
    if (op.action === 'add') counts.added += 1;
    else if (op.action === 'observe') counts.observed += 1;
    else if (op.action === 'feedback') counts.feedbacks += 1;
    else if (op.action === 'link') counts.relations += 1;
  }
  return counts;
}

function readLoopLimits(ports) {
  const review = ports?.getConfig?.()?.review ?? {};
  const maxIterations = Number.isInteger(review.maxIterations) && review.maxIterations >= 1
    ? review.maxIterations
    : REVIEW_DEFAULTS.maxIterations;
  const maxToolCalls = Number.isInteger(review.maxToolCalls) && review.maxToolCalls >= 1
    ? review.maxToolCalls
    : REVIEW_DEFAULTS.maxToolCalls;
  return {maxIterations, maxToolCalls};
}

function raceAbort(promise, signal, resolveAbortError) {
  const pending = Promise.resolve(promise);
  if (!signal) return pending;
  if (signal.aborted) {
    pending.catch(() => {});
    return Promise.reject(resolveAbortError());
  }
  let onAbort;
  const aborted = new Promise((_, reject) => {
    onAbort = () => reject(resolveAbortError());
    signal.addEventListener('abort', onAbort, {once: true});
  });
  pending.catch(() => {});
  return Promise.race([pending, aborted]).finally(() => {
    signal.removeEventListener('abort', onAbort);
  });
}

function parseArgumentsObject(rawArgs) {
  if (typeof rawArgs !== 'string') {
    throw new MemoryError('invalid_shape');
  }
  let parsed;
  try {
    parsed = JSON.parse(rawArgs);
  } catch {
    throw new MemoryError('invalid_shape');
  }
  check(object(parsed), 'invalid_shape');
  return parsed;
}

function inspectSnapshot(ports, g, task) {
  if (typeof ports?.tasks?.inspect !== 'function') return null;
  try {
    const page = ports.tasks.inspect(g, {workspaceId: g.workspaceId, sessionId: task.sessionId});
    return page?.items?.find(item => item.taskId === task.taskId) ?? null;
  } catch {
    return null;
  }
}

/**
 * Execute one bounded Review Agent task against a single task.deadlineAt budget.
 * Commits at most once through `ports.commitLearning` and settles failures/interrupts
 * through `ports.tasks.finish`, returning the settled Task snapshot.
 */
export async function reviewTask(ctx, ports, g, task) {
  check(ports && ports.clock && typeof ports.clock.now === 'function', 'invalid_shape');
  check(typeof ports.clock.setTimeout === 'function' && typeof ports.clock.clearTimeout === 'function', 'invalid_shape');
  check(typeof ports.commitLearning === 'function' && typeof ports.checkVisible === 'function', 'invalid_shape');
  check(ports.tasks && typeof ports.tasks.finish === 'function', 'invalid_shape');
  check(g && typeof g.assert === 'function', 'forbidden');
  check(object(task) && typeof task.taskId === 'string' && Number.isSafeInteger(task.deadlineAt), 'invalid_shape');

  const callStart = ports.clock.now();
  const startRef = Number.isSafeInteger(task.startedAt) && task.startedAt <= callStart ? task.startedAt : callStart;
  const timeoutAc = new AbortController();
  let timedOut = false;
  let timerId = null;

  const remainingMs = () => task.deadlineAt - ports.clock.now();
  const clearDeadlineTimer = () => {
    if (timerId !== null) {
      ports.clock.clearTimeout(timerId);
      timerId = null;
    }
  };
  const armDeadlineTimer = () => {
    const rem = remainingMs();
    if (rem <= 0) {
      timedOut = true;
      timeoutAc.abort(new MemoryError('timeout'));
      return false;
    }
    timerId = ports.clock.setTimeout(() => {
      timedOut = true;
      timerId = null;
      timeoutAc.abort(new MemoryError('timeout'));
    }, rem);
    return true;
  };

  const signals = [g.signal, ports.signal, timeoutAc.signal].filter(Boolean);
  const taskSignal = signals.length === 0 ? undefined : signals.length === 1 ? signals[0] : AbortSignal.any(signals);

  const resolveAbortError = () => {
    if (timedOut || remainingMs() <= 0) {
      timedOut = true;
      return new MemoryError('timeout');
    }
    if (g.signal?.aborted || ports.signal?.aborted) {
      return new MemoryError('request_aborted');
    }
    return new MemoryError('timeout');
  };

  const assertNotTimedOut = () => {
    if (timedOut || remainingMs() <= 0) {
      timedOut = true;
      throw new MemoryError('timeout');
    }
  };

  const assertNotAborted = () => {
    if (g.signal?.aborted || ports.signal?.aborted) {
      throw new MemoryError('request_aborted');
    }
    if (timeoutAc.signal.aborted) {
      throw new MemoryError('timeout');
    }
  };

  const assertSyncCurrent = () => {
    assertNotTimedOut();
    assertNotAborted();
    g.assert('write');
  };

  let investigator = null;
  let modelCalls = 0;
  let executedToolCalls = 0;
  let inputTokens = 0;
  let outputTokens = 0;
  let inputTokensKnown = true;
  let outputTokensKnown = true;
  let reviewedWrites = 0;
  let committed = false;

  const assertStepCurrent = async () => {
    assertSyncCurrent();
    if (investigator) {
      await raceAbort(ports.checkVisible(g, investigator.usedCards()), taskSignal, resolveAbortError);
      assertSyncCurrent();
    }
  };

  const buildStats = (counts = {added: 0, observed: 0, feedbacks: 0, relations: 0}) => ({
    modelCalls,
    toolCalls: executedToolCalls,
    inputTokens: modelCalls > 0 && inputTokensKnown ? inputTokens : null,
    outputTokens: modelCalls > 0 && outputTokensKnown ? outputTokens : null,
    elapsedMs: Math.max(0, ports.clock.now() - startRef),
    reviewedWrites,
    added: counts.added,
    observed: counts.observed,
    feedbacks: counts.feedbacks,
    relations: counts.relations,
  });

  const settleFailure = error => {
    const stats = buildStats();
    let state = 'failed';
    let reason;
    if (timedOut || error?.code === 'timeout' || remainingMs() <= 0) {
      state = 'failed';
      reason = 'timeout';
    } else if (g.signal?.aborted || ports.signal?.aborted || INTERRUPTED_CODES.has(error?.code)) {
      state = 'interrupted';
      reason = INTERRUPTED_CODES.has(error?.code) ? error.code : 'request_aborted';
    } else {
      state = 'failed';
      reason = safeReason(error, 'review_failed');
    }
    ports.tasks.finish(g, task, state, reason, stats);
    const snapshot = inspectSnapshot(ports, g, task);
    if (snapshot) return snapshot;
    return {
      ...task,
      state,
      finishedAt: ports.clock.now(),
      reason,
      stats,
    };
  };

  try {
    if (!armDeadlineTimer()) {
      throw new MemoryError('timeout');
    }
    assertSyncCurrent();

    const {maxIterations, maxToolCalls} = readLoopLimits(ports);
    const input = await raceAbort(buildInput(ctx, ports, g, task), taskSignal, resolveAbortError);
    assertSyncCurrent();

    reviewedWrites = Array.isArray(input?.writes) ? input.writes.length : 0;
    investigator = createInvestigator(ctx, ports, g, task, input);
    const knownRefs = (input?.cardRefs ?? []).map(entry => entry.ref).filter(ref => typeof ref === 'string');

    check(ports.models && typeof ports.models.resolve === 'function', 'model_unavailable');
    const route = await raceAbort(
      Promise.resolve().then(() => ports.models.resolve({
        sessionId: task.sessionId,
        workspaceId: g.workspaceId,
        signal: taskSignal,
      })),
      taskSignal,
      resolveAbortError,
    );
    assertSyncCurrent();

    const system = reviewPrompt();
    const messages = [userMessage(formatInitialMessage(input, task))];
    let submitOnly = false;

    const submitOnlyIteration = maxIterations >= 2 ? maxIterations - 1 : maxIterations;
    for (let iteration = 1; iteration <= maxIterations; iteration += 1) {
      await assertStepCurrent();

      const effectiveSubmitOnly = submitOnly || iteration >= submitOnlyIteration || executedToolCalls >= maxToolCalls - 1;
      if (effectiveSubmitOnly) {
        submitOnly = true;
      } else if (maxIterations >= 3 && iteration === maxIterations - 2) {
        messages.push(userMessage(PENULTIMATE_REMINDER));
      }

      const tools = effectiveSubmitOnly
        ? [SUBMIT_REVIEW_SCHEMA]
        : [...investigator.schemas, SUBMIT_REVIEW_SCHEMA];

      modelCalls += 1;
      let step;
      try {
        step = await raceAbort(
          streamStep(ctx, {
            route,
            system,
            messages,
            tools,
            signal: taskSignal,
            assertCurrent: assertSyncCurrent,
          }),
          taskSignal,
          resolveAbortError,
        );
      } catch (error) {
        inputTokensKnown = false;
        outputTokensKnown = false;
        throw error;
      }

      if (step.usage && Number.isSafeInteger(step.usage.inputTokens) && step.usage.inputTokens >= 0) {
        inputTokens += step.usage.inputTokens;
      } else {
        inputTokensKnown = false;
      }
      if (step.usage && Number.isSafeInteger(step.usage.outputTokens) && step.usage.outputTokens >= 0) {
        outputTokens += step.usage.outputTokens;
      } else {
        outputTokensKnown = false;
      }

      messages.push(step.assistant);
      const calls = step.calls ?? [];

      if (calls.length === 0) {
        if (iteration >= maxIterations) {
          throw new MemoryError('budget_exhausted');
        }
        messages.push(userMessage(PLAIN_TEXT_REMINDER));
        continue;
      }

      // Single submit_review is the sole valid terminating path.
      if (calls.length === 1 && calls[0].name === 'submit_review') {
        const submitCall = calls[0];
        await assertStepCurrent();
        executedToolCalls += 1;

        let raw = null;
        let report;
        try {
          raw = parseArgumentsObject(submitCall.arguments);
          report = parseReport(raw, {knownRefs});
        } catch (error) {
          const code = error?.code;
          if (CORRECTABLE_SUBMIT_CODES.has(code)) {
            if (iteration >= maxIterations || executedToolCalls >= maxToolCalls) {
              throw new MemoryError('budget_exhausted');
            }
            const message = formatSubmitErrorMessage(code, error, raw, knownRefs);
            messages.push(toolReply(submitCall.id, formatError(code, message), true));
            continue;
          }
          throw error;
        }

        const commitStats = buildStats(countOperations(report.operations));
        try {
          // Never race commitLearning against abort/timeout so a committed local transaction is never misclassified.
          await ports.commitLearning(g, {
            key: {kind: 'review', taskId: task.taskId},
            report,
            settle: {task, stats: commitStats},
          });
        } catch (error) {
          const existing = inspectSnapshot(ports, g, task);
          if (existing?.state === 'succeeded') {
            committed = true;
            return existing;
          }
          const code = error?.code;
          if (
            CORRECTABLE_SUBMIT_CODES.has(code) &&
            !timedOut &&
            remainingMs() > 0 &&
            !g.signal?.aborted &&
            !ports.signal?.aborted
          ) {
            if (iteration >= maxIterations || executedToolCalls >= maxToolCalls) {
              throw new MemoryError('budget_exhausted');
            }
            const message = formatSubmitErrorMessage(code, error, report, knownRefs);
            messages.push(toolReply(submitCall.id, formatError(code, message), true));
            continue;
          }
          throw error;
        }

        committed = true;
        const settled = inspectSnapshot(ports, g, task);
        if (settled) return settled;
        return {
          ...task,
          state: 'succeeded',
          finishedAt: ports.clock.now(),
          reason: null,
          stats: commitStats,
        };
      }

      // Non-single-submit batches: enforce submit-only mode, isolation of submit_review, and reserved slot.
      const hasSubmit = calls.some(call => call.name === 'submit_review');
      if (effectiveSubmitOnly) {
        const code = hasSubmit ? 'invalid_operation' : 'budget_exceeded';
        const message = hasSubmit
          ? 'submit_review must be called alone as a single tool call.'
          : 'Only submit_review is allowed in the final submission step.';
        for (const call of calls) {
          messages.push(toolReply(call.id, formatError(code, message), true));
        }
        if (iteration >= maxIterations) {
          throw new MemoryError('budget_exhausted');
        }
        continue;
      }

      if (hasSubmit) {
        const message = 'submit_review must be called alone as a single tool call.';
        for (const call of calls) {
          messages.push(toolReply(call.id, formatError('invalid_operation', message), true));
        }
        if (iteration >= maxIterations) {
          throw new MemoryError('budget_exhausted');
        }
        continue;
      }

      if (executedToolCalls + calls.length > maxToolCalls - 1) {
        const message = 'Tool call batch rejected to preserve the final slot for submit_review.';
        for (const call of calls) {
          messages.push(toolReply(call.id, formatError('budget_exceeded', message), true));
        }
        submitOnly = true;
        if (iteration >= maxIterations) {
          throw new MemoryError('budget_exhausted');
        }
        continue;
      }

      // Execute independent read-only investigation calls concurrently, replying in original request order.
      assertSyncCurrent();
      const batchAc = new AbortController();
      const batchSignals = [taskSignal, batchAc.signal].filter(Boolean);
      const batchSignal = batchSignals.length === 1 ? batchSignals[0] : AbortSignal.any(batchSignals);
      let firstFatal = null;

      const results = await Promise.all(calls.map(async call => {
        executedToolCalls += 1;
        let args;
        try {
          args = parseArgumentsObject(call.arguments);
        } catch (error) {
          return toolReply(call.id, formatError('invalid_shape', error.message ?? 'invalid_shape'), true);
        }
        try {
          const result = await raceAbort(
            investigator.run(call.name, args, batchSignal),
            batchSignal,
            () => firstFatal ?? resolveAbortError(),
          );
          return toolReply(call.id, JSON.stringify(result), false);
        } catch (error) {
          if (timedOut || remainingMs() <= 0 || g.signal?.aborted || ports.signal?.aborted || FATAL_TOOL_CODES.has(error?.code)) {
            if (!firstFatal) {
              firstFatal = timedOut || remainingMs() <= 0 ? new MemoryError('timeout') : error;
              batchAc.abort(firstFatal);
            }
            throw firstFatal;
          }
          const code = safeReason(error, 'tool_failed');
          return toolReply(call.id, formatError(code, code), true);
        }
      }));

      for (const reply of results) {
        messages.push(reply);
      }
      if (iteration >= maxIterations) {
        throw new MemoryError('budget_exhausted');
      }
    }

    throw new MemoryError('budget_exhausted');
  } catch (error) {
    if (committed) {
      const settled = inspectSnapshot(ports, g, task);
      if (settled) return settled;
      return {
        ...task,
        state: 'succeeded',
        finishedAt: ports.clock.now(),
        reason: null,
        stats: buildStats(),
      };
    }
    return settleFailure(error);
  } finally {
    clearDeadlineTimer();
  }
}
