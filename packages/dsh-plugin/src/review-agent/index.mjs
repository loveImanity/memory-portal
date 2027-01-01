import {createHistoryHandler} from './history.mjs';
import {reviewTask} from './loop.mjs';
import {attachReview} from './session-adapter.mjs';
import {createRemoteSummaryStore, createStatusHandler, summarizeRemoteReceipt} from './status.mjs';

const CONTEXT_METHODS = new Set(['on', 'once', 'off', 'emit', 'inject', 'effect', 'get']);

function safeReviewContext(ctx) {
  if (!ctx || typeof ctx.get !== 'function') return ctx;
  return new Proxy({}, {
    get(_target, key) {
      if (CONTEXT_METHODS.has(key)) {
        const value = ctx[key];
        return typeof value === 'function' ? value.bind(ctx) : value;
      }
      if (typeof key === 'symbol') return ctx[key];
      return ctx.get(key, false);
    },
  });
}

/**
 * Mount the unified Review Agent (automatic idle review, manual/bulk history RPC,
 * and bounded SQLite task status inspection). Disabling `review.enabled` pauses only
 * automatic scheduling while keeping manual/bulk/history/status endpoints available.
 */
export function installReview(ctx, ports) {
  const reviewCtx = safeReviewContext(ctx);
  const remoteSummaries = createRemoteSummaryStore(500);
  const origCommitLearning = ports?.commitLearning;
  const trackedPorts = typeof origCommitLearning === 'function'
    ? Object.freeze({
        ...ports,
        async commitLearning(g, req) {
          const receipt = await origCommitLearning(g, req);
          if (req?.key?.kind === 'review' && typeof req.key.taskId === 'string') {
            const summary = summarizeRemoteReceipt(receipt?.items);
            if (summary) remoteSummaries.record(req.key.taskId, summary);
          }
          return receipt;
        },
      })
    : ports;

  const reviewAdapter = attachReview(reviewCtx, trackedPorts, reviewTask);
  const historyApi = createHistoryHandler(reviewCtx, trackedPorts, {reviewAdapter, remoteSummaries});
  const statusFn = createStatusHandler(reviewCtx, trackedPorts, {remoteSummaries});
  let closingPromise = null;

  function close() {
    if (closingPromise) return closingPromise;
    closingPromise = (async () => {
      try {
        await historyApi.close();
      } finally {
        await reviewAdapter.close();
      }
    })();
    return closingPromise;
  }

  return Object.freeze({
    available: true,
    history: historyApi.history,
    status: statusFn,
    close,
  });
}
