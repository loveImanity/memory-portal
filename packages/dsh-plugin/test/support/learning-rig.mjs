import {mkdirSync, mkdtempSync} from 'node:fs';
import {rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {MemoryError} from '../../src/domain.mjs';
import {createAuthority} from '../../src/dsh/authority.mjs';
import {createHistoryReader} from '../../src/history.mjs';
import {openLedger} from '../../src/learning/ledger.mjs';
import {createSync} from '../../src/learning/sync.mjs';
import {createLearningPorts} from '../../src/memory-service.mjs';
import {TeamClient} from '../../src/team-client.mjs';
import {registryFor} from './registry.mjs';
import {createTeamServer} from '../../../team-server/test/support/synthetic-server.mjs';
import {makeClock} from './learning-clock.mjs';
import {syntheticEmbedding} from './synthetic-embedding.mjs';

const TEAM_ID = 'default';
const PROJECT_ID = 'proj-rig';
const ADMIN_ORIGIN = 'http://127.0.0.1:9876';
const TOKEN_A = 'synthetic-rig-token-alpha-1234567890';
const ADMIN_TOKEN = 'synthetic-rig-admin-token-1234567890';

/**
 * Shared standalone learning rig for Foundation, Active Learning, and Review Agent tests.
 * Uses real SQLite ledger, real authority/history/sync/recall ports, controllable clock,
 * synthetic DSH session `s1` (completed turns 1..20 + open foreground turn 21), and an
 * optional loopback-only v4 team-server wrapped with fault-injection controls.
 */
export async function makeRig(t, options = {}) {
  const {team: withTeam = false, config: extraConfig = {}, now = 1_700_000_000_000, models = null} = options;
  const tempDir = mkdtempSync(join(tmpdir(), 'mp-rig-'));
  const workspacePath = join(tempDir, 'workspace');
  mkdirSync(workspacePath, {recursive: true});
  const workspaceId = 'native-w';
  const learningDir = join(tempDir, 'learning');
  const teamDir = join(tempDir, 'team');
  const sessionId = 's1';
  const embedding = syntheticEmbedding();
  const clock = makeClock(now);
  const runtimeAbort = new AbortController();
  const execAbort = new AbortController();
  const peerAbort = new AbortController();

  const events = [];
  const turns = [];
  let seq = 0;
  let currentTurn = 0;
  let openTurnStartSeq = null;
  let eventRevision = 1;

  function pushEvent(type, data, extra = {}) {
    const ev = {
      seq: seq++,
      time: clock.now() + seq * 100,
      type,
      data,
      ...extra,
    };
    events.push(ev);
    eventRevision += 1;
    return ev;
  }

  function addTurn({user, tool, assistant, complete = true, turnNumber} = {}) {
    const turn = turnNumber ?? currentTurn + 1;
    currentTurn = turn;
    const startEv = pushEvent('turn/start', {turn});
    openTurnStartSeq = startEv.seq;
    pushEvent(
      'user/message',
      {
        id: `u-${turn}-${seq}`,
        role: 'user',
        source: {kind: 'user'},
        content: [{type: 'text', text: user ?? `In turn ${turn}, keep tests deterministic and offline.`}],
      },
      {surfaceOp: 'append'},
    );
    if (tool !== false) {
      const callId = tool?.callId ?? `call-${turn}-${seq}`;
      const name = tool?.name ?? 'run_checks';
      const args = tool?.arguments ?? JSON.stringify({turn});
      const resultText = tool?.result ?? `ok: turn ${turn} checks passed`;
      pushEvent('tool/call', {turn, step: 1, callId, name, arguments: args});
      pushEvent(
        'tool/result',
        {
          turn,
          step: 1,
          ok: tool?.ok ?? true,
          message: {
            role: 'tool',
            toolCallId: callId,
            source: {kind: 'tool', callId},
            content: [{type: 'text', text: resultText}],
          },
        },
        {surfaceOp: 'append'},
      );
    }
    if (assistant !== false) {
      pushEvent(
        'assistant/message',
        {
          turn,
          step: 1,
          message: {
            id: `a-${turn}-${seq}`,
            role: 'assistant',
            source: {kind: 'model', provider: 'mock', model: 'mock'},
            content: [{type: 'text', text: assistant ?? `Completed turn ${turn}.`}],
          },
        },
        {surfaceOp: 'append'},
      );
    }
    if (complete) {
      const endEv = pushEvent('turn/end', {turn, reason: {kind: 'completed'}});
      openTurnStartSeq = null;
      const entry = {turn, startSeq: startEv.seq, throughSeq: endEv.seq};
      turns.push(entry);
      return entry;
    }
    return {turn, startSeq: startEv.seq, throughSeq: seq - 1};
  }

  for (let i = 1; i <= 20; i++) {
    addTurn({turnNumber: i, complete: true});
  }
  // Open foreground turn 21 (no turn/end yet).
  addTurn({turnNumber: 21, complete: false});

  const sessionHeader = {
    version: 4,
    id: sessionId,
    cwd: workspacePath,
    createdAt: now,
    isSeeded: false,
  };
  const session = {id: sessionId, header: sessionHeader, inheritedEventCount: 0};
  const agent = {session, status: 'running', inbox: {nextTurn: [], nextStep: []}};
  const registryRows = [{id: 'native-w', path: workspacePath, title: 'Workspace W', sessionIds: [sessionId]}];
  const workspaceRegistry = registryFor(()=>registryRows);

  const sessionPersistence = {
    async stat(id) {
      if (id !== sessionId) return undefined;
      return {
        formatStatus: 'current',
        revision: String(eventRevision),
        eventCount: events.length,
        sizeBytes: JSON.stringify(events).length,
        header: structuredClone(sessionHeader),
      };
    },
    async open(id, access) {
      if (id !== sessionId || access !== 'read') {
        throw Object.assign(new Error('missing'), {name: 'SessionPersistenceNotFoundError'});
      }
      return {
        id,
        access: 'read',
        header: structuredClone(sessionHeader),
        inheritedEventCount: 0,
        async read(offset, length) {
          return {eventState: 'detached', events: structuredClone(events.slice(offset, offset + length))};
        },
        async close() {},
      };
    },
    async list() {
      return [{
        formatStatus: 'current',
        revision: String(eventRevision),
        header: structuredClone(sessionHeader),
      }];
    },
  };

  const ctx = {
    agents: {
      get: id => (id === sessionId ? agent : undefined),
      list: () => [agent],
      currentInitiator: () => (agent.status === 'running' ? agent : undefined),
      turnBoundaryOf: s => (s.id === sessionId && openTurnStartSeq !== null ? {openTurnStartSeq} : undefined),
    },
    sessions: {
      get: id => (id === sessionId ? session : undefined),
      async flush() {},
    },
    workspaceRegistry,
    sessionPersistence,
  };
  agent.ctx = ctx;

  function setAgentIdle(idle = true) {
    agent.status = idle ? 'idle' : 'running';
  }

  function switchTurn(nextTurn) {
    if (openTurnStartSeq !== null) {
      const endEv = pushEvent('turn/end', {turn: currentTurn, reason: {kind: 'completed'}});
      turns.push({turn: currentTurn, startSeq: openTurnStartSeq, throughSeq: endEv.seq});
      openTurnStartSeq = null;
    }
    setAgentIdle(false);
    return addTurn({turnNumber: nextTurn, complete: false});
  }

  function appendOpenUser(text) {
    if (openTurnStartSeq === null) throw new Error('no open turn');
    return pushEvent(
      'user/message',
      {
        id: `u-extra-${seq}`,
        role: 'user',
        source: {kind: 'user'},
        content: [{type: 'text', text}],
      },
      {surfaceOp: 'append'},
    );
  }

  // Optional loopback v4 team server with controlled fault injection.
  let teamServer = null;
  let teamEndpoint = null;
  let teamBaseUrl = null;
  let adminCookie = null;
  let isOffline = false;
  let loseNextReply = false;
  const reads = [];
  const writes = [];
  let wrappedClient = null;

  async function ensureAdminCookie() {
    if (adminCookie) return adminCookie;
    const res = await fetch(`${teamBaseUrl}/admin/api/session`, {
      method: 'POST',
      headers: {origin: ADMIN_ORIGIN, 'content-type': 'application/json'},
      body: JSON.stringify({token: ADMIN_TOKEN}),
    });
    if (!res.ok) throw new Error(`rig admin login failed: ${res.status}`);
    adminCookie = res.headers.get('set-cookie')?.split(';')[0] ?? null;
    return adminCookie;
  }

  async function setRemoteBlocked(cardId, blocked) {
    if (!teamBaseUrl) throw new Error('team server not enabled');
    const cookie = await ensureAdminCookie();
    let expectedStateVersion = 0;
    const detailRes = await fetch(`${teamBaseUrl}/admin/api/detail`, {
      method: 'POST',
      headers: {origin: ADMIN_ORIGIN, cookie, 'content-type': 'application/json'},
      body: JSON.stringify({teamId: TEAM_ID, projectId: PROJECT_ID, cardId}),
    });
    if (detailRes.ok) {
      const detailJson = await detailRes.json();
      const sv = detailJson?.result?.stateVersion ?? detailJson?.result?.visibility?.stateVersion ?? detailJson?.result?.card?.visibility?.stateVersion;
      if (Number.isSafeInteger(sv) && sv >= 0) expectedStateVersion = sv;
    }
    const visRes = await fetch(`${teamBaseUrl}/admin/api/visibility`, {
      method: 'POST',
      headers: {origin: ADMIN_ORIGIN, cookie, 'content-type': 'application/json'},
      body: JSON.stringify({teamId: TEAM_ID, projectId: PROJECT_ID, cardId, blocked, expectedStateVersion}),
    });
    const visJson = await visRes.json();
    if (!visRes.ok) throw new Error(`rig admin visibility failed: ${JSON.stringify(visJson)}`);
    return visJson;
  }

  if (withTeam) {
    teamServer = createTeamServer({
      dataDir: teamDir,
      tokens: [TOKEN_A],
      allowRegistration: false,
      allowAnonymous: false,
      admin: {
        origin: ADMIN_ORIGIN,
        credentials: [{
          token: ADMIN_TOKEN,
          principalId: 'rig-reviewer',
          memberships: [{teamId: TEAM_ID, projectId: PROJECT_ID, role: 'reviewer'}],
        }],
      },
    });
    let addr;
    try {
      addr = await teamServer.listen({host: '127.0.0.1', port: 0});
    } catch (error) {
      await teamServer.close();
      await rm(tempDir, {recursive: true, force: true, maxRetries: 20, retryDelay: 100});
      throw error;
    }
    teamBaseUrl = `http://127.0.0.1:${addr.port}`;
    teamEndpoint = `${teamBaseUrl}/v4`;
    const realClient = new TeamClient({
      endpoint: teamEndpoint,
      token: TOKEN_A,
      teamId: TEAM_ID,
      projectId: PROJECT_ID,
    });
    const guardRead = async (op, args, fn) => {
      reads.push({op, args});
      if (isOffline) throw new MemoryError('remote_unavailable');
      return fn();
    };
    wrappedClient = {
      facts: signal => guardRead('facts', {}, () => realClient.facts(signal)),
      status: (cardIds, signal) => guardRead('status', {cardIds}, () => realClient.status(cardIds, signal)),
      search: (query, opts, signal) => guardRead('search', {query, opts}, () => realClient.search(query, opts, signal)),
      semanticSearch: (q, signal) => guardRead('semanticSearch', {fingerprint: q?.fingerprint, limit: q?.limit}, () => realClient.semanticSearch(q, signal)),
      detail: (cardId, opts, signal) => guardRead('detail', {cardId, opts}, () => realClient.detail(cardId, opts, signal)),
      async execute(command, signal) {
        writes.push({command: structuredClone(command)});
        if (isOffline) throw new MemoryError('remote_unavailable');
        const drop = loseNextReply;
        loseNextReply = false;
        const result = await realClient.execute(command, signal);
        if (drop) throw new MemoryError('transport_unknown');
        return result;
      },
    };
  }

  const remote = {
    reads,
    writes,
    offline(flag = true) {
      isOffline = Boolean(flag);
    },
    loseReplyOnce() {
      loseNextReply = true;
    },
    block: cardId => setRemoteBlocked(cardId, true),
    restore: cardId => setRemoteBlocked(cardId, false),
  };

  const config = {
    enabled: true,
    activeLearning: {enabled: true},
    review: {enabled: true, timeoutSeconds: 600},
    writeEnabled: true,
    confirmWrites: false,
    historyEnabled: true,
    originalTool: true,
    excludedWorkspaces: [],
    dataDir: learningDir,
    ...(teamEndpoint ? {teamEndpoint} : {}),
    ...structuredClone(extraConfig),
    workspaces: {
      [workspaceId]: {
        nativeWorkspaceId: 'native-w',
        autoDistill: true,
        contributeRemote: withTeam,
        ...(withTeam ? {projectId: PROJECT_ID} : {}),
        ...(extraConfig.workspaces?.[workspaceId] ?? {}),
      },
      ...(extraConfig.workspaces ? Object.fromEntries(Object.entries(extraConfig.workspaces).filter(([k]) => k !== workspaceId)) : {}),
    },
  };

  const history = createHistoryReader({
    workspaceRegistry,
    sessionPersistence,
    workspaces: config.workspaces,
  });

  const handles = [];
  function openInstance() {
    const instAbort = new AbortController();
    const combinedAbort = AbortSignal.any([runtimeAbort.signal, instAbort.signal]);
    const authority = createAuthority({getConfig: () => config, workspaceRegistry, signal: combinedAbort});
    const ledger = openLedger({dir: learningDir, clock, embedding});
    const resolveTarget = grant => {
      if (!withTeam || !wrappedClient) return null;
      if (grant?.workspaceId !== workspaceId) return null;
      if (config.enabled === false) return null;
      const wsCfg = config.workspaces?.[workspaceId];
      return {
        client: wrappedClient,
        endpoint: teamEndpoint,
        teamId: TEAM_ID,
        projectId: PROJECT_ID,
        workspaceId,
        actorId: grant.sessionId ?? null,
        targetKey: `${teamEndpoint}\0${TEAM_ID}\0${PROJECT_ID}`,
        generation: 'rig-v4',
        bindingFingerprint: 'rig-v4',
        contributeRemote: wsCfg?.contributeRemote !== false,
        writable: config.writeEnabled !== false,
      };
    };
    const sync = createSync({clock, resolveTarget, ledger, signal: combinedAbort});
    const ports = createLearningPorts({
      ctx,
      getConfig: () => config,
      authority,
      history,
      models,
      embedding,
      clock,
      signal: combinedAbort,
      ledger,
      sync,
      resolveTarget,
    });
    let instClosed = false;
    const closeInst = async () => {
      if (instClosed) return;
      instClosed = true;
      instAbort.abort();
      await sync.close();
      ledger.close();
    };
    handles.push(closeInst);
    return {ports, ledger, sync, authority, config, setAgentIdle, switchTurn, addTurn, appendOpenUser, close: closeInst};
  }

  let current = openInstance();
  let closed = false;
  async function close() {
    if (closed) return;
    closed = true;
    runtimeAbort.abort();
    while (handles.length > 0) {
      const fn = handles.pop();
      await fn();
    }
    if (teamServer) {
      await teamServer.close();
      teamServer = null;
    }
  }

  async function reopen() {
    await current.close();
    current = openInstance();
    return current;
  }

  t.after(async () => {
    try {
      await close();
    } finally {
      await rm(tempDir, {recursive: true, force: true, maxRetries: 20, retryDelay: 100});
    }
  });

  return {
    ports: current.ports,
    ledger: current.ledger,
    ctx,
    agent,
    exec: {agent, signal: execAbort.signal},
    clock,
    peer: {principal: {kind: 'owner'}, signal: peerAbort.signal},
    config,
    remote,
    turns,
    events,
    workspaceId,
    workspacePath,
    sessionId,
    tempDir,
    switchTurn,
    addTurn,
    appendOpenUser,
    setAgentIdle,
    close,
    reopen,
  };
}
