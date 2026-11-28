import { readFileSync } from 'node:fs';

import { expect, test } from '@playwright/test';
import type { Locator, Page } from '@playwright/test';
import ts from 'typescript';

import { buildActivationConsoleSnapshotV1 } from '../../../modules/platform-core/src/activation-console-read-model.js';
import { prepareActivationConsoleTransitionV1 } from '../../../modules/platform-core/src/activation-console-request-preparation.js';
import type {
  ActivationConsolePreparationInputV1,
  ActivationConsolePreparationV1,
} from '../../../modules/platform-core/src/activation-console-request-preparation.js';
import type {
  CapabilityGrant,
  CapabilityState,
} from '../../../modules/platform-core/src/capability.js';
import type {
  ActivationConsolePortV1,
  ActivationConsoleSnapshotV1,
  ActivationTransitionRequestV1,
  ActivationTransitionResultV1,
  mountActivationConsole,
} from '../src/activation-console/index.js';

type Input = ActivationConsolePreparationInputV1;
type Change = 'none' | 'proof-removed' | 'proof-revoked' | 'grant-removed';

function grant(
  capabilityId: CapabilityGrant['capabilityId'],
  state: CapabilityState,
  scope: CapabilityGrant['scope'] = {},
): CapabilityGrant {
  return {
    capabilityId,
    state,
    scope,
    tenantId: 'synthetic-tenant',
    sinceEventId: null,
    evidenceRefs: [],
    rollbackRef: 'synthetic:rollback',
    synthetic: true,
  };
}

function fixture(): Input {
  const bound: Input['bound'] = {
    tenantId: 'synthetic-tenant',
    capabilityId: 'synthetic.module',
    scope: { location: 'synthetic-location' },
    targetState: 'pilot',
    initiatorRef: 'synthetic-initiator',
  };
  const target = {
    tenantId: bound.tenantId,
    capabilityId: bound.capabilityId,
    scope: bound.scope,
    targetState: bound.targetState,
  };
  return {
    registry: {
      version: 1,
      definitions: ['synthetic.module', 'platform.capability-registry'].map((capabilityId) => ({
        capabilityId: capabilityId as CapabilityGrant['capabilityId'],
        ownerRole: 'synthetic-owner',
        dimensions: ['location'],
        description: 'Synthetic test definition',
      })),
      edges: [],
      ceilings: [],
      approvalPolicy: {
        version: 1,
        status: 'adjudicated',
        authorityApprovalMinimum: 1,
        rehearsedRollbackEvidencePrefix: 'synthetic:rehearsed/',
      },
    },
    grants: [
      grant('platform.capability-registry', 'simulated'),
      grant(bound.capabilityId, 'shadow', bound.scope),
    ],
    context: { tenantId: bound.tenantId, scope: {} },
    bound,
    requested: { evidenceIds: ['receipt'], approvalIds: ['approval'] },
    catalog: [
      {
        ...target,
        id: 'receipt',
        validity: 'valid',
        payload: { kind: 'evidence', evidenceRef: 'synthetic:receipt' },
      },
      {
        ...target,
        id: 'approval',
        validity: 'valid',
        payload: {
          kind: 'approval',
          approval: { approverRef: 'synthetic-reviewer', role: 'synthetic-owner' },
        },
      },
    ],
    metadata: {
      rollbackRef: 'synthetic:rollback',
      reviewRef: 'synthetic:review',
      reason: 'synthetic preparation',
    },
  };
}

interface BrowserHarness {
  api: { mountActivationConsole: typeof mountActivationConsole };
  prepareSynthetic: (
    request: ActivationTransitionRequestV1,
  ) => Promise<ActivationTransitionResultV1>;
  refreshes: string[];
}

// Actual import-free renderer, same inline-module pattern as its existing no-server suite.
const renderer = readFileSync(
  new URL('../src/activation-console/index.ts', import.meta.url),
  'utf8',
);
const browserModule = ts.transpileModule(renderer, {
  compilerOptions: { target: ts.ScriptTarget.ES2024, module: ts.ModuleKind.ESNext },
}).outputText;

async function mount(page: Page) {
  const input = fixture();
  const before = structuredClone(input);
  const preview = buildActivationConsoleSnapshotV1(input.registry, input.grants, input.context, {
    tenantId: input.bound.tenantId,
    scope: input.bound.scope,
    initiatorRef: input.bound.initiatorRef,
    proofs: {
      [input.bound.capabilityId]: {
        approvals: [{ approverRef: 'synthetic-reviewer', role: 'synthetic-owner' }],
        evidenceRefs: ['synthetic:receipt'],
        rollbackRef: 'synthetic:rollback',
        reviewRef: 'synthetic:review',
      },
    },
  });
  const choice = preview.modules
    .find((module) => module.moduleId === input.bound.capabilityId)
    ?.allowedTransitions.find((transition) => transition.targetState === input.bound.targetState);
  expect(choice?.permitted).toBe(true); // Real gate-derived preview; no fabricated permission flag.
  let current = input;
  const calls: ActivationTransitionRequestV1[] = [];
  const preparations: ActivationConsolePreparationV1[] = [];
  const responses: ActivationTransitionResultV1[] = [];
  const hostRefusals: string[] = [];
  const network: string[] = [];
  const prepareSynthetic = (
    request: ActivationTransitionRequestV1,
  ): ActivationTransitionResultV1 => {
    calls.push(structuredClone(request));
    // Test-host binding only, NOT renderer authentication or a production host implementation.
    if (
      request.tenantId !== input.bound.tenantId ||
      request.moduleId !== input.bound.capabilityId ||
      request.targetState !== input.bound.targetState
    ) {
      hostRefusals.push('synthetic-host-binding');
      const response: ActivationTransitionResultV1 = {
        status: 'refused',
        reasons: ['synthetic-host-binding'],
      };
      responses.push(response);
      return response;
    }
    const prepared = prepareActivationConsoleTransitionV1({
      ...current,
      requested: { evidenceIds: request.evidenceIds, approvalIds: request.approvalIds },
    });
    preparations.push(prepared);
    const response: ActivationTransitionResultV1 =
      prepared.status === 'prepared'
        ? { status: 'pending', reasons: ['Synthetic preparation only; no command executed.'] }
        : { status: 'refused', reasons: prepared.reasons.map((reason) => reason.code) };
    responses.push(response);
    return response;
  };
  await page.route('**/*', (route) => {
    network.push(route.request().url());
    return route.abort();
  });
  await page.exposeFunction('prepareSynthetic', prepareSynthetic);
  await page.setContent(
    '<!doctype html><html lang="en"><head><title>Synthetic preparation join</title></head><body><main id="host"></main></body></html>',
  );
  await page.addScriptTag({
    type: 'module',
    content: `${browserModule}\nglobalThis.api = { mountActivationConsole };`,
  });
  await page.waitForFunction(() => 'api' in globalThis);
  await page.evaluate((initial: ActivationConsoleSnapshotV1) => {
    const harness = globalThis as unknown as BrowserHarness;
    harness.refreshes = [];
    const port: ActivationConsolePortV1 = {
      requestTransition: (request) => harness.prepareSynthetic(request),
      loadSnapshot: (tenantId) => {
        harness.refreshes.push(tenantId);
        throw new Error('Synthetic pending/refusal must not refresh');
      },
    };
    const host = document.getElementById('host');
    if (host === null) throw new Error('Missing synthetic host');
    harness.api.mountActivationConsole(host, initial, port);
  }, preview);
  const form = page.getByRole('form', {
    name: 'Request transition for synthetic.module',
    exact: true,
  });
  await form.getByLabel('Target state', { exact: true }).selectOption('pilot');
  const change = (mode: Change) => {
    current =
      mode === 'proof-removed'
        ? { ...input, catalog: input.catalog.filter((entry) => entry.id !== 'receipt') }
        : mode === 'proof-revoked'
          ? {
              ...input,
              catalog: input.catalog.map((entry) =>
                entry.id === 'receipt' ? { ...entry, validity: 'revoked' } : entry,
              ),
            }
          : mode === 'grant-removed'
            ? {
                ...input,
                grants: input.grants.filter(
                  (g) => g.capabilityId !== 'platform.capability-registry',
                ),
              }
            : input;
  };
  return {
    input,
    before,
    current: () => current,
    preview,
    calls,
    preparations,
    responses,
    hostRefusals,
    network,
    form,
    change,
  };
}

async function submit(form: Locator, evidence = 'receipt'): Promise<void> {
  await form.getByLabel('Evidence IDs', { exact: true }).fill(evidence);
  await form.getByLabel('Approval IDs', { exact: true }).fill('approval');
  await form.getByRole('button', { name: 'Request transition', exact: true }).click();
}

async function unchanged(page: Page, input: Input, before: Input, network: readonly string[]) {
  const row = page
    .getByRole('row')
    .filter({ has: page.getByRole('rowheader', { name: 'synthetic.module', exact: true }) });
  await expect(row.locator('[data-current-state]')).toHaveText('shadow');
  expect(await page.evaluate(() => (globalThis as unknown as BrowserHarness).refreshes)).toEqual(
    [],
  );
  expect(input).toEqual(before);
  expect(network).toEqual([]);
}

test('real preview and browser proof fields prepare an exact request and stay synthetic pending', async ({
  page,
}) => {
  const h = await mount(page);
  await submit(h.form, ' receipt, receipt\n'); // Actual renderer normalization/deduplication, not selector bypass.
  await expect(page.getByRole('status')).toContainText(
    'Request pending. Synthetic preparation only; no command executed.',
  );
  expect(h.calls).toEqual([
    {
      tenantId: 'synthetic-tenant',
      moduleId: 'synthetic.module',
      targetState: 'pilot',
      evidenceIds: ['receipt'],
      approvalIds: ['approval'],
    },
  ]);
  expect(h.preparations).toEqual([
    {
      status: 'prepared',
      request: {
        tenantId: 'synthetic-tenant',
        capabilityId: 'synthetic.module',
        scope: { location: 'synthetic-location' },
        fromState: 'shadow',
        toState: 'pilot',
        initiatorRef: 'synthetic-initiator',
        evidenceRefs: ['synthetic:receipt'],
        approvals: [{ approverRef: 'synthetic-reviewer', role: 'synthetic-owner' }],
        rollbackRef: 'synthetic:rollback',
        reviewRef: 'synthetic:review',
        reason: 'synthetic preparation',
      },
    },
  ]);
  expect(h.responses).toEqual([
    { status: 'pending', reasons: ['Synthetic preparation only; no command executed.'] },
  ]);
  expect(h.preparations[0]).not.toHaveProperty('eventId');
  expect(h.preparations[0]).not.toHaveProperty('request.eventId');
  expect(h.hostRefusals).toEqual([]);
  await expect(
    h.form.getByRole('button', { name: 'Request transition', exact: true }),
  ).toBeDisabled();
  await unchanged(page, h.input, h.before, h.network);
});

for (const [mode, code] of [
  ['proof-removed', 'unknown-id'],
  ['proof-revoked', 'revoked-proof'],
  ['grant-removed', 'command-authority'],
] as const) {
  test(`real preparation refuses ${mode} after permissive preview without changing displayed state`, async ({
    page,
  }) => {
    const h = await mount(page);
    h.change(mode); // Browser retains the previously built real permissive preview.
    const currentBefore = structuredClone(h.current());
    await submit(h.form);
    await expect(page.getByRole('alert')).toContainText(code);
    expect(h.calls).toEqual([
      {
        tenantId: 'synthetic-tenant',
        moduleId: 'synthetic.module',
        targetState: 'pilot',
        evidenceIds: ['receipt'],
        approvalIds: ['approval'],
      },
    ]);
    expect(h.preparations).toHaveLength(1);
    expect(h.preparations[0]).toMatchObject({ status: 'refused', reasons: [{ code }] });
    expect(h.preparations[0]).not.toHaveProperty('request');
    expect(h.responses[0]?.status).toBe('refused');
    expect(h.current()).toEqual(currentBefore);
    await unchanged(page, h.input, h.before, h.network);
  });
}

test('unknown proof submitted through real UI is atomically refused without a partial request', async ({
  page,
}) => {
  const h = await mount(page);
  await submit(h.form, 'receipt, unknown-synthetic');
  await expect(page.getByRole('alert')).toContainText('unknown-id');
  expect(h.calls).toEqual([
    {
      tenantId: 'synthetic-tenant',
      moduleId: 'synthetic.module',
      targetState: 'pilot',
      evidenceIds: ['receipt', 'unknown-synthetic'],
      approvalIds: ['approval'],
    },
  ]);
  expect(h.preparations).toEqual([
    { status: 'refused', reasons: [{ code: 'unknown-id', message: 'unknown-id' }] },
  ]);
  expect(h.responses[0]?.status).toBe('refused');
  await unchanged(page, h.input, h.before, h.network);
});

for (const [field, value] of [
  ['tenantId', 'other-synthetic'],
  ['moduleId', 'other.module'],
  ['targetState', 'active'],
] as const) {
  test(`test-host boundary only: direct ${field} tampering is refused (not renderer authentication)`, async ({
    page,
  }) => {
    const h = await mount(page);
    const request: ActivationTransitionRequestV1 = {
      tenantId: 'synthetic-tenant',
      moduleId: 'synthetic.module',
      targetState: 'pilot',
      evidenceIds: ['receipt'],
      approvalIds: ['approval'],
      [field]: value,
    };
    const result = await page.evaluate(
      (dto) => (globalThis as unknown as BrowserHarness).prepareSynthetic(dto),
      request,
    );
    expect(result).toEqual({ status: 'refused', reasons: ['synthetic-host-binding'] });
    expect(h.calls).toEqual([request]);
    expect(h.preparations).toEqual([]);
    expect(h.hostRefusals).toEqual(['synthetic-host-binding']);
    await unchanged(page, h.input, h.before, h.network);
  });
}
