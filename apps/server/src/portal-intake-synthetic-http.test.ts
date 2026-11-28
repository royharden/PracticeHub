import { expect, it } from 'vitest';

import { harness } from './portal-intake-synthetic-http.fixture.js';

async function status(response: Response, code: number) {
  expect(response.status).toBe(code);
  expect(response.headers.get('cache-control')).toBe('private, no-store');
  expect(response.headers.get('vary')).toBe('Cookie');
  if (code !== 200) expect(await response.text()).toBe('');
}
it('rechecks the member cookie, principal, device and idle state, and denies a different patient', async () => {
  const { get, row, audits } = harness();
  await status(await get('ph_staff=synthetic-member-binding'), 401);
  await status(await get('ph_member=unknown'), 401);
  await status(await get(undefined, 'another-patient'), 403);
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
