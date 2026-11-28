import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

import { AxeBuilder } from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';

import {
  adminConsolePath,
  createSyntheticActivationHttp,
} from '../../server/src/activation-console-synthetic-http.js';

// The administrator's matrix page in a real browser: the server's own admin handler answers the
// page, snapshot and transition requests, and the built files in apps/web/dist are the page and its
// script. No server and no port: every request is answered inside the test by page.route. Only the
// console behind the handler (the database side) is a stand-in. Needs `pnpm --filter
// @practicehub/web run build` first.
const origin = 'http://127.0.0.1:20997';
const dist = fileURLToPath(new URL('../dist/', import.meta.url));
const adminCookie = 'a'.repeat(64);
const adminCsrf = 'b'.repeat(64);

interface Sent {
  readonly session: string;
  readonly request: unknown;
}

async function open(page: Page, direction: 'ltr' | 'rtl', withCookie = true) {
  const sent: Sent[] = [];
  let state = 'scaffolded';
  const handler = createSyntheticActivationHttp({
    origin,
    sessionId: 'nsn-dedicated-admin',
    adminCookie,
    adminCsrf,
    port: {
      loadSnapshot: async (_session, tenantId) => ({
        tenantId,
        modules: [
          {
            moduleId: 'documents.intake',
            currentState: state,
            allowedTransitions:
              state === 'scaffolded'
                ? [
                    {
                      targetState: 'simulated',
                      permitted: true,
                      reasons: [],
                      requiredApprovals: ['architecture'],
                      requiredEvidence: ['synthetic:receipt'],
                    },
                  ]
                : [],
          },
        ],
      }),
      requestTransition: async (session, request) => {
        sent.push({ session, request });
        state = 'simulated';
        return { status: 'accepted', reasons: [] };
      },
    },
    consolePage: async () => {
      const built = await readFile(dist + 'activation-admin.html', 'utf8');
      // The shipped page is English, left to right. The right-to-left run only turns the
      // document direction, to check the layout and axe rules under dir="rtl".
      return direction === 'rtl'
        ? built.replace('<html lang="en" dir="ltr">', '<html lang="ar" dir="rtl">')
        : built;
    },
  });
  await page.route(origin + '/**', async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    if (/^\/assets\/[a-zA-Z0-9_-]+\.(?:js|css)$/.test(url.pathname)) {
      await route.fulfill({
        status: 200,
        contentType: url.pathname.endsWith('.js') ? 'text/javascript' : 'text/css',
        body: await readFile(dist + url.pathname.slice(1)),
      });
      return;
    }
    const body = request.postDataBuffer();
    const response = await handler(
      new Request(request.url(), {
        method: request.method(),
        headers: await request.allHeaders(),
        ...(body === null ? {} : { body: new Uint8Array(body) }),
      }),
    );
    await route.fulfill({
      status: response.status,
      headers: Object.fromEntries(response.headers),
      body: Buffer.from(await response.arrayBuffer()),
    });
  });
  if (withCookie)
    await page
      .context()
      .addCookies([{ name: 'ph_activation_admin', value: adminCookie, url: origin }]);
  const response = await page.goto(origin + adminConsolePath);
  return { sent, response };
}

for (const direction of ['ltr', 'rtl'] as const) {
  test(`administrator matrix page, ${direction}, loads under its content security policy with no axe violations`, async ({
    page,
  }) => {
    const blocked: string[] = [];
    page.on('console', (message) => {
      if (message.type() === 'error') blocked.push(message.text());
    });
    const { response } = await open(page, direction);
    expect(response?.status()).toBe(200);
    expect(response?.headers()['content-security-policy']).toContain("script-src 'self';");
    await expect(page.locator('html')).toHaveAttribute('dir', direction);
    await expect(page.locator('#activation-status')).toHaveText('Activation matrix loaded.');
    await expect(page.getByText('documents.intake').first()).toBeVisible();
    await expect(page.getByLabel('Evidence IDs', { exact: true })).toBeVisible();
    await expect(page.locator('[data-current-state]')).toHaveText('scaffolded');
    expect(await page.content()).not.toContain(adminCookie);

    const { violations } = await new AxeBuilder({ page }).analyze();
    expect(violations.map((violation) => violation.id)).toEqual([]);
    expect(blocked).toEqual([]);
  });
}

test('a transition sent from the page reaches the console once, as the administrator session, and the page shows the refreshed state', async ({
  page,
}) => {
  const { sent } = await open(page, 'ltr');
  await page.getByLabel('Evidence IDs', { exact: true }).fill('receipt');
  await page.getByLabel('Approval IDs', { exact: true }).fill('approval');
  await page.getByRole('button', { name: 'Request transition', exact: true }).focus();
  await page.keyboard.press('Enter');
  await expect(page.locator('[data-current-state]')).toHaveText('simulated');
  expect(sent).toEqual([
    {
      session: 'nsn-dedicated-admin',
      request: {
        tenantId: 'northwind-synthetic',
        moduleId: 'documents.intake',
        targetState: 'simulated',
        approvalIds: ['approval'],
        evidenceIds: ['receipt'],
      },
    },
  ]);
});

test('without the administrator cookie the browser gets a 401 and no page', async ({ page }) => {
  const { response } = await open(page, 'ltr', false);
  expect(response?.status()).toBe(401);
  expect(await page.content()).not.toContain(adminCsrf);
  await expect(page.locator('#activation-console')).toHaveCount(0);
});
