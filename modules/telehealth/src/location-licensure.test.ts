import { resolutionBasisFromFacts, type LocationFact } from '@practicehub/platform-core';
import { describe, expect, it } from 'vitest';

import {
  assertDecisionAuthorizesStandardCare,
  LocationLicensureGate,
  policyAsOfDateFor,
  resolveWithWp011,
  screenLocationFacts,
  type EvidenceCorrection,
} from './location-licensure.js';
import {
  createTelehealthHarness,
  CURRENT_FORMS,
  NORTHWIND,
  PATIENT,
  PROVIDER_NV,
  RecordingLocationPort,
  SERVICE,
  type TelehealthHarness,
} from './testing/recording-ports.js';
import type { LocationJurisdictionPortV1 } from './ports.js';
import type { TelehealthVisit, VisitDecision } from './types.js';

const VISIT = 'visit-0001';

function visitShape(overrides: Partial<TelehealthVisit> = {}) {
  return {
    tenantId: NORTHWIND,
    patientId: PATIENT,
    visitId: VISIT,
    appointmentId: 'appt-0001',
    providerId: PROVIDER_NV,
    providerState: 'NV' as string | null,
    serviceId: SERVICE,
    prescribingRequested: false,
    ...overrides,
  };
}

function fact(
  stage: 'booking' | 'visit-start',
  stateCode: string | null,
  capturedAt: string,
  source = 'patient-attestation',
  captureId = `cap-${stage}-${String(stateCode).toLowerCase()}-${capturedAt.slice(11, 19).replaceAll(':', '')}`,
  overrides: Partial<LocationFact> = {},
): LocationFact {
  return {
    tenantId: NORTHWIND,
    captureId,
    contextRef: VISIT,
    stage,
    stateCode,
    capturedAt,
    source,
    synthetic: true,
    ...overrides,
  };
}

async function evaluate(
  h: TelehealthHarness,
  facts: readonly LocationFact[],
  options: {
    readonly trigger?: VisitDecision['trigger'];
    readonly visit?: Partial<TelehealthVisit>;
    readonly actionAt?: string;
    readonly correction?: EvidenceCorrection;
    readonly gate?: LocationLicensureGate;
  } = {},
): Promise<VisitDecision> {
  for (const f of facts) h.location.inject(f);
  return (options.gate ?? h.gate).evaluate({
    visit: visitShape(options.visit),
    trigger: options.trigger ?? 'visit-start',
    actionAt: options.actionAt ?? '2026-03-02T15:00:00Z',
    decisionId: h.ids.next('decision'),
    ...(options.correction !== undefined ? { correction: options.correction } : {}),
  });
}

describe('REQ-TELE-001 / 007 / 012 location evidence (real WP-011 composition)', () => {
  it('permits a verified NV start under synthetic approved-interpretation evidence', async () => {
    const h = createTelehealthHarness();
    const decision = await evaluate(h, [
      fact('booking', 'NV', '2026-03-01T10:00:00Z'),
      fact('visit-start', 'NV', '2026-03-02T14:59:00Z'),
    ]);
    expect(decision.outcome).toBe('permitted');
    expect(decision.patientState).toBe('NV');
    expect(decision.licensure?.jurisdiction).toBe('NV');
    expect(decision.policyInterpretationRefs).toEqual(['interpretation-nv-v1']);
    expect(decision.combinedObligations).toEqual(
      expect.arrayContaining(['hard-block-unlicensed', 'patient-presence-state-licensure']),
    );
    expect(Date.parse(decision.validThrough)).toBeGreaterThan(Date.parse(decision.actionAt));
  });

  it('never establishes presence from home, billing, phone or IP evidence (TELE-001 EX6)', async () => {
    const h = createTelehealthHarness();
    const decision = await evaluate(h, [
      fact('visit-start', 'NV', '2026-03-02T14:00:00Z', 'home-address', 'cap-home'),
      fact('visit-start', 'NV', '2026-03-02T14:01:00Z', 'billing-address', 'cap-billing'),
      fact('visit-start', 'NV', '2026-03-02T14:02:00Z', 'phone-number', 'cap-phone'),
      fact('visit-start', 'NV', '2026-03-02T14:03:00Z', 'ip-address', 'cap-ip'),
    ]);
    expect(decision.outcome).toBe('blocked-location-unknown');
    expect(decision.rejectedEvidence.map((r) => r.reason)).toEqual(
      Array(4).fill('inferential-source'),
    );
    expect(decision.acceptedCaptureIds).toEqual([]);
  });

  it('never carries a booking fact over as visit-start authority (TELE-001 EX2, TELE-004 EX2, TELE-007 EX4)', async () => {
    const h = createTelehealthHarness();
    const decision = await evaluate(h, [fact('booking', 'NV', '2026-03-01T10:00:00Z')]);
    expect(decision.outcome).toBe('blocked-location-unknown');
    expect(decision.reasons).toContain('no-visit-start-confirmation');
  });

  it('blocks an equal-timestamp disagreement regardless of input order (TELE-007 EX3)', async () => {
    for (const order of [0, 1]) {
      const h = createTelehealthHarness();
      const pair = [
        fact('visit-start', 'NV', '2026-03-02T14:30:00Z', 'patient-attestation', 'cap-a'),
        fact('visit-start', 'FL', '2026-03-02T14:30:00Z', 'verbal-confirmation', 'cap-b'),
      ];
      const decision = await evaluate(h, order === 0 ? pair : [...pair].reverse());
      expect(decision.outcome).toBe('blocked-location-conflict');
      expect(decision.reasons).toContain('equal-time-location-conflict');
    }
  });

  it('treats a later disagreeing corroborating signal as a conflict, never the patient-favourable value', async () => {
    const h = createTelehealthHarness();
    const decision = await evaluate(h, [
      fact('visit-start', 'NV', '2026-03-02T14:30:00Z'),
      fact('visit-start', 'FL', '2026-03-02T14:31:00Z', 'device-geolocation', 'cap-geo'),
    ]);
    expect(decision.outcome).toBe('blocked-location-conflict');
    expect(decision.reasons).toContain('corroboration-conflicts-with-attestation');
  });

  it('lets a later verbal confirmation resolve the conflict, then re-evaluates (TELE-012 EX1)', async () => {
    const h = createTelehealthHarness();
    const decision = await evaluate(h, [
      fact('visit-start', 'NV', '2026-03-02T14:30:00Z'),
      fact('visit-start', 'FL', '2026-03-02T14:31:00Z', 'device-geolocation', 'cap-geo'),
      fact('visit-start', 'FL', '2026-03-02T14:40:00Z', 'verbal-confirmation', 'cap-verbal'),
    ]);
    expect(decision.patientState).toBe('FL');
    expect(decision.outcome).toBe('permitted');
  });

  it('rejects wrong-tenant, wrong-context, future-dated and conflicting-duplicate captures', async () => {
    const h = createTelehealthHarness({ locationListMode: 'leaky' });
    const decision = await evaluate(h, [
      fact('visit-start', 'NV', '2026-03-02T14:00:00Z', 'patient-attestation', 'cap-ok'),
      fact('visit-start', 'FL', '2026-03-02T14:50:00Z', 'patient-attestation', 'cap-tenant', {
        tenantId: 'riverbend-synthetic',
      }),
      fact('visit-start', 'FL', '2026-03-02T14:51:00Z', 'patient-attestation', 'cap-context', {
        contextRef: 'visit-other',
      }),
      fact('visit-start', 'FL', '2026-03-02T16:00:00Z', 'patient-attestation', 'cap-future'),
      fact('visit-start', 'IL', '2026-03-02T14:10:00Z', 'patient-attestation', 'cap-dup'),
      fact('visit-start', 'MN', '2026-03-02T14:10:00Z', 'patient-attestation', 'cap-dup'),
    ]);
    const reasons = Object.fromEntries(
      decision.rejectedEvidence.map((r) => [r.captureId, r.reason]),
    );
    expect(reasons).toMatchObject({
      'cap-tenant': 'wrong-tenant',
      'cap-context': 'wrong-context',
      'cap-future': 'future-dated',
      'cap-dup': 'duplicate-capture-conflict',
    });
    expect(decision.acceptedCaptureIds).toEqual(['cap-ok']);
    expect(decision.patientState).toBe('NV');
  });

  it('a traveling member is judged in the actual state, with booking-state policy kept as comparison (TELE-007 AC3/AC4)', async () => {
    const h = createTelehealthHarness();
    const decision = await evaluate(h, [
      fact('booking', 'NV', '2026-03-01T10:00:00Z'),
      fact('visit-start', 'FL', '2026-03-02T14:59:00Z'),
    ]);
    expect(decision.bookingState).toBe('NV');
    expect(decision.patientState).toBe('FL');
    expect(decision.bookingResolution).not.toBeNull();
    expect(decision.licensure?.jurisdiction).toBe('FL');
    expect(decision.licensure?.credentialKind).toBe('telehealth-registration');
    expect(decision.outcome).toBe('permitted');
    // TELE-006 EX1 / TELE-011 AC3: downstream rules receive the visit-start state.
    expect(h.consent.calls.at(-1)?.jurisdiction).toBe('FL');
  });

  it('service allowed but prescribing disallowed blocks prescribing care (TELE-001 AC9)', async () => {
    const h = createTelehealthHarness();
    const decision = await evaluate(h, [fact('visit-start', 'FL', '2026-03-02T14:59:00Z')], {
      visit: { prescribingRequested: true },
    });
    expect(decision.outcome).toBe('blocked-prescribing-restriction');
  });

  it('a clinician unlicensed in the patient state is hard-blocked, never warned (TELE-012 AC1)', async () => {
    const h = createTelehealthHarness();
    const decision = await evaluate(h, [fact('visit-start', 'IL', '2026-03-02T14:59:00Z')]);
    expect(decision.outcome).toBe('blocked-license-missing');
    expect(decision.reasons).toContain('licensure-missing');
    // Provider home state (NV) is never proof of authority in IL.
    expect(h.licensure.calls.at(-1)?.jurisdiction).toBe('IL');
  });

  it('an expired compact privilege blocks (TELE-010 AC4 compact edge)', async () => {
    const h = createTelehealthHarness();
    const decision = await evaluate(h, [fact('visit-start', 'MN', '2026-03-02T14:59:00Z')]);
    expect(decision.outcome).toBe('blocked-license-expired');
  });

  it('applies inclusive-start / exclusive-expiry at exact instants', async () => {
    const roster = (effectiveAt: string, expiresAt: string) => [
      {
        tenantId: NORTHWIND,
        providerId: PROVIDER_NV,
        jurisdiction: 'NV',
        credentialKind: 'license' as const,
        status: 'active' as const,
        effectiveAt,
        expiresAt,
        serviceIds: [SERVICE],
        prescribingAllowed: true,
        sourceVersion: 1,
        evidenceRef: 'license-nv-edge',
        receiptRef: 'roster-edge',
        observedAt: '2026-03-01T00:00:00Z',
        validThrough: '2027-01-01T00:00:00Z',
        synthetic: true,
      },
    ];
    const at = '2026-03-02T15:00:00Z';
    const startsNow = await evaluate(
      createTelehealthHarness({ roster: roster(at, '2027-01-01T00:00:00Z') }),
      [fact('visit-start', 'NV', '2026-03-02T14:59:00Z')],
      { actionAt: at },
    );
    expect(startsNow.outcome).toBe('permitted');
    const startsLater = await evaluate(
      createTelehealthHarness({ roster: roster('2026-03-02T15:00:01Z', '2027-01-01T00:00:00Z') }),
      [fact('visit-start', 'NV', '2026-03-02T14:59:00Z')],
      { actionAt: at },
    );
    expect(startsLater.outcome).toBe('blocked-license-missing');
    expect(startsLater.reasons).toContain('licensure-not-yet-effective');
    const expiresNow = await evaluate(
      createTelehealthHarness({ roster: roster('2025-01-01T00:00:00Z', at) }),
      [fact('visit-start', 'NV', '2026-03-02T14:59:00Z')],
      { actionAt: at },
    );
    expect(expiresNow.outcome).toBe('blocked-license-expired');
    const expiresNext = await evaluate(
      createTelehealthHarness({ roster: roster('2025-01-01T00:00:00Z', '2026-03-02T15:00:01Z') }),
      [fact('visit-start', 'NV', '2026-03-02T14:59:00Z')],
      { actionAt: at },
    );
    expect(expiresNext.outcome).toBe('permitted');
    expect(expiresNext.validThrough).toBe('2026-03-02T15:00:01.000Z');
  });

  it.each([
    ['wrong-tenant', 'licensure-wrong-tenant'],
    ['wrong-provider', 'licensure-wrong-provider'],
    ['wrong-jurisdiction', 'licensure-wrong-jurisdiction'],
    ['hash-mismatch', 'licensure-query-hash-mismatch'],
    ['observed-in-future', 'licensure-observed-in-future'],
    ['stale', 'licensure-evidence-stale'],
  ] as const)('refuses licensure evidence in %s mode before any effect', async (mode, reason) => {
    const h = createTelehealthHarness();
    h.licensure.setMode(mode);
    const decision = await evaluate(h, [fact('visit-start', 'NV', '2026-03-02T14:59:00Z')]);
    expect(decision.outcome).toBe('blocked-license-missing');
    expect(decision.reasons).toContain(reason);
  });

  it('refuses licensure evidence whose observation time is unparseable', async () => {
    const h = createTelehealthHarness({
      roster: [
        {
          tenantId: NORTHWIND,
          providerId: PROVIDER_NV,
          jurisdiction: 'NV',
          credentialKind: 'license',
          status: 'active',
          effectiveAt: '2025-01-01T00:00:00Z',
          expiresAt: '2027-01-01T00:00:00Z',
          serviceIds: [SERVICE],
          prescribingAllowed: true,
          sourceVersion: 1,
          evidenceRef: 'license-nv-undated',
          receiptRef: 'roster-undated',
          observedAt: 'not-a-date',
          validThrough: '2027-01-01T00:00:00Z',
          synthetic: true,
        },
      ],
    });
    const decision = await evaluate(h, [fact('visit-start', 'NV', '2026-03-02T14:59:00Z')]);
    expect(decision.outcome).toBe('blocked-license-missing');
    expect(decision.reasons).toContain('licensure-observed-invalid');
  });

  it('an ambiguous roster (two current versions) blocks', async () => {
    const base = createTelehealthHarness().licensure;
    void base;
    const h = createTelehealthHarness({
      roster: [
        {
          tenantId: NORTHWIND,
          providerId: PROVIDER_NV,
          jurisdiction: 'NV',
          credentialKind: 'license',
          status: 'active',
          effectiveAt: '2025-01-01T00:00:00Z',
          expiresAt: '2027-01-01T00:00:00Z',
          serviceIds: [SERVICE],
          prescribingAllowed: true,
          sourceVersion: 2,
          evidenceRef: 'a',
          receiptRef: 'a',
          observedAt: '2026-03-01T00:00:00Z',
          validThrough: '2027-01-01T00:00:00Z',
          synthetic: true,
        },
        {
          tenantId: NORTHWIND,
          providerId: PROVIDER_NV,
          jurisdiction: 'NV',
          credentialKind: 'compact-privilege',
          status: 'active',
          effectiveAt: '2025-01-01T00:00:00Z',
          expiresAt: '2027-01-01T00:00:00Z',
          serviceIds: [SERVICE],
          prescribingAllowed: true,
          sourceVersion: 2,
          evidenceRef: 'b',
          receiptRef: 'b',
          observedAt: '2026-03-01T00:00:00Z',
          validThrough: '2027-01-01T00:00:00Z',
          synthetic: true,
        },
      ],
    });
    const decision = await evaluate(h, [fact('visit-start', 'NV', '2026-03-02T14:59:00Z')]);
    expect(decision.outcome).toBe('blocked-license-missing');
    expect(decision.reasons).toContain('licensure-ambiguous');
  });

  it('a service outside the credential blocks as a service restriction', async () => {
    const h = createTelehealthHarness();
    const decision = await evaluate(h, [fact('visit-start', 'NV', '2026-03-02T14:59:00Z')], {
      visit: { serviceId: 'svc-weight-management' },
    });
    expect(decision.outcome).toBe('blocked-service-restriction');
  });
});

describe('REQ-TELE-011 consent evidence', () => {
  const blockedWith = async (setup: (h: TelehealthHarness) => void, reason: string) => {
    const h = createTelehealthHarness();
    setup(h);
    const decision = await evaluate(h, [fact('visit-start', 'NV', '2026-03-02T14:59:00Z')]);
    expect(decision.outcome).toBe('blocked-consent');
    expect(decision.reasons).toContain(reason);
  };
  const entry = {
    formVersion: CURRENT_FORMS['NV'] ?? 'nv',
    capturedAt: '2026-02-01T00:00:00Z',
    channel: 'e-signature' as const,
    actorRef: PATIENT,
    sourceVersion: 4,
    validThrough: '2027-01-01T00:00:00Z',
    observedAt: '2026-03-01T00:00:00Z',
  };

  it('refusal blocks (EX1)', () =>
    blockedWith(
      (h) => h.consent.set(PATIENT, 'NV', { ...entry, status: 'refused' }),
      'consent-refused',
    ));
  it('revocation blocks', () =>
    blockedWith(
      (h) => h.consent.set(PATIENT, 'NV', { ...entry, status: 'revoked' }),
      'consent-revoked',
    ));
  it('a superseded form version is stale, never valid (EX3)', () =>
    blockedWith(
      (h) =>
        h.consent.set(PATIENT, 'NV', { ...entry, status: 'accepted', formVersion: 'nv-tele-v1' }),
      'consent-form-outdated',
    ));
  it('stale consent evidence blocks', () =>
    blockedWith(
      (h) =>
        h.consent.set(PATIENT, 'NV', {
          ...entry,
          status: 'accepted',
          validThrough: '2026-03-01T00:00:00Z',
        }),
      'consent-evidence-stale',
    ));
  it('an unparseable consent capture time blocks instead of passing the comparison', () =>
    blockedWith(
      (h) =>
        h.consent.set(PATIENT, 'NV', { ...entry, status: 'accepted', capturedAt: 'not-a-date' }),
      'consent-capture-time-invalid',
    ));
  it('an unparseable consent observation time blocks instead of passing the comparison', () =>
    blockedWith(
      (h) =>
        h.consent.set(PATIENT, 'NV', { ...entry, status: 'accepted', observedAt: 'not-a-date' }),
      'consent-observed-invalid',
    ));
  it('wrong-patient consent evidence blocks', () =>
    blockedWith((h) => h.consent.setMode('wrong-patient'), 'consent-wrong-patient'));
  it('a changed consent query hash blocks', () =>
    blockedWith((h) => h.consent.setMode('hash-mismatch'), 'consent-query-hash-mismatch'));

  it('consent captured for the booking state does not cover a new actual state (AC3/EX2)', async () => {
    const h = createTelehealthHarness();
    const decision = await evaluate(
      h,
      [
        fact('booking', 'NV', '2026-03-01T10:00:00Z'),
        fact('visit-start', 'IL', '2026-03-02T14:59:00Z'),
      ],
      { visit: { providerId: 'provider-il-0002' } },
    );
    expect(decision.outcome).toBe('blocked-consent');
    expect(decision.reasons).toContain('consent-missing');
  });
});

describe('repair-2 approved-interpretation conditions (EW-025 draft packs)', () => {
  const start = [fact('visit-start', 'NV', '2026-03-02T14:59:00Z')];

  it('no bound port blocks every draft-pack decision', async () => {
    const decision = await evaluate(createTelehealthHarness({ policyBound: false }), start);
    expect(decision.outcome).toBe('blocked-policy-unresolved');
    expect(decision.reasons).toContain('policy-interpretation-port-unbound');
  });

  it('a missing interpretation blocks', async () => {
    const decision = await evaluate(createTelehealthHarness({ approvePolicy: false }), start);
    expect(decision.outcome).toBe('blocked-policy-unresolved');
    expect(decision.reasons).toContain('policy-interpretation-missing-NV');
  });

  it('a withdrawn interpretation blocks', async () => {
    const h = createTelehealthHarness();
    h.policy.withdraw(NORTHWIND, 'NV', 1);
    expect((await evaluate(h, start)).reasons).toContain('interpretation-withdrawn');
  });

  it.each([
    ['expired', { validThrough: '2026-03-02T15:00:00Z' }, 'interpretation-stale'],
    ['not yet effective', { effectiveAt: '2026-03-02T15:00:01Z' }, 'interpretation-not-effective'],
    ['wrong role', { approverRole: 'manager' }, 'interpretation-wrong-approver'],
    ['wrong tenant', { tenantId: 'riverbend-synthetic' }, 'interpretation-wrong-tenant'],
    ['wrong topic', { topic: 'consent' }, 'interpretation-wrong-topic'],
    ['wrong pack version', { packVersion: 2 }, 'interpretation-wrong-version'],
    ['not synthetic', { synthetic: false }, 'interpretation-not-synthetic'],
  ] as const)('an interpretation that is %s blocks', async (_label, patch, reason) => {
    const h = createTelehealthHarness({ approvePolicy: false });
    const approved = {
      tenantId: NORTHWIND,
      jurisdiction: 'NV',
      topic: 'telehealth-licensure' as const,
      packVersion: 1,
      status: 'approved' as const,
      approverRole: 'compliance' as const,
      approvalRef: 'interpretation-nv-v1',
      effectiveAt: '2026-01-01T00:00:00Z',
      validThrough: '2027-01-01T00:00:00Z',
      sourceVersion: 1,
      synthetic: true,
    };
    // Store under the queried key, then corrupt the returned evidence.
    h.policy.approve({
      ...approved,
      ...(patch as object),
      jurisdiction: 'NV',
      packVersion: 1,
      tenantId: NORTHWIND,
    } as typeof approved);
    const port = h.policy;
    const original = port.getApprovedInterpretation.bind(port);
    port.getApprovedInterpretation = async (query) => {
      const evidence = await original(query);
      return evidence === 'none' ? evidence : { ...evidence, ...(patch as object) };
    };
    const decision = await evaluate(h, start);
    expect(decision.outcome).toBe('blocked-policy-unresolved');
    expect(decision.reasons).toContain(reason);
  });

  it('an unpacked jurisdiction always blocks, whatever interpretation exists', async () => {
    const h = createTelehealthHarness();
    const decision = await evaluate(h, [fact('visit-start', 'TX', '2026-03-02T14:59:00Z')]);
    expect(decision.outcome).toBe('blocked-policy-unresolved');
    expect(decision.reasons).toEqual(expect.arrayContaining(['unpacked-jurisdiction-TX']));
    expect(decision.currentResolution.defaultsApplied).toBe(true);
  });

  it('an unknown location cannot be interpreted into permission', async () => {
    const h = createTelehealthHarness();
    const decision = await evaluate(h, [fact('visit-start', null, '2026-03-02T14:59:00Z')]);
    expect(decision.outcome).toBe('blocked-location-unknown');
    expect(decision.reasons).toContain('patient-state-unknown');
  });

  it('mutation probe: removing the interpretation check turns a blocked case green', async () => {
    const h = createTelehealthHarness({ approvePolicy: false });
    const real = await evaluate(h, start);
    expect(real.outcome).toBe('blocked-policy-unresolved');
    // The mutation: a location port whose resolution claims counsel-signed
    // packs (i.e. the interpretation requirement silently removed).
    const signedLocation: LocationJurisdictionPortV1 = {
      contractId: h.location.contractId,
      appendLocationFact: (f) => h.location.appendLocationFact(f),
      listLocationFacts: (t, c) => h.location.listLocationFacts(t, c),
      resolveTelehealthLicensure: (input) => ({
        ...h.location.resolveTelehealthLicensure(input),
        counselReviewPending: false,
      }),
    };
    const mutatedGate = new LocationLicensureGate({
      location: signedLocation,
      licensure: h.licensure,
      consent: h.consent,
      policy: h.policy,
    });
    const mutated = await evaluate(h, [], { gate: mutatedGate });
    expect(mutated.outcome).toBe('permitted');
  });
});

describe('decision snapshot integrity and the start guard', () => {
  it('is the real WP-011 composition, not an emulation', async () => {
    const h = createTelehealthHarness();
    const facts = [
      fact('booking', 'NV', '2026-03-01T10:00:00Z'),
      fact('visit-start', 'FL', '2026-03-02T14:59:00Z'),
    ];
    const decision = await evaluate(h, facts);
    expect(resolutionBasisFromFacts('NV', facts).patientState).toBe(decision.patientState);
    expect(decision.currentResolution).toEqual(
      resolveWithWp011('NV', facts, decision.policyAsOfDate),
    );
  });

  it('derives the policy calendar date in the jurisdiction time zone', () => {
    expect(policyAsOfDateFor('NV', '2026-03-03T05:30:00Z')).toBe('2026-03-02');
    expect(policyAsOfDateFor('FL', '2026-03-03T05:30:00Z')).toBe('2026-03-03');
    expect(policyAsOfDateFor(null, '2026-03-03T05:30:00Z')).toBe('2026-03-03');
  });

  it('hashes deterministically and changes with any input', async () => {
    const a = createTelehealthHarness();
    const b = createTelehealthHarness();
    const facts = [fact('visit-start', 'NV', '2026-03-02T14:59:00Z')];
    const da = await evaluate(a, facts);
    const db = await evaluate(b, facts);
    expect(da.inputHash).toBe(db.inputHash);
    expect(da.decisionHash).toBe(db.decisionHash);
    const dc = await evaluate(createTelehealthHarness(), facts, {
      actionAt: '2026-03-02T15:00:01Z',
    });
    expect(dc.inputHash).not.toBe(da.inputHash);
  });

  it('screens facts purely (no port side effects)', () => {
    const screened = screenLocationFacts({
      tenantId: NORTHWIND,
      visitId: VISIT,
      actionAt: '2026-03-02T15:00:00Z',
      facts: [fact('visit-start', 'NV', '2026-03-02T14:00:00Z')],
    });
    expect(screened.accepted).toHaveLength(1);
  });

  it('only the latest, permitted, non-booking, current decision authorizes standard care', async () => {
    const h = createTelehealthHarness();
    const start = fact('visit-start', 'NV', '2026-03-02T14:59:00Z');
    const decision = await evaluate(h, [start]);
    const visit = {
      ...visitShape(),
      latestDecisionId: decision.decisionId,
      latestDecisionHash: decision.decisionHash,
    };
    expect(() =>
      assertDecisionAuthorizesStandardCare(decision, visit, '2026-03-02T15:05:00Z', [start]),
    ).not.toThrow();
    expect(() =>
      assertDecisionAuthorizesStandardCare(
        decision,
        { ...visit, latestDecisionId: 'decision-other' },
        '2026-03-02T15:05:00Z',
        [start],
      ),
    ).toThrow(/latest decision/);
    expect(() =>
      assertDecisionAuthorizesStandardCare(
        { ...decision, trigger: 'booking' },
        visit,
        '2026-03-02T15:05:00Z',
        [start],
      ),
    ).toThrow(/booking decision/);
    expect(() =>
      assertDecisionAuthorizesStandardCare(decision, visit, decision.validThrough, [start]),
    ).toThrow(/expired/);
    const moved = fact(
      'visit-start',
      'IL',
      '2026-03-02T15:01:00Z',
      'patient-attestation',
      'cap-moved',
    );
    expect(() =>
      assertDecisionAuthorizesStandardCare(decision, visit, '2026-03-02T15:05:00Z', [start, moved]),
    ).toThrow(/newer location fact/);
    // A later fact whose capture time cannot be parsed must not slip under the comparison.
    const undated = { ...moved, captureId: 'cap-undated', capturedAt: 'not-a-date' };
    expect(() =>
      assertDecisionAuthorizesStandardCare(decision, visit, '2026-03-02T15:05:00Z', [
        start,
        undated,
      ]),
    ).toThrow(/newer location fact/);
  });
});

describe('REQ-TELE-010 AC3 / EX3 override boundary (prep 6.2)', () => {
  it('an approved evidence correction reruns the gate and must pass every check', async () => {
    const h = createTelehealthHarness();
    const valid: EvidenceCorrection = {
      overrideId: 'override-0001',
      kind: 'evidence-correction',
      approverRef: 'compliance-0001',
      approverRole: 'compliance',
      reasonRef: 'reason-roster-omitted-il-license',
      correctedLicensure: {
        tenantId: NORTHWIND,
        providerId: PROVIDER_NV,
        jurisdiction: 'IL',
        credentialKind: 'license',
        status: 'active',
        effectiveAt: '2026-01-01T00:00:00Z',
        expiresAt: '2027-01-01T00:00:00Z',
        serviceIds: [SERVICE],
        prescribingAllowed: true,
        sourceVersion: 7,
        evidenceRef: 'license-provider-nv-0001-il-board',
        receiptRef: 'board-receipt-0001',
        observedAt: '2026-03-02T09:00:00Z',
        validThrough: '2027-01-01T00:00:00Z',
        queryHash: '',
        synthetic: true,
      },
    };
    h.consent.set(PATIENT, 'IL', {
      status: 'accepted',
      formVersion: CURRENT_FORMS['IL'] ?? 'il',
      capturedAt: '2026-02-01T00:00:00Z',
      channel: 'e-signature',
      actorRef: PATIENT,
      sourceVersion: 1,
      validThrough: '2027-01-01T00:00:00Z',
      observedAt: '2026-03-01T00:00:00Z',
    });
    const facts = [fact('visit-start', 'IL', '2026-03-02T14:59:00Z')];
    // The corrected evidence must echo the exact query the gate issues.
    const probe = await evaluate(h, facts);
    expect(probe.outcome).toBe('blocked-license-missing');
    const queryHash = h.licensure.calls.at(-1)?.queryHash ?? '';
    const corrected = await evaluate(h, [], {
      correction: { ...valid, correctedLicensure: { ...valid.correctedLicensure, queryHash } },
    });
    expect(corrected.outcome).toBe('permitted');
    expect(corrected.overrideRef).toBe('override-0001');
    const expired = await evaluate(h, [], {
      correction: {
        ...valid,
        correctedLicensure: {
          ...valid.correctedLicensure,
          queryHash,
          expiresAt: '2026-03-01T00:00:00Z',
        },
      },
    });
    expect(expired.outcome).toBe('blocked-license-expired');
  });

  it.each(['deem-licensed', 'waive-expired-credential', 'authorize-routine-care', 'mark-billable'])(
    'an override of kind %s cannot reach the gate',
    async (kind) => {
      const h = createTelehealthHarness();
      await expect(
        evaluate(h, [fact('visit-start', 'IL', '2026-03-02T14:59:00Z')], {
          correction: {
            kind,
            overrideId: 'o',
            approverRef: 'a',
            approverRole: 'compliance',
            reasonRef: 'r',
          } as unknown as EvidenceCorrection,
        }),
      ).rejects.toMatchObject({ code: 'OVERRIDE_FORBIDDEN' });
    },
  );
});

describe('recording location port is a thin capture double', () => {
  it('delegates resolution to the exact WP-011 composition', () => {
    const port = new RecordingLocationPort();
    const facts = [fact('visit-start', 'MN', '2026-03-02T14:59:00Z')];
    expect(
      port.resolveTelehealthLicensure({ providerState: 'NV', facts, policyAsOfDate: '2026-03-02' }),
    ).toEqual(resolveWithWp011('NV', facts, '2026-03-02'));
  });
});
