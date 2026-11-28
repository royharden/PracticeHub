import {
  CapabilityDeniedError,
  capabilityRegistryV1,
  foldCapabilityEvents,
  syntheticCapabilitySeedV1,
  type CapabilityGrant,
} from '@practicehub/platform-core';
import { describe, expect, it, vi } from 'vitest';

import {
  InMemoryIntakeAttemptStore,
  InMemoryIntakeRecordStore,
  RecordingUploadDouble,
  RecordingWorkItemDouble,
} from './contract-doubles.js';
import { submitIntakeCommand } from './commands/submit-intake.command.js';
import { syntheticSubmission } from './intake.test.js';
import { collectionConsentEvidenceHash } from './intake.js';
import { IntakeError } from './intake-types.js';

const registry = capabilityRegistryV1;
const seededGrants: readonly CapabilityGrant[] = [
  ...syntheticCapabilitySeedV1.initialGrants,
  ...foldCapabilityEvents(registry, [], syntheticCapabilitySeedV1.events),
];
const grant = (
  state: CapabilityGrant['state'],
  tenantId = 'northwind-synthetic',
): CapabilityGrant => ({
  capabilityId: 'portal.intake',
  tenantId,
  scope: {},
  state,
  sinceEventId: null,
  evidenceRefs: ['synthetic-evidence:portal-intake'],
  rollbackRef: 'registry-event-replay',
  synthetic: true,
});

describe('portal intake authorized tenant binding', () => {
  const tenants = ['northwind-synthetic', 'riverbend-synthetic'] as const;
  const attachment = {
    documentRef: 'portal-doc-tenant-binding',
    bytes: 'synthetic pdf',
    mediaType: 'application/pdf',
    pageCount: 1,
  };

  function inputFor(tenantId: string) {
    const base = syntheticSubmission();
    const input = {
      workItems: new RecordingWorkItemDouble(),
      uploads: new RecordingUploadDouble(),
      attempts: new InMemoryIntakeAttemptStore(),
      records: new InMemoryIntakeRecordStore(),
      intake: {
        ...base,
        tenantId,
        collectionConsent: { ...base.collectionConsent, tenantId },
        attachments: [attachment],
      },
    };
    const effects = [
      vi.spyOn(input.workItems, 'open'),
      vi.spyOn(input.uploads, 'receive'),
      vi.spyOn(input.attempts, 'load'),
      vi.spyOn(input.attempts, 'save'),
      vi.spyOn(input.records, 'appendCollectionConsent'),
      vi.spyOn(input.records, 'appendSubjectLink'),
      vi.spyOn(input.records, 'saveSubmission'),
    ];
    return { input, effects };
  }

  it.each(tenants)(
    'refuses self-consistent foreign intake under authorized %s before effects',
    (tenantId) => {
      // Regression: a grant for one tenant must not authorize another tenant's payload and consent.
      const foreignTenantId = tenants.find((tenant) => tenant !== tenantId) as string;
      const { input, effects } = inputFor(foreignTenantId);
      const before = JSON.stringify(input.intake);
      expect(() =>
        submitIntakeCommand.invoke(
          registry,
          [grant('simulated', tenantId)],
          { tenantId, scope: {} },
          input,
        ),
      ).toThrow(IntakeError);
      for (const effect of effects) expect(effect).not.toHaveBeenCalled();
      expect(input.records.consentEvents).toEqual([]);
      expect(input.records.submissions).toEqual([]);
      expect(JSON.stringify(input.intake)).toBe(before);
    },
  );

  it.each(tenants)(
    'preserves authorized %s submission and quarantined upload receipt',
    async (tenantId) => {
      const { input } = inputFor(tenantId);
      const invocation = submitIntakeCommand.invoke(
        registry,
        [grant('simulated', tenantId)],
        { tenantId, scope: {} },
        input,
      );
      expect(invocation.decision).toMatchObject({ allowed: true, tenantId });
      await expect(invocation.result).resolves.toMatchObject({
        outcome: 'submitted',
        record: {
          tenantId,
          attachments: [
            { documentRef: attachment.documentRef, blobRef: `blob://documents/${'a'.repeat(64)}` },
          ],
        },
        consentLog: [{ tenantId }],
      });
      expect(input.uploads.calls).toHaveLength(1);
      expect(input.uploads.calls[0]).toMatchObject({ tenantId });
      expect(input.workItems.calls).toHaveLength(1);
      expect(input.workItems.calls[0]).toMatchObject({ tenantId });
      expect(input.records.consentEvents).toEqual([input.intake.collectionConsent]);
      expect(input.records.submissions).toHaveLength(1);
      expect(await input.attempts.load(input.intake.attemptKey)).toMatchObject({
        state: 'complete',
      });
    },
  );

  it.each(tenants)(
    'refuses foreign consent for otherwise authorized %s before effects',
    async (tenantId) => {
      const { input, effects } = inputFor(tenantId);
      input.intake.collectionConsent.tenantId = tenants.find(
        (tenant) => tenant !== tenantId,
      ) as string;
      await expect(
        submitIntakeCommand.invoke(
          registry,
          [grant('simulated', tenantId)],
          { tenantId, scope: {} },
          input,
        ).result,
      ).rejects.toThrow(/collection consent scope/);
      for (const effect of effects) expect(effect).not.toHaveBeenCalled();
    },
  );

  it('preserves consent decline without persisting health values or touching ports', async () => {
    const tenantId = 'northwind-synthetic';
    const { input, effects } = inputFor(tenantId);
    const consent = { ...input.intake.collectionConsent, decision: 'declined' as const };
    const declined = {
      ...input,
      intake: {
        ...input.intake,
        collectionConsent: { ...consent, evidenceHash: collectionConsentEvidenceHash(consent) },
      },
    };
    await expect(
      submitIntakeCommand.invoke(
        registry,
        [grant('simulated', tenantId)],
        { tenantId, scope: {} },
        declined,
      ).result,
    ).resolves.toMatchObject({ outcome: 'declined', persistedHealthValues: [] });
    for (const effect of effects) expect(effect).not.toHaveBeenCalled();
  });

  it('retains unsafe quarantine metadata refusal before task creation or submission', async () => {
    const tenantId = 'northwind-synthetic';
    const { input } = inputFor(tenantId);
    vi.spyOn(input.uploads, 'receive').mockResolvedValue({
      kind: 'quarantined',
      documentRef: attachment.documentRef,
      blobRef: 'blob://documents/wrong-hash',
      contentHash: 'a'.repeat(64),
      observedAttributeNames: [],
    });
    await expect(
      submitIntakeCommand.invoke(
        registry,
        [grant('simulated', tenantId)],
        { tenantId, scope: {} },
        input,
      ).result,
    ).rejects.toThrow(/unsafe quarantine metadata/);
    expect(input.workItems.calls).toEqual([]);
    expect(input.records.submissions).toEqual([]);
  });

  it.each(['disabled', 'scaffolded'] as const)(
    'denies %s capability before reading payload or any port',
    (state) => {
      const tenantId = 'northwind-synthetic';
      const { input, effects } = inputFor('riverbend-synthetic');
      const readIntake = vi.fn(() => input.intake);
      const guardedInput = {
        ...input,
        get intake() {
          return readIntake();
        },
      };
      expect(() =>
        submitIntakeCommand.invoke(
          registry,
          [grant(state, tenantId)],
          { tenantId, scope: {} },
          guardedInput,
        ),
      ).toThrow(CapabilityDeniedError);
      expect(readIntake).not.toHaveBeenCalled();
      for (const effect of effects) expect(effect).not.toHaveBeenCalled();
    },
  );
});

describe('portal intake capability gate', () => {
  it('allows simulated Northwind submission and returns an AuthorityDecision', async () => {
    const invocation = submitIntakeCommand.invoke(
      registry,
      seededGrants,
      { tenantId: 'northwind-synthetic', scope: {} },
      {
        workItems: new RecordingWorkItemDouble(),
        uploads: new RecordingUploadDouble(),
        attempts: new InMemoryIntakeAttemptStore(),
        records: new InMemoryIntakeRecordStore(),
        intake: syntheticSubmission(),
      },
    );
    expect(invocation.decision).toMatchObject({ allowed: true, capabilityId: 'portal.intake' });
    await expect(invocation.result).resolves.toMatchObject({ outcome: 'submitted' });
  });

  it('denies scaffolded and Riverbend-disabled submission before provider effects', () => {
    const workItems = new RecordingWorkItemDouble();
    const input = {
      workItems,
      uploads: new RecordingUploadDouble(),
      attempts: new InMemoryIntakeAttemptStore(),
      records: new InMemoryIntakeRecordStore(),
      intake: syntheticSubmission(),
    };
    expect(() =>
      submitIntakeCommand.invoke(
        registry,
        [grant('scaffolded')],
        { tenantId: 'northwind-synthetic', scope: {} },
        input,
      ),
    ).toThrow(CapabilityDeniedError);
    expect(() =>
      submitIntakeCommand.invoke(
        registry,
        seededGrants,
        { tenantId: 'riverbend-synthetic', scope: {} },
        input,
      ),
    ).toThrow(CapabilityDeniedError);
    expect(workItems.calls).toHaveLength(0);
  });
});
