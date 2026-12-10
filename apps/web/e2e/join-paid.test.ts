import { expect as baseExpect, test } from '@playwright/test';

// Each step is one or two requests; on a loaded host a write can take longer than 5 seconds.
const expect = baseExpect.configure({ timeout: 30_000 });

// Same rule as the staff journey: the runtime owner supplies the admitted URL; no server is opened.
const target = process.env['PH_STAFF_JOURNEY_URL'];
if (target === undefined || !/^http:\/\/127\.0\.0\.1:2\d{4}$/.test(target)) {
  throw new Error('An admitted PH_STAFF_JOURNEY_URL loopback origin is required.');
}

// B-10b, the second half of the joined day: a signed visit becomes a checkout, and payment marks
// the visit paid.
test('join: a signed visit is paid from its own checkout and then reads as paid', async ({
  page,
}) => {
  await page.goto(target);
  const door = page.getByRole('button', { name: 'Clinician', exact: true });
  await door.click();
  await expect(door).toHaveAttribute('aria-pressed', 'true');
  await page.goto(`${target}/visit`);
  await expect(page.getByRole('heading', { level: 1, name: 'Visit notes' })).toBeVisible();

  await page.getByRole('button', { name: 'Open visit' }).click();
  await expect(page.getByRole('status')).toHaveText('Visit opened.');
  // No payment link before the note is signed.
  await expect(page.getByRole('link', { name: 'Take payment for this visit' })).toHaveCount(0);
  for (const label of ['Subjective', 'Objective', 'Assessment', 'Plan']) {
    await page.getByLabel(label, { exact: true }).fill(`Synthetic ${label.toLowerCase()} text.`);
  }
  await page.getByRole('button', { name: 'Save note' }).click();
  await expect(page.getByRole('status')).toHaveText('Note saved.');
  await page.getByRole('button', { name: 'Sign note' }).click();
  await expect(page.getByRole('status')).toHaveText('Note signed. It is now read-only.');

  await page.getByRole('link', { name: 'Take payment for this visit' }).click();
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Checkout');
  await expect(page.getByRole('status')).toContainText('Checkout for the visit of ');
  // The patient is the visit's and cannot be changed here.
  await expect(page.getByRole('combobox', { name: 'Patient', exact: true })).toBeDisabled();
  const visitId = new URL(page.url()).searchParams.get('visit');
  await page.getByRole('checkbox', { name: /Office visit/ }).check();
  await page.getByRole('button', { name: 'Take payment', exact: true }).click();
  await expect(page.getByRole('status')).toContainText('Payment taken: $125.00. Receipt checkout-');

  // Back on the visit page this visit, and only its row, now reads paid.
  await page.goto(`${target}/visit`);
  await expect(page.getByRole('heading', { level: 1, name: 'Visit notes' })).toBeVisible();
  await page
    .getByRole('button', { name: /· paid$/ })
    .first()
    .click();
  await expect(page.getByRole('heading', { level: 2, name: /· paid$/ })).toBeVisible();
  await expect(page.getByRole('link', { name: 'Take payment for this visit' })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Sign note' })).toBeDisabled();
  expect(visitId).toMatch(/^visit-[a-f0-9]{24}$/);
});
