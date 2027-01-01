import assert from 'node:assert/strict';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import {withNative} from './learning-native.mjs';

const identifier = 'OrchidRelay827';
const answer = `离线归档建议先试用 ${identifier}，尚未验证兼容性。`;
const preference = '我偏好离线工具';
const suggestion = {
  action: 'add', shareScope: 'personal', kind: 'fact', sourceType: 'agent_observation',
  title: '离线归档候选工具', applicability: '离线归档',
  content: `助手曾建议试用 ${identifier} 做离线归档，兼容性待验证。`,
};
const query = {domain: 'personal', query: '离线归档', view: 'full'};
const idleMs = 5000;

function* respond(text, name, args, id = name) {
  if (text) {
    yield {type: 'block-start', index: 0, blockType: 'text'};
    yield {type: 'text-delta', index: 0, text};
    yield {type: 'block-end', index: 0, block: {type: 'text', text}};
  }
  if (name) {
    const index = text ? 1 : 0;
    const json = JSON.stringify(args);
    yield {type: 'block-start', index, blockType: 'tool-call'};
    yield {type: 'tool-call-delta', index, id, name, argumentsDelta: json};
    yield {type: 'block-end', index, block: {type: 'tool-call', id, name, arguments: json}};
  }
  yield {type: 'finish', reason: {kind: name ? 'tool-calls' : 'stop'}};
}

function text(message) {
  return typeof message.content === 'string' ? message.content : message.content.map(b => b.text).join('');
}

async function anotherAgent(native, sessionId, agentPreset) {
  const registry = native.ctx.workspaceRegistry;
  const workspace = registry.get(native.workspaceId);
  workspace.sessionIds.push(sessionId);
  registry.list = () => [workspace];
  const {agent} = await native.ctx.agents.create({sessionId, meta: {cwd: native.dir, agentPreset},
    agentOptions: {provider: 'portal-fixture', model: 'fixture-chat'}});
  assert.notEqual(agent.session.id, native.session.id);
  assert.equal(agent.session.header.agentPreset, agentPreset);
  return agent;
}

async function send(agent, prompt) {
  agent.followup({id: 'prompt', role: 'user', source: {kind: 'user'}, content: [{type: 'text', text: prompt}]});
  await agent.whenIdle();
  const events = await agent.session.readEvents(0);
  assert.equal(events.find(e => e.type === 'turn/end')?.data.reason.kind, 'completed');
  return events;
}

async function exercise(t, {active = true, review = true, privateMode = false, front, empty}) {
  const reviews = [];
  let step = 0;
  let recalling = false;
  async function* stream(request) {
    const tools = request.tools.map(tool => tool.name ?? tool.definition.name);
    if (tools.includes('submit_review')) {
      const raw = text(request.messages.find(m => m.role === 'user'));
      const {input} = JSON.parse(raw.slice(raw.indexOf('{')));
      reviews.push(input);
      const event = input.turns[0].events.find(e => e.role === 'assistant' && JSON.stringify(e).includes(identifier));
      const recorded = input.writtenCards.some(card => card.content.includes(identifier));
      const operations = event && !recorded ? [{...suggestion, evidence: [event.ref]}] : [];
      yield* respond(null, 'submit_review', {operations, summary: operations.length ? '补记助手建议' : '无需补充'});
      return;
    }
    if (recalling) {
      const results = request.messages.filter(m => m.role === 'tool');
      if (!results.length) yield* respond(null, 'memory_portal_search', query, 'recall');
      else if (results.length === 1) {
        const hit = JSON.parse(text(results[0])).items.find(c => c.content === suggestion.content);
        yield* respond(null, 'memory_portal_source', {
          domain: 'personal', cardId: hit.cardId, revision: hit.revision, sourceRef: hit.evidence[0].ref,
        }, 'source');
      } else yield* respond('查询结束。');
      return;
    }
    assert.equal(tools.includes('memory_portal_write'), active && !privateMode);
    assert.equal(tools.includes('memory_portal_feedback'), active && !privateMode);
    step++;
    if (step === 1 && front === 'preference') {
      yield* respond('正在比较 DRAFT_ONLY。', 'memory_portal_write', {
        action: 'add', shareScope: 'personal', kind: 'preference', sourceType: 'user_assertion',
        title: '工具偏好', applicability: '工具选择', content: preference, evidence: [{kind: 'user', quote: preference}],
      });
    } else if (step === 1 && front === 'complete') {
      yield* respond(answer, 'memory_portal_search', query, 'prior-search');
    } else if (step === 2 && front === 'complete') {
      yield* respond(null, 'memory_portal_write', {...suggestion, evidence: [{kind: 'assistant', quote: identifier}]});
    } else {
      yield* respond(empty ?? (front === 'complete' ? '建议如上。' : answer));
    }
  }
  const config = {originalTool: true, activeLearning: {enabled: active}, review: {enabled: review, idleMs, fallbackMs: idleMs, minIntervalMs: idleMs}};
  await withNative(t, {stream, config}, async native => {
    const agent = privateMode ? await anotherAgent(native, 'private', 'memory-portal-incognito') : native.agent;
    const events = await send(agent, empty ? '你好，请复述这句话，不要记忆。' :
      `${front === 'preference' ? preference + '。' : ''}推荐一款离线归档工具。`);
    using db = new DatabaseSync(join(native.dataDir, 'personal.sqlite'), {readOnly: true});
    const writes = events.filter(e => e.type === 'tool/call' && e.data.name === 'memory_portal_write');
    assert.equal(writes.length, front ? 1 : 0);
    let foregroundId;
    if (front) {
      const result = events.find(e => e.type === 'tool/result' && e.data.message.toolCallId === writes[0].data.callId);
      assert.ok(!result.data.message.isError, text(result.data.message));
      const {items} = JSON.parse(text(result.data.message));
      assert.equal(items[0].local, 'committed');
      foregroundId = items[0].cardId;
      assert.ok(foregroundId);
    }
    const auto = review && !privateMode;
    const tasks = db.prepare('SELECT state, trigger FROM tasks');
    if (auto) {
      const deadline = Date.now() + 15000;
      while (!tasks.all().some(task => task.state !== 'running') && Date.now() < deadline) await delay(50);
      assert.deepEqual(tasks.all().map(row => [row.trigger, row.state]), [['auto', 'succeeded']]);
    } else await delay(idleMs + 600);
    assert.equal(tasks.all().length, Number(auto));
    assert.equal(reviews.length, Number(auto));
    assert.equal(native.wire.filter(r => r.kind === 'model').length, (front === 'complete' ? 3 : front ? 2 : 1) + Number(auto));
    const cards = db.prepare('SELECT * FROM cards').all();
    if (!auto && !front) assert.equal(db.prepare('SELECT COUNT(*) AS count FROM attempts').get().count, 0);
    if (front) assert.equal(cards.find(c => c.card_id === foregroundId)?.content,
      front === 'complete' ? suggestion.content : preference);
    const expected = !empty && (auto || front === 'complete');
    assert.equal(cards.length, Number(expected) + Number(front === 'preference'));
    if (auto) {
      const {turns, writes, writtenCards} = reviews[0];
      assert.equal(writes.length, Number(Boolean(front)));
      if (front) assert.deepEqual(writes[0].cardRefs, [writtenCards[0].cardRef]);
      assert.deepEqual(writtenCards.map(c => c.content), front ? [front === 'complete' ? suggestion.content : preference] : []);
      const replies = turns[0].events.filter(e => e.role === 'assistant');
      assert.equal(replies.length, 1);
      assert.match(replies[0].ref, /^A\d+$/);
      assert.ok(JSON.stringify(replies[0]).includes(empty ?? (front === 'complete' ? '建议如上。' : answer)));
      assert.doesNotMatch(JSON.stringify(reviews[0]), /DRAFT_ONLY/);
    }
    if (!expected) return;
    const original = events.find(e => e.type === 'assistant/message' && text(e.data.message) === answer);
    assert.ok(original);
    if (front === 'complete') assert.ok(original.seq < writes[0].seq);
    const card = cards.find(c => c.content === suggestion.content);
    assert.equal(card?.source_type, 'agent_observation');
    const evidence = db.prepare(`SELECT o.session_id, o.seq, o.role, e.excerpt, e.source_kind, e.evidence_id
      FROM card_evidence c JOIN evidence e USING(evidence_id) JOIN evidence_origins o USING(evidence_id)
      WHERE c.card_id = ?`).all(card.card_id);
    assert.equal(evidence.length, 1);
    const {evidence_id, ...origin} = evidence[0];
    assert.deepEqual(origin, {session_id: agent.session.id, seq: original.seq, role: 'assistant',
      excerpt: answer, source_kind: 'agent_observation'});
    recalling = true;
    const reader = await anotherAgent(native, 'reader');
    const recall = await send(reader, '上次的离线归档建议是什么？');
    const result = recall.find(e => e.type === 'tool/result' && e.data.message.toolCallId === 'recall');
    const hit = JSON.parse(text(result.data.message)).items.find(c => c.cardId === card.card_id);
    assert.equal(hit?.content, suggestion.content);
    const source = recall.find(e => e.type === 'tool/result' && e.data.message.toolCallId === 'source');
    assert.ok(source);
    const body = text(source.data.message);
    assert.match(body, /original-turn/);
    assert.ok(body.includes(answer));
    assert.ok(JSON.parse(body).output.messages.some(m => m.seq === original.seq && m.role === 'assistant' && m.text === answer));
    t.diagnostic(`${origin.session_id} assistant/message#${original.seq} -> ${evidence_id} -> ${hit.cardId} -> reader: ${hit.content}`);
  });
}

if (process.env.MP_ASSISTANT_CASES === 'review') {
  test('auto: identifier only in final answer', t => exercise(t, {}));
  test('auto: supplement only the missing recommendation', t => exercise(t, {front: 'preference'}));
  test('auto: no duplicate after complete assistant write', t => exercise(t, {front: 'complete'}));
  test('auto: greeting, repetition and opt-out allow empty submission', t => exercise(t, {empty: '你好，请复述这句话，不要记忆。'}));
} else {
  test('foreground only: assistant evidence survives session change', t => exercise(t, {review: false, front: 'complete'}));
  test('review only: assistant evidence survives session change', t => exercise(t, {active: false}));
  test('both off: no automatic task or write', t => exercise(t, {active: false, review: false}));
  test('incognito overrides both enabled switches', t => exercise(t, {privateMode: true}));
}
