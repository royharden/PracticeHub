import { AxeBuilder } from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';

// Same rule as the staff journey: the runtime owner supplies the admitted URL; no server is opened.
const target = process.env['PH_STAFF_JOURNEY_URL'];
if (target === undefined || !/^http:\/\/127\.0\.0\.1:2\d{4}$/.test(target)) {
  throw new Error('An admitted PH_STAFF_JOURNEY_URL loopback origin is required.');
}

// Appointments stay in the database, so each run works on its own far-future day.
const day = new Date(Date.UTC(2031, 0, 1) + Math.floor(Math.random() * 3000) * 86_400_000)
  .toISOString()
  .slice(0, 10);

async function openSchedule(page: Page, door: string) {
  await page.goto(target as string);
  await page.getByRole('button', { name: door, exact: true }).click();
  await expect(page.getByRole('status')).toContainText('Connected as');
  await page.goto(`${target}/schedule`);
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Schedule');
  await page.getByLabel('Day', { exact: true }).fill(day);
  await expect(page.getByText(`Showing ${day}.`)).toBeVisible();
}

const slot = (page: Page, time: string) =>
  page
    .locator('tbody tr')
    .filter({ has: page.getByRole('rowheader', { name: time, exact: true }) });

test('schedule: book, refuse a double booking, move, cancel; the second practice sees nothing', async ({
  page,
}) => {
  await openSchedule(page, 'Front desk');
  await expect(page.getByText('No appointments this day.')).toBeVisible();

  await page.getByLabel('Patient', { exact: true }).selectOption({ label: 'Alex Rivera' });
  await page.getByLabel('Time', { exact: true }).selectOption('09:00');
  await page.getByRole('button', { name: 'Book appointment', exact: true }).click();
  await expect(page.getByText('Booked Alex Rivera at 09:00.')).toBeVisible();
  await expect(slot(page, '09:00')).toContainText('Alex Rivera');

  // A second patient in the same slot is refused, and the page says why.
  await page.getByLabel('Patient', { exact: true }).selectOption({ label: 'Casey Rivera' });
  await page.getByLabel('Time', { exact: true }).selectOption('09:00');
  await page.getByRole('button', { name: 'Book appointment', exact: true }).click();
  await expect(page.getByRole('alert')).toContainText(
    'The provider already has an appointment at 09:00.',
  );
  await expect(slot(page, '09:00')).toContainText('Alex Rivera');
  await expect(slot(page, '09:00')).not.toContainText('Casey Rivera');

  await page.getByLabel('New time for Alex Rivera', { exact: true }).selectOption('10:30');
  await page.getByRole('button', { name: 'Move Alex Rivera', exact: true }).click();
  await expect(page.getByText('Moved Alex Rivera to 10:30.')).toBeVisible();
  await expect(slot(page, '10:30')).toContainText('Alex Rivera');
  await expect(slot(page, '09:00')).toContainText('Free');

  const { violations } = await new AxeBuilder({ page }).analyze();
  expect(
    violations.filter((violation) => ['serious', 'critical'].includes(violation.impact ?? '')),
  ).toEqual([]);

  // The other practice has the same provider id and the same day, and none of this.
  await openSchedule(page, 'Second practice front desk');
  await expect(page.getByText('Practice: ')).toContainText(/riverbend/i);
  await expect(page.getByText('No appointments this day.')).toBeVisible();
  await expect(page.getByText('Alex Rivera')).toHaveCount(0);

  // Back at the first practice the appointment is still there; cancel it by keyboard.
  await openSchedule(page, 'Front desk');
  await expect(slot(page, '10:30')).toContainText('Alex Rivera');
  const cancel = page.getByRole('button', { name: 'Cancel Alex Rivera at 10:30', exact: true });
  for (let presses = 0; presses < 80; presses += 1) {
    if (await cancel.evaluate((element) => element === document.activeElement)) break;
    await page.keyboard.press('Tab');
  }
  await expect(cancel).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(page.getByText('Cancelled Alex Rivera at 10:30.')).toBeVisible();
  await expect(page.getByText('No appointments this day.')).toBeVisible();
});
