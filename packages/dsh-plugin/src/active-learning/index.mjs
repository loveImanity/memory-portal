import {MemoryError} from '../domain.mjs';
import {createExecutor} from './execute.mjs';
import {activeDefinitions} from './input.mjs';
import {attachLearning} from './registration.mjs';

const GUARDED = new Set(['authorize', 'noteAttempt', 'commitLearning']);

/**
 * Install the two foreground learning tools for one live runtime generation.
 * F remains the authority for configuration, turns and commits; this module
 * only composes the existing input/execution/registration pieces and closes
 * the old definitions as soon as the provided handle is released.
 */
export function installActiveLearning(ctx, ports) {
  let closed = false;
  // F returns a frozen ports object. Copy the public surface so executable
  // wrappers can reject after this generation is released without altering F
  // or reimplementing any of its authorization decisions.
  const guarded = {...ports};
  for (const method of GUARDED) {
    const original = ports[method];
    if (typeof original !== 'function') continue;
    guarded[method] = (...args) => {
      if (closed) throw new MemoryError('scope_changed');
      return original.apply(ports, args);
    };
  }
  const execute = createExecutor(guarded);
  const run = async (name, args, exec) => {
    if (closed) throw new MemoryError('scope_changed');
    return execute(name, args, exec);
  };
  const definitions = activeDefinitions(run);
  const registration = attachLearning(ctx, ports, definitions);

  let closing;
  const close = () => {
    closed = true;
    closing ??= Promise.resolve(registration.close()).then(() => {});
    return closing;
  };
  return Object.freeze({available: registration.available, close});
}
