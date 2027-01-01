import test from 'node:test';
import assert from 'node:assert/strict';
import {runInstalled} from './support/installed.mjs';

if (process.env.MP_ACTIVE_INPUT_CHILD !== '1') {
  test('active input scenarios in the installed DSH runtime', () => {
    runInstalled(new URL(import.meta.url), {environment: {...process.env, MP_ACTIVE_INPUT_CHILD: '1'}});
  });
} else {
  const {activeCase} = await import('./support/active-case.mjs');
  const {learningGuidance} = await import('../src/active-learning/prompt.mjs');
  const {ToolArgsError} = await import('@deepseek-ai/dsh-tools');

  const loadInput = () => import('../src/active-learning/input.mjs');
  const EVIDENCE = [{kind: 'user', quote: '可以'}];
  const ADD = {
    action: 'add',
    shareScope: 'personal',
    kind: 'fact',
    title: 'Synthetic fact',
    content: 'Keep evidence locators unique.',
    applicability: 'Synthetic active-input tests',
    sourceType: 'agent_observation',
    evidence: EVIDENCE,
  };
  const FEEDBACK = {
    target: {domain: 'personal', cardId: 'card-1'},
    verdict: 'support',
    comment: 'Synthetic evaluation.',
    evidence: EVIDENCE,
  };

  async function submitForeground(f, report, callId) {
    const ports = f.rig.ports;
    const grant = ports.authorize({purpose: 'foreground', exec: f.rig.exec, signal: f.rig.exec.signal});
    const key = {
      kind: 'foreground',
      sessionId: grant.sessionId,
      startSeq: grant.startSeq,
      rootCallId: callId,
      callId,
    };
    ports.noteAttempt(grant, key, report.operations[0].action);
    try {
      return await ports.commitLearning(grant, {key, report});
    } catch (error) {
      ports.failAttempt(grant, key, error.code);
      throw error;
    }
  }

  test('real tool schema validates learning inputs and exposes normalized reports', async t => {
    const f = await activeCase(t);
    const added = await f.parse('memory_portal_write', ADD);
    assert.equal(added.summary, 'add');
    assert.equal(added.operations.length, 1);
    assert.equal(added.operations[0].action, 'add');
    assert.equal(added.operations[0].shareScope, 'personal');

    const evaluated = await f.parse('memory_portal_feedback', FEEDBACK);
    assert.equal(evaluated.summary, 'feedback');
    assert.equal(evaluated.operations.length, 1);
    assert.equal(evaluated.operations[0].action, 'feedback');
    assert.equal(evaluated.operations[0].basis, 'analysis');

    const evidence = [{kind: 'assistant', quote: '项目索引 AT-204'}];
    assert.deepEqual((await f.parse('memory_portal_write', {...ADD, evidence})).operations[0].evidence, evidence);
    assert.deepEqual((await f.parse('memory_portal_feedback', {...FEEDBACK, evidence})).operations[0].evidence, evidence);
    const schemaRejections = [
      {...ADD, evidence: [{...evidence[0], seq: 7}]},
      {...ADD, evidence: [{...evidence[0], role: 'user'}]},
      {...ADD, shareScope: 'team'},
      {...ADD, evidence: [{kind: 'owner', quote: '可以'}]},
      {...ADD, evidence: ['U2']},
      {...ADD, evidence: [{kind: 'user', quote: '可以', actor: 'owner'}]},
      {...ADD, evidence: [{kind: 'known', ref: {domain: 'personal', cardId: 'card-1'}}]},
    ];
    for (const args of schemaRejections) {
      await assert.rejects(f.parse('memory_portal_write', args), error => {
        assert.ok(error instanceof ToolArgsError);
        assert.equal(error.code, 'INVALID_ARGS');
        return true;
      });
    }
    await assert.rejects(f.parse('memory_portal_write', {...ADD, evidence: [{kind: 'tool', ordinal: 0, quote: 'ok'}]}), {code: 'invalid_evidence'});
    await assert.rejects(f.parse('memory_portal_feedback', {...FEEDBACK, action: 'feedback'}), {code: 'invalid_shape'});
    await assert.rejects(f.parse('memory_portal_write', {...ADD, workspaceId: 'x'}), {code: 'invalid_shape'});
    const {shareScope: _omitted, ...withoutScope} = ADD;
    await assert.rejects(f.parse('memory_portal_write', withoutScope), {code: 'invalid_share_scope'});
    await assert.rejects(f.parse('memory_portal_write', {...ADD, shareScope: undefined}), {name: 'ToolArgsError', code: 'INVALID_ARGS'});
  });

  test('explicit-scope-and-unforgeable-source', async t => {
    const {parseActive} = await loadInput();
    const f = await activeCase(t, {duplicateQuotes: true});
    const add = f.add('shareable');
    const report = parseActive('memory_portal_write', add);
    assert.equal(report.summary, 'add');
    assert.equal(report.operations.length, 1);
    assert.equal(report.operations[0].shareScope, 'shareable');

    for (const patch of [{shareScope: undefined}, {action: 'correct'}, {workspaceId: 'x'}, {actorId: 'owner'}, {confirmed: true}, {as: 'alias'}]) {
      assert.throws(() => parseActive('memory_portal_write', {...add, ...patch}));
    }
    for (const shareScope of ['personal', 'shareable']) {
      assert.equal(parseActive('memory_portal_write', {...add, shareScope}).operations[0].shareScope, shareScope);
    }
    for (const shareScope of [undefined, '', 'team', 'shared', null]) {
      assert.throws(() => parseActive('memory_portal_write', {...add, shareScope}), {code: 'invalid_share_scope'});
    }

    for (const evidence of [['U2'], ['T4'], ['M1'], ['owner']]) {
      assert.throws(() => parseActive('memory_portal_write', {...add, evidence}), {code: 'invalid_evidence'});
    }
    assert.throws(
      () => parseActive('memory_portal_write', {...add, evidence: [{kind: 'owner', quote: '可以'}]}),
      {code: 'invalid_evidence'},
    );
    assert.throws(
      () => parseActive('memory_portal_write', {...add, evidence: [{kind: 'known', ref: {domain: 'personal', cardId: 'card-1'}}]}),
      {code: 'invalid_ref'},
    );

    assert.throws(
      () => parseActive('memory_portal_write', {action: 'feedback', ...FEEDBACK}),
      {code: 'invalid_shape'},
    );
    assert.throws(
      () => parseActive('memory_portal_feedback', {action: 'feedback', ...FEEDBACK}),
      {code: 'invalid_shape'},
    );
    assert.throws(
      () => parseActive('memory_portal_feedback', {action: 'support', ...FEEDBACK}),
      {code: 'invalid_shape'},
    );
    const evaluated = parseActive('memory_portal_feedback', FEEDBACK);
    assert.equal(evaluated.summary, 'feedback');
    assert.equal(evaluated.operations[0].action, 'feedback');
    assert.equal(evaluated.operations[0].basis, 'analysis');

    assert.throws(
      () => parseActive('memory_portal_write', {action: 'observe', target: 'card-1', evidence: EVIDENCE}),
      {code: 'invalid_ref'},
    );
    assert.throws(
      () => parseActive('memory_portal_write', {action: 'link', from: 'card-1', to: {domain: 'personal', cardId: 'card-2'}, description: 'Related.'}),
      {code: 'invalid_ref'},
    );
    assert.throws(() => parseActive('memory_portal_read', ADD), {code: 'invalid_shape'});
  });

  test('unique-quote-required', async t => {
    const {parseActive} = await loadInput();
    const duplicated = await activeCase(t, {duplicateQuotes: true});
    assert.equal(parseActive('memory_portal_write', duplicated.add('shareable')).operations[0].shareScope, 'shareable');
    await assert.rejects(duplicated.resolve([{kind: 'user', quote: '可以'}]), error => {
      assert.equal(error.code, 'ambiguous_source');
      assert.ok(Array.isArray(error.hints));
      assert.equal(error.hints.length, 2);
      for (const hint of error.hints) {
        assert.deepEqual(Object.keys(hint).sort(), ['excerpt', 'seq']);
        assert.equal(typeof hint.seq, 'number');
        assert.equal(typeof hint.excerpt, 'string');
        assert.match(hint.excerpt, /可以/);
      }
      return true;
    });

    const unique = await activeCase(t);
    const resolved = await unique.resolve([{kind: 'user', quote: '可以'}]);
    assert.equal(resolved.length, 1);
    assert.match(resolved[0].excerpt, /可以/);
    const toolEvidence = await unique.resolve([{kind: 'tool', ordinal: 1, quote: 'ok: turn 21 checks passed'}]);
    assert.equal(toolEvidence.length, 1);
    assert.match(toolEvidence[0].excerpt, /ok: turn 21 checks passed/);
    await assert.rejects(unique.resolve([{kind: 'user', quote: '不存在的原话'}]), {code: 'invalid_source'});
    await assert.rejects(
      unique.resolve([{kind: 'tool', ordinal: 2, quote: 'ok: turn 21 checks passed'}]),
      {code: 'invalid_source'},
    );
  });

  test('assistant selectors bind only visible original text before the current native call', async t => {
    const f = await activeCase(t);
    const name = 'memory_portal_write';
    const text = value => ({type: 'text', text: value});
    const append = (content, extra = {}) => f.appendEvent('assistant/message', {
      turn: 21, step: 2, message: {role: 'assistant', source: {kind: 'model'}, content},
    }, {surfaceOp: 'append', ...extra});
    f.rig.appendOpenUser('Assistant: pasted');
    const old = append([text('removed')]);
    append([text('replacement')], {surfaceOp: {op: 'replace', startSeq: old.seq, endSeq: old.seq}});
    append([text('derived')], {sourceEventSeqs: [old.seq]});
    append([text('redacted')], {redacted: true});
    append([{...text('hidden'), hidden: true}]);
    append([text('duplicate A'), {type: 'reasoning', text: 'private-thinking'}]);
    append([text('duplicate B')]);
    const callId = 'assistant-citation';
    const original = append([text('Atlas-Q7'), {type: 'tool-call', id: callId, name, arguments: '{"value":"args-only"}'}]);
    const exec = await f.toolExec(name, ADD, {callId});
    const g = f.rig.ports.authorize({purpose: 'foreground', exec, signal: exec.signal});
    const resolve = quote => f.rig.ports.resolveEvidence(g, [{kind: 'assistant', quote}]);
    await assert.rejects(resolve('Atlas-Q7'), {code: 'invalid_source'});
    f.appendEvent('tool/call', {turn: 21, step: 2, callId, name});
    append([text('later')]);
    const [ev] = await resolve('Atlas-Q7');
    assert.equal(ev.origin.seq, original.seq);
    assert.equal(ev.origin.role, 'assistant');
    assert.equal(ev.observedAt, original.time);
    assert.equal(ev.sourceKind, 'agent_observation');
    assert.equal(ev.excerpt, 'Atlas-Q7');
    for (const quote of ['pasted', 'Completed turn 20.', 'removed', 'replacement', 'derived', 'redacted',
      'hidden', 'private-thinking', 'args-only', 'later', 'not-sent']) {
      await assert.rejects(resolve(quote), {code: 'invalid_source'}, quote);
    }
    await assert.rejects(resolve('duplicate'), error => {
      assert.equal(error.code, 'ambiguous_source');
      assert.deepEqual(error.hints.map(h => h.excerpt), ['duplicate A', 'duplicate B']);
      return true;
    });
    original.data.message.content.push(text('post-call'));
    await assert.rejects(resolve('post-call'), {code: 'invalid_source'});
  });

  test('same-message assistant evidence retains its native origin and is readable in a new session', async t => {
    const f = await activeCase(t, {config: {review: {enabled: false}}});
    const name = 'memory_portal_write';
    const callId = 'same-step';
    const content = '离线构建时助手建议查 Atlas-Q7，版本未核实。';
    const args = {...ADD, title: '离线构建参考资料', content, evidence: [{kind: 'assistant', quote: 'Atlas-Q7'}]};
    const message = f.appendEvent('assistant/message', {turn: 21, step: 2, message: {
      role: 'assistant', source: {kind: 'model'}, content: [
        {type: 'text', text: '离线构建建议查 Atlas-Q7，版本未核实。'},
        {type: 'tool-call', name, id: callId, arguments: JSON.stringify(args)},
      ],
    }}, {surfaceOp: 'append'});
    f.appendEvent('tool/call', {turn: 21, step: 2, name, callId, arguments: JSON.stringify(args)});
    const receipt = JSON.parse(await f.invoke(name, args, {callId}));
    const {cardId} = receipt.items[0];
    const [evidence] = f.rig.ledger.card(cardId).evidence;
    assert.equal(evidence.sourceKind, 'agent_observation');
    assert.equal(evidence.observedAt, message.time);
    const stored = f.rig.ledger.getEvidence(evidence.evidenceId);
    const origin = f.rig.ledger.getOriginBySourceRef(stored.ref, {cardId});
    assert.equal(origin.seq, message.seq);
    assert.equal(origin.role, 'assistant');
    assert.equal(origin.sessionId, f.rig.sessionId);
    await f.finishTurn();
    assert.equal((await f.readFromOtherSession(cardId)).content, content);
  });

  test('assistant alone cannot establish a user assertion, user confirmation or execution', async t => {
    const f = await activeCase(t);
    const written = JSON.parse(await f.invoke('memory_portal_write', f.add()));
    const target = {domain: 'personal', cardId: written.items[0].cardId};
    const evidence = [{kind: 'assistant', quote: 'Completed turn 21.'}];
    for (const [i, basis] of [null, 'user', 'execution', 'analysis'].entries()) {
      const name = basis ? 'memory_portal_feedback' : 'memory_portal_write';
      const args = basis ? {...FEEDBACK, target, verdict: 'verified', basis, evidence} : {...f.add(), evidence};
      const callId = `invalid-upgrade-${i}`;
      f.appendEvent('assistant/message', {turn: 21, step: 2 + i, message: {
        role: 'assistant', source: {kind: 'model'}, content: [{type: 'tool-call', name, id: callId, arguments: JSON.stringify(args)}],
      }}, {surfaceOp: 'append'});
      f.appendEvent('tool/call', {turn: 21, step: 2 + i, name, callId});
      await assert.rejects(f.invoke(name, args, {callId}), {code: 'invalid_source'});
    }
    assert.deepEqual(f.rig.ledger.card(target.cardId).feedbacks, []);
  });

  test('refutation-instructions', () => {
    const guidance = learningGuidance();
    assert.match(guidance, /已有证伪/);
    assert.match(guidance, /仅本次/);
    for (const expected of [
      /先查相关记忆/,
      /助手回答/,
      /尚未发出/,
      /agent_observation/,
      /agent_inference/,
      /长期偏好/,
      /纯证伪只评价/,
      /一句话关联/,
      /推断要标明来源/,
      /用户明确拒绝/,
      /临时进度/,
      /用户直接原话确认/,
      /同一证据不算独立验证/,
      /仅凭模型分析/,
      /按知识本身选择 personal 或 shareable/,
      /不根据当前开关/,
    ]) {
      assert.match(guidance, expected);
    }
  });

  test('guidance is visible on the eligible foreground section', async t => {
    const f = await activeCase(t);
    await f.mount();
    const section = f.sections(f.root).find(item => item.name === 'memory-portal-active-learning');
    assert.ok(section);
    assert.equal(section.text, learningGuidance());
    assert.match(section.text, /仅凭模型分析/);
  });

  test('foreground actions are required, mutually exclusive, and reject unknown fields', async t => {
    const {parseActive} = await loadInput();
    const f = await activeCase(t);
    const add = f.add('personal');
    const pitfall = {symptom: 'Symptom', cause: 'Cause', resolution: 'Resolution', verification: 'Verification'};
    const pitfallReport = parseActive('memory_portal_write', {...add, kind: 'pitfall', pitfall});
    assert.deepEqual(pitfallReport.operations[0].pitfall, pitfall);
    assert.throws(() => parseActive('memory_portal_write', {...add, kind: 'pitfall'}), {code: 'invalid_pitfall'});
    assert.throws(() => parseActive('memory_portal_write', {...add, kind: 'fact', pitfall}), {code: 'invalid_pitfall'});
    assert.throws(
      () => parseActive('memory_portal_write', {...add, kind: 'pitfall', pitfall: {...pitfall, extra: 'no'}}),
      {code: 'invalid_shape'},
    );
    assert.throws(() => parseActive('memory_portal_write', {...add, evidence: []}), {code: 'invalid_evidence'});
    assert.throws(
      () => parseActive('memory_portal_write', {...add, evidence: Array.from({length: 33}, () => ({kind: 'user', quote: '可以'}))}),
      {code: 'invalid_evidence'},
    );

    const observe = parseActive('memory_portal_write', {
      action: 'observe',
      target: {domain: 'personal', cardId: 'card-1'},
      evidence: [{kind: 'tool', ordinal: 1, quote: 'ok: turn 21 checks passed'}],
    });
    assert.equal(observe.summary, 'observe');
    assert.equal(observe.operations[0].action, 'observe');
    assert.deepEqual(observe.operations[0].target, {domain: 'personal', cardId: 'card-1'});

    const link = parseActive('memory_portal_write', {
      action: 'link',
      from: {domain: 'personal', cardId: 'card-1'},
      to: {domain: 'team', cardId: 'card-2'},
      description: 'Related synthetic memories.',
    });
    assert.equal(link.summary, 'link');
    assert.equal(link.operations[0].action, 'link');
    assert.equal(link.operations[0].description, 'Related synthetic memories.');
    assert.throws(
      () => parseActive('memory_portal_write', {
        action: 'link',
        from: {domain: 'personal', cardId: 'card-1'},
        to: {domain: 'team', cardId: 'card-1'},
        description: 'Self links are forbidden.',
      }),
      {code: 'invalid_ref'},
    );

    const known = parseActive('memory_portal_feedback', {
      ...FEEDBACK,
      evidence: [{kind: 'known', ref: 'card-read-1'}],
      basis: 'analysis',
    });
    assert.deepEqual(known.operations[0].evidence, [{kind: 'known', ref: 'card-read-1'}]);
    assert.equal(known.operations[0].basis, 'analysis');
    assert.throws(
      () => parseActive('memory_portal_feedback', {
        ...FEEDBACK,
        evidence: [{kind: 'known', ref: 'card-read-1', version: 2}],
      }),
      {code: 'invalid_shape'},
    );
    assert.throws(
      () => parseActive('memory_portal_write', {...add, target: {domain: 'personal', cardId: 'card-1'}}),
      {code: 'invalid_shape'},
    );
    assert.throws(
      () => parseActive('memory_portal_write', {action: 'observe', target: {domain: 'personal', cardId: 'card-1'}, evidence: EVIDENCE, shareScope: 'personal'}),
      {code: 'invalid_shape'},
    );
    assert.throws(
      () => parseActive('memory_portal_write', {action: 'link', from: {domain: 'personal', cardId: 'card-1'}, to: {domain: 'personal', cardId: 'card-2'}, description: 'Related.', evidence: EVIDENCE}),
      {code: 'invalid_shape'},
    );
  });

  test('definitions are string-only, non-concurrent, and preserve source errors', async t => {
    const {activeDefinitions} = await loadInput();
    const calls = [];
    const definitions = activeDefinitions(async (name, args, exec) => {
      calls.push({name, args, exec});
      return 'literal receipt text';
    });
    assert.deepEqual(definitions.map(item => item.name).sort(), ['memory_portal_feedback', 'memory_portal_write']);
    const write = definitions.find(item => item.name === 'memory_portal_write');
    const feedback = definitions.find(item => item.name === 'memory_portal_feedback');
    assert.ok(write && feedback);
    for (const definition of definitions) {
      assert.equal(definition.output.schema.type, 'string');
      assert.deepEqual(definition.output.render({ignored: true}, 'literal receipt text'), [{type: 'text', text: 'literal receipt text'}]);
    }
    assert.equal(write.parameters.properties.action.type, 'string');
    assert.deepEqual(write.parameters.properties.action.enum, ['add', 'observe', 'link']);
    assert.equal(feedback.parameters.properties.action, undefined);
    assert.equal(write.parameters.properties.as, undefined);
    for (const definition of definitions) {
      assert.match(definition.description, /kind:'assistant'/);
      assert.ok(definition.parameters.properties.evidence.items.oneOf.some(branch => branch.properties.kind.const === 'assistant'));
    }
    assert.match(write.description, /kind:'known'/);
    assert.match(write.description, /successfully read in this turn/);
    assert.match(write.description, /cardId/);
    assert.match(write.description, /supporting evidence only/);
    assert.match(feedback.description, /kind:'known'/);
    assert.match(feedback.description, /successfully read in this turn/);
    assert.match(feedback.description, /supporting evidence only/);
    assert.equal(write.isConcurrencySafe(ADD), false);
    assert.equal(feedback.isConcurrencySafe(FEEDBACK), false);

    const exec = {agent: 'synthetic', signal: new AbortController().signal};
    assert.equal(await write.execute(ADD, exec), 'literal receipt text');
    assert.equal(calls[0].name, 'memory_portal_write');
    assert.deepEqual(calls[0].args, ADD);
    assert.equal(calls[0].exec, exec);
    assert.equal(await feedback.execute(FEEDBACK, exec), 'literal receipt text');
    assert.equal(calls[1].name, 'memory_portal_feedback');
    assert.deepEqual(calls[1].args, FEEDBACK);
    assert.equal(calls[1].exec, exec);

    const nonString = activeDefinitions(async () => ({text: 'not a string'}))
      .find(item => item.name === 'memory_portal_write');
    await assert.rejects(nonString.execute(ADD, exec), TypeError);

    const sourceError = Object.assign(new Error('ambiguous_source'), {
      code: 'ambiguous_source',
      hints: [{seq: 1, excerpt: '可以'}],
    });
    const preserve = activeDefinitions(async () => {
      throw sourceError;
    }).find(item => item.name === 'memory_portal_feedback');
    await assert.rejects(preserve.execute(FEEDBACK, exec), error => {
      assert.equal(error, sourceError);
      assert.deepEqual(error.hints, [{seq: 1, excerpt: '可以'}]);
      return true;
    });
  });

  test('verified based only on model analysis is rejected by the real foreground path', async t => {
    const {parseActive} = await loadInput();
    const f = await activeCase(t);
    const addReport = parseActive('memory_portal_write', f.add('personal'));
    const addReceipt = await submitForeground(f, addReport, 'call-add-analysis');
    assert.equal(addReceipt.items[0].local, 'committed');
    const cardId = addReceipt.items[0].cardId;

    const analysisReport = parseActive('memory_portal_feedback', {
      target: {domain: 'personal', cardId},
      verdict: 'verified',
      comment: 'The model believes its own analysis is sufficient.',
      evidence: [{kind: 'user', quote: '可以'}],
    });
    assert.equal(analysisReport.operations[0].basis, 'analysis');
    await assert.rejects(submitForeground(f, analysisReport, 'call-analysis'), {code: 'invalid_source'});
    assert.deepEqual(f.rig.ledger.card(cardId, {includeBlocked: true}).feedbacks, []);

    const executionReport = parseActive('memory_portal_feedback', {
      target: {domain: 'personal', cardId},
      verdict: 'verified',
      comment: 'The completed tool call succeeded.',
      evidence: [{kind: 'tool', ordinal: 1, quote: 'ok: turn 21 checks passed'}],
      basis: 'execution',
    });
    const executionReceipt = await submitForeground(f, executionReport, 'call-execution');
    assert.equal(executionReceipt.items[0].local, 'committed');
  });

  test('path examples are preserved and not rejected as secrets', async t => {
    const {parseActive} = await loadInput();
    const f = await activeCase(t);
    const pathExample = 'Windows C:\\repo\\src\\active\\input.mjs:42 and POSIX /srv/app/src/input.mjs:42; see src/token-store.mjs for locator handling.';
    const report = parseActive('memory_portal_write', {...f.add('personal'), content: pathExample});
    assert.equal(report.operations[0].content, pathExample);
    const receipt = await submitForeground(f, report, 'call-path-example');
    assert.equal(receipt.items[0].local, 'committed');
    const stored = f.rig.ledger.card(receipt.items[0].cardId, {includeBlocked: true});
    assert.equal(stored.content, pathExample);
  });
}
