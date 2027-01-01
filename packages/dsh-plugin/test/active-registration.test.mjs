import test from 'node:test';
import assert from 'node:assert/strict';
import v8 from 'node:v8';
import vm from 'node:vm';
import {runInstalled} from './support/installed.mjs';
import {activeCase, activeReleaseCollectionProbe} from './support/active-case.mjs';
import {learningGuidance} from '../src/active-learning/prompt.mjs';
import {attachLearning} from '../src/active-learning/registration.mjs';

const SECTION = 'memory-portal-active-learning';
const TOOLS = ['memory_portal_feedback', 'memory_portal_write'];

if (process.env.MP_ACTIVE_NATIVE_CHILD !== '1') {
  test('active registration scenarios in the installed DSH runtime', () => {
    runInstalled(new URL(import.meta.url), {environment: {...process.env, MP_ACTIVE_NATIVE_CHILD: '1'}});
  });
  test('released agent scopes are not retained by open handles', async () => {
    v8.setFlagsFromString('--expose_gc');
    const gc = vm.runInNewContext('gc');
    assert.deepEqual(await activeReleaseCollectionProbe(gc), {
      agentDisposed: {scopeCollected: true, agentCollected: true},
      supersededHandle: {scopeCollected: true},
    });
  });
} else {
  const {withNative} = await import('./support/learning-native.mjs');
  const {defineTool} = await import('@deepseek-ai/dsh-tools');

  test('incognito roots receive neither guidance nor writes, even via stale definitions', async t => {
    const f = await activeCase(t);
    f.root.session.header.agentPreset='memory-portal-incognito';
    await f.mount();
    assert.deepEqual(f.names(f.root), []);
    assert.deepEqual(f.sections(f.root), []);
    const target={domain:'personal',cardId:'example'},evidence=[{kind:'user',quote:'可以'}];
    await assert.rejects(f.invoke('memory_portal_write',{action:'observe',target,evidence}),{code:'forbidden'});
    await assert.rejects(f.invoke('memory_portal_feedback',{target,verdict:'support',comment:'ok',evidence}),{code:'forbidden'});
  });

  for(const incognito of [false,true]) test(`side session inherits parent privacy: ${incognito}`,async t=>{
    const f=await activeCase(t,{twoRoots:true});
    f.otherRoot.session.header.agentPreset=incognito?'memory-portal-incognito':'standard';
    Object.assign(f.root.session.header,{origin:'side',parentSession:f.otherRoot.session.id});
    await f.mount();
    await new Promise(resolve=>setImmediate(resolve));
    assert.deepEqual(f.names(f.root),incognito?[]:TOOLS);
    // Probe normal authorization before the existing root-only evidence reader.
    const {shareScope,...incomplete}=f.add('personal');
    await assert.rejects(f.invoke('memory_portal_write',incomplete),{code:incognito?'forbidden':'invalid_share_scope'});

    const {registerMemoryTools}=await import('../src/dsh/tools.mjs');
    const {createAuthority}=await import('../src/dsh/authority.mjs');
    const {createMemoryService}=await import('../src/memory-service.mjs');
    const getConfig=()=>f.config,signal=new AbortController().signal;
    const authority=createAuthority({getConfig,workspaceRegistry:f.ctx.workspaceRegistry,signal});
    const grants=[];
    const service=createMemoryService({config:f.config,authority,signal,ledger:f.rig.ledger,
      recall:{async recall(g){grants.push(g.readOnly);return {items:[],nextCursor:null};}}});
    t.after(registerMemoryTools(f.ctx,{service,authority,getConfig}));
    const search=f.root.ctx.tools.get('memory_portal_search');
    await search.execute({domain:'personal',query:'test'},{agent:f.root,signal});
    assert.deepEqual(grants,[incognito]);
  });

  test('two-scopes-and-reload', async t => {
    const f = await activeCase(t, {twoRoots: true});
    await f.mount();
    await f.remount();
    assert.deepEqual(f.names(f.root), ['memory_portal_feedback', 'memory_portal_write']);
    assert.deepEqual(f.names(f.excluded), []);
    assert.deepEqual(f.names(f.child), []);
    assert.equal(f.sections(f.root).filter(x => x.name === SECTION).length, 1);
    assert.deepEqual(f.names(f.otherRoot), TOOLS);
    assert.equal(f.sections(f.otherRoot).filter(x => x.name === SECTION).length, 1);
    assert.equal(f.sections(f.excluded).length, 0);
    assert.equal(f.sections(f.child).length, 0);
    assert.equal(f.sections(f.root).find(x => x.name === SECTION).text, learningGuidance());
    await f.dispose();
    assert.equal(f.sections(f.root).length, 0);
    assert.deepEqual(f.names(f.otherRoot), []);
    assert.deepEqual(f.names(f.root), []);
  });

  test('registration gates follow active learning switches', async t => {
    for (const [name, config, visible] of [
      ['plugin master switch off', {enabled: false}, false],
      ['writeEnabled=false', {writeEnabled: false}, false],
      ['confirmWrites=true', {confirmWrites: true}, false],
      ['activeLearning.enabled=false', {activeLearning: {enabled: false}}, false],
      ['review.enabled=false leaves foreground learning available', {review: {enabled: false}}, true],
    ]) {
      await t.test(name, async t => {
        const f = await activeCase(t, {twoRoots: true, config});
        await f.mount();
        for (const agent of [f.root, f.otherRoot]) {
          assert.deepEqual(f.names(agent), visible ? TOOLS : []);
          assert.equal(f.sections(agent).filter(x => x.name === SECTION).length, visible ? 1 : 0);
        }
        assert.deepEqual(f.names(f.excluded), []);
        assert.deepEqual(f.names(f.child), []);
        await f.dispose();
      });
    }
  });

  test('live workspace attachment and removal refresh tools without recreating the agent',async t=>{
    const f=await activeCase(t,{twoRoots:true});
    await f.mount();
    const agent=await f.createAgent({sessionId:'late-member',claim:false});
    assert.deepEqual(f.names(agent),[]);
    const row=f.rig.ctx.workspaceRegistry.list().find(r=>r.id===f.rig.workspaceId);
    // RC2 emits the storage event before WorkspaceEntity updates its cache.
    await f.emit('domain/changed',{domain:'workspace'});
    row.sessionIds.push(agent.session.id);
    await new Promise(resolve=>setImmediate(resolve));
    assert.deepEqual(f.names(agent),TOOLS);
    await f.emit('domain/changed',{domain:'workspace'});
    row.sessionIds.pop();
    await new Promise(resolve=>setImmediate(resolve));
    assert.deepEqual(f.names(agent),[]);
    assert.deepEqual(f.names(f.root),TOOLS);
  });

  test('agent creation and disposal release only their own scope', async t => {
    const f = await activeCase(t, {twoRoots: true});
    await f.mount();
    const late = await f.createAgent({sessionId: 's-late'});
    assert.deepEqual(f.names(late), TOOLS);
    assert.equal(f.sections(late).filter(x => x.name === SECTION).length, 1);
    const unclaimed = await f.createAgent({sessionId: 's-unclaimed', claim: false});
    assert.deepEqual(f.names(unclaimed), []);
    assert.equal(f.sections(unclaimed).length, 0);
    await f.disposeAgent(unclaimed);

    await f.disposeAgent(late);
    assert.deepEqual(f.names(late), []);
    assert.equal(f.sections(late).length, 0);
    assert.deepEqual(f.names(f.root), TOOLS);

    await f.disposeAgent(f.root);
    assert.deepEqual(f.names(f.root), []);
    assert.equal(f.sections(f.root).length, 0);
    assert.deepEqual(f.names(f.otherRoot), TOOLS);
    assert.equal(f.sections(f.otherRoot).filter(x => x.name === SECTION).length, 1);

    await f.dispose();
    assert.deepEqual(f.names(f.otherRoot), []);
    assert.equal(f.sections(f.otherRoot).length, 0);
    await f.dispose();
  });

  test('a second attach on the same agent scope replaces the previous registration', async t => {
    const f = await activeCase(t, {twoRoots: true});
    const first = await f.mount();
    const second = await f.mount();
    assert.deepEqual(f.names(f.root), TOOLS);
    assert.equal(f.sections(f.root).filter(x => x.name === SECTION).length, 1);
    assert.deepEqual(f.names(f.otherRoot), TOOLS);
    assert.equal(f.sections(f.otherRoot).filter(x => x.name === SECTION).length, 1);

    await first.close();
    assert.deepEqual(f.names(f.root), TOOLS);
    assert.equal(f.sections(f.root).filter(x => x.name === SECTION).length, 1);

    await second.close();
    assert.deepEqual(f.names(f.root), []);
    assert.equal(f.sections(f.root).length, 0);
    assert.deepEqual(f.names(f.otherRoot), []);
    assert.equal(f.sections(f.otherRoot).length, 0);
    await f.dispose();
  });

  test('a missing agent service skips only that agent without throwing', async t => {
    const f = await activeCase(t, {twoRoots: true});
    f.root.ctx.systemPrompt = undefined;
    await f.mount();
    assert.deepEqual(f.names(f.root), []);
    assert.equal(f.sections(f.root).length, 0);
    assert.deepEqual(f.names(f.otherRoot), TOOLS);
    assert.equal(f.sections(f.otherRoot).filter(x => x.name === SECTION).length, 1);
    await f.dispose();
    assert.deepEqual(f.names(f.otherRoot), []);
  });

  test('installed DSH exposes the guidance and tools to a newly created root agent', async t => {
    const make = (name, description) => defineTool({
      name,
      description,
      parameters: {},
      output: {schema: {type: 'string'}, render: (_args, value) => [{type: 'text', text: value}]},
      isConcurrencySafe: () => false,
      async execute() {
        return '';
      },
    });
    const definitions = [
      make('memory_portal_feedback', 'Synthetic registration probe.'),
      make('memory_portal_write', 'Synthetic registration probe.'),
    ];
    await withNative(t, {
      config: {},
      installActiveLearning: (ctx, ports) => attachLearning(ctx, ports, definitions),
    }, async ({send, wire}) => {
      await send('ping');
      const request = wire.filter(entry => entry.kind === 'model').at(-1);
      assert.ok(request, 'expected a real native model request');
      const toolNames = (request.tools ?? []).map(tool => tool?.name ?? tool?.definition?.name);
      for (const name of TOOLS) assert.ok(toolNames.includes(name), `native tool request is missing ${name}`);
      const system = request.messages.find(message => message.role === 'system');
      assert.ok(system, 'expected the native system prompt message');
      const section = system.source?.sections?.find(item => item.name === SECTION);
      assert.equal(section?.state, 'active');
      const systemText = (system.content ?? []).map(block => block.text ?? '').join('\n');
      assert.ok(systemText.includes(learningGuidance()), 'native system prompt omits the active-learning guidance');
    });
  });
}
