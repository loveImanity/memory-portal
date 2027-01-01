import {randomUUID} from 'node:crypto';
import {isDeepStrictEqual} from 'node:util';
import {check, MemoryError, object} from '../domain.mjs';

const REVIEW_PURPOSE = 'memory-portal-review';

// A symbol tag keeps exact decimals distinct from any JSON string or object.
// Compare the original significand and scale, never the rounded JS Number.
const decimal = Symbol('decimal');
function comparableValue(_key, value, context) {
  if (typeof value !== 'number') return value;
  const [mantissa, exponent = '0'] = context.source.split(/[eE]/u);
  const [integer, fraction = ''] = mantissa.replace(/^-/, '').split('.');
  const digits = (integer + fraction).replace(/^0+/, '');
  if (!digits) return {[decimal]: '0'};
  let end = digits.length;
  while (digits[end - 1] === '0') end--;
  const power = Number(exponent);
  const scale = power + (digits.length - end - fraction.length);
  if (!Number.isSafeInteger(power) || !Number.isSafeInteger(scale)) throw new RangeError('invalid exponent');
  const sign = mantissa.startsWith('-') ? '-' : '';
  return {[decimal]: `${sign}${digits.slice(0, end)}e${scale}`};
}

// pi-ai forwards raw deltas but serializes the parsed object at block-end.
function sameArguments(delta, final) {
  if (delta === final) return true;
  try {
    return isDeepStrictEqual(JSON.parse(delta, comparableValue), JSON.parse(final, comparableValue));
  } catch {
    return false;
  }
}

const CALL_CONFIG_KEYS = ['provider', 'model', 'reasoningEffort', 'temperature', 'maxTokens', 'stop'];
const UNSUPPORTED_TOOL_CODES = new Set(['unsupported_tools', 'UNSUPPORTED_TOOLS']);
const TOOL_CAPABILITY_ERROR_CODES = new Set(['UNSUPPORTED_OPTION', 'MODEL_UNSUPPORTED', 'UNSUPPORTED_CONTENT']);
const UNSUPPORTED_TOOLS_TEXT = /\btools?(?:[-_ ]calls?)?\b.{0,24}\b(?:unsupported|not supported)\b|\b(?:unsupported|does not support|no support for)\b.{0,24}\btools?(?:[-_ ]calls?)?\b/iu;

function deepFreeze(value) {
  if (value === null || typeof value !== 'object' || Object.isFrozen(value)) return value;
  for (const child of Object.values(value)) deepFreeze(child);
  return Object.freeze(value);
}

function assertNotAborted(signal) {
  if (signal?.aborted) throw new MemoryError('request_aborted');
}

function pickCallConfig(source) {
  const config = {};
  for (const key of CALL_CONFIG_KEYS) {
    const value = source[key];
    if (value !== undefined) {
      config[key] = key === 'stop' && Array.isArray(value) ? [...value] : value;
    }
  }
  return config;
}

function buildCallConfig(route) {
  check(object(route) && typeof route.provider === 'string' && route.provider.length > 0 && typeof route.model === 'string' && route.model.length > 0, 'model_unavailable');
  return pickCallConfig(route);
}

function resolveEffectiveConfig(routeConfig, preparedConfig) {
  if (preparedConfig === undefined) return routeConfig;
  check(object(preparedConfig), 'model_unavailable');
  check(preparedConfig.provider === routeConfig.provider && preparedConfig.model === routeConfig.model, 'model_changed');
  return pickCallConfig(preparedConfig);
}

function assertToolCapability(prepared) {
  if (
    prepared.supportsToolCalls === false
    || prepared.supportsTools === false
    || prepared.tools === false
    || prepared.model?.supportsToolCalls === false
    || prepared.model?.supportsTools === false
    || prepared.model?.capabilities?.toolCalls === false
    || prepared.model?.capabilities?.tools === false
    || prepared.capabilities?.toolCalls === false
    || prepared.capabilities?.tools === false
  ) {
    throw new MemoryError('unsupported_tools');
  }
}

function failureCode(error) {
  const code = error?.code ?? error?.failure?.code;
  return typeof code === 'string' ? code : '';
}

function failureMessage(error) {
  const message = error?.message ?? error?.failure?.message;
  return typeof message === 'string' ? message : '';
}

function mapFailure(error, signal, fallbackCode) {
  if (signal?.aborted) return new MemoryError('request_aborted');
  if (error instanceof MemoryError) return error;
  const code = failureCode(error);
  const message = failureMessage(error);
  if (error?.name === 'AbortError' || code === 'ABORTED' || code === 'request_aborted') {
    return new MemoryError('request_aborted');
  }
  if (
    UNSUPPORTED_TOOL_CODES.has(code)
    || (TOOL_CAPABILITY_ERROR_CODES.has(code) && /tool/iu.test(message))
    || UNSUPPORTED_TOOLS_TEXT.test(message)
  ) {
    return new MemoryError('unsupported_tools');
  }
  return new MemoryError(fallbackCode);
}

function validTokenCount(value) {
  return Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function validIndex(value) {
  return Number.isSafeInteger(value) && value >= 0;
}

async function nextChunk(iterator, signal) {
  assertNotAborted(signal);
  if (!signal) return iterator.next();
  let onAbort;
  const aborted = new Promise((_, reject) => {
    onAbort = () => reject(new MemoryError('request_aborted'));
    signal.addEventListener('abort', onAbort, {once: true});
  });
  const pending = Promise.resolve().then(() => iterator.next());
  // Prevent unhandled rejection when abort wins the race before the underlying stream settles.
  pending.catch(() => {});
  try {
    return await Promise.race([pending, aborted]);
  } finally {
    signal.removeEventListener('abort', onAbort);
  }
}

async function closeIterator(iterator, wait) {
  if (typeof iterator?.return !== 'function') return;
  try {
    const result = iterator.return();
    if (wait) {
      await result;
    } else if (result && typeof result.then === 'function') {
      result.catch(() => {});
    }
  } catch {
    // Cleanup failures must not mask the stream outcome.
  }
}

function createAssembler() {
  const partials = new Map();
  const order = [];
  const deltaCallOwners = new Map();
  const seenCallIds = new Set();
  let usage = null;
  let finishKind = null;
  let replayState;

  function requireOpen(index, expectedType) {
    check(validIndex(index), 'invalid_model_response');
    const partial = partials.get(index);
    check(partial && !partial.closed, 'invalid_model_response');
    if (expectedType !== undefined) check(partial.blockType === expectedType, 'invalid_model_response');
    return partial;
  }

  function push(chunk, signal) {
    check(object(chunk) && typeof chunk.type === 'string', 'invalid_model_response');
    check(finishKind === null, 'invalid_model_response');

    switch (chunk.type) {
      case 'block-start': {
        check(validIndex(chunk.index) && typeof chunk.blockType === 'string' && chunk.blockType.length > 0, 'invalid_model_response');
        check(!partials.has(chunk.index), 'invalid_model_response');
        order.push(chunk.index);
        partials.set(chunk.index, {
          blockType: chunk.blockType,
          text: '',
          hasTextDelta: false,
          id: undefined,
          name: undefined,
          arguments: '',
          closed: false,
          block: undefined,
        });
        return;
      }
      case 'text-delta':
      case 'reasoning-delta': {
        const expected = chunk.type === 'text-delta' ? 'text' : 'reasoning';
        const partial = requireOpen(chunk.index, expected);
        check(typeof chunk.text === 'string', 'invalid_model_response');
        partial.text += chunk.text;
        partial.hasTextDelta = true;
        return;
      }
      case 'tool-call-delta': {
        const partial = requireOpen(chunk.index, 'tool-call');
        if (chunk.id !== undefined && chunk.id !== '') {
          check(typeof chunk.id === 'string', 'invalid_model_response');
          check(partial.id === undefined || partial.id === chunk.id, 'invalid_model_response');
          const owner = deltaCallOwners.get(chunk.id);
          check(owner === undefined || owner === chunk.index, 'invalid_model_response');
          partial.id = chunk.id;
          deltaCallOwners.set(chunk.id, chunk.index);
        }
        if (chunk.name !== undefined) {
          check(typeof chunk.name === 'string', 'invalid_model_response');
          if (chunk.name.length > 0) {
            check(partial.name === undefined || partial.name === chunk.name, 'invalid_model_response');
            partial.name = chunk.name;
          }
        }
        check(typeof chunk.argumentsDelta === 'string', 'invalid_model_response');
        partial.arguments += chunk.argumentsDelta;
        return;
      }
      case 'block-end': {
        const partial = requireOpen(chunk.index);
        const block = chunk.block;
        check(object(block) && block.type === partial.blockType, 'invalid_model_response');
        if (block.type === 'text' || block.type === 'reasoning') {
          check(typeof block.text === 'string', 'invalid_model_response');
          if (partial.hasTextDelta) check(partial.text === block.text, 'invalid_model_response');
        } else if (block.type === 'tool-call') {
          check(typeof block.id === 'string' && block.id.length > 0, 'invalid_model_response');
          check(partial.id === undefined || partial.id === block.id, 'invalid_model_response');
          const owner = deltaCallOwners.get(block.id);
          check(owner === undefined || owner === chunk.index, 'invalid_model_response');
          check(!seenCallIds.has(block.id), 'invalid_model_response');
          check(typeof block.name === 'string' && block.name.length > 0, 'invalid_model_response');
          check(partial.name === undefined || partial.name === block.name, 'invalid_model_response');
          check(typeof block.arguments === 'string', 'invalid_model_response');
          if (partial.arguments.length > 0) check(sameArguments(partial.arguments, block.arguments), 'invalid_model_response');
          seenCallIds.add(block.id);
          deltaCallOwners.set(block.id, chunk.index);
        }
        partial.closed = true;
        partial.block = structuredClone(block);
        return;
      }
      case 'usage': {
        check(object(chunk.usage), 'invalid_model_response');
        const inputTokens = validTokenCount(chunk.usage.inputTokens);
        const outputTokens = validTokenCount(chunk.usage.outputTokens);
        usage = inputTokens === null && outputTokens === null ? null : {inputTokens, outputTokens};
        return;
      }
      case 'error': {
        throw mapFailure(chunk.failure ?? chunk.error ?? chunk, signal, 'model_output_incomplete');
      }
      case 'finish': {
        check(object(chunk.reason) && typeof chunk.reason.kind === 'string', 'invalid_model_response');
        const kind = chunk.reason.kind;
        if (kind === 'aborted') throw new MemoryError('request_aborted');
        if (kind === 'error') throw mapFailure(chunk.reason.failure ?? chunk.reason, signal, 'model_output_incomplete');
        check(kind === 'stop' || kind === 'tool-calls', 'model_output_incomplete');
        finishKind = kind;
        replayState = chunk.replayState;
        return;
      }
      default: {
        throw new MemoryError('invalid_model_response');
      }
    }
  }

  function finalize(config) {
    check(finishKind !== null, 'model_output_incomplete');
    for (const partial of partials.values()) {
      check(partial.closed, 'model_output_incomplete');
    }
    const blocks = order.map(index => partials.get(index).block);
    const calls = [];
    for (const block of blocks) {
      if (block.type !== 'tool-call') continue;
      let parsed;
      try {
        parsed = JSON.parse(block.arguments);
      } catch {
        throw new MemoryError('model_output_incomplete');
      }
      check(object(parsed), 'invalid_model_response');
      calls.push(Object.freeze({id: block.id, name: block.name, arguments: block.arguments}));
    }
    if (finishKind === 'tool-calls') check(calls.length > 0, 'model_output_incomplete');

    const source = {kind: 'model', provider: config.provider, model: config.model};
    if (
      replayState !== undefined
      && object(replayState)
      && (replayState.blocks === undefined || (Array.isArray(replayState.blocks) && replayState.blocks.length === blocks.length))
    ) {
      source.replayState = structuredClone(replayState);
    }

    return {
      assistant: deepFreeze({id: randomUUID(), role: 'assistant', content: blocks, source}),
      calls: Object.freeze(calls),
      usage: usage === null ? null : Object.freeze(usage),
    };
  }

  return {push, finalize};
}

/** Stream one isolated review-agent LLM call through DSH prepareCall without borrowing any sessionId. */
export async function streamStep(ctx, {route, system, messages, tools, signal, assertCurrent} = {}) {
  assertCurrent?.();
  assertNotAborted(signal);
  check(typeof ctx?.llm?.prepareCall === 'function', 'model_unavailable');
  check(Array.isArray(messages), 'invalid_request');
  const routeConfig = buildCallConfig(route);

  let prepared;
  try {
    prepared = await ctx.llm.prepareCall(routeConfig, signal);
  } catch (error) {
    throw mapFailure(error, signal, 'model_unavailable');
  }

  let primaryError = null;
  try {
    assertCurrent?.();
    assertNotAborted(signal);
    check(object(prepared) && typeof prepared.stream === 'function', 'model_unavailable');
    assertToolCapability(prepared);

    const effectiveConfig = resolveEffectiveConfig(routeConfig, prepared.config);
    const request = {
      ...effectiveConfig,
      messages,
      purpose: REVIEW_PURPOSE,
      ...(system === undefined ? {} : {system}),
      ...(tools === undefined ? {} : {tools}),
      ...(signal === undefined ? {} : {signal}),
    };

    let iterable;
    try {
      iterable = prepared.stream(request);
      check(iterable && typeof iterable[Symbol.asyncIterator] === 'function', 'model_unavailable');
    } catch (error) {
      throw mapFailure(error, signal, 'model_unavailable');
    }

    const iterator = iterable[Symbol.asyncIterator]();
    const assembler = createAssembler();
    let completed = false;
    let inNext = false;
    try {
      while (true) {
        assertNotAborted(signal);
        assertCurrent?.();
        inNext = true;
        let step;
        try {
          step = await nextChunk(iterator, signal);
        } catch (error) {
          throw mapFailure(error, signal, 'model_output_incomplete');
        }
        inNext = false;
        if (step.done) {
          completed = true;
          break;
        }
        assertNotAborted(signal);
        assertCurrent?.();
        assembler.push(step.value, signal);
      }
    } finally {
      if (!completed) await closeIterator(iterator, !inNext);
    }

    assertNotAborted(signal);
    assertCurrent?.();
    return assembler.finalize(effectiveConfig);
  } catch (error) {
    primaryError = error;
    throw error;
  } finally {
    const release = typeof prepared?.dispose === 'function'
      ? () => prepared.dispose()
      : typeof prepared?.close === 'function'
        ? () => prepared.close()
        : null;
    if (release) {
      try {
        await release();
      } catch (error) {
        if (primaryError === null) throw error;
      }
    }
  }
}

/** Build an immutable DSH ToolResultMessage correlated with one tool-call id. */
export function toolReply(callId, text, isError = false) {
  check(typeof callId === 'string' && callId.length > 0, 'invalid_id');
  check(typeof text === 'string', 'invalid_text');
  return deepFreeze({
    id: randomUUID(),
    role: 'tool',
    source: {kind: 'tool', callId},
    toolCallId: callId,
    content: [{type: 'text', text}],
    isError: Boolean(isError),
  });
}
