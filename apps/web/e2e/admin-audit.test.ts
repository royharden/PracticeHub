import { readFileSync } from 'node:fs';

import { AxeBuilder } from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';

// V1-08: the administrator switches document filing off and on, and reads the audit page.
// Runs against an app started with `local:staff --activation-admin`. No server is opened here:
// the runtime owner supplies the admitted address and the launch's administrator cookie file.
const target = process.env['PH_STAFF_JOURNEY_URL'];
const cookieFile = process.env['PH_ACTIVATION_ADMIN_COOKIE_FILE'];
if (target === undefined || !/^http:\/\/127\.0\.0\.1:2\d{4}$/.test(target) || !cookieFile) {
  throw new Error(
    'PH_STAFF_JOURNEY_URL (loopback origin) and PH_ACTIVATION_ADMIN_COOKIE_FILE are required; this test opens no server.',
  );
}
const consolePath = '/api/activation-admin/console';
// The audit page is a shell page (feature mount `audit-log`). Its steps below need the V1-02
// shell: the administrator's connection there is not built yet, so they are unproven until then.
const auditPath = '/audit';
const auditEntriesPath = '/api/audit-log/entries';

function intakeRow(admin: Page) {
  return admin
    .getByRole('row')
    .filter({ has: admin.getByRole('rowheader', { name: 'documents.intake', exact: true }) });
}

/** Request one transition from the matrix and wait for the refreshed state. */
async function switchTo(admin: Page, state: 'simulated' | 'scaffolded') {
  const row = intakeRow(admin);
  await row.getByLabel('Target state').selectOption(state);
  if (state === 'simulated') {
    await row.getByLabel('Evidence IDs', { exact: true }).fill('receipt-current');
    await row.getByLabel('Approval IDs', { exact: true }).fill('approval-architecture');
  }
  await row.getByRole('button', { name: 'Request transition', exact: true }).click();
  await expect(row.locator('[data-current-state]')).toHaveText(state);
}

async function file(staff: Page) {
  const [response] = await Promise.all([
    staff.waitForResponse('**/api/file'),
    staff.getByRole('button', { name: 'File document', exact: true }).click(),
  ]);
  return response.status();
}

test('capability off refuses filing, on again files, the audit page shows both, staff is refused', async ({
  browser,
  page: staff,
}) => {
  const { cookie } = JSON.parse(readFileSync(cookieFile, 'utf8')) as { cookie: string };
  const adminContext = await browser.newContext();
  await adminContext.addCookies([{ name: 'ph_activation_admin', value: cookie, url: target }]);
  const admin = await adminContext.newPage();
  await admin.goto(target + consolePath);
  await expect(admin.locator('#activation-status')).toHaveText('Activation matrix loaded.');
  // A fresh administrator launch starts switched off; switch on first so "off" is a real change.
  if ((await intakeRow(admin).locator('[data-current-state]').innerText()) === 'scaffolded')
    await switchTo(admin, 'simulated');

  // Ordinary staff: connect and submit an intake, ready to file.
  await staff.goto(target);
  const [session] = await Promise.all([
    staff.waitForResponse('**/api/session'),
    staff.getByRole('button', { name: 'Connect synthetic staff session', exact: true }).click(),
  ]);
  const { status } = (await session.json()) as { status: { actorRef: string } };
  await staff.getByRole('checkbox', { name: 'Collection consent recorded' }).check();
  await staff.getByRole('button', { name: 'Submit intake', exact: true }).click();
  await expect(staff.getByRole('status')).toContainText('Intake submitted');

  // Off: filing is refused.
  await switchTo(admin, 'scaffolded');
  expect(await file(staff)).toBe(403);
  await expect(staff.getByRole('alert')).toContainText(
    'The operation was refused by the workflow safeguards.',
  );

  // On again: the same document files.
  await switchTo(admin, 'simulated');
  expect(await file(staff)).toBe(200);
  await expect(staff.getByRole('status')).toContainText('filing confirmed');

  // The audit page lists both and who did them.
  await admin.goto(target + auditPath);
  const entries = admin.getByRole('region', { name: 'Audit entries' }).getByRole('row');
  await expect(admin.getByRole('status').last()).toHaveText('Audit trail loaded.');
  await expect(
    entries.filter({ hasText: 'capability-check' }).filter({ hasText: status.actorRef }).first(),
  ).toContainText('deny');
  await expect(entries.filter({ hasText: 'document-filed' }).first()).toContainText('allow');
  expect(
    await entries.filter({ hasText: 'capability-transition-recorded' }).count(),
  ).toBeGreaterThanOrEqual(2);
  const { violations } = await new AxeBuilder({ page: admin }).analyze();
  expect(violations.map((violation) => violation.id)).toEqual([]);

  // Filter by the filed patient: the filing stays, rows about no patient go.
  const patient = admin.getByLabel('Patient');
  const filed = await patient.locator('option').nth(1).getAttribute('value');
  await patient.selectOption(filed);
  await expect(entries.filter({ hasText: 'document-filed' }).first()).toBeVisible();
  await expect(entries.filter({ hasText: 'capability-check' })).toHaveCount(0);
  await admin.getByRole('button', { name: 'Refresh audit trail', exact: true }).focus();
  await admin.keyboard.press('Enter');
  await expect(admin.getByRole('status').last()).toHaveText('Audit trail loaded.');

  // The ordinary staff session holds no administrator cookie, and is not the administrator.
  expect((await staff.request.get(target + consolePath)).status()).toBe(401);
  expect((await staff.request.get(target + auditEntriesPath)).status()).toBe(403);
  await adminContext.close();
});
