import { readFileSync } from 'node:fs';

import { expect, test, type Page } from '@playwright/test';
import ts from 'typescript';

import type {
  ActivationConsolePortV1,
  ActivationConsoleSnapshotV1,
  ActivationTransitionRequestV1,
  ActivationTransitionResultV1,
  mountActivationConsole,
} from '../src/activation-console/index.js';

interface CorpusScenario {
  id: string;
  title: string;
  initialSnapshot: ActivationConsoleSnapshotV1;
  action: { kind: 'display' | 'requestTransition'; request?: ActivationTransitionRequestV1 };
  response?: ActivationTransitionResultV1;
  refresh?: {
    outcome: 'resolved' | 'rejected';
    snapshot?: ActivationConsoleSnapshotV1;
    error?: string;
  };
  expected: {
    visibleState: string;
    beforeRefreshState?: string;
    reasons: string[];
    reasonMatch?: string;
    requiredEvidence?: string[];
    requiredApprovals?: string[];
    requestMayBeSubmitted?: boolean;
    changedStateBeforeAuthoritativeRefresh?: boolean;
    displayedTenantIds?: string[];
    otherTenantModulesVisible?: boolean;
    textContentIncludes?: string[];
    executableNodesCreated?: number;
    eventHandlersInstalled?: number;
    markupInterpreted?: boolean;
    refreshErrorVisible?: boolean;
    requirementsAloneDoNotImplyRefusal?: boolean;
  };
  displayInputs?: {
    moduleLabels: Record<string, string>;
    targetStateLabels: Record<string, string>;
  };
}

interface Corpus {
  schemaVersion: string;
  tenantBinding: { boundTenantId: string };
  scenarios: CorpusScenario[];
}

// Read the frozen producer input, rather than reproducing its scenarios inline.
const corpus = JSON.parse(
  readFileSync(
    new URL('../fixtures/activation-console-scenarios-v1.json', import.meta.url),
    'utf8',
  ),
) as Corpus;

// Unsupported portions are explicit integration gaps, never passing behavior claims.
// ACSC-006 has no runnable renderer mapping: the public UI cannot receive an
// action-supplied tenant. Adding a rejecting adapter here would test our own guard.
const coverage = {
  'ACSC-001': { status: 'asserted', gap: '' },
  'ACSC-002': { status: 'asserted', gap: '' },
  'ACSC-003': { status: 'asserted', gap: '' },
  'ACSC-004': { status: 'asserted', gap: '' },
  'ACSC-005': { status: 'asserted', gap: '' },
  'ACSC-006': {
    status: 'unsupported',
    gap: 'No action tenant/request entrypoint in mount handle or form; cannot assert foreign request refusal and zero dispatch.',
  },
  'ACSC-007': { status: 'asserted', gap: '' },
  'ACSC-008': { status: 'asserted', gap: '' },
  'ACSC-009': {
    status: 'partial',
    gap: 'Refresh refusal is bounded/generic; corpus expects raw synthetic refresh error text which renderer does not expose.',
  },
  'ACSC-010': {
    status: 'partial',
    gap: 'Foreign refresh preserves trusted state but generic refresh error does not explicitly identify tenant mismatch.',
  },
  'ACSC-011': {
    status: 'partial',
    gap: 'Hostile reason text is supported; renderer DTO has no moduleLabels/targetStateLabels fields. IDs are not rewritten into labels.',
  },
  'ACSC-012': { status: 'asserted', gap: '' },
} as const;

type ScenarioId = keyof typeof coverage;
interface Harness {
  api: { mountActivationConsole: typeof mountActivationConsole };
  calls: ActivationTransitionRequestV1[];
  refreshes: string[];
  settleResponse: () => void;
  settleRefresh: () => void;
  handle: ReturnType<typeof mountActivationConsole>;
}

// Same import-free, in-memory renderer compilation as the frozen view tests.
const renderer = readFileSync(
  new URL('../src/activation-console/index.ts', import.meta.url),
  'utf8',
);
const browserModule = ts.transpileModule(renderer, {
  compilerOptions: { target: ts.ScriptTarget.ES2024, module: ts.ModuleKind.ESNext },
}).outputText;

async function mount(page: Page, scenario: CorpusScenario): Promise<void> {
  await page.route('**/*', (route) => route.abort());
  await page.setContent(
    '<!doctype html><html lang="en"><title>Corpus consumer</title><main id="host"></main></html>',
  );
  await page.addScriptTag({
    type: 'module',
    content: `${browserModule}\nglobalThis.api = { mountActivationConsole };`,
  });
  await page.waitForFunction(() => 'api' in globalThis);
  await page.evaluate(
    ({ input, boundTenant }) => {
      if (input.initialSnapshot.tenantId !== boundTenant) {
        throw new Error('Corpus initial snapshot differs from trusted binding.');
      }
      const harness = globalThis as unknown as Harness;
      harness.calls = [];
      harness.refreshes = [];
      const responseGate = new Promise<void>((resolve) => {
        harness.settleResponse = resolve;
      });
      const refreshGate = new Promise<void>((resolve) => {
        harness.settleRefresh = resolve;
      });
      const port: ActivationConsolePortV1 = {
        requestTransition: async (request) => {
          harness.calls.push(structuredClone(request));
          await responseGate;
          if (input.response === undefined) throw new Error('Unresolved corpus response released.');
          return input.response;
        },
        loadSnapshot: async (tenantId) => {
          harness.refreshes.push(tenantId);
          await refreshGate;
          if (input.refresh?.outcome === 'rejected') throw new Error(input.refresh.error);
          if (input.refresh?.snapshot === undefined) throw new Error('No resolved corpus refresh.');
          return input.refresh.snapshot;
        },
      };
      const host = document.getElementById('host');
      if (host === null) throw new Error('Missing corpus host.');
      harness.handle = harness.api.mountActivationConsole(host, input.initialSnapshot, port);
    },
    { input: scenario, boundTenant: corpus.tenantBinding.boundTenantId },
  );
}

async function observedCalls(page: Page): Promise<ActivationTransitionRequestV1[]> {
  return page.evaluate(() => (globalThis as unknown as Harness).calls);
}

test('corpus index accounts for twelve unique IDs and explicitly exposes unsupported mappings', () => {
  expect(corpus.schemaVersion).toBe('activation-console-scenarios-v1');
  const ids = corpus.scenarios.map((scenario) => scenario.id);
  expect(new Set(ids).size).toBe(12);
  expect(ids.toSorted()).toEqual(Object.keys(coverage).toSorted());
  expect(
    corpus.scenarios
      .filter((s) => coverage[s.id as ScenarioId].status === 'unsupported')
      .map((s) => s.id),
  ).toEqual(['ACSC-006']);
  // This is coverage metadata, not an ACSC-006 behavior test or a skipped success.
  for (const entry of Object.values(coverage)) {
    if (entry.status !== 'asserted') expect(entry.gap.length).toBeGreaterThan(0);
  }
});

for (const scenario of corpus.scenarios) {
  const mapping = coverage[scenario.id as ScenarioId];
  if (mapping === undefined) throw new Error(`Unmapped corpus ID: ${scenario.id}`);
  if (mapping.status === 'unsupported') continue; // Reported as NOT_RUN, not passed, in coverage/handoff.

  test(`${scenario.id} ${scenario.title} [${mapping.status}]`, async ({ page }, testInfo) => {
    testInfo.annotations.push({
      type: 'corpus-coverage',
      description: `${mapping.status}: ${mapping.gap}`,
    });
    const requests: string[] = [];
    const dialogs: string[] = [];
    const errors: string[] = [];
    page.on('request', (request) => requests.push(request.url()));
    page.on('pageerror', (error) => errors.push(error.message));
    page.on('dialog', (dialog) => {
      dialogs.push(dialog.message());
    });
    await mount(page, scenario);
    const current = page.locator('[data-current-state]');
    const firstModule = scenario.initialSnapshot.modules[0];
    if (firstModule === undefined) throw new Error('Corpus scenario lacks module.');
    await expect(current).toHaveText(firstModule.currentState);
    await expect(
      page.getByText(`Tenant: ${corpus.tenantBinding.boundTenantId}`, { exact: true }),
    ).toBeVisible();

    for (const value of [
      ...(scenario.expected.requiredEvidence ?? []),
      ...(scenario.expected.requiredApprovals ?? []),
    ]) {
      await expect(page.getByText(value, { exact: true })).toBeVisible();
    }
    const button = page.getByRole('button', { name: 'Request transition', exact: true });
    if (scenario.expected.requestMayBeSubmitted !== undefined) {
      if (scenario.expected.requestMayBeSubmitted) await expect(button).toBeEnabled();
      else await expect(button).toBeDisabled();
    }
    if (scenario.action.kind === 'requestTransition') {
      const request = scenario.action.request;
      if (request === undefined) throw new Error('Corpus request missing.');
      // Trusted binding is separate from action metadata; never replace it with request.tenantId.
      expect(request.tenantId).toBe(corpus.tenantBinding.boundTenantId);
      await page.getByLabel('Target state', { exact: true }).selectOption(request.targetState);
      await page.getByLabel('Evidence IDs', { exact: true }).fill(request.evidenceIds.join('\n'));
      await page.getByLabel('Approval IDs', { exact: true }).fill(request.approvalIds.join('\n'));
      await button.click();
      expect(await observedCalls(page)).toEqual([request]);
      await expect(page.getByRole('status')).toContainText('request in progress');
      await expect(current).toHaveText(firstModule.currentState);
      expect(await page.evaluate(() => (globalThis as unknown as Harness).refreshes)).toEqual([]);
      if (scenario.expected.changedStateBeforeAuthoritativeRefresh !== undefined) {
        expect(scenario.expected.changedStateBeforeAuthoritativeRefresh).toBe(false);
      }

      if (scenario.response !== undefined) {
        await page.evaluate(() => (globalThis as unknown as Harness).settleResponse());
        if (scenario.response.status === 'accepted') {
          await expect(page.getByRole('status')).toContainText(
            'Refreshing the authoritative snapshot',
          );
          await expect(current).toHaveText(
            scenario.expected.beforeRefreshState ?? firstModule.currentState,
          );
          expect(await page.evaluate(() => (globalThis as unknown as Harness).refreshes)).toEqual([
            corpus.tenantBinding.boundTenantId,
          ]);
          await page.evaluate(() => (globalThis as unknown as Harness).settleRefresh());
          if (
            scenario.refresh?.outcome === 'resolved' &&
            scenario.refresh.snapshot?.tenantId === corpus.tenantBinding.boundTenantId
          ) {
            await expect(page.getByRole('status')).toContainText('refreshed snapshot is displayed');
          } else {
            await expect(page.getByRole('alert')).toContainText('snapshot refresh failed');
            await expect(button).toBeDisabled();
          }
        } else {
          await expect(page.getByRole('status')).toContainText(
            `Request ${scenario.response.status}.`,
          );
          expect(await page.evaluate(() => (globalThis as unknown as Harness).refreshes)).toEqual(
            [],
          );
          if (scenario.response.status === 'pending') await expect(button).toBeDisabled();
        }
      }
    } else {
      expect(await observedCalls(page)).toEqual([]);
      // Disabled/forbidden targets remain visibly disabled, rather than inferring
      // refusal from requirement-array length.
      for (const transition of firstModule.allowedTransitions) {
        const option = page.getByRole('option', { name: transition.targetState, exact: true });
        if (transition.permitted) await expect(option).toBeEnabled();
        else await expect(option).toBeDisabled();
      }
    }

    await expect(current).toHaveText(scenario.expected.visibleState);
    // 009/010 intentionally retain precise reason gaps in the map above; do not
    // claim the bounded generic renderer error equals their corpus reasons.
    if (scenario.id !== 'ACSC-009' && scenario.id !== 'ACSC-010') {
      for (const reason of scenario.expected.reasons) {
        if (scenario.action.kind === 'display') {
          await expect(page.getByText(reason, { exact: true })).toBeVisible();
        } else {
          await expect(page.getByRole('status')).toContainText(reason);
        }
      }
    }
    if (scenario.expected.refreshErrorVisible) await expect(page.getByRole('alert')).toBeVisible();
    if (scenario.expected.otherTenantModulesVisible === false) {
      for (const tenantId of scenario.expected.displayedTenantIds ?? []) {
        await expect(page.getByText(`Tenant: ${tenantId}`, { exact: true })).toBeVisible();
      }
      for (const foreign of scenario.refresh?.snapshot?.modules ?? []) {
        await expect(page.getByText(foreign.moduleId, { exact: true })).toHaveCount(0);
      }
      expect(await page.locator('#host').textContent()).not.toContain(
        scenario.refresh?.snapshot?.tenantId,
      );
    }
    for (const value of scenario.expected.textContentIncludes ?? []) {
      await expect(page.getByText(value, { exact: true })).toBeVisible();
    }
    if (scenario.displayInputs !== undefined) {
      // Current DTO has IDs only. Assert identity preservation, not unsupported labels.
      await expect(page.locator('tbody th')).toHaveText(firstModule.moduleId);
      expect(scenario.expected.markupInterpreted).toBe(false);
      await expect(page.locator('#host img, #host script')).toHaveCount(
        scenario.expected.executableNodesCreated ?? 0,
      );
      const attributes = await page
        .locator('#host *')
        .evaluateAll((nodes) =>
          nodes.flatMap((node) =>
            [...node.attributes]
              .filter((attribute) => /^on/iu.test(attribute.name))
              .map((attribute) => attribute.name),
          ),
        );
      expect(attributes).toHaveLength(scenario.expected.eventHandlersInstalled ?? 0);
    }
    expect(requests).toEqual([]);
    expect(dialogs).toEqual([]);
    expect(errors).toEqual([]);
  });
}
