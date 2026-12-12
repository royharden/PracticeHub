import { expect as baseExpect, test, type Page } from '@playwright/test';

// Each step is one or two requests; on a loaded host a write can take longer than 5 seconds.
const expect = baseExpect.configure({ timeout: 30_000 });

// Same rule as the staff journey: the runtime owner supplies the admitted URL; no server is opened.
const target = process.env['PH_STAFF_JOURNEY_URL'];
if (target === undefined || !/^http:\/\/127\.0\.0\.1:2\d{4}$/.test(target)) {
  throw new Error('An admitted PH_STAFF_JOURNEY_URL loopback origin is required.');
}

// Appointments stay in the database, so each run works on its own far-future day.
const day = new Date(Date.UTC(2040, 0, 1) + Math.floor(Math.random() * 3000) * 86_400_000)
  .toISOString()
  .slice(0, 10);

async function openSchedule(page: Page, door: string) {
  await page.goto(target as string);
  // An earlier door may still be connected; wait until this one is.
  const button = page.getByRole('button', { name: door, exact: true });
  await button.click();
  await expect(button).toHaveAttribute('aria-pressed', 'true');
  await page.goto(`${target}/schedule`);
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Schedule');
  await page.getByLabel('Day', { exact: true }).fill(day);
  await expect(page.getByText(`Showing ${day}.`)).toBeVisible();
}

const slot = (page: Page, time: string) =>
  page
    .locator('tbody tr')
    .filter({ has: page.getByRole('rowheader', { name: time, exact: true }) });

// B-10a, the first half of the joined day: a booking becomes a visit from the schedule, and the
// schedule follows the visit from booked to checked in to seen.
test('join: a booked appointment is checked in by opening its visit and seen once the note is signed', async ({
  page,
}) => {
  await openSchedule(page, 'Front desk');
  await page
    .getByRole('combobox', { name: 'Patient', exact: true })
    .selectOption({ label: 'Alex Rivera' });
  await page.getByRole('combobox', { name: 'Time', exact: true }).selectOption('09:00');
  await page.getByRole('button', { name: 'Book appointment', exact: true }).click();
  await expect(page.getByText('Booked Alex Rivera at 09:00.')).toBeVisible();
  await expect(slot(page, '09:00')).toContainText('Booked');

  // Front desk cannot open the visit: the link leads to the visit page, which states the refusal.
  await page.getByRole('link', { name: 'Open visit for Alex Rivera', exact: true }).click();
  await expect(page.getByRole('heading', { level: 1, name: 'Visit notes' })).toBeVisible();
  await expect(page.getByRole('alert')).toBeVisible();
  await openSchedule(page, 'Front desk');
  await expect(slot(page, '09:00')).toContainText('Booked');

  // The clinician follows the same link; opening the visit checks the patient in.
  await openSchedule(page, 'Clinician');
  await page.getByRole('link', { name: 'Open visit for Alex Rivera', exact: true }).click();
  await expect(page.getByRole('status')).toHaveText('Visit opened from the appointment.');
  await openSchedule(page, 'Clinician');
  await expect(slot(page, '09:00')).toContainText('Checked in');

  // The link now returns to the same visit; signing its note marks the patient seen.
  await page.getByRole('link', { name: 'Go to visit for Alex Rivera', exact: true }).click();
  await expect(page.getByRole('status')).toHaveText('Visit opened from the appointment.');
  for (const label of ['Subjective', 'Objective', 'Assessment', 'Plan']) {
    await page.getByLabel(label, { exact: true }).fill(`Synthetic ${label.toLowerCase()} text.`);
  }
  await page.getByRole('button', { name: 'Save note' }).click();
  await expect(page.getByRole('status')).toHaveText('Note saved.');
  await page.getByRole('button', { name: 'Sign note' }).click();
  await expect(page.getByRole('status')).toHaveText('Note signed. It is now read-only.');
  await openSchedule(page, 'Clinician');
  await expect(slot(page, '09:00')).toContainText('Seen');
});
