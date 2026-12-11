import { expect as baseExpect, test, type Page } from '@playwright/test';

// B-09b JOIN portal list on a started instance (`demo:start`, member enrolled). No webServer:
// the runtime owner supplies the admitted loopback origin.
const expect = baseExpect.configure({ timeout: 30_000 });
const target = process.env['PH_STAFF_JOURNEY_URL'];
if (target === undefined || !/^http:\/\/127\.0\.0\.1:2\d{4}$/.test(target)) {
  throw new Error('An admitted PH_STAFF_JOURNEY_URL loopback origin is required.');
}

// Appointments stay in the database, so each run works on its own far-future day.
const day = new Date(Date.UTC(2040, 0, 1) + Math.floor(Math.random() * 3000) * 86_400_000)
  .toISOString()
  .slice(0, 10);

async function openSchedule(page: Page) {
  await page.goto(target as string);
  const door = page.getByRole('button', { name: 'Front desk', exact: true });
  await door.click();
  await expect(door).toHaveAttribute('aria-pressed', 'true');
  await page.goto(`${target}/schedule`);
  await page.getByLabel('Day', { exact: true }).fill(day);
  await expect(page.getByText(`Showing ${day}.`)).toBeVisible();
}

async function memberAppointments(page: Page) {
  await page.goto(`${target}/member`);
  await page.getByRole('button', { name: 'Sign in as the synthetic member' }).click();
  await expect(page.getByRole('heading', { level: 1, name: 'Your intake' })).toBeVisible();
  return page.getByRole('region', { name: 'Your upcoming appointments' });
}

test('a booked appointment shows on the member page and disappears when it is cancelled', async ({
  page,
}) => {
  await openSchedule(page);
  await page
    .getByRole('combobox', { name: 'Patient', exact: true })
    .selectOption({ label: 'Alex Rivera' });
  await page.getByRole('combobox', { name: 'Time', exact: true }).selectOption('09:00');
  await page.getByRole('button', { name: 'Book appointment', exact: true }).click();
  await expect(page.getByText('Booked Alex Rivera at 09:00.')).toBeVisible();

  const booked = (await memberAppointments(page)).getByRole('listitem').filter({ hasText: day });
  await expect(booked).toHaveCount(1);
  await expect(booked).toContainText(`${day} at 09:00`);

  await openSchedule(page);
  await page.getByRole('button', { name: 'Cancel Alex Rivera at 09:00', exact: true }).click();
  await expect(page.getByText('Cancelled Alex Rivera at 09:00.')).toBeVisible();

  await expect((await memberAppointments(page)).getByText(day)).toHaveCount(0);
});
