import {reviewTask} from './loop.mjs';
import {createScheduler} from './scheduler.mjs';

function addListener(disposers, ctx, name, fn) {
  if (typeof ctx?.on !== 'function') return;
  const off = ctx.on(name, fn);
  if (typeof off === 'function') disposers.push(off);
}

/**
 * Bind DSH 0.4 agent and session lifecycle events to the Review Agent
 * scheduler. Registers all listeners before enumerating `ctx.agents.list()` so
 * no newly created agent can slip between enumeration and subscription.
 */
export function attachReview(ctx, ports, run = reviewTask) {
  const scheduler = createScheduler(ctx, ports, run);
  const disposers = [];
  let closingPromise = null;

  // Subscribe strictly BEFORE enumerating existing live agents to prevent races.
  addListener(disposers, ctx, 'agent/created', payload => {
    scheduler.attachAgent(payload?.agent);
  });
  addListener(disposers, ctx, 'agent/disposed', payload => {
    scheduler.detachAgent(payload?.agent);
  });
  addListener(disposers, ctx, 'agent/status', payload => {
    scheduler.onAgentStatus(payload?.agent, payload?.status);
  });
  addListener(disposers, ctx, 'agent/inbox/inserted', payload => {
    scheduler.onInboxActivity(payload?.agent);
  });
  addListener(disposers, ctx, 'agent/inbox/claimed', payload => {
    scheduler.onInboxActivity(payload?.agent);
  });
  addListener(disposers, ctx, 'agent/inbox/discarded', payload => {
    scheduler.onInboxCheck(payload?.agent);
  });
  addListener(disposers, ctx, 'session/event', (session, event) => {
    scheduler.onSessionEvent(session, event);
  });
  addListener(disposers, ctx, 'workspace/session-stop', ({sessionIds}) =>
    scheduler.stopSessions(sessionIds));
  let refresh;
  disposers.push(() => clearImmediate(refresh));
  addListener(disposers, ctx, 'domain/changed', change => {
    if (change?.domain !== 'workspace' || refresh) return;
    // Run after the registry has incorporated the committed domain write.
    refresh = setImmediate(() => {
      refresh = undefined;
      scheduler.onPolicyChanged();
    });
  });

  if (typeof ctx?.agents?.list === 'function') {
    for (const agent of ctx.agents.list()) {
      scheduler.attachAgent(agent);
    }
  }

  function close() {
    if (closingPromise) return closingPromise;
    closingPromise = (async () => {
      while (disposers.length > 0) {
        const off = disposers.pop();
        try {
          off();
        } catch {
          // Ignore listener teardown failures during shutdown.
        }
      }
      await scheduler.close();
    })();
    return closingPromise;
  }

  return Object.freeze({
    scheduler,
    cancelSession: (workspaceId, sessionId, reason) => scheduler.cancelSession(workspaceId, sessionId, reason),
    close,
  });
}
