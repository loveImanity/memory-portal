import {registryFor} from './registry.mjs';
import {mkdirSync, mkdtempSync} from 'node:fs';
import {rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {createAuthority} from '../../src/dsh/authority.mjs';
import {createHistoryReader} from '../../src/history.mjs';
import {openLedger} from '../../src/learning/ledger.mjs';
import {createRecall} from '../../src/learning/recall.mjs';
import {createSync} from '../../src/learning/sync.mjs';
import {createLearningPorts} from '../../src/memory-service.mjs';
import {resolveSyncTarget} from '../../src/memory-lifecycle.mjs';
import {TeamClient} from '../../src/team-client.mjs';
import {createTeamServer} from '../../../team-server/src/server.mjs';
import {makeClock} from './learning-clock.mjs';
import {syntheticEmbedding} from './synthetic-embedding.mjs';

export const TEAM_ID = 'default';
export const PROJECT_ID = 'proj-i3';
export const TOKEN_A = 'synthetic-i3-token-alpha-1234567890';
export const TOKEN_B = 'synthetic-i3-token-bravo-1234567890';
const ADMIN_TOKEN = 'synthetic-i3-admin-token-1234567890';
const ADMIN_ORIGIN = 'http://127.0.0.1:9876';

function sorted(values) {
  return [...values].sort();
}

function idsOf(items, key = 'cardId') {
  return sorted((items ?? []).map(item => item[key]).filter(value => value !== undefined));
}

/**
 * Two real Memory Portal runtimes (`primary` and `device`, same account) over
 * two temporary loopback v4 team servers, a shared Foundation fake clock, and
 * real HTTP. Every v4 exchange made by either runtime is recorded from the
 * TeamClient transport; only `execute` requests enter `writes`, while `status`
 * requests populate `statusIds`. Team-side assertions read the real server
 * through its admin API rather than a mirrored fixture.
 */
export async function teamScenario(t) {
  const root = mkdtempSync(join(tmpdir(), 'mp-i3-team-'));
  const embedding = syntheticEmbedding();
  const clock = makeClock(1_700_000_000_000);
  const originalFetch = globalThis.fetch;
  const fetchForTeam = originalFetch.bind(globalThis);
  const operations = [];
  const writes = [];
  const statusIds = [];
  const allExecutedOperationIds = new Set();
  const redirect = {preRebindOperationIds: new Set(), rebindSeq: 0, count: 0};
  let nextSeq = 0;
  let closed = false;
  let scenarioOffline = false;

  const teams = {};
  async function startTeam(name) {
    const server = createTeamServer({
      dataDir: join(root, `team-${name}`),
      tokens: [TOKEN_A, TOKEN_B],
      allowRegistration: false,
      allowAnonymous: false,
      embedding,
      admin: {
        origin: ADMIN_ORIGIN,
        credentials: [{
          token: ADMIN_TOKEN,
          principalId: 'i3-admin',
          memberships: [{teamId: TEAM_ID, projectId: PROJECT_ID, role: 'reviewer'}],
        }],
      },
    });
    let address;
    try {
      address = await server.listen({host: '127.0.0.1', port: 0});
    } catch (error) {
      await server.close();
      throw error;
    }
    const baseUrl = `http://127.0.0.1:${address.port}`;
    teams[name] = {name, server, baseUrl, endpoint: `${baseUrl}/v4`, adminCookie: null};
    return teams[name];
  }

  function transportFor(peer) {
    return async (input, init) => {
      let body = null;
      try {
        body = JSON.parse(init?.body ?? '{}');
      } catch {
        body = null;
      }
      const url = typeof input === 'string' ? input : input?.url ?? String(input);
      const parsedUrl = new URL(url);
      const record = {
        seq: nextSeq++,
        client: peer.name,
        operation: body?.operation ?? null,
        endpoint: parsedUrl.origin,
        teamId: body?.teamId ?? null,
        projectId: body?.projectId ?? null,
        input: structuredClone(body?.input ?? null),
        delivered: false,
        accepted: false,
        result: null,
        error: null,
      };
      if (record.operation === 'execute') {
        record.action = body?.input?.action ?? null;
        record.cardId = body?.input?.cardId ?? null;
        record.operationId = body?.input?.operationId ?? null;
        if (body?.input?.entityId !== undefined) record.entityId = body.input.entityId;
      }
      operations.push(record);
      if (record.operation === 'status') {
        for (const cardId of body?.input?.cardIds ?? []) statusIds.push(cardId);
      }
      if (record.operation === 'execute') {
        writes.push(record);
        if (record.operationId) {
          allExecutedOperationIds.add(record.operationId);
          if (record.seq >= redirect.rebindSeq && redirect.preRebindOperationIds.has(record.operationId)) {
            redirect.count += 1;
          }
        }
      }

      if (peer.offline || scenarioOffline) {
        record.error = {code: 'offline', message: 'simulated network outage'};
        throw new TypeError('simulated network outage');
      }
      if (record.operation === 'execute' && peer.failExecute) {
        record.error = {code: 'write_failed', message: 'simulated execute outage'};
        throw new TypeError('simulated execute outage');
      }

      let response;
      try {
        response = await fetchForTeam(input, init);
      } catch (error) {
        record.error = {code: 'network_error', message: error?.message ?? String(error)};
        throw error;
      }
      const text = await response.text();
      let parsed = null;
      try {
        parsed = JSON.parse(text);
      } catch {
        parsed = null;
      }
      record.httpStatus = response.status;
      record.delivered = true;
      if (parsed?.ok === true) {
        record.revision = parsed.revision ?? null;
        record.accepted = record.operation === 'execute';
        record.result = parsed.result ?? null;
      } else {
        record.error = {code: parsed?.error?.code ?? `remote_http_${response.status}`, status: response.status};
      }
      if (record.operation === 'execute' && peer.loseReplyOnce) {
        peer.loseReplyOnce = false;
        if (parsed?.ok === true) {
          record.delivered = false;
          record.lostReply = true;
          record.serverResult = record.result;
          record.result = null;
          throw new TypeError('simulated lost reply after the server committed');
        }
      }
      return new Response(text, {status: response.status, statusText: response.statusText, headers: response.headers});
    };
  }

  function makePeer(name, directory, sessionId) {
    const base = join(root, directory);
    const workspacePath = join(base, 'workspace');
    mkdirSync(workspacePath, {recursive: true});
    const dataDir = join(base, 'data');
    const workspaceId = `native-${name}`;
    const events = [];
    let seq = 0;
    let eventRevision = 1;
    let openTurnStartSeq = null;
    const turns = [];
    const now = () => clock.now();
    function pushEvent(type, data, extra = {}) {
      const event = {seq: seq++, time: now() + seq * 100, type, data, ...extra};
      events.push(event);
      eventRevision += 1;
      return event;
    }
    function addTurn({turn, user, assistant, complete}) {
      const start = pushEvent('turn/start', {turn});
      const userText = user ?? `${name} turn ${turn} synthetic user evidence.`;
      pushEvent('user/message', {
        id: `u-${name}-${turn}`,
        role: 'user',
        source: {kind: 'user'},
        content: [{type: 'text', text: userText}],
      }, {surfaceOp: 'append'});
      if (assistant !== false) {
        pushEvent('assistant/message', {
          turn,
          step: 1,
          message: {
            id: `a-${name}-${turn}`,
            role: 'assistant',
            source: {kind: 'model', provider: 'mock', model: 'mock'},
            content: [{type: 'text', text: `Completed ${name} turn ${turn}.`}],
          },
        }, {surfaceOp: 'append'});
      }
      let throughSeq = null;
      if (complete) {
        const end = pushEvent('turn/end', {turn, reason: {kind: 'completed'}});
        throughSeq = end.seq;
        turns.push({turn, startSeq: start.seq, throughSeq});
      } else {
        openTurnStartSeq = start.seq;
      }
      return {turn, startSeq: start.seq, throughSeq, userText, userSeq: start.seq + 1};
    }
    const completed = addTurn({
      turn: 1,
      complete: true,
      user: `${name} completed-turn evidence: node orbitkeyword source-seed.`,
    });
    const open = addTurn({
      turn: 2,
      complete: false,
      assistant: false,
      user: `Please remember the ${name} open-turn evidence sentence.`,
    });

    const sessionHeader = {
      version: 4,
      id: sessionId,
      cwd: workspacePath,
      createdAt: clock.now(),
      isSeeded: false,
    };
    const session = {id: sessionId, header: sessionHeader, inheritedEventCount: 0};
    const agent = {session, status: 'running', inbox: {nextTurn: [], nextStep: []}};
    const registryRow = {id: `native-${name}`, path: workspacePath, title: `I3 ${name} workspace`, sessionIds: [sessionId]};
    const workspaceRegistry = registryFor(()=>[registryRow]);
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
      get(key) {
        return this[key];
      },
      on() {
        return () => {};
      },
      workspaceRegistry,
      sessionPersistence,
      sessions: {
        get: id => (id === sessionId ? session : undefined),
        async flush() {},
      },
      agents: {
        get: id => (id === sessionId ? agent : undefined),
        list: () => [agent],
        currentInitiator: () => agent,
        turnBoundaryOf: value => (value?.id === sessionId && openTurnStartSeq !== null ? {openTurnStartSeq} : undefined),
      },
      tools: {register: () => () => {}},
    };
    agent.ctx = ctx;

    const peer = {
      name,
      token: TOKEN_A,
      workspacePath,
      workspaceId,
      dataDir,
      sessionId,
      agent,
      session,
      ctx,
      events,
      turns,
      completedTurn: completed,
      openTurn: open,
      openTurnStartSeq,
      openQuote: open.userText,
      offline: false,
      failExecute: false,
      loseReplyOnce: false,
      execAbort: new AbortController(),
      runtime: null,
      sequence: 0,
      config: null,
    };
    peer.config = {
      enabled: true,
      dataDir,
      teamEndpoint: teams.A.endpoint,
      username: `i3-${name}`,
      writeEnabled: true,
      confirmWrites: false,
      excludedWorkspaces: [],
      activeLearning: {enabled: true},
      review: {enabled: false},
      historyEnabled: true,
      originalTool: true,
      semanticRetrieval: {personal: true, team: true, threshold: 0.74},
      teamCredentials: {},
      workspaces: {
        [workspaceId]: {
          nativeWorkspaceId: registryRow.id,
          autoDistill: false,
          contributeRemote: false,
          projectId: PROJECT_ID,
        },
      },
    };
    peer.appendOpenUserEvent = text => pushEvent('user/message', {
      id: `u-extra-${seq}`,
      role: 'user',
      source: {kind: 'user'},
      content: [{type: 'text', text}],
    }, {surfaceOp: 'append'});
    peer.history = createHistoryReader({
      workspaceRegistry,
      sessionPersistence,
      workspaces: peer.config.workspaces,
    });
    peer.transport = transportFor(peer);
    return peer;
  }

  await startTeam('A');
  await startTeam('B');
  const primary = makePeer('primary', 'primary', 's-primary');
  const device = makePeer('device', 'device', 's-device');

  function openPeer(peer) {
    const lifetime = new AbortController();
    const authority = createAuthority({
      getConfig: () => peer.config,
      workspaceRegistry: peer.ctx.workspaceRegistry,
      signal: lifetime.signal,
    });
    const ledger = openLedger({dir: peer.dataDir, clock, embedding});
    const resolveTarget = grant => {
      const live = authority.runtimeConfig;
      if (live.enabled === false) return null;
      return resolveSyncTarget(live, grant?.workspaceId, {
        actorId: grant?.sessionId ?? null,
        teamFactory: mapping => new TeamClient({
          endpoint: mapping.endpoint,
          token: peer.token,
          teamId: mapping.teamId,
          projectId: mapping.projectId,
          username: live.username,
          fetch: peer.transport,
        }),
      });
    };
    const sync = createSync({clock, resolveTarget, ledger, signal: lifetime.signal});
    const recall = createRecall({
      ledger,
      sync,
      embedding,
      history: peer.history,
      getConfig: () => authority.runtimeConfig,
      resolveTarget,
    });
    const ports = createLearningPorts({
      ctx: peer.ctx,
      getConfig: () => authority.runtimeConfig,
      authority,
      history: peer.history,
      embedding,
      clock,
      signal: lifetime.signal,
      ledger,
      sync,
      recall,
      resolveTarget,
    });
    peer.runtime = {
      authority,
      ledger,
      sync,
      recall,
      ports,
      getConfig: () => peer.config,
      invalidateSync: () => sync.invalidate(),
      async close() {
        lifetime.abort();
        await sync.close();
        try {
          ledger.close();
        } catch {}
      },
    };
  }

  async function closePeer(peer) {
    const runtime = peer.runtime;
    peer.runtime = null;
    if (runtime) await runtime.close();
  }

  async function reloadPeer(peer) {
    await closePeer(peer);
    openPeer(peer);
  }

  openPeer(primary);
  openPeer(device);

  function peerFor(name) {
    if (name === 'primary' || name === undefined) return primary;
    if (name === 'device') return device;
    throw new Error(`unknown peer ${name}`);
  }

  async function adminLogin(team) {
    if (team.adminCookie) return team.adminCookie;
    const response = await fetchForTeam(`${team.baseUrl}/admin/api/session`, {
      method: 'POST',
      headers: {origin: ADMIN_ORIGIN, 'content-type': 'application/json'},
      body: JSON.stringify({token: ADMIN_TOKEN}),
    });
    if (!response.ok) throw new Error(`i3 admin login failed: ${response.status}`);
    const cookie = response.headers.get('set-cookie')?.split(';')[0] ?? null;
    if (!cookie) throw new Error('i3 admin login returned no cookie');
    team.adminCookie = cookie;
    return cookie;
  }

  async function adminPost(teamName, path, body) {
    const team = teams[teamName];
    const cookie = await adminLogin(team);
    const response = await fetchForTeam(`${team.baseUrl}${path}`, {
      method: 'POST',
      headers: {origin: ADMIN_ORIGIN, cookie, 'content-type': 'application/json'},
      body: JSON.stringify(body),
    });
    const json = await response.json();
    if (!response.ok || json?.ok !== true) {
      throw new Error(`i3 admin ${path} failed: ${response.status} ${JSON.stringify(json)}`);
    }
    return json.result;
  }

  function adminScope() {
    return {teamId: TEAM_ID, projectId: PROJECT_ID};
  }

  async function serverDetail(serverName, cardId) {
    return adminPost(serverName, '/admin/api/detail', {...adminScope(), cardId});
  }

  async function serverIds(serverName) {
    const items = [];
    for (let page = 1; page < 50; page++) {
      const result = await adminPost(serverName, '/admin/api/list', {...adminScope(), page, pageSize: 50});
      items.push(...result.items);
      if (items.length >= result.total) break;
    }
    return sorted(items.map(item => item.cardId));
  }

  async function blockRemote(cardId, {server = 'A', blocked = true} = {}) {
    const detail = await serverDetail(server, cardId);
    if (!detail) throw new Error(`i3 server ${server} has no card ${cardId}`);
    return adminPost(server, '/admin/api/visibility', {
      ...adminScope(),
      cardId,
      blocked: Boolean(blocked),
      expectedStateVersion: detail.stateVersion,
    });
  }

  function localRows(peer, sql, ...params) {
    const db = new DatabaseSync(join(peer.dataDir, 'personal.sqlite'), {readOnly: true});
    try {
      return db.prepare(sql).all(...params);
    } finally {
      db.close();
    }
  }

  function localCardIds(client) {
    return sorted(localRows(peerFor(client), 'SELECT card_id FROM cards ORDER BY card_id').map(row => row.card_id));
  }

  function localEvidenceIds(client, cardId) {
    return sorted(localRows(peerFor(client),
      'SELECT evidence_id FROM card_evidence WHERE card_id = ? ORDER BY evidence_id', cardId,
    ).map(row => row.evidence_id));
  }

  function localFeedbackIds(client, cardId) {
    return sorted(localRows(peerFor(client),
      'SELECT feedback_id FROM feedbacks WHERE card_id = ? ORDER BY feedback_id', cardId,
    ).map(row => row.feedback_id));
  }

  function localEvidences(client, cardId) {
    return localRows(peerFor(client), `SELECT ce.evidence_id AS evidenceId, e.excerpt
      FROM card_evidence ce JOIN evidence e ON e.evidence_id = ce.evidence_id
      WHERE ce.card_id = ? ORDER BY ce.evidence_id`, cardId)
      .map(row => ({evidenceId: row.evidenceId, excerpt: row.excerpt}));
  }

  function localCount(client, table) {
    if (!/^(cards|evidence|card_evidence|feedbacks|feedback_evidence|relations|receipts|attempts|tasks)$/u.test(table)) {
      throw new Error(`unexpected local table ${table}`);
    }
    return localRows(peerFor(client), `SELECT COUNT(*) AS n FROM ${table}`)[0].n;
  }

  function localRelationIds(client) {
    return sorted(localRows(peerFor(client), 'SELECT relation_id FROM relations ORDER BY relation_id').map(row => row.relation_id));
  }

  function localTableNames(client) {
    return sorted(localRows(peerFor(client),
      "SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name",
    ).map(row => row.name));
  }

  function localCard(client, cardId) {
    return localRows(peerFor(client), 'SELECT * FROM cards WHERE card_id = ?', cardId)[0] ?? null;
  }

  function freshGrant(peer) {
    return peer.runtime.ports.authorize({
      purpose: 'foreground',
      exec: {agent: peer.agent, signal: peer.execAbort.signal},
    });
  }

  function withGrant(peer, fn, suppliedGrant) {
    const grant = suppliedGrant ?? freshGrant(peer);
    return fn(grant, peer.runtime);
  }

  async function recall(client, query) {
    const peer = peerFor(client);
    return withGrant(peer, (grant, runtime) => runtime.ports.recall(grant, query));
  }

  async function read(cardId, {client = 'primary', domain = 'personal', view = 'full', cursor} = {}) {
    return recall(client, {op: 'detail', domain, cardId, view, ...(cursor !== undefined ? {cursor} : {})});
  }

  async function search(query, {client = 'primary', domain = 'personal', limit = 5, view = 'full', cursor} = {}) {
    return recall(client, {op: 'search', domain, query, limit, view, ...(cursor !== undefined ? {cursor} : {})});
  }

  async function source(sourceRef, {client = 'primary', domain = 'personal', cardId, revision, cursor} = {}) {
    return recall(client, {
      op: 'source', domain, sourceRef,
      ...(cardId !== undefined ? {cardId} : {}),
      ...(revision !== undefined ? {revision} : {}),
      ...(cursor !== undefined ? {cursor} : {}),
    });
  }

  function appendUser(client, text) {
    return peerFor(client).appendOpenUserEvent(text);
  }

  async function commit(report, {client = 'primary', grant, rootCallId, callId, settle} = {}) {
    const peer = peerFor(client);
    return withGrant(peer, (g, runtime) => {
      peer.sequence += 1;
      const key = {
        kind: 'foreground',
        sessionId: peer.sessionId,
        startSeq: peer.openTurnStartSeq,
        rootCallId: rootCallId ?? `root-${peer.name}-${peer.sequence}`,
        callId: callId ?? `call-${peer.name}-${peer.sequence}`,
      };
      return runtime.ports.commitLearning(g, {key, report, settle: settle ?? null});
    }, grant);
  }

  async function createCard({
    client = 'primary',
    shareScope = 'shareable',
    kind = 'fact',
    title,
    content,
    applicability = 'I3 synthetic workspace',
    sourceType = 'agent_observation',
    evidence = null,
    grant,
  }) {
    const peer = peerFor(client);
    const receipt = await commit({
      operations: [{
        action: 'add',
        shareScope,
        kind,
        title,
        content,
        applicability,
        sourceType,
        evidence: evidence ?? [{kind: 'user', quote: peer.openQuote}],
      }],
      summary: `Record ${shareScope} I3 memory`,
    }, {client, grant});
    return {
      receipt,
      cardId: receipt.items[0].cardId,
      operationId: receipt.items[0].operationId,
      item: receipt.items[0],
    };
  }

  async function grant(client = 'primary') {
    return freshGrant(peerFor(client));
  }

  async function bindCompletedUser(client = 'primary') {
    const peer = peerFor(client);
    return withGrant(peer, async (g, runtime) => {
      const range = {
        sessionId: peer.sessionId,
        turn: peer.completedTurn.turn,
        startSeq: peer.completedTurn.startSeq,
        throughSeq: peer.completedTurn.throughSeq,
      };
      const page = await runtime.ports.history.readEvents(g, range);
      const item = page.items.find(entry => entry.role === 'user') ?? page.items[0];
      return {grant: g, ref: item?.ref, item, page};
    });
  }

  async function listWrites(client = 'primary', turns = null) {
    const peer = peerFor(client);
    const selected = turns ?? [{
      turn: peer.openTurn.turn,
      startSeq: peer.openTurn.startSeq,
      throughSeq: peer.openTurn.startSeq + 1,
    }];
    return withGrant(peer, (g, runtime) => runtime.ports.listTurnWrites(g, selected));
  }

  async function checkVisible(refs, {client = 'primary'} = {}) {
    const peer = peerFor(client);
    return withGrant(peer, (g, runtime) => runtime.ports.checkVisible(g, refs));
  }

  async function toggleSharing({on, clients = ['primary'], reload = false} = {}) {
    for (const client of clients) {
      const peer = peerFor(client);
      peer.config.workspaces[peer.workspaceId].contributeRemote = Boolean(on);
      peer.runtime?.invalidateSync?.();
    }
    if (reload) for (const client of clients) await reloadPeer(peerFor(client));
  }

  function noteRebind() {
    redirect.rebindSeq = nextSeq;
    redirect.preRebindOperationIds = new Set(allExecutedOperationIds);
    redirect.count = 0;
  }

  async function rebind(serverName, {clients = ['primary']} = {}) {
    noteRebind();
    for (const client of clients) {
      const peer = peerFor(client);
      peer.config.teamEndpoint = teams[serverName].endpoint;
      peer.runtime?.invalidateSync?.();
    }
  }

  async function reload({clients = ['primary', 'device']} = {}) {
    for (const client of clients) {
      const peer = peerFor(client);
      await closePeer(peer);
      openPeer(peer);
    }
  }

  async function advance(ms) {
    await clock.advance(ms);
  }

  async function createWhileOff() {
    const receipt = await commit({
      operations: [
        {
          action: 'add',
          shareScope: 'personal',
          kind: 'preference',
          title: 'I3 personal while sharing is off',
          content: 'Personal collaboration preference kept local.',
          applicability: 'I3 synthetic workspace',
          sourceType: 'agent_observation',
          evidence: [{kind: 'user', quote: primary.openQuote}],
        },
        {
          action: 'add',
          shareScope: 'shareable',
          kind: 'fact',
          title: 'I3 shareable while sharing is off',
          content: 'Shareable project knowledge created while contribution is disabled.',
          applicability: 'I3 synthetic workspace',
          sourceType: 'agent_observation',
          evidence: [{kind: 'user', quote: primary.openQuote}],
        },
      ],
      summary: 'Record one personal and one shareable memory while sharing is off',
    });
    return [receipt.items[0].cardId, receipt.items[1].cardId];
  }

  async function toggleAndRebind() {
    // Toggle sharing on, reload, change the team address, switch back and reload.
    await toggleSharing({on: true});
    await reload({clients: ['primary']});
    await rebind('B');
    await reload({clients: ['primary']});
    await rebind('A');
    await reload({clients: ['primary']});
  }

  async function loseReplyThenRebind() {
    primary.loseReplyOnce = true;
    const created = await createCard({
      title: 'I3 lost reply card',
      content: 'The first execute is accepted by the team but its reply never returns.',
    });
    await rebind('B');
    return created;
  }

  function clearWire() {
    operations.length = 0;
    writes.length = 0;
    statusIds.length = 0;
  }

  async function close() {
    if (closed) return;
    closed = true;
    try {
      await closePeer(primary);
      await closePeer(device);
    } finally {
      try {
        for (const team of Object.values(teams)) await team.server.close();
      } finally {
        await rm(root, {recursive: true, force: true, maxRetries: 20, retryDelay: 100});
      }
    }
  }

  t.after(async () => {
    await close();
  });

  function teamClient(serverName, token = TOKEN_A) {
    return new TeamClient({
      endpoint: teams[serverName].endpoint,
      token,
      teamId: TEAM_ID,
      projectId: PROJECT_ID,
    });
  }

  return {
    root,
    clock,
    operations,
    writes,
    statusIds,
    teams,
    tokens: {A: TOKEN_A, B: TOKEN_B},
    TEAM_ID,
    PROJECT_ID,
    primary,
    device,
    endpoint: (serverName = 'A') => teams[serverName].endpoint,
    teamClient,
    serverIds,
    serverDetail,
    blockRemote,
    restoreRemote: (cardId, options = {}) => blockRemote(cardId, {...options, blocked: false}),
    localCardIds,
    localEvidenceIds,
    localEvidences,
    localFeedbackIds,
    localRelationIds,
    localTableNames,
    localCount,
    localCard,
    recall,
    read,
    search,
    source,
    commit,
    createCard,
    createWhileOff,
    appendUser,
    grant,
    bindCompletedUser,
    listWrites,
    checkVisible,
    toggleSharing,
    toggleAndRebind,
    loseReplyThenRebind,
    rebind,
    reload,
    advance,
    clearWire,
    setOffline(on, {clients = ['primary', 'device']} = {}) {
      for (const client of clients) peerFor(client).offline = Boolean(on);
    },
    setOfflineAll(on) {
      scenarioOffline = Boolean(on);
    },
    setFailExecute(on, {clients = ['primary', 'device']} = {}) {
      for (const client of clients) peerFor(client).failExecute = Boolean(on);
    },
    setLoseReplyOnce(on = true, {client = 'primary'} = {}) {
      peerFor(client).loseReplyOnce = Boolean(on);
    },
    markRebind() {
      noteRebind();
    },
    get redirectedOldJobs() {
      return redirect.count;
    },
    get live() {
      return {primary: primary.config, device: device.config};
    },
    get local() {
      return {primary: primary.dataDir, device: device.dataDir};
    },
    close,
    idsOf,
  };
}
