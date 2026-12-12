import { AxeBuilder } from '@axe-core/playwright';
import { expect as baseExpect, test, type Page } from '@playwright/test';

// Each step is one or two requests; on a loaded host a write can take longer than 5 seconds.
const expect = baseExpect.configure({ timeout: 30_000 });

// Same rule as the staff journey: the runtime owner supplies the admitted URL; no server is opened.
const target = process.env['PH_STAFF_JOURNEY_URL'];
if (target === undefined || !/^http:\/\/127\.0\.0\.1:2\d{4}$/.test(target)) {
  throw new Error('An admitted PH_STAFF_JOURNEY_URL loopback origin is required.');
}

// Payments stay in the database, so the balance is compared with what this run found, and the
// receipt is found by the id the page reports.
const dollars = (text: string | null) => Number((text ?? '').replace(/[$,]/g, ''));
const money = (amount: number) => `$${amount.toFixed(2)}`;

async function openCheckout(page: Page) {
  await page.goto(target as string);
  // An earlier door may still be connected; wait until this one is.
  const door = page.getByRole('button', { name: 'Front desk', exact: true });
  await door.click();
  await expect(door).toHaveAttribute('aria-pressed', 'true');
  await page.goto(`${target}/checkout`);
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Checkout');
  await expect(
    page.getByText('Pick the services, then take the simulated card payment.'),
  ).toBeVisible();
  // Not the first patient on the list, so the list is switched before any money moves.
  await page
    .getByRole('combobox', { name: 'Patient', exact: true })
    .selectOption({ label: 'Casey Rivera' });
  await expect(page.getByText('Showing receipts for Casey Rivera.')).toBeVisible();
}

test('checkout: pay and get a receipt, a declined card records nothing, a refund returns the balance to zero', async ({
  page,
}) => {
  const balance = page.getByTestId('checkout-balance');
  const pay = page.getByRole('button', { name: 'Take payment', exact: true });

  await openCheckout(page);
  await expect(balance).toHaveText(/^\$/);
  const before = dollars(await balance.textContent());

  await page.getByRole('checkbox', { name: /Office visit/ }).check();
  await page.getByRole('checkbox', { name: /Flu vaccine/ }).check();
  await expect(page.getByTestId('checkout-total')).toHaveText('$170.00');
  await pay.click();
  await expect(page.getByRole('status')).toContainText('Payment taken: $170.00. Receipt checkout-');
  const checkoutId = /checkout-[a-f0-9]{24}/.exec(
    (await page.getByRole('status').textContent()) ?? '',
  )?.[0];
  const receipt = page.getByRole('article', { name: `Receipt ${checkoutId}`, exact: true });
  const receipts = page.getByRole('article');
  await expect(receipt).toContainText('Paid');
  await expect(receipt).toContainText('Office visit');
  await expect(receipt).toContainText('Flu vaccine');
  const paidReceipts = await receipts.count();
  // The payment shows in the balance, so a balance that never moves cannot pass the refund step.
  await expect(balance).toHaveText(money(before + 170));

  // The declining card: the page says so, and neither a receipt nor the balance changes.
  await page.getByRole('checkbox', { name: /Lab draw/ }).check();
  await page
    .getByRole('combobox', { name: 'Simulated card', exact: true })
    .selectOption('sim-card-decline');
  await pay.click();
  await expect(page.getByRole('alert')).toHaveText(
    'The simulated card was declined. No payment was recorded.',
  );
  await expect(receipts).toHaveCount(paidReceipts);
  await expect(balance).toHaveText(money(before + 170));

  const { violations } = await new AxeBuilder({ page }).analyze();
  expect(
    violations.filter((violation) => ['serious', 'critical'].includes(violation.impact ?? '')),
  ).toEqual([]);

  // A fresh page reads the payment back from the database, then refunds it by keyboard.
  await openCheckout(page);
  await expect(receipts).toHaveCount(paidReceipts);
  await expect(balance).toHaveText(money(before + 170));
  await receipt.getByRole('button', { name: 'Refund payment', exact: true }).focus();
  await page.keyboard.press('Enter');
  await expect(page.getByRole('status')).toHaveText('Refund made: $170.00 returned.');
  await expect(receipt).toContainText('Refunded');
  await expect(balance).toHaveText(money(before));
});
