import {learningGuidance} from './prompt.mjs';
import {privateHeader, readOnlyAgent} from '../incognito.mjs';

export const ACTIVE_LEARNING_SECTION = 'memory-portal-active-learning';
// Stable numeric placement after the first-party tool guidance groups (MCP ends at 3100).
export const ACTIVE_LEARNING_ORDER = 3200;

const liveLeases = new WeakMap();

// Cordis services are injection-guarded on the direct property path (`ctx.agents`
// throws without inject). `get(name, false)` reads the same scoped service without
// widening the plugin's declared dependency set.
function readService(scope, key) {
  if (!scope) return undefined;
  try {
    if (typeof scope.get === 'function') {
      const value = scope.get(key, false);
      if (value !== undefined) return value;
    }
  } catch {
    // fall through to the direct property (synthetic contexts, older runtimes)
  }
  try {
    return scope[key];
  } catch {
    return undefined;
  }
}

function validateDefinitions(definitions) {
  if (!Array.isArray(definitions) || definitions.length !== 2) {
    throw new TypeError('attachLearning requires exactly two constructed tool definitions');
  }
  const names = new Set();
  for (const definition of definitions) {
    if (!definition || typeof definition !== 'object' || typeof definition.name !== 'string' || definition.name.length === 0) {
      throw new TypeError('attachLearning requires tool definitions with non-empty names');
    }
    if (names.has(definition.name)) {
      throw new TypeError(`attachLearning requires distinct tool definitions, got duplicate ${definition.name}`);
    }
    names.add(definition.name);
  }
  return [...definitions];
}

function releaseLease(lease) {
  if (!lease || lease.released) return Promise.resolve();
  lease.released = true;
  const scope = lease.scope;
  const owner = lease.owner;
  // Drop every strong reference before disposing so a released agent scope is
  // collectible even while the handle (or a superseded handle) stays alive.
  lease.scope = undefined;
  lease.owner = undefined;
  if (scope && liveLeases.get(scope) === lease) liveLeases.delete(scope);
  if (owner) owner.delete(lease);
  const disposers = lease.disposers.splice(0);
  const pending = [];
  for (const dispose of disposers.reverse()) {
    try {
      const result = dispose();
      if (result && typeof result.then === 'function') pending.push(Promise.resolve(result).catch(() => {}));
    } catch {
      // Disposal is best effort; a Host registration may already be unwound.
    }
  }
  return pending.length > 0 ? Promise.all(pending).then(() => {}) : Promise.resolve();
}

/**
 * Attach the foreground guidance and tool definitions to eligible root agents only.
 * Registration is per agent.ctx, so sibling agents and the plugin scope stay isolated.
 * An F read grant verifies workspace membership and exclusion; execution-time authority
 * is still the responsibility of the foreground write path.
 */
export function attachLearning(ctx, ports, definitions) {
  const tools = validateDefinitions(definitions);
  const guidanceText = learningGuidance();

  let closed = false;
  let closing;
  let offCreated;
  let offDisposed;
  let offWorkspace, refresh;
  let available = false;
  const owned = new Set();

  const policyAllows = () => {
    let config;
    try {
      config = ports.getConfig();
    } catch {
      return false;
    }
    return Boolean(config)
      && config.enabled !== false
      && config.activeLearning?.enabled === true
      && config.writeEnabled !== false
      && config.confirmWrites !== true;
  };

  const eligible = agent => {
    if (closed) return false;
    if (!agent || typeof agent !== 'object') return false;
    const session = agent.session;
    if (!session || typeof session !== 'object') return false;
    if (session.header?.origin === 'subagent' || privateHeader(session.header)) return false;
    if (!session.id) return false;
    const scope = agent.ctx;
    if (!scope || typeof scope !== 'object') return false;
    const tools = readService(scope, 'tools');
    const prompt = readService(scope, 'systemPrompt');
    if (typeof tools?.register !== 'function' || typeof prompt?.section !== 'function') return false;
    if (!policyAllows()) return false;
    try {
      const grant = ports.authorize({purpose: 'read', exec: {agent, signal: ports.signal}});
      grant.assert('read');
      return true;
    } catch {
      return false;
    }
  };

  const attachTo = agent => {
    if (!eligible(agent)) return;
    const scope = agent.ctx;
    const toolsService = readService(scope, 'tools');
    const promptService = readService(scope, 'systemPrompt');
    if (typeof toolsService?.register !== 'function' || typeof promptService?.section !== 'function') return;
    const previous = liveLeases.get(scope);
    if (previous) void releaseLease(previous);
    const lease = {scope, owner: owned, released: false, disposers: []};
    try {
      const removeSection = promptService.section({
        name: ACTIVE_LEARNING_SECTION,
        order: ACTIVE_LEARNING_ORDER,
        interpolate: false,
        text: guidanceText,
      });
      if (typeof removeSection === 'function') lease.disposers.push(removeSection);
      for (const definition of tools) {
        const removeTool = toolsService.register(definition);
        if (typeof removeTool === 'function') lease.disposers.push(removeTool);
      }
    } catch {
      void releaseLease(lease);
      return;
    }
    liveLeases.set(scope, lease);
    owned.add(lease);
  };

  const pending = new WeakMap();
  const consider = async agent => {
    try {
      if (agent?.session?.header?.parentSession) {
        if (agent.session.header.origin === 'subagent') return;
        const ticket = Symbol();
        pending.set(agent, ticket);
        const restricted = await readOnlyAgent(ctx, agent);
        if (pending.get(agent) !== ticket) return;
        pending.delete(agent);
        if (restricted) return;
      }
      attachTo(agent);
    } catch {
      // A registration failure must never block plugin startup or the read-only tool set.
    }
  };

  const detachAgent = agent => {
    try {
      pending.delete(agent);
      const scope = agent?.ctx;
      if (!scope) return;
      const lease = liveLeases.get(scope);
      if (lease) void releaseLease(lease);
      for (const candidate of [...owned]) {
        if (candidate.scope === scope) void releaseLease(candidate);
      }
    } catch {
      // Agent disposal already unwound scoped registrations; ignore cleanup errors.
    }
  };

  function releaseWorkspaceListener() {
    clearImmediate(refresh);
    try { offWorkspace?.(); } catch { /* host already disposed */ }
    offWorkspace = undefined;
  }

  function close() {
    if (closed) return closing ?? Promise.resolve();
    closed = true;
    releaseWorkspaceListener();
    closing = (async () => {
      try {
        offCreated?.();
      } catch {
        // ignore listener cleanup errors
      }
      try {
        offDisposed?.();
      } catch {
        // ignore listener cleanup errors
      }
      offCreated = undefined;
      offDisposed = undefined;
      const leases = [...owned];
      owned.clear();
      await Promise.all(leases.map(lease => releaseLease(lease)));
    })();
    return closing;
  }

  const authorizationAvailable = Boolean(ports)
    && typeof ports.authorize === 'function'
    && typeof ports.getConfig === 'function';
  const agentsService = readService(ctx, 'agents');
  const hostAvailable = Boolean(ctx)
    && typeof ctx.on === 'function'
    && agentsService
    && typeof agentsService.list === 'function';

  if (authorizationAvailable && hostAvailable) {
    try {
      // Subscribe before enumerating so agents created during/after attachment are covered.
      offCreated = ctx.on('agent/created', payload => {
        if (!closed) consider(payload?.agent);
      });
      offDisposed = ctx.on('agent/disposed', payload => {
        if (!closed) detachAgent(payload?.agent);
      });
      offWorkspace = ctx.on('domain/changed', change => {
        if (closed || change?.domain !== 'workspace' || refresh) return;
        // WorkspaceEntity publishes its cached record after the storage notification.
        refresh = setImmediate(() => {
          refresh = undefined;
          if (closed) return;
          try {
            for (const agent of agentsService.list()) {
              const lease = liveLeases.get(agent.ctx);
              if (!lease) consider(agent);
              else if (lease.owner === owned && !eligible(agent)) void releaseLease(lease);
            }
          } catch { /* a withdrawn host cannot authorize execution */ }
        });
      });
      for (const agent of agentsService.list()) consider(agent);
      available = true;
    } catch {
      releaseWorkspaceListener();
      try {
        offCreated?.();
      } catch {
        // ignore partial cleanup errors
      }
      try {
        offDisposed?.();
      } catch {
        // ignore partial cleanup errors
      }
      offCreated = undefined;
      offDisposed = undefined;
    }
  }

  if (available && typeof ctx.effect === 'function') {
    try {
      // Scoped registrations belong to agent.ctx, so own an explicit plugin-scope disposer.
      ctx.effect(() => () => close());
    } catch {
      // The caller still owns close(); a missing effect helper does not attach anything new.
    }
  }

  return Object.freeze({available, close});
}
