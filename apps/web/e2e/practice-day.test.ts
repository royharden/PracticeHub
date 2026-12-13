import { expect as baseExpect, test, type Page } from '@playwright/test';

// V1-11, the practice-day test (C-11a skeleton): one story, the Bennett family of seed 038, walked
// once through the pages that are merged. C-11b adds the rest to this same story: member intake,
// filing and signing, the reminder, the joined links (appointment → visit → checkout → paid), the
// restart in the middle, and one screenshot baseline per page.

// Each step is one or two requests; on a loaded host a write can take longer than 5 seconds.
const expect = baseExpect.configure({ timeout: 30_000 });

// Same rule as the staff journey: the runtime owner supplies the admitted URL; no server is opened.
const target = process.env['PH_STAFF_JOURNEY_URL'];
if (target === undefined || !/^http:\/\/127\.0\.0\.1:2\d{4}$/.test(target)) {
  throw new Error('An admitted PH_STAFF_JOURNEY_URL loopback origin is required.');
}

const patient = 'Jamie Bennett';
// Appointments stay in the database, so each run books on its own far-future day.
const day = new Date(Date.UTC(2031, 0, 1) + Math.floor(Math.random() * 3000) * 86_400_000)
  .toISOString()
  .slice(0, 10);

/** Connects from the home page through one door, then opens one of that door's pages. */
async function enter(page: Page, door: string, path: string, heading: string) {
  await page.goto(target as string);
  // An earlier door may still be connected; wait until this one is.
  const button = page.getByRole('button', { name: door, exact: true });
  await button.click();
  await expect(button).toHaveAttribute('aria-pressed', 'true');
  await expect(page.getByRole('banner')).toContainText(door);
  await page.goto(`${target}${path}`);
  await expect(page.getByRole('heading', { level: 1 })).toHaveText(heading);
}

async function showDay(page: Page) {
  await page.getByLabel('Day', { exact: true }).fill(day);
  await expect(page.getByText(`Showing ${day}.`)).toBeVisible();
}

test('practice day: book, visit note, checkout, audit trail; the second practice sees none of it', async ({
  browser,
  page,
}) => {
  await test.step('front desk books the appointment', async () => {
    await enter(page, 'Front desk', '/schedule', 'Schedule');
    await showDay(page);
    await page
      .getByRole('combobox', { name: 'Patient', exact: true })
      .selectOption({ label: patient });
    await page.getByRole('combobox', { name: 'Time', exact: true }).selectOption('09:00');
    await page.getByRole('button', { name: 'Book appointment', exact: true }).click();
    await expect(page.getByText(`Booked ${patient} at 09:00.`)).toBeVisible();
  });

  await test.step('the clinician writes and signs the visit note', async () => {
    await enter(page, 'Clinician', '/visit', 'Visit notes');
    await page
      .getByRole('combobox', { name: 'Patient', exact: true })
      .selectOption({ label: patient });
    await page.getByRole('button', { name: 'Open visit' }).click();
    await expect(page.getByRole('status')).toHaveText('Visit opened.');
    for (const label of ['Subjective', 'Objective', 'Assessment', 'Plan']) {
      await page.getByLabel(label, { exact: true }).fill(`Synthetic ${label.toLowerCase()} text.`);
    }
    await page.getByRole('button', { name: 'Save note' }).click();
    await expect(page.getByRole('status')).toHaveText('Note saved.');
    await page.getByRole('button', { name: 'Sign note' }).click();
    await expect(page.getByRole('status')).toHaveText('Note signed. It is now read-only.');
  });

  await test.step('front desk takes the payment', async () => {
    await enter(page, 'Front desk', '/checkout', 'Checkout');
    await page
      .getByRole('combobox', { name: 'Patient', exact: true })
      .selectOption({ label: patient });
    await expect(page.getByText(`Showing receipts for ${patient}.`)).toBeVisible();
    await page.getByRole('checkbox', { name: /Well child visit/ }).check();
    await expect(page.getByTestId('checkout-total')).toHaveText('$95.00');
    await page.getByRole('button', { name: 'Take payment', exact: true }).click();
    await expect(page.getByRole('status')).toContainText(
      'Payment taken: $95.00. Receipt checkout-',
    );
  });

  await test.step('the audit page shows each step', async () => {
    // The administrator connects in a browser of their own, as on the audit test.
    const context = await browser.newContext();
    const admin = await context.newPage();
    await enter(admin, 'Administrator', '/audit', 'Audit');
    await expect(admin.getByRole('status').last()).toHaveText('Audit trail loaded.');
    const entries = admin.getByRole('region', { name: 'Audit entries' }).getByRole('row');
    for (const action of ['appointment-book', 'visit-open', 'checkout-payment']) {
      await expect(entries.filter({ hasText: action }).first()).toContainText('allow');
    }
    await context.close();
  });

  await test.step('the second practice sees none of it', async () => {
    await enter(page, 'Second practice front desk', '/schedule', 'Schedule');
    await showDay(page);
    await expect(page.getByText('No appointments this day.')).toBeVisible();
    for (const [path, heading] of [
      ['/visit', 'Visit notes'],
      ['/checkout', 'Checkout'],
    ] as const) {
      await page.goto(`${target}${path}`);
      await expect(page.getByRole('heading', { level: 1 })).toHaveText(heading);
      // The page has asked for its lists by now; whatever came back, it names no Bennett.
      await page.waitForLoadState('networkidle');
      await expect(page.getByText('Bennett')).toHaveCount(0);
    }
  });
});
