import { AxeBuilder } from '@axe-core/playwright';
import { expect, test } from '@playwright/test';

import { harness } from '../../server/src/portal-intake-synthetic-http.fixture.js';

// axe runs on the HTML the member handler actually returns for GET /member/intake. The page is
// loaded with setContent: no server, no port, no network.
for (const [locale, direction] of [
  ['ar', 'rtl'],
  ['en', 'ltr'],
] as const) {
  for (const viewer of ['patient', 'proxy'] as const) {
    test(`member intake page for a ${viewer}, ${direction} locale ${locale}, has no axe violations`, async ({
      page,
    }) => {
      const member = harness(locale);
      if (viewer === 'patient') {
        member.row.person_id = member.patient;
        member.row.device_person_id = member.patient;
      }
      const response = await member.get();
      expect(response.status).toBe(200);
      const html = await response.text();
      expect(html).toContain(`lang="${locale}" dir="${direction}"`);

      await page.setContent(html);
      await expect(page.locator('html')).toHaveAttribute('dir', direction);
      const items = await page.getByRole('listitem').allTextContents();
      if (viewer === 'proxy') expect(items).toEqual(['location', 'service interest']);
      else expect(items.length).toBeGreaterThan(2);

      const { violations } = await new AxeBuilder({ page }).analyze();
      expect(violations.map((violation) => violation.id)).toEqual([]);
    });
  }
}
