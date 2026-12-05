import { AxeBuilder } from '@axe-core/playwright';
import { expect, test } from '@playwright/test';

// Same rule as the staff journey: the runtime owner supplies the admitted URL; no server is opened.
const target = process.env['PH_STAFF_JOURNEY_URL'];
if (target === undefined || !/^http:\/\/127\.0\.0\.1:2\d{4}$/.test(target)) {
  throw new Error('An admitted PH_STAFF_JOURNEY_URL loopback origin is required.');
}

test('home page: every door opens by keyboard and shows its practice and person', async ({
  page,
}) => {
  await page.goto(target);
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Welcome to PracticeHub');
  const doors = page.getByRole('region', { name: 'Doors' }).getByRole('button');
  await expect(doors.first()).toBeVisible();
  const labels = await doors.allTextContents();
  expect(labels).toEqual(
    expect.arrayContaining(['Front desk', 'Clinician', 'Second practice front desk']),
  );
  const banner = page.getByRole('banner');
  await expect(banner).toContainText('Not connected');

  const practices = new Map<string, string>();
  for (const label of labels) {
    // Tab forward from wherever focus is; the doors come in page order.
    const door = page.getByRole('button', { name: label, exact: true });
    for (let presses = 0; presses < 20; presses += 1) {
      if (await door.evaluate((element) => element === document.activeElement)) break;
      await page.keyboard.press('Tab');
    }
    await expect(door).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(door).toHaveAttribute('aria-pressed', 'true');
    await expect(page.getByRole('status')).toContainText('Connected as');
    await expect(banner).toContainText(label);
    const opened = page.getByRole('region', { name: `${label} pages` });
    await expect(opened).toBeVisible();
    practices.set(label, (await banner.locator('span').first().textContent()) ?? '');
    // Each page behind the door answers for the person who just connected.
    for (const link of await opened.getByRole('link').all()) {
      const href = await link.getAttribute('href');
      // The member's own page at /member arrives with V1-07 and is covered by its test.
      if (href === '/member') continue;
      expect((await page.request.get(target + href)).status()).toBe(200);
    }
  }
  expect(practices.get('Second practice front desk')).not.toBe(practices.get('Front desk'));
  expect(practices.get('Clinician')).toBe(practices.get('Front desk'));

  const { violations } = await new AxeBuilder({ page }).analyze();
  expect(
    violations.filter((violation) => ['serious', 'critical'].includes(violation.impact ?? '')),
  ).toEqual([]);

  // The second practice's front desk works in its own practice and sees none of the first one's.
  await page.getByRole('link', { name: 'Intake and documents', exact: true }).click();
  await page.getByRole('button', { name: 'Connect synthetic staff session', exact: true }).click();
  await expect(page.getByRole('region', { name: 'Staff session' })).toContainText('riverbend');
  await expect(page.getByRole('region', { name: '3. Work queue' })).toContainText(
    'No work items returned.',
  );
  await page.getByRole('link', { name: 'Home', exact: true }).click();
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Welcome to PracticeHub');
});
