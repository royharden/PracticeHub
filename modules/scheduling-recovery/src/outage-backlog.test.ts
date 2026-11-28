import { describe, expect, it } from 'vitest';

import { evidenceHash } from './identity.js';
import { recordOutageIntent } from './outage-backlog.js';
import { reconcilePendingIntent } from './reconcile-pending-intent.js';
import type { AuthorityOutcome, PendingSchedulingIntentInput } from './types.js';
import { Wp040SchedulingRecoveryDoubleV1 } from './testing/wp040-scheduling-recovery-double-v1.js';

const baseIntent: PendingSchedulingIntentInput = {
  tenantId: 'tenant-a',
  intentId: 'intent-1',
  patientRef: 'patient-1',
  visitRef: 'visit-1',
  providerRef: 'provider-1',
  resourceRefs: ['room-1'],
  slotRef: 'slot-1',
  operation: 'create',
  effectKey: 'effect-1',
  idempotencyKey: 'idem-1',
  authorityEpoch: 3,
  expectedSourceVersion: 7,
  requestedAt: '2026-09-12T12:00:00.000Z',
  expiresAt: '2026-09-12T13:00:00.000Z',
  patientPromise: 'Your requested change is pending and is not confirmed.',
};

function outcome(
  value: Partial<AuthorityOutcome> & Pick<AuthorityOutcome, 'kind'>,
): AuthorityOutcome {
  return {
    tenantId: 'tenant-a',
    patientRef: 'patient-1',
    visitRef: 'visit-1',
    operation: 'create',
    idempotencyKey: 'idem-1',
    providerContractVersion: 'wp040-scheduling-recovery-double/v1',
    authorityEpoch: 3,
    sourceVersion: 7,
    effectKey: 'effect-1',
    synthetic: true,
    ...value,
  } as AuthorityOutcome;
}

describe('outage backlog', () => {
  it('records a complete pending intent and never presents it as booked', async () => {
    const port = new Wp040SchedulingRecoveryDoubleV1();
    const notice = await recordOutageIntent(port, baseIntent);
    expect(notice.status).toBe('not-confirmed');
    expect(notice.intent).toMatchObject({ state: 'pending', attemptCount: 0, version: 1 });
    await expect(recordOutageIntent(port, baseIntent)).resolves.toEqual(notice);
    await expect(recordOutageIntent(port, { ...baseIntent, operation: 'cancel' })).rejects.toThrow(
      'idempotency conflict',
    );
  });

  it('isolates the same textual intent identity across tenants', async () => {
    const port = new Wp040SchedulingRecoveryDoubleV1();
    const tenantB = {
      ...baseIntent,
      tenantId: 'tenant-b',
      patientRef: 'patient-b',
      visitRef: 'visit-b',
      effectKey: 'effect-b',
      idempotencyKey: 'idem-b',
    };
    await recordOutageIntent(port, baseIntent);
    await recordOutageIntent(port, tenantB);

    await expect(
      port.readIntent({ tenantId: baseIntent.tenantId, intentId: baseIntent.intentId }),
    ).resolves.toMatchObject({ tenantId: 'tenant-a', patientRef: 'patient-1' });
    await expect(
      port.readIntent({ tenantId: tenantB.tenantId, intentId: tenantB.intentId }),
    ).resolves.toMatchObject({ tenantId: 'tenant-b', patientRef: 'patient-b' });
  });

  it('rejects non-finite authority versions before recording any pending promise', async () => {
    const port = new Wp040SchedulingRecoveryDoubleV1();
    await expect(
      recordOutageIntent(port, { ...baseIntent, authorityEpoch: Number.NaN }),
    ).rejects.toThrow('authorityEpoch must be a non-negative safe integer');
    await expect(
      recordOutageIntent(port, { ...baseIntent, expectedSourceVersion: Number.POSITIVE_INFINITY }),
    ).rejects.toThrow('expectedSourceVersion must be a non-negative safe integer');
  });

  it('converges two drainers and a restart to one authoritative commit', async () => {
    const port = new Wp040SchedulingRecoveryDoubleV1();
    await recordOutageIntent(port, baseIntent);
    port.scriptOutcome(
      baseIntent.tenantId,
      baseIntent.intentId,
      outcome({ kind: 'committed', receiptRef: 'receipt-1' }),
    );
    const snapshot = port.snapshot();
    const restarted = new Wp040SchedulingRecoveryDoubleV1();
    restarted.rehydrate(snapshot);
    restarted.scriptOutcome(
      baseIntent.tenantId,
      baseIntent.intentId,
      outcome({ kind: 'committed', receiptRef: 'receipt-1' }),
    );
    const policy = {
      maxAttempts: 3,
      pinnedProviderContractVersion: 'wp040-scheduling-recovery-double/v1',
      now: '2026-09-12T12:00:00.000Z',
      leaseExpiresAt: '2026-09-12T12:01:00.000Z',
      retryAt: () => '2026-09-12T12:05:00.000Z',
    };
    const [first, second] = await Promise.all([
      reconcilePendingIntent(
        restarted,
        baseIntent.tenantId,
        baseIntent.intentId,
        1,
        'lease-a',
        policy,
      ),
      reconcilePendingIntent(
        restarted,
        baseIntent.tenantId,
        baseIntent.intentId,
        1,
        'lease-b',
        policy,
      ),
    ]);
    expect([first.kind, second.kind].sort()).toEqual(['closed', 'lease-lost']);
    await expect(
      restarted.readIntent({ tenantId: baseIntent.tenantId, intentId: baseIntent.intentId }),
    ).resolves.toMatchObject({
      state: 'committed-once',
      attemptCount: 1,
      version: 2,
    });
    const replay = await reconcilePendingIntent(
      restarted,
      baseIntent.tenantId,
      baseIntent.intentId,
      2,
      'lease-replay',
      {
        ...policy,
        now: '2026-09-12T12:02:00.000Z',
        leaseExpiresAt: '2026-09-12T12:03:00.000Z',
      },
    );
    expect(replay.kind).toBe('lease-lost');
    await expect(
      restarted.readIntent({ tenantId: baseIntent.tenantId, intentId: baseIntent.intentId }),
    ).resolves.toMatchObject({
      state: 'committed-once',
      attemptCount: 1,
    });
  });

  it('rejects a cross-tenant or cross-operation authoritative result', async () => {
    const port = new Wp040SchedulingRecoveryDoubleV1();
    await recordOutageIntent(port, baseIntent);
    port.scriptOutcome(
      baseIntent.tenantId,
      baseIntent.intentId,
      outcome({ kind: 'committed', tenantId: 'tenant-b', receiptRef: 'misrouted' }),
    );
    const result = await reconcilePendingIntent(
      port,
      baseIntent.tenantId,
      baseIntent.intentId,
      1,
      'lease-identity',
      {
        maxAttempts: 3,
        pinnedProviderContractVersion: 'wp040-scheduling-recovery-double/v1',
        now: '2026-09-12T12:00:00.000Z',
        leaseExpiresAt: '2026-09-12T12:01:00.000Z',
        retryAt: () => '2026-09-12T12:05:00.000Z',
      },
    );
    expect(result.kind).toBe('escalated');
    await expect(
      port.readIntent({ tenantId: baseIntent.tenantId, intentId: baseIntent.intentId }),
    ).resolves.toMatchObject({
      state: 'human-repair',
    });
  });

  it('turns an untrusted authority output shape into durable human repair evidence', async () => {
    const port = new Wp040SchedulingRecoveryDoubleV1();
    await recordOutageIntent(port, baseIntent);
    port.readAuthoritativeOutcome = async () =>
      ({ kind: 'committed', receiptRef: '', injected: true }) as never;

    const result = await reconcilePendingIntent(
      port,
      baseIntent.tenantId,
      baseIntent.intentId,
      1,
      'lease-malformed-output',
      {
        maxAttempts: 3,
        pinnedProviderContractVersion: 'wp040-scheduling-recovery-double/v1',
        now: '2026-09-12T12:00:00.000Z',
        leaseExpiresAt: '2026-09-12T12:01:00.000Z',
        retryAt: () => '2026-09-12T12:05:00.000Z',
      },
    );

    expect(result).toMatchObject({
      kind: 'escalated',
      escalation: {
        history: expect.arrayContaining([
          'outcome:malformed',
          'provider-contract:invalid-authority-output',
          `raw-evidence-ref:authority-output:${baseIntent.tenantId}:${baseIntent.intentId}:v1`,
        ]),
      },
    });
    if (result.kind !== 'escalated') throw new Error('expected an escalation');
    expect(result.escalation.rawEvidence?.envelope).toContain('injected');
    expect(result.escalation.rawEvidence?.sha256).toBe(
      evidenceHash(result.escalation.rawEvidence?.envelope ?? ''),
    );
    await expect(
      port.readIntent({ tenantId: baseIntent.tenantId, intentId: baseIntent.intentId }),
    ).resolves.toMatchObject({ state: 'human-repair' });
  });

  it('applies operation-specific terminal states and preserves receipt evidence', async () => {
    const cancelIntent = {
      ...baseIntent,
      intentId: 'intent-cancel',
      operation: 'cancel' as const,
      effectKey: 'effect-cancel',
      idempotencyKey: 'idem-cancel',
    };
    const port = new Wp040SchedulingRecoveryDoubleV1();
    await recordOutageIntent(port, cancelIntent);
    port.scriptOutcome(cancelIntent.tenantId, cancelIntent.intentId, {
      ...outcome({ kind: 'committed', receiptRef: 'cancel-receipt' }),
      operation: 'cancel',
      effectKey: cancelIntent.effectKey,
      idempotencyKey: cancelIntent.idempotencyKey,
    });
    const result = await reconcilePendingIntent(
      port,
      cancelIntent.tenantId,
      cancelIntent.intentId,
      1,
      'lease-cancel',
      {
        maxAttempts: 2,
        pinnedProviderContractVersion: 'wp040-scheduling-recovery-double/v1',
        now: cancelIntent.requestedAt,
        leaseExpiresAt: '2026-09-12T12:01:00.000Z',
        retryAt: () => '2026-09-12T12:05:00.000Z',
      },
    );
    expect(result).toMatchObject({
      kind: 'closed',
      intent: { state: 'cancelled', evidenceHistory: ['cancel-receipt'] },
    });
  });

  it('fences a live lease and permits a new owner only after bounded expiry', async () => {
    const port = new Wp040SchedulingRecoveryDoubleV1();
    await recordOutageIntent(port, baseIntent);
    await expect(
      port.claimIntent({
        tenantId: baseIntent.tenantId,
        intentId: baseIntent.intentId,
        expectedVersion: 1,
        leaseId: 'worker-a',
        now: '2026-09-12T12:00:00.000Z',
        leaseExpiresAt: '2026-09-12T12:00:00.001Z',
      }),
    ).resolves.toBe(true);
    await expect(
      port.claimIntent({
        tenantId: baseIntent.tenantId,
        intentId: baseIntent.intentId,
        expectedVersion: 1,
        leaseId: 'worker-b',
        now: '2026-09-12T12:00:00.000Z',
        leaseExpiresAt: '2026-09-12T12:02:00.000Z',
      }),
    ).resolves.toBe(false);
    await new Promise((resolve) => setTimeout(resolve, 5));
    await expect(
      port.claimIntent({
        tenantId: baseIntent.tenantId,
        intentId: baseIntent.intentId,
        expectedVersion: 1,
        leaseId: 'worker-b',
        now: '2026-09-12T12:00:00.001Z',
        leaseExpiresAt: '2026-09-12T12:02:00.000Z',
      }),
    ).resolves.toBe(true);
  });

  it('rejects disposition writes from an expired lease owner', async () => {
    const port = new Wp040SchedulingRecoveryDoubleV1();
    await recordOutageIntent(port, baseIntent);
    await port.claimIntent({
      tenantId: baseIntent.tenantId,
      intentId: baseIntent.intentId,
      expectedVersion: 1,
      leaseId: 'expired-worker',
      now: '2026-09-12T12:00:00.000Z',
      leaseExpiresAt: '2026-09-12T12:00:00.001Z',
    });
    await new Promise((resolve) => setTimeout(resolve, 5));
    await expect(
      port.applyDisposition({
        tenantId: baseIntent.tenantId,
        intentId: baseIntent.intentId,
        expectedVersion: 1,
        leaseId: 'expired-worker',
        state: 'committed-once',
        evidenceRef: 'late-receipt',
      }),
    ).rejects.toThrow('stale worker');
  });

  it('keeps timeout and create not-found fenced instead of retrying a second booking', async () => {
    const port = new Wp040SchedulingRecoveryDoubleV1();
    await recordOutageIntent(port, baseIntent);
    port.scriptOutcome(
      baseIntent.tenantId,
      baseIntent.intentId,
      outcome({ kind: 'unknown' }),
      outcome({ kind: 'not-found', definitiveNegative: true, evidenceCursor: 'cursor-9' }),
    );
    const policy = {
      maxAttempts: 4,
      pinnedProviderContractVersion: 'wp040-scheduling-recovery-double/v1',
      now: '2026-09-12T12:00:00.000Z',
      leaseExpiresAt: '2026-09-12T12:01:00.000Z',
      retryAt: () => '2026-09-12T12:05:00.000Z',
    };
    const first = await reconcilePendingIntent(
      port,
      baseIntent.tenantId,
      baseIntent.intentId,
      1,
      'lease-a',
      policy,
    );
    expect(first.kind).toBe('pending');
    const second = await reconcilePendingIntent(
      port,
      baseIntent.tenantId,
      baseIntent.intentId,
      2,
      'lease-b',
      policy,
    );
    expect(second.kind).toBe('pending');
    expect(port.escalations()).toHaveLength(0);
  });

  it('retains X-18 evidence and escalates with retry ownership', async () => {
    const port = new Wp040SchedulingRecoveryDoubleV1();
    await recordOutageIntent(port, baseIntent);
    port.scriptOutcome(
      baseIntent.tenantId,
      baseIntent.intentId,
      outcome({
        kind: 'version-drift',
        providerContractVersion: 'unexpected-v2',
        rawEvidenceRef: 'evidence:version-drift-1',
        rawEvidenceHash: 'sha256:raw-version-divergence',
      }),
    );
    const result = await reconcilePendingIntent(
      port,
      baseIntent.tenantId,
      baseIntent.intentId,
      1,
      'lease-x18',
      {
        maxAttempts: 5,
        pinnedProviderContractVersion: 'wp040-scheduling-recovery-double/v1',
        now: '2026-09-12T12:00:00.000Z',
        leaseExpiresAt: '2026-09-12T12:01:00.000Z',
        retryAt: () => '2026-09-12T12:05:00.000Z',
      },
    );
    expect(result.kind).toBe('escalated');
    expect(port.escalations()).toEqual([
      expect.objectContaining({
        owner: 'WP-022',
        retryRequired: true,
        history: [
          'x18-version-drift-fenced',
          'outcome:version-drift',
          'provider-contract:unexpected-v2',
          `raw-evidence-ref:authority-output:${baseIntent.tenantId}:${baseIntent.intentId}:v1`,
          expect.stringMatching(/^raw-evidence:sha256:[0-9a-f]{64}$/),
          'provider-evidence-ref:evidence:version-drift-1',
          'provider-asserted-hash:sha256:raw-version-divergence',
        ],
      }),
    ]);
    const [row] = port.escalations();
    expect(row?.rawEvidence?.sha256).toBe(evidenceHash(row?.rawEvidence?.envelope ?? ''));
    expect(row?.rawEvidence?.providerAssertedHash).toBe('sha256:raw-version-divergence');
    await expect(
      port.readIntent({ tenantId: baseIntent.tenantId, intentId: baseIntent.intentId }),
    ).resolves.toMatchObject({
      evidenceHistory: [expect.stringContaining('provider-evidence-ref:evidence:version-drift-1')],
    });
    const snapshot = port.snapshot();
    const restarted = new Wp040SchedulingRecoveryDoubleV1();
    restarted.rehydrate(snapshot);
    expect(restarted.escalations()).toHaveLength(1);
    expect(restarted.rawEvidenceFor(baseIntent.tenantId, baseIntent.intentId)).toEqual([
      expect.objectContaining({ evidence: row?.rawEvidence }),
    ]);
    await restarted.acknowledgeEscalation({
      tenantId: baseIntent.tenantId,
      escalationKey: `scheduling-recovery:${baseIntent.tenantId}:${baseIntent.intentId}`,
    });
    expect(restarted.escalations()).toHaveLength(0);
  });

  it('fences a well-formed success envelope from an unpinned provider version as X-18', async () => {
    const port = new Wp040SchedulingRecoveryDoubleV1();
    await recordOutageIntent(port, baseIntent);
    port.scriptOutcome(
      baseIntent.tenantId,
      baseIntent.intentId,
      outcome({ kind: 'committed', providerContractVersion: 'unexpected-v2', receiptRef: 'drift' }),
    );
    const result = await reconcilePendingIntent(
      port,
      baseIntent.tenantId,
      baseIntent.intentId,
      1,
      'lease-x18-success',
      {
        maxAttempts: 3,
        pinnedProviderContractVersion: 'wp040-scheduling-recovery-double/v1',
        now: '2026-09-12T12:00:00.000Z',
        leaseExpiresAt: '2026-09-12T12:01:00.000Z',
        retryAt: () => '2026-09-12T12:05:00.000Z',
      },
    );
    if (result.kind !== 'escalated') throw new Error(`expected escalation, got ${result.kind}`);
    expect(result.escalation.history).toEqual(
      expect.arrayContaining([
        'x18-version-drift-fenced',
        'outcome:committed',
        'provider-contract:unexpected-v2',
        'receipt-ref:drift',
      ]),
    );
    expect(result.escalation.rawEvidence?.envelope).toContain('unexpected-v2');
    expect(result.escalation.rawEvidence?.sha256).toBe(
      evidenceHash(result.escalation.rawEvidence?.envelope ?? ''),
    );
    await expect(
      port.readIntent({ tenantId: baseIntent.tenantId, intentId: baseIntent.intentId }),
    ).resolves.toMatchObject({ state: 'human-repair' });
  });

  it('never records a provider-asserted hash as the evidence hash', async () => {
    const port = new Wp040SchedulingRecoveryDoubleV1();
    await recordOutageIntent(port, baseIntent);
    port.scriptOutcome(
      baseIntent.tenantId,
      baseIntent.intentId,
      outcome({
        kind: 'version-drift',
        providerContractVersion: 'unexpected-v2',
        rawEvidenceRef: 'nowhere',
        rawEvidenceHash: 'not-a-hash',
      }),
    );
    const result = await reconcilePendingIntent(
      port,
      baseIntent.tenantId,
      baseIntent.intentId,
      1,
      'lease-asserted',
      {
        maxAttempts: 3,
        pinnedProviderContractVersion: 'wp040-scheduling-recovery-double/v1',
        now: '2026-09-12T12:00:00.000Z',
        leaseExpiresAt: '2026-09-12T12:01:00.000Z',
        retryAt: () => '2026-09-12T12:05:00.000Z',
      },
    );
    if (result.kind !== 'escalated') throw new Error(`expected escalation, got ${result.kind}`);
    expect(result.escalation.history).toContain('provider-asserted-hash:not-a-hash');
    expect(result.escalation.history).not.toContain('raw-evidence:not-a-hash');
    expect(result.escalation.rawEvidence?.sha256).toMatch(/^sha256:[0-9a-f]{64}$/);
  });

  it('escalates unresolved divergence at its SLA with the full action history', async () => {
    const port = new Wp040SchedulingRecoveryDoubleV1();
    const intent = { ...baseIntent, expiresAt: '2026-09-12T12:30:00.000Z' };
    await recordOutageIntent(port, intent);
    port.scriptOutcome(
      intent.tenantId,
      intent.intentId,
      outcome({ kind: 'unknown' }),
      outcome({ kind: 'unavailable' }),
      outcome({ kind: 'unavailable' }),
    );
    const at = (now: string) => ({
      maxAttempts: 10,
      pinnedProviderContractVersion: 'wp040-scheduling-recovery-double/v1',
      now,
      leaseExpiresAt: new Date(Date.parse(now) + 60_000).toISOString(),
      retryAt: () => '2026-09-12T12:45:00.000Z',
    });
    const run = (version: number, lease: string, now: string) =>
      reconcilePendingIntent(port, intent.tenantId, intent.intentId, version, lease, at(now));
    await expect(run(1, 'lease-1', '2026-09-12T12:00:00.000Z')).resolves.toMatchObject({
      kind: 'pending',
    });
    await expect(run(2, 'lease-2', '2026-09-12T12:29:59.999Z')).resolves.toMatchObject({
      kind: 'pending',
    });
    expect(port.escalations()).toHaveLength(0);
    await expect(run(3, 'lease-3', '2026-09-12T12:30:00.000Z')).resolves.toMatchObject({
      kind: 'escalated',
      escalation: {
        audience: ['operations', 'IT'],
        patientPromise: intent.patientPromise,
        safeNextStep: 'Verify authoritative scheduling state before any new mutation.',
        history: [
          'outcome:unknown',
          'outcome:unavailable',
          'sla-expired:2026-09-12T12:30:00.000Z',
          'outcome:unavailable',
        ],
      },
    });
  });

  it('stops bounded retries without alternating operation kind', async () => {
    const port = new Wp040SchedulingRecoveryDoubleV1();
    await recordOutageIntent(port, baseIntent);
    port.scriptOutcome(baseIntent.tenantId, baseIntent.intentId, outcome({ kind: 'unavailable' }));
    const result = await reconcilePendingIntent(
      port,
      baseIntent.tenantId,
      baseIntent.intentId,
      1,
      'lease-limit',
      {
        maxAttempts: 1,
        pinnedProviderContractVersion: 'wp040-scheduling-recovery-double/v1',
        now: '2026-09-12T12:00:00.000Z',
        leaseExpiresAt: '2026-09-12T12:01:00.000Z',
        retryAt: () => '2026-09-12T12:05:00.000Z',
      },
    );
    expect(result.kind).toBe('escalated');
    await expect(
      port.readIntent({ tenantId: baseIntent.tenantId, intentId: baseIntent.intentId }),
    ).resolves.toMatchObject({
      operation: 'create',
      state: 'human-repair',
    });
  });
});
