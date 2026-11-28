import { expect, it } from 'vitest';

import { harness } from './portal-intake-synthetic-http.fixture.js';

async function status(response: Response, code: number) {
  expect(response.status).toBe(code);
  expect(response.headers.get('cache-control')).toBe('private, no-store');
  expect(response.headers.get('vary')).toBe('Cookie');
  if (code !== 200) expect(await response.text()).toBe('');
}
it('rechecks the member cookie, principal, device and idle state without an audit row', async () => {
  const { get, row, audits } = harness();
  await status(await get('ph_staff=synthetic-member-binding'), 401);
  await status(await get('ph_member=unknown'), 401);
  row.device_status = 'revoked';
  await status(await get(), 401);
  row.device_status = 'active';
  row.last_activity_at = '2026-09-12T09:00:00Z';
  await status(await get(), 401);
  row.last_activity_at = '2026-09-12T10:00:00Z';
  row.principal = 'staff';
  await status(await get(), 401);
  expect(audits).toHaveLength(0);
});
it('returns only current allowed proxy HTML and appends six denial audits after a change of scope', async () => {
  const { get, current, audits, patient } = harness();
  const allowed = await get();
  await status(allowed, 200);
  expect((await allowed.text()).match(/<li>.*?<\/li>/g)).toEqual([
    '<li>location</li>',
    '<li>service interest</li>',
  ]);
  const first = audits.length;
  current.authority = {
    ...current.authority,
    version: 2,
    scope: [{ segment: 'scheduling', actions: ['edit'] }],
  };
  await status(await get(), 403);
  const refusals = audits.slice(first);
  expect(refusals).toHaveLength(6);
  expect(refusals.every((row) => row[6] === patient && row[7] === 'deny')).toBe(true);
});
it('returns a no-store patient RTL page and denies withdrawn consent', async () => {
  const { get, row, patient, current } = harness();
  row.person_id = patient;
  row.device_person_id = patient;
  const result = await get();
  await status(result, 200);
  const html = await result.text();
  expect(html).toContain('lang="ar" dir="rtl"');
  expect(html).toContain('href="#main-content"');
  expect(html).toContain('<main id="main-content" tabindex="-1"');
  expect(html).toContain('<h1>Accessible intake</h1>');
  expect(html).toContain('<p role="status">intake ready</p>');
  current.consent = 'collection-consent-declined';
  await status(await get(), 403);
});

it.each(['staff', 'non-synthetic portal'])(
  'refuses an otherwise valid %s session before any activity write',
  async (scenario) => {
    const { get, row, activityUpdates, audits } = harness();
    if (scenario === 'staff') {
      Object.assign(row, {
        principal: 'staff',
        assurance: 'aal2',
        staff_account_id: 'staff-synthetic',
        staff_status: 'active',
        staff_person_id: row.person_id,
      });
    } else {
      row.synthetic = false;
    }
    await status(await get(), 401);
    expect(activityUpdates).toHaveLength(0);
    expect(audits).toHaveLength(0);
  },
);

// what_bug_this_catches: a signed-in member walking other patients' ids left no trace.
it('writes exactly one deny row when a signed-in member is refused at the lookup or consent step', async () => {
  const { get, handle, origin, current, audits } = harness();
  await status(await get(undefined, 'another-patient'), 403);
  expect(audits).toHaveLength(1);
  current.consent = 'collection-consent-declined';
  await status(await get(), 403);
  expect(audits).toHaveLength(2);
  for (const [index, code] of [
    'intake-not-governed-by-requested-patient',
    'collection-consent-not-granted',
  ].entries()) {
    const row = JSON.stringify(audits[index]);
    expect(row).toContain('"access"');
    expect(row).toContain('"portal-intake-view"');
    expect(row).toContain('"deny"');
    // The actor is the signed-in session's own person.
    expect(audits[index]).toContain('synthetic-portal:np-guardian');
    expect(row).toContain(code);
    // The requested patient id is not recorded.
    expect(row).not.toContain('another-patient');
  }
  // An unauthenticated request for the same thing still writes nothing.
  await status(await get('ph_member=unknown', 'another-patient'), 401);
  expect(audits).toHaveLength(2);
  // A malformed request from the signed-in member (an extra parameter) is a 400 with no row.
  await status(
    await handle(
      new Request(origin + '/member/intake?intake=x&patient=another-patient&extra=1', {
        headers: { cookie: 'ph_member=synthetic-member-binding' },
      }),
    ),
    400,
  );
  expect(audits).toHaveLength(2);
});

// what_bug_this_catches: a signed-in member refused later in the handler left no trace.
it('writes one deny row with its own code when the presentation or the authority row refuses', async () => {
  const { get, current, audits, faults } = harness();
  faults.presentation = true;
  await status(await get(), 403);
  faults.presentation = false;
  current.authority = { ...current.authority, tenantId: 'other-synthetic' };
  await status(await get(), 403);
  expect(audits).toHaveLength(2);
  for (const [index, code] of [
    'presentation-not-available',
    'authority-record-mismatch',
  ].entries()) {
    expect(audits[index]).toContain('synthetic-portal:np-guardian');
    expect(audits[index]).toContain('access');
    expect(audits[index]).toContain('portal-intake-view');
    expect(audits[index]).toContain('deny');
    expect(JSON.stringify(audits[index])).toContain(code);
  }
  // Not signed in, or malformed: still nothing.
  await status(await get('ph_member=unknown'), 401);
  await status(await get(undefined, 'Not-An-Id'), 400);
  expect(audits).toHaveLength(2);
});

// what_bug_this_catches: a refusal answered as 403 although its audit row could not be written.
it('answers 500 and keeps no row when the deny row cannot be written', async () => {
  const { get, audits, faults } = harness();
  faults.auditInsert = true;
  await status(await get(undefined, 'another-patient'), 500);
  faults.presentation = true;
  await status(await get(), 500);
  expect(audits).toHaveLength(0);
});

// what_bug_this_catches: a capability refusal answered 403 after its transaction rolled back,
// leaving no record of the decision.
it('records a capability denial in its own transaction before answering 403', async () => {
  const { get, audits, faults } = harness();
  faults.scaffolded = true;
  await status(await get(), 403);
  expect(audits).toHaveLength(1);
  expect(audits[0]).toContain('authority-decision');
  expect(audits[0]).toContain('deny');
  expect(audits[0]).toContain('synthetic-portal:np-guardian');
  expect(JSON.stringify(audits[0])).toContain('portal.intake');
  faults.auditInsert = true;
  await status(await get(), 500);
  expect(audits).toHaveLength(1);
});
