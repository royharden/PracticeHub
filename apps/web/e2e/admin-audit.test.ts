import { AxeBuilder } from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';

// V1-08: the administrator switches document filing off and on, and reads the audit page.
// Runs against an app started with the administrator enrolled (`pnpm demo:start`). No server is
// opened here: the runtime owner supplies the admitted address.
const target = process.env['PH_STAFF_JOURNEY_URL'];
if (target === undefined || !/^http:\/\/127\.0\.0\.1:2\d{4}$/.test(target)) {
  throw new Error('An admitted PH_STAFF_JOURNEY_URL loopback origin is required.');
}
const consolePath = '/api/activation-admin/console';
const auditPath = '/audit';
const auditEntriesPath = '/api/audit-log/entries';

/** Connect on the home page: a browser context holds one connection, the last door clicked. */
async function enter(page: Page, door: string) {
  await page.goto(target as string);
  const button = page.getByRole('button', { name: door, exact: true });
  await button.click();
  await expect(button).toHaveAttribute('aria-pressed', 'true');
  await expect(page.getByRole('banner')).toContainText(door);
}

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
  const adminContext = await browser.newContext();
  const admin = await adminContext.newPage();
  await enter(admin, 'Administrator');
  await admin.goto(target + consolePath);
  await expect(admin.locator('#activation-status')).toHaveText('Activation matrix loaded.');
  // A fresh administrator launch starts switched off; switch on first so "off" is a real change.
  if ((await intakeRow(admin).locator('[data-current-state]').innerText()) === 'scaffolded')
    await switchTo(admin, 'simulated');

  // Ordinary staff: connect and submit an intake, ready to file.
  await enter(staff, 'Front desk');
  await staff.goto(target + '/front-desk');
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
  // Rows are newest first, so this staff member's first filing row is this run's filing.
  const filing = entries
    .filter({ hasText: 'document-filed' })
    .filter({ hasText: status.actorRef })
    .first();
  await expect(filing).toContainText('allow');
  const filed = await filing.getByRole('cell').nth(4).innerText();
  expect(
    await entries.filter({ hasText: 'capability-transition-recorded' }).count(),
  ).toBeGreaterThanOrEqual(2);
  const { violations } = await new AxeBuilder({ page: admin }).analyze();
  expect(violations.map((violation) => violation.id)).toEqual([]);

  // Filter by the filed patient: the filing stays, rows about no patient go.
  const patient = admin.getByLabel('Patient');
  await patient.selectOption(filed);
  await expect(
    entries.filter({ hasText: 'document-filed' }).filter({ hasText: status.actorRef }).first(),
  ).toBeVisible();
  await expect(entries.filter({ hasText: 'capability-check' })).toHaveCount(0);
  await admin.getByRole('button', { name: 'Refresh audit trail', exact: true }).focus();
  await admin.keyboard.press('Enter');
  await expect(admin.getByRole('status').last()).toHaveText('Audit trail loaded.');

  // The front-desk connection holds no administrator cookie, and is not the administrator.
  expect((await staff.request.get(target + consolePath)).status()).toBe(401);
  expect((await staff.request.get(target + auditEntriesPath)).status()).toBe(403);
  // A browser that never chose a door is stopped by the shell before the audit handler.
  const stranger = await browser.newContext();
  expect((await stranger.request.get(target + auditEntriesPath)).status()).toBe(401);
  await stranger.close();
  await adminContext.close();
});
