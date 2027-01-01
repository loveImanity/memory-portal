import {test} from 'node:test';
import assert from 'node:assert/strict';
import {setImmediate as settle} from 'node:timers/promises';

class Element {
  constructor(tag = '') { this.tag = tag; this.children = []; this.attributes = new Map(); }
  replaceChildren(...children) { this.children = children; }
  append(...children) { this.children.push(...children); }
  setAttribute(key, value) { this.attributes.set(key, value); }
  querySelectorAll(tag) { return this.children.flatMap(child => [...(child.tag === tag ? [child] : []), ...child.querySelectorAll(tag)]); }
  querySelector(tag) { return this.querySelectorAll(tag)[0]; }
}

const projects = [{teamId: 'synthetic', projectId: 'a', role: 'contributor'}, {teamId: 'synthetic', projectId: 'b', role: 'reader'}];
const evidence = {evidenceId: 'e1', sourceKind: 'user_assertion', observedAt: 1, excerpt: '<i>Synthetic evidence</i>'};
const card = {
  cardId: 'same-id',
  shareScope: 'shareable',
  kind: 'pitfall',
  title: '<b>Synthetic title</b>',
  content: '<i>Synthetic text</i>',
  revision: 1,
  applicability: '<i>Scope</i>',
  pitfall: {symptom: '<x>Symptom</x>', cause: '<x>Cause</x>', resolution: '<x>Resolution</x>', verification: '<x>Verification</x>'},
  evidence: [evidence],
  feedbacks: [{feedbackId: 'fb1', actorType: 'human', actorId: 'rev', verdict: 'support', basis: 'user', comment: 'Initial feedback'}],
  relations: [],
  hasRefutation: false,
};
const prompt = '请在左侧选择一条记忆';

async function fixture(t) {
  const originals = {document: globalThis.document, window: globalThis.window, fetch: globalThis.fetch};
  t.after(() => Object.assign(globalThis, originals));
  const elements = new Map();
  const get = id => {
    if (!elements.has(id)) elements.set(id, new Element());
    return elements.get(id);
  };
  globalThis.document = {getElementById: get, createElement: tag => new Element(tag)};
  globalThis.window = {confirm: () => true};
  const listRequests = [];
  const feedbackRequests = [];
  let blocked = false;
  let finishToggle;
  let finishDetail;
  let delayDetail = false;
  let version = 0;
  get('status').value = 'all';
  globalThis.fetch = async (path, options) => {
    const input = options.body && JSON.parse(options.body);
    let result;
    switch (path) {
      case '/admin/api/projects': result = projects; break;
      case '/admin/api/list': {
        listRequests.push(input);
        assert.equal(input.pageSize, 20);
        const isBlocked = input.projectId === 'a' && blocked;
        const matches = input.query !== 'missing' && (input.status === 'all' || input.status === (isBlocked ? 'blocked' : 'normal'));
        const total = !matches ? 0 : (input.projectId === 'a' ? 21 : 1);
        const items = !matches ? [] : input.page === 1
          ? [{cardId: card.cardId, title: card.title, shareScope: 'shareable', blocked: isBlocked, stateVersion: version, revision: 1}]
          : [{cardId: 'second-page', title: 'Page two', shareScope: 'shareable', blocked: false, stateVersion: 0, revision: 1}];
        result = {items, total};
        break;
      }
      case '/admin/api/detail': {
        const inA = input.projectId === 'a';
        result = {card: {...card, cardId: input.cardId}, blocked: inA && blocked, stateVersion: inA ? version : 0, audit: [], feedbackAudit: []};
        if (delayDetail) await new Promise(resolve => { finishDetail = resolve; });
        break;
      }
      case '/admin/api/visibility': {
        assert.deepEqual(input, {teamId: 'synthetic', projectId: 'a', cardId: card.cardId, blocked: !blocked, expectedStateVersion: version});
        const conflict = await new Promise(resolve => { finishToggle = conflict => { blocked = input.blocked; version++; resolve(conflict); }; });
        if (conflict) return {ok: false, status: 409, json: async () => ({ok: false, error: {code: 'state_version_conflict'}})};
        result = {blocked, stateVersion: version, audit: []};
        break;
      }
      case '/admin/api/feedback': {
        feedbackRequests.push(input);
        result = {feedback: {...input, actorType: 'human', actorId: 'contributor'}, audit: [], revision: 2};
        break;
      }
      default: assert.fail(`Unexpected request: ${path}`);
    }
    return {ok: true, status: 200, json: async () => ({ok: true, result})};
  };
  await import(`../src/admin-ui/app.mjs?test=${encodeURIComponent(t.name)}`);
  await settle();
  return {
    get,
    listRequests,
    feedbackRequests,
    detail: get('detail'),
    row: () => get('cards').querySelector('button'),
    select: async index => { get('project').value = String(index); get('project').onchange(); await settle(); },
    clickRow: async () => { get('cards').querySelector('button').onclick(); await settle(); },
    completeToggle: async conflict => { finishToggle(conflict); await settle(); },
    delayDetail: () => { delayDetail = true; },
    completeDetail: async () => { finishDetail(); await settle(); },
  };
}

test('detail displays literal v4 content, shareScope, evidence, feedbacks and pitfall values', async t => {
  const {detail, row, clickRow, feedbackRequests} = await fixture(t);
  assert.equal(detail.children[0].textContent, prompt);
  assert.equal(row().textContent, `${card.title} · 正常`);
  await clickRow();
  assert.equal(detail.querySelector('h2').textContent, card.title);
  assert.ok(detail.querySelectorAll('p').some(node => node.textContent === card.content));
  assert.ok(detail.querySelectorAll('p').some(node => node.textContent.includes('共享范围 shareable')));
  assert.deepEqual(detail.querySelectorAll('dd').map(node => node.textContent), [card.kind, card.applicability, ...Object.values(card.pitfall)]);
  assert.ok(detail.querySelectorAll('li').some(node => node.textContent === `${evidence.sourceKind} · ${evidence.excerpt}`));
  assert.ok(detail.querySelectorAll('li').some(node => node.textContent.includes('Initial feedback')));
  // Contributor gets feedback form (no body edit inputs).
  const form = detail.querySelector('form');
  assert.ok(form);
  const textarea = form.querySelector('textarea');
  textarea.value = 'Checked in review';
  const [verdictSelect, basisSelect] = form.querySelectorAll('select');
  verdictSelect.value = 'verified';
  basisSelect.value = 'user';
  form.onsubmit({preventDefault() {}});
  await settle();
  assert.equal(feedbackRequests.length, 1);
  assert.equal(feedbackRequests[0].verdict, 'verified');
  assert.equal(feedbackRequests[0].comment, 'Checked in review');
});

test('filtering and paging retain selection only while the same ID remains on the page', async t => {
  const {get, detail, row, clickRow} = await fixture(t);
  const filter = async status => { get('status').value = status; get('status').onchange(); await settle(); };
  await clickRow();
  await filter('normal');
  assert.equal(row().attributes.get('aria-pressed'), 'true');
  assert.equal(detail.querySelector('h2').textContent, card.title);
  assert.equal(get('next').disabled, false);
  get('next').onclick();
  await settle();
  assert.equal(row().textContent, 'Page two · 正常');
  assert.equal(row().attributes.get('aria-pressed'), 'false');
  assert.equal(detail.children[0].textContent, prompt);
  get('prev').onclick();
  await settle();
  assert.equal(row().attributes.get('aria-pressed'), 'false');
  await clickRow();
  await filter('blocked');
  assert.equal(row(), undefined);
  assert.equal(detail.children[0].textContent, prompt);
});

test('a pending toggle refreshes only its own project and readers get no toggle or feedback form', async t => {
  const {detail, row, select, clickRow, listRequests, completeToggle} = await fixture(t);
  await clickRow();
  detail.querySelector('button').onclick();
  await select(1);
  assert.equal(detail.children[0].textContent, prompt);
  await clickRow();
  assert.equal(detail.querySelector('button'), undefined);
  assert.equal(detail.querySelector('form'), undefined);
  await select(0);
  await clickRow();
  assert.match(row().textContent, /正常/);
  assert.equal(detail.querySelector('button').disabled, true);
  await completeToggle();
  assert.match(row().textContent, /已屏蔽/);
  assert.equal(detail.querySelector('button').textContent, '取消屏蔽');
  assert.equal(detail.querySelector('button').disabled, false);

  detail.querySelector('button').onclick();
  await select(1);
  await clickRow();
  const requestsBeforeFinish = listRequests.length;
  await completeToggle();
  assert.equal(listRequests.length, requestsBeforeFinish);
  assert.match(row().textContent, /正常/);
  assert.equal(detail.querySelector('button'), undefined);
});

test('late detail cannot reselect a card after a search removes its row', async t => {
  const {get, detail, row, clickRow, delayDetail, completeDetail} = await fixture(t);
  delayDetail();
  await clickRow();
  get('query').value = 'missing';
  get('search').onsubmit({preventDefault() {}});
  await settle();
  await completeDetail();
  assert.equal(row(), undefined);
  assert.equal(detail.children[0].textContent, prompt);
});

test('a toggle conflict refreshes the list and clears a selection no longer matching the filter', async t => {
  const {get, detail, row, clickRow, completeToggle} = await fixture(t);
  get('status').value = 'normal';
  get('status').onchange();
  await settle();
  await clickRow();
  detail.querySelector('button').onclick();
  await completeToggle(true);
  assert.match(get('notice').textContent, /已被其他人修改/);
  assert.equal(row(), undefined);
  assert.equal(detail.children[0].textContent, prompt);
});
