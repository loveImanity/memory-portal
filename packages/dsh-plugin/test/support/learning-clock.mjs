function checkFiniteNonNegative(value, label) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    throw new RangeError(`${label} must be a non-negative finite number`);
  }
}

function flushAsync() {
  return new Promise(resolve => setImmediate(resolve));
}

/**
 * Deterministic controllable clock for testing backoff, fencing, and shutdown.
 * `advance(ms)` fires due timers in chronological (then FIFO) order and awaits
 * each callback plus all microtask chains it triggers before advancing further.
 */
export function makeClock(initialNow = 0) {
  checkFiniteNonNegative(initialNow, 'now');
  let current = initialNow;
  let nextId = 1;
  let nextSeq = 1;
  const timers = new Map();

  function now() {
    return current;
  }

  function setTimeout(fn, ms = 0) {
    if (typeof fn !== 'function') {
      throw new TypeError('setTimeout callback must be a function');
    }
    const raw = Number(ms);
    const delay = Number.isFinite(raw) && raw > 0 ? raw : 0;
    const id = nextId++;
    timers.set(id, {
      id,
      at: current + delay,
      seq: nextSeq++,
      fn,
    });
    return id;
  }

  function clearTimeout(handle) {
    timers.delete(handle);
  }

  function nextDue(target) {
    let best = null;
    for (const entry of timers.values()) {
      if (entry.at > target) continue;
      if (
        best === null ||
        entry.at < best.at ||
        (entry.at === best.at && entry.seq < best.seq)
      ) {
        best = entry;
      }
    }
    return best;
  }

  async function advance(ms) {
    checkFiniteNonNegative(ms, 'ms');
    const target = current + ms;
    await flushAsync();
    for (;;) {
      const entry = nextDue(target);
      if (!entry) break;
      timers.delete(entry.id);
      current = entry.at;
      await entry.fn();
      await flushAsync();
    }
    current = target;
  }

  return {
    now,
    setTimeout,
    clearTimeout,
    advance,
    get pending() {
      return timers.size;
    },
  };
}
