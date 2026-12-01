import assert from 'node:assert/strict';
import test from 'node:test';

import { selectFixture } from './report-fixture.mjs';

function fixtureReport() {
  const attachment = {
    name: 'capability-filing-refusal',
    body: Buffer.from(JSON.stringify({ documentId: 'test-document' })).toString('base64'),
  };
  const result = { status: 'passed', retry: 0, attachments: [attachment] };
  const attempt = { expectedStatus: 'passed', status: 'expected', results: [result] };
  const spec = {
    file: 'staff-journey.test.ts',
    title: 'capability refused at filing leaves the document unfiled and audits the denial',
    tests: [attempt],
  };
  const other = structuredClone(spec);
  other.title = 'unrelated passing case';
  other.tests[0].results[0].attachments = [];
  return { report: { suites: [{ specs: [spec, other] }] }, spec, attempt, result, other };
}

test('selects the canonical passing fixture among unrelated cases', () => {
  const { report } = fixtureReport();
  assert.deepEqual(selectFixture(report, 'denied'), { documentId: 'test-document' });
});

test('refuses an attachment moved to another passing spec', () => {
  const { report, result, other } = fixtureReport();
  other.tests[0].results[0].attachments = result.attachments.splice(0);
  assert.throws(() => selectFixture(report, 'denied'), /belong to the canonical fixture/);
});

for (const [description, mutate] of [
  [
    'wrong file',
    ({ spec }) => {
      spec.file = 'other.test.ts';
    },
  ],
  [
    'wrong title',
    ({ spec }) => {
      spec.title = 'other';
    },
  ],
  [
    'expected failure',
    ({ attempt }) => {
      attempt.expectedStatus = 'failed';
    },
  ],
  [
    'unexpected outcome',
    ({ attempt }) => {
      attempt.status = 'unexpected';
    },
  ],
  [
    'skipped result',
    ({ result }) => {
      result.status = 'skipped';
    },
  ],
  [
    'retry',
    ({ result }) => {
      result.retry = 1;
    },
  ],
  ['multiple results', ({ attempt, result }) => attempt.results.push(structuredClone(result))],
  [
    'duplicate attachment',
    ({ result }) => result.attachments.push(structuredClone(result.attachments[0])),
  ],
]) {
  test(`refuses ${description}`, () => {
    const fixture = fixtureReport();
    mutate(fixture);
    assert.throws(() => selectFixture(fixture.report, 'denied'), assert.AssertionError);
  });
}
