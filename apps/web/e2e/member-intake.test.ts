import { AxeBuilder } from '@axe-core/playwright';
import { expect, test } from '@playwright/test';

// V1-07 MEMBER on a started instance (`local:staff --member`). No webServer, no route doubles:
// the runtime owner supplies the admitted loopback origin.
const target = process.env['PH_STAFF_JOURNEY_URL'];
if (target === undefined || !/^http:\/\/127\.0\.0\.1:2\d{4}$/.test(target)) {
  throw new Error(
    'An admitted PH_STAFF_JOURNEY_URL loopback origin is required; this test opens no server.',
  );
}

test('a member sends their own intake, sees its status, and the front desk sees it queued', async ({
  page,
}) => {
  await page.goto(`${target}/member`);
  // Keyboard pass: the skip link is the first stop, and Enter on the button signs in.
  await page.keyboard.press('Tab');
  await expect(page.getByRole('link', { name: 'Skip to content' })).toBeFocused();
  await page.getByRole('button', { name: 'Sign in as the synthetic member' }).focus();
  await page.keyboard.press('Enter');
  await expect(page.getByRole('heading', { level: 1, name: 'Your intake' })).toBeVisible();
  const { violations } = await new AxeBuilder({ page }).analyze();
  expect(violations.map((violation) => violation.id)).toEqual([]);

  const rows = page.getByRole('table').getByRole('row');
  const before = await rows.count();
  await page.getByLabel('Contact email').fill('alex@synthetic.test');
  await page.getByLabel('Health goal (optional)').fill('Sleep better');
  await page.getByLabel(/I consent/).check();
  await page.getByRole('button', { name: 'Send intake' }).click();
  await expect(rows).toHaveCount(before + 1);
  const newest = rows.nth(1);
  await expect(newest).toContainText('Received, waiting for the front desk');
  const intakeRef = await newest.getByRole('link').innerText();

  // Another patient's id for the member's own intake reference is refused.
  const refused = await page.request.get(
    `${target}/member/intake?patient=np-casey-rivera&intake=${intakeRef}`,
  );
  expect([refused.status(), await refused.text()]).toEqual([403, '']);

  // Front desk: the work item opened for that intake is in the staff queue, on the page.
  await page.goto(`${target}/front-desk`);
  await page.getByRole('button', { name: 'Connect synthetic staff session', exact: true }).click();
  await expect(page.getByRole('status')).toContainText('session connected');
  const queued = await page.evaluate(async (subject) => {
    const queue = (await (await fetch('/api/queue')).json()) as {
      item: { workItemId: string; subjectRef: string | null };
    }[];
    return queue.find((entry) => entry.item.subjectRef === subject)?.item.workItemId;
  }, intakeRef);
  expect(queued).toEqual(expect.stringMatching(/^wi-portal-/));
  await page.getByRole('button', { name: 'Refresh authoritative records', exact: true }).click();
  await expect(
    page.getByRole('region', { name: '3. Work queue' }).getByRole('listitem'),
  ).toContainText([queued as string]);
});
