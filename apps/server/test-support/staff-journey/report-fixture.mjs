import assert from 'node:assert/strict';

const cases = new Map([
  [
    'signed',
    {
      title: 'served synthetic staff intake, filing, signing and authoritative readback',
      attachment: 'normal-signed-intake',
    },
  ],
  [
    'denied',
    {
      title: 'capability refused at filing leaves the document unfiled and audits the denial',
      attachment: 'capability-filing-refusal',
    },
  ],
]);

function allSpecs(suites) {
  return suites.flatMap(({ specs, suites: children }) => [
    ...(specs ?? []),
    ...allSpecs(children ?? []),
  ]);
}

export function selectFixture(report, mode) {
  const fixture = cases.get(mode);
  assert(fixture, 'Choose signed or denied');
  const specs = allSpecs(report.suites);
  const matches = specs.filter(
    (spec) => spec.file === 'staff-journey.test.ts' && spec.title === fixture.title,
  );
  assert.equal(matches.length, 1, 'Expected one canonical staff journey spec');
  const [{ tests }] = matches;
  assert.equal(tests.length, 1, 'Expected one fixture test');
  const [test] = tests;
  assert.equal(test.expectedStatus, 'passed');
  assert.equal(test.status, 'expected');
  assert.equal(test.results.length, 1, 'Expected one fixture attempt');
  const [result] = test.results;
  assert.equal(result.status, 'passed');
  assert.equal(result.retry, 0);

  const named = specs.flatMap((spec) =>
    spec.tests.flatMap((test) =>
      test.results.flatMap((result) =>
        result.attachments.filter(({ name }) => name === fixture.attachment),
      ),
    ),
  );
  assert.equal(named.length, 1, 'Expected one fixture attachment in the report');
  const [attachment] = named;
  assert(
    result.attachments.includes(attachment),
    'Attachment must belong to the canonical fixture',
  );
  return JSON.parse(Buffer.from(attachment.body, 'base64').toString('utf8'));
}
