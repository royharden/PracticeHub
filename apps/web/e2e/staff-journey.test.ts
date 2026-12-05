import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';

// No webServer, route doubles, dotenv or default target. Runtime owner supplies the admitted URL.
const loopbackOrigin = /^http:\/\/127\.0\.0\.1:2\d{4}$/;
const target = process.env['PH_STAFF_JOURNEY_URL'];
if (target === undefined || !loopbackOrigin.test(target)) {
  throw new Error(
    'An admitted PH_STAFF_JOURNEY_URL loopback origin is required; this test opens no server.',
  );
}
// `local:staff --wrong-signer` serves the same session here while verifying a different person.
const wrongSigner = process.env['PH_STAFF_JOURNEY_WRONG_SIGNER_URL'];
// Select only the filing-refusal case on a separate disposable target with scaffolded grants.
const grantsReset = process.env['PH_STAFF_JOURNEY_GRANTS_RESET'] === '1';

const refusedBySafeguards = {
  status: 403,
  body: {
    error: {
      code: 'refused',
      message: 'The operation was refused by the workflow safeguards.',
    },
  },
};

async function connect(page: Page, origin: string) {
  await page.goto(origin + '/front-desk');
  await page
    .getByRole('button', {
      name: 'Connect synthetic staff session',
      exact: true,
    })
    .click();
  await expect(page.getByRole('status')).toContainText('session connected');
}

async function connectWithIdentity(page: Page, origin: string) {
  const [sessionResponse] = await Promise.all([
    page.waitForResponse('**/api/session'),
    connect(page, origin),
  ]);
  const {
    status: { tenantId, actorRef },
  } = (await sessionResponse.json()) as { status: { tenantId: string; actorRef: string } };
  expect(tenantId).toEqual(expect.any(String));
  expect(actorRef).toEqual(expect.any(String));

  return { tenantId, actorRef };
}

function queueRows(page: Page) {
  return page.getByRole('region', { name: '3. Work queue' }).getByRole('listitem');
}

function denyRows(page: Page) {
  return page
    .getByRole('region', { name: 'Audit readback' })
    .getByRole('listitem')
    .filter({ hasText: '· deny ·' });
}

/**
 * Rows arrive after the outcome text, so counts are only meaningful after this. The text alone
 * proves nothing, because an earlier refresh may have left it on screen. Busy is set before the
 * first read goes out and clears after the last result is applied, so a response followed by an
 * enabled button means this click's reads are on the page. A failed read leaves an alert instead.
 */
async function refreshed(page: Page) {
  const refresh = page.getByRole('button', {
    name: 'Refresh authoritative records',
    exact: true,
  });
  // Enabled first, so a late response from the previous action cannot stand in for this click's.
  await expect(refresh).toBeEnabled();
  const firstRead = page.waitForResponse('**/api/*');
  await refresh.click();
  await firstRead;
  await expect(refresh).toBeEnabled();
  await expect(page.getByRole('status')).toHaveText('Authoritative records refreshed.');
}

async function submitAndFile(page: Page) {
  await page.getByRole('checkbox', { name: 'Collection consent recorded' }).check();
  await page.getByRole('button', { name: 'Submit intake', exact: true }).click();
  await expect(page.getByRole('status')).toContainText('Intake submitted');
  await page.getByRole('button', { name: 'File document', exact: true }).click();
  await expect(page.getByRole('status')).toContainText('filing confirmed');
  const review = page.getByRole('region', { name: '2. Review and sign' });
  const summary = /Document (\S+) · filed · Version (\d+)/.exec(await review.innerText());
  if (summary === null) throw new Error('The filed document summary was not rendered.');
  return { review, request: { documentId: summary[1], expectedVersion: Number(summary[2]) } };
}

/** Signs past the page's buttons, so the service itself has to refuse. */
async function signDirectly(page: Page, request: unknown) {
  return page.evaluate(async (body) => {
    const session = await fetch('/api/session', { method: 'POST', credentials: 'same-origin' });
    const { csrf } = (await session.json()) as { csrf: string };
    const signed = await fetch('/api/sign', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'content-type': 'application/json', 'x-staff-csrf': csrf },
      body: JSON.stringify(body),
    });
    return { status: signed.status, body: (await signed.json()) as unknown };
  }, request);
}

async function auditIds(page: Page) {
  return page.evaluate(async () => {
    const audit = await fetch('/api/audit', { credentials: 'same-origin' });
    return ((await audit.json()) as { auditId: string }[]).map((entry) => entry.auditId);
  });
}

test('served synthetic staff intake, filing, signing and authoritative readback', async ({
  page,
}, testInfo) => {
  const { tenantId, actorRef } = await connectWithIdentity(page, target);
  await page.getByRole('checkbox', { name: 'Collection consent recorded' }).check();
  const submission = page.waitForResponse('**/api/intake');
  await page.getByRole('button', { name: 'Submit intake', exact: true }).click();
  const { documentId, intakeRef, workItemRef } = (await (await submission).json()) as {
    intakeRef: string;
    documentId: string;
    workItemRef: string;
  };
  await expect(page.getByRole('status')).toContainText('Intake submitted');
  await expect(page.getByRole('region', { name: '3. Work queue' })).toContainText(workItemRef);
  expect(intakeRef).toEqual(expect.any(String));
  const fileResponse = page.waitForResponse('**/api/file');
  await page.getByRole('button', { name: 'File document', exact: true }).click();
  const filed = await (await fileResponse).json();
  expect(filed).toMatchObject({ documentId, status: 'filed' });
  await expect(page.getByRole('status')).toContainText('filing confirmed');
  const signResponse = page.waitForResponse('**/api/sign');
  await page.getByRole('button', { name: 'Request simulated signature', exact: true }).click();
  const signed = (await (await signResponse).json()) as { version: number };
  expect(signed).toMatchObject({
    documentId,
    status: 'signed',
    signatureMode: 'synthetic-simulator',
  });
  expect([filed.version, signed.version]).toEqual([1, 2]);
  await expect(page.getByRole('status')).toContainText('signing confirmed');
  const [queueResponse, auditResponse] = await Promise.all([
    page.waitForResponse('**/api/queue'),
    page.waitForResponse('**/api/audit'),
    refreshed(page),
  ]);
  await expect(page.getByRole('region', { name: '2. Review and sign' })).toContainText(
    `Document ${documentId} · signed · Version ${signed.version} ·`,
  );
  const queue = (await queueResponse.json()) as {
    item: { workItemId: string; status: string };
    slaState: string;
  }[];
  const item = queue.find((row) => row.item.workItemId === workItemRef);
  if (!item) throw new Error('The refreshed queue is missing this intake work item.');
  await expect(
    page
      .getByRole('region', { name: '3. Work queue' })
      .getByText(`${workItemRef} · ${item.item.status} · ${item.slaState}`, { exact: true }),
  ).toHaveCount(1);
  const audit = (await auditResponse.json()) as {
    auditId: string;
    action: string;
    decision: string | null;
    subjectRef: string | null;
  }[];
  const signedAuditId = `${documentId}-signed`;
  expect(audit).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ auditId: `${documentId}-filed`, action: 'document-filed' }),
      expect.objectContaining({
        auditId: signedAuditId,
        action: 'capability-check',
        decision: 'allow',
      }),
    ]),
  );
  // The page omits audit IDs and several rows may have identical wording. Compare the
  // whole ordered projection, including duplicates, after matching the served IDs.
  await expect(
    page.getByRole('region', { name: 'Audit readback' }).getByRole('listitem'),
  ).toHaveText(
    audit.map(
      (row) =>
        `${row.action} · ${row.decision ?? 'Recorded'} · ${row.subjectRef ?? 'Staff session'}`,
    ),
  );
  await testInfo.attach('normal-signed-intake', {
    contentType: 'application/json',
    body: JSON.stringify({
      origin: target,
      tenantId,
      actorRef,
      intakeRef,
      documentId,
      workItemRef,
      signedVersion: signed.version,
      signedAuditId,
    }),
  });
});

test('declined collection consent does not become a filed or signed document', async ({ page }) => {
  await connect(page, target);
  const queuedBefore = await queueRows(page).count();
  await page.getByRole('button', { name: 'Submit intake', exact: true }).click();
  await expect(page.getByRole('status')).toHaveText(
    'Collection consent declined. Intake was not submitted.',
  );
  await expect(page.getByRole('button', { name: 'File document', exact: true })).toHaveCount(0);
  await expect(
    page.getByRole('button', {
      name: 'Request simulated signature',
      exact: true,
    }),
  ).toHaveCount(0);
  await refreshed(page);
  await expect(queueRows(page)).toHaveCount(queuedBefore);
});

// Fault injection on the real server: the intake commits, only its response is dropped.
test('dropped intake response stays blocked until same-identity recovery', async ({ page }) => {
  const identities: string[] = [];
  let committed: { status: number; documentId?: string } | undefined;
  await page.route(
    '**/api/intake',
    async (route) => {
      const response = await route.fetch();
      committed = {
        status: response.status(),
        ...((await response.json()) as { documentId?: string }),
      };
      await route.abort('connectionreset');
    },
    { times: 1 },
  );
  page.on('request', (request) => {
    if (request.url().endsWith('/api/intake')) {
      identities.push((request.postDataJSON() as { requestId: string }).requestId);
    }
  });
  const reset = page.getByRole('button', { name: 'Start another intake', exact: true });
  const recover = page.getByRole('button', { name: 'Recover intake', exact: true });
  await page.goto(target + '/front-desk');
  await page
    .getByRole('button', {
      name: 'Connect synthetic staff session',
      exact: true,
    })
    .click();
  await expect(page.getByRole('status')).toContainText('session connected');
  const queue = page.getByRole('region', { name: '3. Work queue' }).getByRole('listitem');
  const queuedBefore = await queue.count();
  await page.getByRole('checkbox', { name: 'Collection consent recorded' }).check();
  await page.getByRole('button', { name: 'Submit intake', exact: true }).click();
  await expect(recover).toBeEnabled();
  await expect(reset).toBeDisabled();
  await page.getByRole('button', { name: 'Refresh authoritative records', exact: true }).click();
  await expect(page.getByRole('alert')).toContainText('does not confirm the intake');
  await expect(reset).toBeDisabled();
  await page.getByRole('button', { name: 'Reconnect staff session', exact: true }).click();
  await expect(page.getByRole('alert')).toContainText('Select Recover intake');
  await expect(reset).toBeDisabled();
  await recover.click();
  await expect(page.getByRole('status')).toContainText('Intake submitted');
  await expect(recover).toHaveCount(0);
  await expect(reset).toBeEnabled();
  expect(new Set(identities).size).toBe(1);
  // The dropped response had committed, and recovery reached that record instead of a new one.
  expect(committed?.status).toBe(200);
  await expect(page.getByRole('region', { name: '2. Review and sign' })).toContainText(
    `Document ${String(committed?.documentId)} ·`,
  );
  await expect(queue).toHaveCount(queuedBefore + 1);
});

test('document with no attribute line is refused and can be corrected', async ({ page }) => {
  await connect(page, target);
  const queuedBefore = await queueRows(page).count();
  await page.getByRole('checkbox', { name: 'Collection consent recorded' }).check();
  const text = page.getByRole('textbox', { name: 'Synthetic document text' });
  const original = await text.inputValue();
  await text.fill('Synthetic note with no attribute line.');
  await page.getByRole('button', { name: 'Submit intake', exact: true }).click();
  await expect(page.getByRole('alert')).toContainText(
    'Check the submitted fields. Nothing was recorded.',
  );
  await expect(page.getByRole('button', { name: 'File document', exact: true })).toHaveCount(0);
  await expect(page.getByText('No intake document selected.')).toBeVisible();
  await refreshed(page);
  await expect(queueRows(page)).toHaveCount(queuedBefore);
  await text.fill(original);
  await page.getByRole('button', { name: 'Submit intake', exact: true }).click();
  await expect(page.getByRole('status')).toContainText('Intake submitted');
});

test('signing after consent is withdrawn is refused and leaves the document unsigned', async ({
  page,
}) => {
  await connect(page, target);
  const { review, request } = await submitAndFile(page);
  await refreshed(page);
  const queuedBefore = await queueRows(page).count();
  // The served clock is whole seconds, and a withdrawal in the intake's own second is refused.
  await page.waitForTimeout(1_100);
  await page.getByRole('button', { name: 'Withdraw collection consent', exact: true }).click();
  await expect(page.getByRole('status')).toContainText('Consent withdrawn');
  await expect(
    page.getByRole('button', { name: 'Request simulated signature', exact: true }),
  ).toBeDisabled();
  expect(await signDirectly(page, request)).toEqual(refusedBySafeguards);
  await refreshed(page);
  await expect(review).toContainText('· filed ·');
  await expect(review).toContainText('Consent declined');
  await expect(queueRows(page)).toHaveCount(queuedBefore);
  expect(await auditIds(page)).not.toContain(`${request.documentId}-signed`);
});

test('signing as a different verified person is refused and leaves the document unsigned', async ({
  browser,
  page,
}) => {
  test.skip(wrongSigner === undefined, 'NOT RUN: needs PH_STAFF_JOURNEY_WRONG_SIGNER_URL');
  if (wrongSigner === undefined || !loopbackOrigin.test(wrongSigner)) {
    throw new Error('PH_STAFF_JOURNEY_WRONG_SIGNER_URL must be an admitted loopback origin.');
  }
  await connect(page, target);
  const { review, request } = await submitAndFile(page);
  await refreshed(page);
  const queuedBefore = await queueRows(page).count();

  // A separate context: browser cookies ignore the port, and each instance sets its own cookie.
  const other = await browser.newContext();
  const signer = await other.newPage();
  await signer.goto(wrongSigner);
  const refusal = await signDirectly(signer, request);
  await other.close();
  expect(refusal).toEqual(refusedBySafeguards);

  await refreshed(page);
  await expect(review).toContainText('· filed ·');
  await expect(review).not.toContainText('· signed ·');
  await expect(queueRows(page)).toHaveCount(queuedBefore);
  expect(await auditIds(page)).not.toContain(`${request.documentId}-signed`);
});

// The deny row has no document subject. Run this case on the serialized grants-reset target.
test('capability refused at filing leaves the document unfiled and audits the denial', async ({
  page,
}, testInfo) => {
  test.skip(!grantsReset, 'NOT RUN: needs PH_STAFF_JOURNEY_GRANTS_RESET=1 after seed 005');
  const { tenantId, actorRef } = await connectWithIdentity(page, target);

  await page.getByRole('checkbox', { name: 'Collection consent recorded' }).check();
  const [submission] = await Promise.all([
    page.waitForResponse('**/api/intake'),
    page.getByRole('button', { name: 'Submit intake', exact: true }).click(),
  ]);
  const { documentId, intakeRef, workItemRef } = await submission.json();
  expect(intakeRef).toEqual(expect.any(String));
  expect(workItemRef).toEqual(expect.any(String));
  await expect(page.getByRole('status')).toContainText('Intake submitted');
  await refreshed(page);
  const review = page.getByRole('region', { name: '2. Review and sign' });
  const summary = /Document (\S+) · quarantined · Version (\d+) ·/.exec(await review.innerText());
  if (!summary || summary[1] !== documentId)
    throw new Error('Expected this intake’s quarantined document.');
  const deniedBefore = await denyRows(page).count();
  const priorAuditIds = new Set(await auditIds(page));
  const queuedBefore = await queueRows(page).count();
  const [filing] = await Promise.all([
    page.waitForResponse('**/api/file'),
    page.getByRole('button', { name: 'File document', exact: true }).click(),
  ]);
  expect(filing.request().postDataJSON()).toMatchObject({ documentId });
  expect({ status: filing.status(), body: await filing.json() }).toEqual(refusedBySafeguards);
  await expect(page.getByRole('alert')).toContainText(refusedBySafeguards.body.error.message);
  const [auditResponse] = await Promise.all([
    page.waitForResponse('**/api/audit'),
    refreshed(page),
  ]);
  await expect(review).toContainText(summary[0]);
  await expect(review).not.toContainText('· filed ·');
  await expect(denyRows(page)).toHaveCount(deniedBefore + 1);
  await expect(queueRows(page)).toHaveCount(queuedBefore);
  await expect(queueRows(page).filter({ hasText: workItemRef })).toHaveCount(1);

  const rows = (await auditResponse.json()) as {
    auditId: string;
    decision: string | null;
    action: string;
  }[];
  const added = rows.filter((row) => !priorAuditIds.has(row.auditId));
  const [denial] = added;
  if (added.length !== 1 || !denial)
    throw new Error(`Expected one new audit row after refused filing, got ${added.length}.`);
  expect(denial).toMatchObject({
    action: 'capability-check',
    decision: 'deny',
    auditId: expect.stringMatching(/^deny-.+/),
  });
  await testInfo.attach('capability-filing-refusal', {
    contentType: 'application/json',
    body: JSON.stringify({
      tenantId,
      actorRef,
      intakeRef,
      documentId,
      workItemRef,
      origin: target,
      configuration: 'seed-005',
      operation: 'file',
      priorStatus: 'quarantined',
      version: Number(summary[2]),
      denialAuditId: denial.auditId,
    }),
  });
});

// Keep last: this uses up the only served session, and an expired one cannot be revived.
test('idle session expires and later reads and writes are refused', async ({ page }) => {
  test.skip(grantsReset, 'NOT RUN: runs on the normal grants pass');
  test.setTimeout(360_000);
  await connect(page, target);
  await page.getByRole('checkbox', { name: 'Collection consent recorded' }).check();
  await page.getByRole('button', { name: 'Submit intake', exact: true }).click();
  await expect(page.getByRole('status')).toContainText('Intake submitted');
  await page.waitForTimeout(305_000);
  await page.getByRole('button', { name: 'File document', exact: true }).click();
  await expect(page.getByRole('alert')).toContainText('The staff session is unavailable.');
  await page.getByRole('button', { name: 'Refresh authoritative records', exact: true }).click();
  await expect(page.getByRole('alert')).toContainText('The staff session is unavailable.');
  await page.getByRole('button', { name: 'Reconnect staff session', exact: true }).click();
  await expect(page.getByRole('alert')).toContainText('The staff session is unavailable.');
  await expect(page.getByRole('region', { name: '2. Review and sign' })).toContainText(
    '· quarantined ·',
  );
});
