import { AxeBuilder } from '@axe-core/playwright';
import { expect as baseExpect, test } from '@playwright/test';
import type { Browser, Page } from '@playwright/test';

// Each step is one or two requests; on a loaded host a write can take longer than 5 seconds.
const expect = baseExpect.configure({ timeout: 30_000 });

// V1-04 VISIT. No webServer and no default target: the runtime owner supplies the admitted URL.
const target = process.env['PH_VISIT_URL'];
if (target === undefined || !/^http:\/\/127\.0\.0\.1:2\d{4}$/.test(target)) {
  throw new Error(
    'An admitted PH_VISIT_URL loopback origin is required; this test opens no server.',
  );
}

/** Connects from the home page as a role, the way the shell (V1-02) offers it, then opens the page. */
async function enter(browser: Browser, role: 'Clinician' | 'Front desk'): Promise<Page> {
  const page = await (await browser.newContext()).newPage();
  await page.goto(target as string);
  // An earlier door may still be connected; wait until this one is.
  const door = page.getByRole('button', { name: role, exact: true });
  await door.click();
  await expect(door).toHaveAttribute('aria-pressed', 'true');
  await expect(page.getByRole('status')).toContainText('Connected as');
  await page.goto(`${target as string}/visit`);
  await expect(page.getByRole('heading', { level: 1, name: 'Visit notes' })).toBeVisible();
  return page;
}
async function write(page: Page, plan: string) {
  for (const [label, text] of [
    ['Subjective', 'Synthetic patient reports a mild cough.'],
    ['Objective', 'Temperature 36.8. Chest clear.'],
    ['Assessment', 'Viral upper respiratory infection.'],
    ['Plan', plan],
  ] as const) {
    await page.getByLabel(label, { exact: true }).fill(text);
  }
}

test('clinician writes, signs and adds an addendum; a signed note and front desk are refused', async ({
  browser,
}) => {
  const clinician = await enter(browser, 'Clinician');

  // Keyboard pass: the first control of the page is reachable and usable without a mouse.
  const patient = clinician.getByRole('combobox', { name: 'Patient', exact: true });
  for (let presses = 0; presses < 40; presses++) {
    if (await patient.evaluate((element) => element === document.activeElement)) break;
    await clinician.keyboard.press('Tab');
  }
  await expect(patient).toBeFocused();
  await clinician.keyboard.press('Tab');
  await expect(clinician.getByRole('button', { name: 'Open visit' })).toBeFocused();
  await clinician.keyboard.press('Enter');
  await expect(clinician.getByRole('status')).toHaveText('Visit opened.');

  await write(clinician, 'Rest and fluids.');
  await clinician.getByRole('button', { name: 'Save note' }).click();
  await expect(clinician.getByRole('status')).toHaveText('Note saved.');
  const { violations } = await new AxeBuilder({ page: clinician }).analyze();
  expect(
    violations.filter((violation) => ['serious', 'critical'].includes(violation.impact ?? '')),
  ).toEqual([]);

  // Front desk sees the visit without its text and cannot sign it.
  const frontDesk = await enter(browser, 'Front desk');
  await frontDesk
    .getByRole('button', { name: /· draft$/ })
    .first()
    .click();
  await expect(frontDesk.getByText('The note text is withheld for your role.')).toBeVisible();
  await expect(frontDesk.getByText('Rest and fluids.')).toHaveCount(0);
  await frontDesk.getByRole('button', { name: 'Sign note' }).click();
  await expect(frontDesk.getByRole('alert')).toHaveText('Your role cannot sign visit notes.');

  // A second window still shows the draft form; it is used after signing to try an edit.
  const stale = await clinician.context().newPage();
  await stale.goto(clinician.url());
  await stale
    .getByRole('button', { name: /· draft$/ })
    .first()
    .click();
  await expect(stale.getByLabel('Plan', { exact: true })).toHaveValue('Rest and fluids.');

  await clinician.getByRole('button', { name: 'Sign note' }).click();
  await expect(clinician.getByRole('status')).toHaveText('Note signed. It is now read-only.');
  await expect(clinician.getByRole('article', { name: 'Signed note' })).toContainText(
    'Rest and fluids.',
  );
  await expect(clinician.getByRole('button', { name: 'Save note' })).toHaveCount(0);

  await stale.getByLabel('Plan', { exact: true }).fill('Changed after signing.');
  await stale.getByRole('button', { name: 'Save note' }).click();
  await expect(stale.getByRole('alert')).toHaveText('only a draft can be edited');

  await clinician.getByLabel('Reason for the addendum').fill('Patient called back');
  await clinician.getByLabel('Plan', { exact: true }).fill('Rest, fluids and a follow-up call.');
  await clinician.getByRole('button', { name: 'Sign and add addendum' }).click();
  await expect(clinician.getByRole('status')).toHaveText('Addendum signed and added.');
  await expect(clinician.getByRole('article', { name: 'Signed addendum' })).toContainText(
    'Rest, fluids and a follow-up call.',
  );
  // The signed note itself still reads as it was signed.
  await expect(clinician.getByRole('article', { name: 'Signed note' })).toContainText(
    'Rest and fluids.',
  );
  await expect(clinician.getByText('Changed after signing.')).toHaveCount(0);
});
