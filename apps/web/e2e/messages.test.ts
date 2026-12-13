import { AxeBuilder } from '@axe-core/playwright';
import { expect as baseExpect, test, type Page } from '@playwright/test';

// Each step is one or two requests; on a loaded host a write can take longer than 5 seconds.
const expect = baseExpect.configure({ timeout: 30_000 });

// Same rule as the staff journey: the runtime owner supplies the admitted URL; no server is opened.
const target = process.env['PH_STAFF_JOURNEY_URL'];
if (target === undefined || !/^http:\/\/127\.0\.0\.1:2\d{4}$/.test(target)) {
  throw new Error('An admitted PH_STAFF_JOURNEY_URL loopback origin is required.');
}

const patient = 'person-william-001';
const threadId = 'thread-william-001';

async function openMessages(page: Page, door: string) {
  await page.goto(target as string);
  // An earlier door may still be connected; wait until this one is.
  const button = page.getByRole('button', { name: door, exact: true });
  await button.click();
  await expect(button).toHaveAttribute('aria-pressed', 'true');
  await expect(page.getByRole('banner')).toContainText(door);
  await page.goto(`${target}/messages`);
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Messages');
}

async function openThread(page: Page) {
  await page.getByRole('button', { name: new RegExp(patient) }).click();
  await expect(page.getByRole('heading', { name: `Thread with ${patient}` })).toBeVisible();
}

test('messages: send is delivered; withdrawn consent sends nothing and says why; the second practice is refused', async ({
  page,
}) => {
  await openMessages(page, 'Front desk');
  await openThread(page);
  const messages = page
    .getByRole('list', { name: 'Messages in this thread' })
    .getByRole('listitem');
  const before = await messages.count();

  // Quiet hours are judged on the patient's clock, so the run picks a zone where it is daytime.
  const zones = page.getByRole('combobox', { name: 'Patient time zone', exact: true });
  const offered = await zones.getByRole('option').allTextContents();
  const daytime = offered.find((timeZone) => {
    const hour = Number(
      new Intl.DateTimeFormat('en-GB', { timeZone, hour: '2-digit', hourCycle: 'h23' }).format(),
    );
    return hour >= 9 && hour <= 19;
  });
  if (daytime === undefined)
    throw new Error(`No offered zone is in daytime now: ${offered.join(', ')}`);
  await zones.selectOption(daytime);
  await page.getByRole('button', { name: 'Record SMS consent', exact: true }).click();
  await expect(page.getByText('SMS consent recorded.')).toBeVisible();

  // Send by keyboard only.
  const send = page.getByRole('button', { name: 'Send message', exact: true });
  for (let presses = 0; presses < 80; presses += 1) {
    if (await send.evaluate((element) => element === document.activeElement)) break;
    await page.keyboard.press('Tab');
  }
  await expect(send).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(page.getByText('Message sent through the SMS simulator.')).toBeVisible();
  await expect(messages).toHaveCount(before + 1);
  await expect(messages.last()).toContainText('Delivery: delivered');

  const { violations } = await new AxeBuilder({ page }).analyze();
  expect(
    violations.filter((violation) => ['serious', 'critical'].includes(violation.impact ?? '')),
  ).toEqual([]);

  // Consent withdrawn: nothing is sent, the page says why, and the refusal is on the audit chain.
  await page.getByRole('button', { name: 'Withdraw SMS consent', exact: true }).click();
  await expect(page.getByText('SMS consent withdrawn. Sends will be refused.')).toBeVisible();
  await send.click();
  await expect(page.getByRole('alert')).toHaveText(
    'Not sent. The patient has withdrawn SMS consent.',
  );
  await openThread(page);
  await expect(messages).toHaveCount(before + 1);
  await expect(
    page
      .getByRole('list', { name: 'Sends refused for this patient' })
      .getByRole('listitem')
      .first(),
  ).toContainText('The patient has withdrawn SMS consent.');

  // The other practice sees no thread, and a send to the first practice's thread is refused.
  await openMessages(page, 'Second practice front desk');
  await expect(page.getByText('This practice has no message threads.')).toBeVisible();
  await expect(page.getByText(patient)).toHaveCount(0);
  const refused = await page.evaluate(async (thread) => {
    const shell = (await (await fetch('/api/shell', { cache: 'no-store' })).json()) as {
      connected: { csrf: string };
    };
    const response = await fetch('/api/messages/send', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-ph-csrf': shell.connected.csrf },
      body: JSON.stringify({
        threadId: thread,
        requestId: crypto.randomUUID(),
        templateId: 'please-call',
      }),
    });
    return { status: response.status, body: (await response.json()) as unknown };
  }, threadId);
  expect(refused).toEqual({
    status: 403,
    body: {
      error: { code: 'refused', message: 'The operation was refused by the workflow safeguards.' },
    },
  });
});
