import assert from 'node:assert/strict';
import {mkdirSync, mkdtempSync, readFileSync} from 'node:fs';
import {rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {dirname, join} from 'node:path';
import {fileURLToPath, pathToFileURL} from 'node:url';
import {createTeamServer} from '../../../team-server/test/support/synthetic-server.mjs';

const DEFAULT_TEAM_TOKEN = 'synthetic-portal-team-grant-123456';
const DEFAULT_PROJECT_ID = 'proj-native';

async function* defaultResponse(text) {
  yield {type: 'block-start', index: 0, blockType: 'text'};
  yield {type: 'text-delta', index: 0, text};
  yield {type: 'block-end', index: 0, block: {type: 'text', text}};
  yield {type: 'usage', usage: {inputTokens: 20, outputTokens: 10}};
  yield {type: 'finish', reason: {kind: 'stop'}};
}

/**
 * Isolated native DSH harness for Foundation, Active Learning, and Review Agent suites.
 * Uses only a temporary directory, a loopback v4 team server with a strict transport fence,
 * and a synthetic LLM adapter. Never touches a daily profile or external network.
 */
export async function withNative(t, options = {}, run) {
  assert.equal(typeof run, 'function', 'withNative requires a run callback');
  const {anchor, boot, require} = await import('./installed-runtime.mjs');
  const installed = name => import(pathToFileURL(require.resolve('@deepseek-ai/' + name)).href);
  const {Context} = await installed('cordis');
  const {PluginPackages} = boot;
  const {LlmAdapter} = await installed('dsh-llm');

  const names = ['@deepseek-ai/schemastery', '@deepseek-ai/dsh-tools'];
  const entries = names.map(name => {
    const pkgPath = require.resolve(name + '/package.json');
    const {version} = JSON.parse(readFileSync(pkgPath, 'utf8'));
    return {name, version, packageDir: dirname(pkgPath), declarer: anchor, scope: 'installation'};
  });

  const home = mkdtempSync(join(tmpdir(), 'portal-learning-native-'));
  const dir = join(home, 'workspace');
  mkdirSync(dir, {recursive: true});
  const ctx = new Context();
  const routes = new Map();
  const wire = [];
  const anonymous = options.anonymous === true;
  const teamToken = options.teamToken ?? DEFAULT_TEAM_TOKEN;
  const projectId = options.projectId ?? DEFAULT_PROJECT_ID;
  const app = createTeamServer({
    dataDir: join(home, 'team'),
    tokens: anonymous ? [] : [teamToken],
    allowRegistration: false,
    allowAnonymous: anonymous,
  });

  let cleaned = false;
  const cleanup = async () => {
    if (cleaned) return;
    cleaned = true;
    try {
      await ctx.fiber.dispose();
    } finally {
      try {
        await app.close();
      } finally {
        await rm(home, {recursive: true, force: true, maxRetries: 20, retryDelay: 100});
      }
    }
  };
  t.after(cleanup);

  const {port} = await app.listen({host: '127.0.0.1', port: 0});
  const endpoint = `http://127.0.0.1:${port}/v4`;
  const realFetch = globalThis.fetch;
  // Strict in-process transport fence: only the isolated loopback v4 test server may receive HTTP.
  t.mock.method(globalThis, 'fetch', async (url, init = {}) => {
    const target = String(url);
    assert.ok(
      target === endpoint || target === `${endpoint}/access` || target === `${endpoint}/projects`,
      `unexpected transport request blocked by fence: ${target}`,
    );
    let parsedBody;
    try {
      parsedBody = typeof init.body === 'string' ? JSON.parse(init.body) : undefined;
    } catch {
      parsedBody = undefined;
    }
    wire.push({kind: 'team', url: target, body: parsedBody, authorization: init.headers?.authorization});
    return realFetch(url, init);
  });

  const packageDir = options.packageDir ?? process.env.PORTAL_PACKED_PLUGIN_DIR ?? fileURLToPath(new URL('../../', import.meta.url));
  const pluginUrl = pathToFileURL(join(packageDir, 'src', 'plugin.mjs')).href;
  const packages = new PluginPackages(ctx, {
    resolution: {
      profilesDir: join(home, 'profiles'),
      profileDir: join(home, 'profiles', 'synthetic'),
      localPackageNames: [],
      entries,
      linkedRoots: [{name: 'memory-portal', realPath: packageDir}],
    },
  });
  for (const name of names) {
    assert.equal(packages.packageOf(name, pluginUrl)?.name, name);
  }

  const plugin = await import(pluginUrl);
  const {registryFor}=await import('./registry.mjs');
  const workspaceId='synthetic-native';
  const sessionId = options.sessionId ?? 'portal-learning-session';

  ctx.provide('connection', {
    rpc: {
      handle(channel, fn) {
        routes.set(channel, fn);
        return () => routes.delete(channel);
      },
    },
  });
  ctx.provide('webServer', {});
  ctx.provide('workspaceRegistry', {...registryFor(()=>[]),
    list: () => [{id: 'synthetic-native', path: dir, title: 'Synthetic workspace', sessionIds: [sessionId]}],
    archivedSessionIds: [],
  });

  const mount = async (name, cfg) => {
    const mod = await installed(name);
    await ctx.plugin(mod.default ?? mod, cfg);
  };
  await mount('dsh-session-store');
  await mount('dsh-session-data-persisted');
  await mount('dsh-session-projection');
  await mount('dsh-session-persistence-jsonl', {root: join(home, 'sessions'), compression: 'none'});
  await mount('dsh-session-query-sqlite', {path: ':memory:', openAt: 'never'});
  await mount('dsh-agent');
  await mount('dsh-system-prompt');
  await mount('dsh-tools');
  await ctx.plugin(await installed('dsh-tool-registry-native'));
  await mount('dsh-llm');
  const {LocalCredentialProvider} = await installed('dsh-credentials-local');
  await ctx.plugin(LocalCredentialProvider, {path: join(home, 'credentials.yaml'), watch: false});
  await mount('dsh-agent-loop');

  const streamFn = options.stream;
  await ctx.plugin({
    inject: ['llm'],
    apply(scope) {
      scope.llm.registerAdapter(['portal-fixture'], new class extends LlmAdapter {
        async resolveModel(provider, id) {
          return {provider, id, name: id, contextWindow: 64000, defaultMaxTokens: 4096};
        }
        async *stream(llmOptions) {
          wire.push({
            kind: 'model',
            purpose: llmOptions.purpose,
            model: llmOptions.model,
            tools: llmOptions.tools,
            system: llmOptions.system,
            messages: llmOptions.messages,
          });
          if (typeof streamFn === 'function') {
            yield* streamFn(llmOptions);
            return;
          }
          yield* defaultResponse('Synthetic foreground response.');
        }
      });
    },
  });

  const extra = options.config ?? {};
  const merged = {
    enabled: true,
    dataDir: join(home, 'memory'),
    teamEndpoint: endpoint,
    username: 'synthetic-user',
    ...extra,
    workspaces: {
      [workspaceId]: {projectId, autoDistill: true, contributeRemote: true, ...(extra.workspaces?.[workspaceId] ?? {})},
      ...Object.fromEntries(Object.entries(extra.workspaces ?? {}).filter(([k]) => k !== workspaceId)),
    },
  };
  const config = plugin.Config(merged);

  const customSlots = options.installReview !== undefined || options.installActiveLearning !== undefined;
  if (!customSlots) {
    await ctx.plugin({
      ...plugin,
      apply(scope, resolved) {
        Object.defineProperty(scope.fiber, 'entry', {value: {options: {config}}});
        plugin.apply(scope, resolved);
      },
    }, config);
  } else {
    const {createConfigurationHandler, createModelCatalog, CONFIG_DEFAULTS} = await import(pathToFileURL(join(packageDir, 'src', 'configuration.mjs')).href);
    const {createTeamAccess} = await import(pathToFileURL(join(packageDir, 'src', 'team-credentials.mjs')).href);
    const {createTaskModels} = await import(pathToFileURL(join(packageDir, 'src', 'dsh', 'task-models.mjs')).href);
    const {createHistoryHandler, createMemoryHandler} = await import(pathToFileURL(join(packageDir, 'src', 'dsh', 'rpc.mjs')).href);
    const {normalizeActiveLearningConfig, normalizeReviewConfig} = await import(pathToFileURL(join(packageDir, 'src', 'review', 'config.mjs')).href);
    const {normalizeExtractionContext} = await import(pathToFileURL(join(packageDir, 'src', 'extraction-context.mjs')).href);
    await ctx.plugin({
      name: 'memory-portal',
      inject: [],
      apply(scope) {
        Object.defineProperty(scope.fiber, 'entry', {value: {options: {config}}});
        const lifetime = new AbortController();
        let active;
        let activation = {state: config.enabled === true ? 'waiting-dependencies' : 'disabled'};
        const teamCredentials = createTeamAccess({credentials: () => scope.get('credentials', false), signal: lifetime.signal});
        const modelConfig = () => ({
          ...CONFIG_DEFAULTS,
          ...config,
          activeLearning: normalizeActiveLearningConfig(config.activeLearning),
          review: normalizeReviewConfig(config.review),
          extractionContext: normalizeExtractionContext(config.extractionContext),
        });
        const taskModels = createTaskModels({ctx: scope, getConfig: modelConfig, signal: lifetime.signal});
        const catalog = createModelCatalog({ctx: scope, taskModels});
        scope.inject(['connection', 'webServer'], rpcScope => {
          const entry = scope.fiber.entry;
          const configuration = createConfigurationHandler({
            entry,
            configEditor: rpcScope.get('configEditor', false),
            workspaceRegistry: {list: () => rpcScope.get('workspaceRegistry', false)?.list() ?? []},
            signal: lifetime.signal,
            teamCredentials,
            modelCatalog: catalog,
            activation: () => activation,
            onSaved: async () => { active?.invalidateSync?.(); },
          });
          const memory = createMemoryHandler({
            getRuntime: () => active,
            workspaceRegistry: {list: () => rpcScope.get('workspaceRegistry', false)?.list() ?? []},
            getConfig: modelConfig,
            activation: () => activation,
            signal: lifetime.signal,
          });
          const history = createHistoryHandler({getRuntime: () => active, getConfig: modelConfig, signal: lifetime.signal});
          const stops = [
            rpcScope.connection.rpc.handle('/memory-portal-config', configuration),
            rpcScope.connection.rpc.handle('/memory-portal-history', history),
            rpcScope.connection.rpc.handle('/memory-portal-memory', memory),
          ];
          rpcScope.effect(() => async () => { await Promise.allSettled(stops.map(stop => stop())); });
        });
        if (config.enabled === true) {
          scope.inject(['workspaceRegistry', 'tools'], rtScope => {
            const rt = plugin.createRuntime(rtScope, config, {
              signal: lifetime.signal,
              teamCredentials,
              ...(options.installReview !== undefined ? {installReview: options.installReview} : {}),
              ...(options.installActiveLearning !== undefined ? {installActiveLearning: options.installActiveLearning} : {}),
            });
            active = rt;
            activation = {state: 'active'};
            rtScope.effect(() => async () => {
              if (active === rt) active = undefined;
              await rt.close();
            });
          });
        }
        scope.effect(() => async () => {
          lifetime.abort();
          await active?.close();
          active = undefined;
        });
      },
    });
  }

  const call = (channel, endpointPayload, payload = {}) => {
    const key = channel.startsWith('/') ? channel : `/memory-portal-${channel}`;
    const handler = routes.get(key);
    assert.equal(typeof handler, 'function', `owner RPC channel not registered: ${key}`);
    return handler(endpointPayload, payload, new AbortController().signal, {principal: {kind: 'owner'}, signal: new AbortController().signal});
  };

  if (!anonymous && config.enabled === true) {
    const saved = await call('/memory-portal-config', 'save-team-token', {token: teamToken});
    assert.deepEqual(saved, {ok: true, value: {configured: true}});
  }

  const {agent} = await ctx.agents.create({
    sessionId,
    meta: {cwd: dir},
    agentOptions: {provider: 'portal-fixture', model: 'fixture-chat'},
  });
  let messageSeq = 0;
  async function send(text) {
    agent.followup({
      id: `learning-native-msg-${++messageSeq}`,
      role: 'user',
      content: [{type: 'text', text}],
      source: {kind: 'user'},
    });
    await agent.whenIdle();
  }

  return await run({
    ctx,
    agent,
    session: agent.session,
    call,
    send,
    wire,
    home,
    dir,
    workspaceId,
    endpoint,
    dataDir: join(config.dataDir,'.memory-portal-learning-04'),
    packageDir,
    teamToken,
    realFetch,
    closeTeamServer: () => app.close(),
  });
}
