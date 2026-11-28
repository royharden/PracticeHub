import { readFileSync } from 'node:fs';

import { expect, test, type Page } from '@playwright/test';
import ts from 'typescript';

import type {
  ActivationConsolePortV1,
  ActivationConsoleSnapshotV1,
  ActivationTransitionRequestV1,
  mountActivationConsole,
} from '../src/activation-console/index.js';

const snapshot: ActivationConsoleSnapshotV1 = {
  tenantId: 'tenant-synthetic-1',
  modules: [
    {
      moduleId: 'synthetic-module',
      currentState: 'scaffolded',
      allowedTransitions: [
        {
          targetState: 'simulated',
          permitted: true,
          reasons: [],
          requiredApprovals: ['Sponsor approval'],
          requiredEvidence: ['Synthetic journey evidence'],
        },
        {
          targetState: 'active',
          permitted: false,
          reasons: ['Capability ceiling: simulated'],
          requiredApprovals: ['Clinical sign-off'],
          requiredEvidence: ['Required external evidence'],
        },
      ],
    },
  ],
};

type Scenario =
  | 'refused'
  | 'pending'
  | 'accepted'
  | 'failed'
  | 'refresh-failed'
  | 'mismatched-tenant'
  | 'delayed'
  | 'accepted-with-choices'
  | 'accepted-unchanged';
interface BrowserHarness {
  api: { mountActivationConsole: typeof mountActivationConsole };
  calls: ActivationTransitionRequestV1[];
  refreshes: string[];
  handle: ReturnType<typeof mountActivationConsole>;
  release?: () => void;
}

// Compile only this owned, import-free browser module for a no-server DOM journey.
const source = readFileSync(new URL('../src/activation-console/index.ts', import.meta.url), 'utf8');
const browserModule = ts.transpileModule(source, {
  compilerOptions: { target: ts.ScriptTarget.ES2024, module: ts.ModuleKind.ESNext },
}).outputText;

async function mount(page: Page, scenario: Scenario = 'refused', input = snapshot): Promise<void> {
  await page.route('**/*', (route) => route.abort());
  await page.setContent(
    '<!doctype html><html lang="en"><head><title>Synthetic activation console</title></head><body><main id="host"></main></body></html>',
  );
  await page.addScriptTag({
    type: 'module',
    content: `${browserModule}\nglobalThis.api = { mountActivationConsole };`,
  });
  await page.waitForFunction(() => 'api' in globalThis);
  await page.evaluate(
    ({ initial, mode }) => {
      const harness = globalThis as unknown as BrowserHarness;
      harness.calls = [];
      harness.refreshes = [];
      const port: ActivationConsolePortV1 = {
        requestTransition: async (request) => {
          harness.calls.push(request);
          if (mode === 'failed') throw new Error('Synthetic transport failure');
          if (mode === 'delayed')
            await new Promise<void>((resolve) => {
              harness.release = resolve;
            });
          return {
            status: mode === 'pending' ? 'pending' : mode === 'refused' ? 'refused' : 'accepted',
            reasons: [
              mode === 'refused'
                ? 'Approval evidence does not match this tenant.'
                : 'Synthetic decision',
            ],
          };
        },
        loadSnapshot: async (tenantId) => {
          harness.refreshes.push(tenantId);
          if (mode === 'refresh-failed') throw new Error('Synthetic refresh failure');
          return {
            ...initial,
            tenantId: mode === 'mismatched-tenant' ? 'tenant-synthetic-2' : tenantId,
            modules: initial.modules.map((module) => ({
              ...module,
              currentState: mode === 'accepted-unchanged' ? module.currentState : 'simulated',
              allowedTransitions: mode === 'accepted-with-choices' ? module.allowedTransitions : [],
            })),
          };
        },
      };
      const host = document.getElementById('host');
      if (host === null) throw new Error('Missing synthetic host');
      harness.handle = harness.api.mountActivationConsole(host, initial, port);
    },
    { initial: input, mode: scenario },
  );
}

async function fillRequest(page: Page): Promise<void> {
  await page.getByLabel('Evidence IDs', { exact: true }).fill('evidence-1, evidence-1\nevidence-2');
  await page.getByLabel('Approval IDs', { exact: true }).fill('approval-1');
}

async function calls(page: Page): Promise<ActivationTransitionRequestV1[]> {
  return page.evaluate(() => (globalThis as unknown as BrowserHarness).calls);
}

test('matrix presents states, requirements, denied reasons, and keyboard labelled controls', async ({
  page,
}) => {
  await mount(page);
  await expect(page.getByRole('table')).toHaveAccessibleName(
    'Module activation states and transition requirements',
  );
  await expect(page.locator('[data-current-state]')).toHaveText('scaffolded');
  await expect(page.getByText('Capability ceiling: simulated')).toBeVisible();
  await expect(page.getByText('Sponsor approval', { exact: true })).toBeVisible();
  await expect(page.getByText('Synthetic journey evidence', { exact: true })).toBeVisible();
  await expect(page.getByRole('option', { name: 'active', exact: true })).toBeDisabled();
  await page.getByLabel('Target state', { exact: true }).focus();
  await page.keyboard.press('Tab');
  await expect(page.getByLabel('Evidence IDs', { exact: true })).toBeFocused();
  await expect(page.getByRole('form')).toHaveAccessibleName(
    'Request transition for synthetic-module',
  );
  expect(await calls(page)).toEqual([]);
  await page.screenshot({ path: test.info().outputPath('matrix.png'), fullPage: true });
});

test('untrusted tenant, module, target and requirement strings stay text', async ({ page }) => {
  const hostile = '<img src=x onerror="globalThis.injected=true">';
  await mount(page, 'refused', {
    tenantId: hostile,
    modules: [
      {
        moduleId: hostile,
        currentState: hostile,
        allowedTransitions: [
          {
            targetState: hostile,
            permitted: false,
            reasons: [hostile],
            requiredApprovals: [hostile],
            requiredEvidence: [hostile],
          },
        ],
      },
    ],
  });
  await expect(page.locator('#host img, #host script')).toHaveCount(0);
  await expect(page.locator('[data-current-state]')).toHaveText(hostile);
  await expect(page.getByRole('option', { name: hostile, exact: true })).toBeDisabled();
  expect(await page.evaluate(() => 'injected' in globalThis)).toBe(false);
});

test('required IDs prevent an empty request; keyboard submission sends exact opaque IDs', async ({
  page,
}) => {
  await mount(page);
  await page.getByRole('button', { name: 'Request transition', exact: true }).click();
  expect(await calls(page)).toEqual([]);
  await fillRequest(page);
  await page.getByRole('button', { name: 'Request transition', exact: true }).focus();
  await page.keyboard.press('Enter');
  await expect(page.getByRole('alert')).toContainText('Request refused.');
  expect(await calls(page)).toEqual([
    {
      tenantId: 'tenant-synthetic-1',
      moduleId: 'synthetic-module',
      targetState: 'simulated',
      evidenceIds: ['evidence-1', 'evidence-2'],
      approvalIds: ['approval-1'],
    },
  ]);
  await expect(page.getByRole('alert')).toContainText(
    'Approval evidence does not match this tenant.',
  );
  await expect(page.locator('[data-current-state]')).toHaveText('scaffolded');
  await expect(page.getByLabel('Target state', { exact: true })).toBeFocused();
});

test('pending response keeps state and prevents resubmission until refresh', async ({ page }) => {
  await mount(page, 'pending');
  await fillRequest(page);
  await page.getByRole('button', { name: 'Request transition', exact: true }).click();
  await expect(page.getByRole('status')).toContainText('Request pending.');
  await expect(page.locator('[data-current-state]')).toHaveText('scaffolded');
  await expect(
    page.getByRole('button', { name: 'Request transition', exact: true }),
  ).toBeDisabled();
  expect(await page.evaluate(() => (globalThis as unknown as BrowserHarness).refreshes)).toEqual(
    [],
  );
  await page.getByRole('button', { name: 'Refresh activation snapshot' }).click();
  await expect(page.getByRole('status')).toHaveText('Activation snapshot refreshed.');
  expect(await calls(page)).toHaveLength(1);
});

test('request failure shows uncertainty and blocks accidental replay', async ({ page }) => {
  await mount(page, 'failed');
  await fillRequest(page);
  await page.getByRole('button', { name: 'Request transition', exact: true }).click();
  await expect(page.getByRole('alert')).toContainText('its outcome is unknown');
  await expect(page.locator('[data-current-state]')).toHaveText('scaffolded');
  await expect(
    page.getByRole('button', { name: 'Request transition', exact: true }),
  ).toBeDisabled();
  expect(await calls(page)).toHaveLength(1);
});

test('accepted response refreshes the same tenant before displaying new state', async ({
  page,
}) => {
  await mount(page, 'accepted');
  await fillRequest(page);
  await page.getByRole('button', { name: 'Request transition', exact: true }).click();
  await expect(page.getByRole('status')).toContainText('the refreshed snapshot is displayed');
  await expect(page.locator('[data-current-state]')).toHaveText('simulated');
  expect(await page.evaluate(() => (globalThis as unknown as BrowserHarness).refreshes)).toEqual([
    'tenant-synthetic-1',
  ]);
  await expect(
    page.getByRole('button', { name: 'Request transition', exact: true }),
  ).toBeDisabled();
});

test('accepted command never substitutes requested state for an unchanged snapshot', async ({
  page,
}) => {
  await mount(page, 'accepted-unchanged');
  await fillRequest(page);
  await page.getByRole('button', { name: 'Request transition', exact: true }).click();
  await expect(page.getByRole('status')).toContainText('the refreshed snapshot is displayed');
  await expect(page.locator('[data-current-state]')).toHaveText('scaffolded');
});

for (const scenario of ['refresh-failed', 'mismatched-tenant'] as const) {
  test(`accepted request with ${scenario} retains old state and exposes refresh failure`, async ({
    page,
  }) => {
    await mount(page, scenario);
    await fillRequest(page);
    await page.getByRole('button', { name: 'Request transition', exact: true }).click();
    await expect(page.getByRole('alert')).toContainText(
      'Request accepted, but snapshot refresh failed.',
    );
    await expect(page.locator('[data-current-state]')).toHaveText('scaffolded');
    await expect(
      page.getByRole('button', { name: 'Request transition', exact: true }),
    ).toBeDisabled();
    expect(await page.locator('#host').textContent()).not.toContain('tenant-synthetic-2');
  });
}

test('in-flight request disables controls, suppresses duplicate submits and survives destroy', async ({
  page,
}) => {
  await mount(page, 'delayed');
  await fillRequest(page);
  await page.getByRole('button', { name: 'Request transition', exact: true }).click();
  await expect(page.getByRole('status')).toContainText('in progress');
  await expect(page.getByLabel('Target state', { exact: true })).toBeDisabled();
  await page.getByRole('form').dispatchEvent('submit');
  expect(await calls(page)).toHaveLength(1);
  await page.evaluate(() => {
    const harness = globalThis as unknown as BrowserHarness;
    harness.handle.destroy();
    harness.release?.();
  });
  await expect(page.locator('#host')).toBeEmpty();
  expect(await page.evaluate(() => (globalThis as unknown as BrowserHarness).refreshes)).toEqual(
    [],
  );
});

test('empty snapshot displays an accessible empty state without a request action', async ({
  page,
}) => {
  await mount(page, 'refused', { tenantId: 'tenant-synthetic-1', modules: [] });
  await expect(page.getByText('No modules in this snapshot.')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Request transition', exact: true })).toHaveCount(
    0,
  );
});

const multiModuleSnapshot: ActivationConsoleSnapshotV1 = {
  ...snapshot,
  modules: snapshot.modules.flatMap((module) =>
    ['module-a', 'module-b'].map((moduleId) => ({
      ...module,
      moduleId,
      allowedTransitions: [
        ...module.allowedTransitions,
        {
          targetState: 'reviewed',
          permitted: true,
          reasons: [],
          requiredApprovals: ['Sponsor approval'],
          requiredEvidence: ['Synthetic journey evidence'],
        },
      ],
    })),
  ),
};

test('another module refusal preserves unsent drafts and their exact request IDs', async ({
  page,
}) => {
  // WP077B-RV17-01: replacing the matrix used to erase module-b's uncaptured edits.
  await mount(page, 'refused', multiModuleSnapshot);
  const moduleA = page.getByRole('form', { name: 'Request transition for module-a' });
  const moduleB = page.getByRole('form', { name: 'Request transition for module-b' });
  await moduleB.getByLabel('Evidence IDs', { exact: true }).fill('module-b-unsent-evidence');
  await moduleB.getByLabel('Approval IDs', { exact: true }).fill('module-b-unsent-approval');
  await moduleA.getByLabel('Evidence IDs', { exact: true }).fill('module-a-evidence');
  await moduleA.getByLabel('Approval IDs', { exact: true }).fill('module-a-approval');
  await moduleA.getByRole('button', { name: 'Request transition', exact: true }).click();
  await expect(page.getByRole('alert')).toContainText('Request refused.');
  await expect(moduleB.getByLabel('Evidence IDs', { exact: true })).toHaveValue(
    'module-b-unsent-evidence',
  );
  await expect(moduleB.getByLabel('Approval IDs', { exact: true })).toHaveValue(
    'module-b-unsent-approval',
  );
  await moduleB.getByRole('button', { name: 'Request transition', exact: true }).click();
  expect(await calls(page)).toEqual([
    {
      tenantId: snapshot.tenantId,
      moduleId: 'module-a',
      targetState: 'simulated',
      evidenceIds: ['module-a-evidence'],
      approvalIds: ['module-a-approval'],
    },
    {
      tenantId: snapshot.tenantId,
      moduleId: 'module-b',
      targetState: 'simulated',
      evidenceIds: ['module-b-unsent-evidence'],
      approvalIds: ['module-b-unsent-approval'],
    },
  ]);
});

test('changing another module target preserves every draft and sends the selected target', async ({
  page,
}) => {
  await mount(page, 'refused', multiModuleSnapshot);
  const moduleA = page.getByRole('form', { name: 'Request transition for module-a' });
  const moduleB = page.getByRole('form', { name: 'Request transition for module-b' });
  await moduleB.getByLabel('Evidence IDs', { exact: true }).fill('b-evidence');
  await moduleB.getByLabel('Approval IDs', { exact: true }).fill('b-approval');
  await moduleA.getByLabel('Evidence IDs', { exact: true }).fill('a-evidence');
  await moduleA.getByLabel('Approval IDs', { exact: true }).fill('a-approval');
  await moduleA.getByLabel('Target state', { exact: true }).selectOption('reviewed');
  await expect(moduleB.getByLabel('Evidence IDs', { exact: true })).toHaveValue('b-evidence');
  await expect(moduleB.getByLabel('Approval IDs', { exact: true })).toHaveValue('b-approval');
  await expect(moduleB.getByLabel('Target state', { exact: true })).toHaveValue('simulated');
  await expect(moduleA.getByLabel('Evidence IDs', { exact: true })).toHaveValue('a-evidence');
  await expect(moduleA.getByLabel('Approval IDs', { exact: true })).toHaveValue('a-approval');
  expect(await calls(page)).toEqual([]);
  await moduleA.getByRole('button', { name: 'Request transition', exact: true }).click();
  expect((await calls(page))[0]).toEqual({
    tenantId: snapshot.tenantId,
    moduleId: 'module-a',
    targetState: 'reviewed',
    evidenceIds: ['a-evidence'],
    approvalIds: ['a-approval'],
  });
});

test('accepted same-tenant refresh clears only the completed module draft', async ({ page }) => {
  await mount(page, 'accepted-with-choices', multiModuleSnapshot);
  const moduleA = page.getByRole('form', { name: 'Request transition for module-a' });
  const moduleB = page.getByRole('form', { name: 'Request transition for module-b' });
  await moduleB.getByLabel('Target state', { exact: true }).selectOption('reviewed');
  await moduleB.getByLabel('Evidence IDs', { exact: true }).fill('b-unsent-evidence');
  await moduleB.getByLabel('Approval IDs', { exact: true }).fill('b-unsent-approval');
  await moduleA.getByLabel('Evidence IDs', { exact: true }).fill('a-evidence');
  await moduleA.getByLabel('Approval IDs', { exact: true }).fill('a-approval');
  await moduleA.getByRole('button', { name: 'Request transition', exact: true }).click();
  await expect(page.getByRole('status')).toContainText('the refreshed snapshot is displayed');
  await expect(moduleA.getByLabel('Evidence IDs', { exact: true })).toHaveValue('');
  await expect(moduleA.getByLabel('Approval IDs', { exact: true })).toHaveValue('');
  await expect(moduleB.getByLabel('Target state', { exact: true })).toHaveValue('reviewed');
  await expect(moduleB.getByLabel('Evidence IDs', { exact: true })).toHaveValue(
    'b-unsent-evidence',
  );
  await expect(moduleB.getByLabel('Approval IDs', { exact: true })).toHaveValue(
    'b-unsent-approval',
  );
  await moduleB.getByRole('button', { name: 'Request transition', exact: true }).click();
  expect((await calls(page))[1]).toEqual({
    tenantId: snapshot.tenantId,
    moduleId: 'module-b',
    targetState: 'reviewed',
    evidenceIds: ['b-unsent-evidence'],
    approvalIds: ['b-unsent-approval'],
  });
});

for (const scenario of ['pending', 'failed'] as const) {
  test(`${scenario} request refresh clears submitted IDs while preserving other unsent drafts`, async ({
    page,
  }) => {
    await mount(page, scenario, multiModuleSnapshot);
    const moduleA = page.getByRole('form', { name: 'Request transition for module-a' });
    const moduleB = page.getByRole('form', { name: 'Request transition for module-b' });
    await moduleB.getByLabel('Evidence IDs', { exact: true }).fill('b-unsent-evidence');
    await moduleB.getByLabel('Approval IDs', { exact: true }).fill('b-unsent-approval');
    await moduleA.getByLabel('Evidence IDs', { exact: true }).fill('a-submitted-evidence');
    await moduleA.getByLabel('Approval IDs', { exact: true }).fill('a-submitted-approval');
    await moduleA.getByRole('button', { name: 'Request transition', exact: true }).click();
    await expect(page.getByRole('status')).toContainText(
      scenario === 'pending' ? 'Request pending.' : 'its outcome is unknown',
    );
    await expect(
      moduleA.getByRole('button', { name: 'Request transition', exact: true }),
    ).toBeDisabled();
    await expect(
      moduleB.getByRole('button', { name: 'Request transition', exact: true }),
    ).toBeDisabled();
    await expect(moduleA.getByLabel('Evidence IDs', { exact: true })).toHaveValue(
      'a-submitted-evidence',
    );
    await page.getByRole('button', { name: 'Refresh activation snapshot' }).click();
    await expect(page.getByRole('status')).toHaveText('Activation snapshot refreshed.');
    await expect(moduleA.getByLabel('Evidence IDs', { exact: true })).toHaveValue('');
    await expect(moduleA.getByLabel('Approval IDs', { exact: true })).toHaveValue('');
    await expect(moduleB.getByLabel('Evidence IDs', { exact: true })).toHaveValue(
      'b-unsent-evidence',
    );
    await expect(moduleB.getByLabel('Approval IDs', { exact: true })).toHaveValue(
      'b-unsent-approval',
    );
    expect(await calls(page)).toHaveLength(1);
  });
}

for (const scenario of ['accepted-with-choices', 'refresh-failed'] as const) {
  test(`keyboard refresh with ${scenario} preserves unsent IDs and restores focus`, async ({
    page,
  }) => {
    await mount(page, scenario);
    await fillRequest(page);
    const refresh = page.getByRole('button', { name: 'Refresh activation snapshot' });
    await refresh.focus();
    await page.keyboard.press('Enter');
    if (scenario === 'refresh-failed') {
      await expect(page.getByRole('alert')).toContainText('Snapshot refresh failed.');
      await expect(
        page.getByRole('button', { name: 'Request transition', exact: true }),
      ).toBeDisabled();
    } else {
      await expect(page.getByRole('status')).toHaveText('Activation snapshot refreshed.');
    }
    await expect(refresh).toBeFocused();
    await expect(page.getByLabel('Evidence IDs', { exact: true })).toHaveValue(
      'evidence-1, evidence-1\nevidence-2',
    );
    await expect(page.getByLabel('Approval IDs', { exact: true })).toHaveValue('approval-1');
    expect(await calls(page)).toEqual([]);
  });
}
