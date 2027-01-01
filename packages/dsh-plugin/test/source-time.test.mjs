import test from 'node:test';
import assert from 'node:assert/strict';
import {sourceTimeOf, formatUtcTimestamp, annotateSourceDates} from '../src/source-time.mjs';

const direct = observedAt => ({kind: 'user-assertion', observedAt});

test('source range counts duplicates without sorting or following later verification', () => {
  const evidence = Object.freeze([300, 100, 300].map(time => Object.freeze(direct(time))));
  const expected = {firstSourceAt: 100, lastSourceAt: 300, sourceTime: {trust: 'direct', usable: 3, total: 3}};
  assert.deepEqual(sourceTimeOf(evidence), expected);
  assert.deepEqual(sourceTimeOf([...evidence, {kind: 'test-result', observedAt: 500}]), expected);
});

test('unusable times never fall back to a clock; zero remains usable', () => {
  const other = [{kind: 'artifact', observedAt: 8}, {kind: 'test-result', observedAt: 9}];
  assert.deepEqual(sourceTimeOf(other), {firstSourceAt: null, lastSourceAt: null, sourceTime: {trust: 'unknown', usable: 0, total: 0}});
  const bad = [-1, 1.5, 2 ** 53, '2', null, undefined].map(direct);
  assert.deepEqual(sourceTimeOf([...other, ...bad]), {firstSourceAt: null, lastSourceAt: null, sourceTime: {trust: 'unknown', usable: 0, total: 6}});
  assert.deepEqual(sourceTimeOf([direct(3), direct(-1), direct(0)]), {firstSourceAt: 0, lastSourceAt: 3, sourceTime: {trust: 'partial', usable: 2, total: 3}});
});

test('formatUtcTimestamp and annotateSourceDates format real calendar timestamps and skip synthetic low integers', () => {
  const ts = Date.UTC(2023, 4, 27, 17, 40);
  assert.equal(formatUtcTimestamp(ts), '2023-05-27 (Sat) 17:40 UTC');
  assert.equal(formatUtcTimestamp(0), undefined);
  assert.equal(formatUtcTimestamp(1000), undefined);
  assert.equal(formatUtcTimestamp(null), undefined);
  const annotated = annotateSourceDates({
    revision: '1',
    items: [
      {id: 'real', firstSourceAt: ts, lastSourceAt: ts, evidence: [{id: 'e1', observedAt: ts}]},
      {id: 'synthetic', firstSourceAt: 0, lastSourceAt: 2, evidence: [{id: 'e2', observedAt: 2}]},
    ],
  });
  assert.equal(annotated.items[0].firstSourceDate, '2023-05-27 (Sat) 17:40 UTC');
  assert.equal(annotated.items[0].lastSourceDate, '2023-05-27 (Sat) 17:40 UTC');
  assert.equal(annotated.items[0].evidence[0].observedDate, '2023-05-27 (Sat) 17:40 UTC');
  assert.equal(Object.hasOwn(annotated.items[1], 'firstSourceDate'), false);
  assert.equal(Object.hasOwn(annotated.items[1], 'lastSourceDate'), false);
  assert.equal(Object.hasOwn(annotated.items[1].evidence[0], 'observedDate'), false);
});
