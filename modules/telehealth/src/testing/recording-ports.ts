/**
 * Recording ports and in-memory state for narrow, network-free tests. Every
 * recorder echoes the exact query tuple so the consumer's echo checks bite;
 * none is a production default. The location recorder composes the REAL WP-011
 * resolver (assignment repair-1 Q2) — only capture append/list is recorded.
 * DB/final acceptance replaces the WorkItem, audit and event recorders with the
 * real WP-022 / audit / WP-021 bindings (telehealth.db.test.ts).
 */
import {
  assertLocationFactWellFormed,
  type JurisdictionResolution,
  type LocationFact,
} from '@practicehub/platform-core';

import { LocationLicensureGate, resolveWithWp011 } from '../location-licensure.js';
import { MediaSessionOpener } from '../media-continuity.js';
import { GatedTelehealthActions, VisitWorkflow, type NewLocationFact } from '../visit-workflow.js';
import {
  ProviderLicensureDoubleV1,
  type LicensureRosterEntry,
} from './provider-licensure-double-v1.js';
import { Rail006VideoDoubleV1 } from './rail006-video-double-v1.js';
import { Wp040SchedulingDoubleV1, type SchedulingSlot } from './wp040-scheduling-double-v1.js';
import {
  LOCATION_JURISDICTION_PORT_V1,
  POLICY_INTERPRETATION_PORT_V1,
  type AuditPortV1,
  type ClinicalDispositionPortV1,
  type ClinicalDispositionReceipt,
  type ClinicalDispositionRequest,
  type EventPortV1,
  type LocationJurisdictionPortV1,
  type PolicyInterpretationEvidenceV1,
  type PolicyInterpretationPortV1,
  type SubjectQuery,
  type TelehealthAuditRecord,
  type TelehealthConsentEvidenceV1,
  type TelehealthConsentPortV1,
  type TelehealthEvent,
  type TelehealthStore,
  type TelehealthStoreTx,
  type VerifiedContactEvidenceV1,
  type VerifiedContactPortV1,
  type WorkItemOpenRequest,
  type WorkItemPortV1,
  type WorkItemReceipt,
} from '../ports.js';
import {
  canonicalHash,
  TelehealthError,
  type EmergencyGuidanceRecord,
  type MediaEventRecord,
  type MediaSessionRecord,
  type ModalityLeg,
  type ReconciliationRecord,
  type TelehealthVisit,
  type VisitDecision,
  type VisitTransition,
} from '../types.js';

export const NORTHWIND = 'northwind-synthetic';
export const RIVERBEND = 'riverbend-synthetic';

// --- Clock and identifiers ------------------------------------------------------

/** Trusted server clock for tests: deterministic, advances only when told. */
export class FixedClock {
  private ms: number;

  public constructor(start = '2026-03-02T15:00:00Z') {
    this.ms = Date.parse(start);
  }

  public now(): string {
    return new Date(this.ms).toISOString().replace('.000Z', 'Z');
  }

  public advance(milliseconds: number): string {
    this.ms += milliseconds;
    return this.now();
  }

  public set(instant: string): void {
    this.ms = Date.parse(instant);
  }
}

export class SequentialIds {
  private readonly counters = new Map<string, number>();

  public next(prefix: string): string {
    const value = (this.counters.get(prefix) ?? 0) + 1;
    this.counters.set(prefix, value);
    return `${prefix}-${String(value).padStart(4, '0')}`;
  }
}

// --- WP-011 location (real resolver, recorded capture) -----------------------------

export class RecordingLocationPort implements LocationJurisdictionPortV1 {
  public readonly contractId = LOCATION_JURISDICTION_PORT_V1;
  public readonly appended: LocationFact[] = [];
  private readonly facts: LocationFact[] = [];

  /**
   * `leaky` simulates a mis-scoped capture binding that returns other
   * tenants'/contexts' rows, so the consumer's own screen must refuse them.
   */
  public constructor(
    initial: readonly LocationFact[] = [],
    private readonly listMode: 'exact' | 'leaky' = 'exact',
  ) {
    for (const fact of initial) this.facts.push(fact);
  }

  public appendLocationFact(fact: LocationFact): Promise<{ readonly captureId: string }> {
    assertLocationFactWellFormed(fact);
    const prior = this.facts.find(
      (f) => f.tenantId === fact.tenantId && f.captureId === fact.captureId,
    );
    if (prior !== undefined) {
      if (canonicalHash(prior) !== canonicalHash(fact)) {
        return Promise.reject(new Error('LOCATION_CAPTURE_PK_CONFLICT'));
      }
      return Promise.resolve({ captureId: fact.captureId });
    }
    this.facts.push(fact);
    this.appended.push(fact);
    return Promise.resolve({ captureId: fact.captureId });
  }

  /** Test-only raw injection (malformed/cross-context probes); bypasses the PK check. */
  public inject(fact: LocationFact): void {
    this.facts.push(fact);
  }

  public listLocationFacts(tenantId: string, contextRef: string): Promise<readonly LocationFact[]> {
    return Promise.resolve(
      this.listMode === 'leaky'
        ? [...this.facts]
        : this.facts.filter((fact) => fact.tenantId === tenantId && fact.contextRef === contextRef),
    );
  }

  public resolveTelehealthLicensure(input: {
    readonly providerState: string | null;
    readonly facts: readonly LocationFact[];
    readonly policyAsOfDate: string;
  }): JurisdictionResolution {
    return resolveWithWp011(input.providerState, input.facts, input.policyAsOfDate);
  }
}

// --- Consent (WP-018 consumer tuple) --------------------------------------------------

export interface ConsentEntry {
  readonly status: TelehealthConsentEvidenceV1['status'];
  readonly formVersion: string;
  readonly capturedAt: string | null;
  readonly channel: TelehealthConsentEvidenceV1['channel'];
  readonly actorRef: string | null;
  readonly sourceVersion: number;
  readonly validThrough: string;
  readonly observedAt: string;
}

export class RecordingConsentPort implements TelehealthConsentPortV1 {
  public readonly contractId = 'telehealth-consent-port/v1' as const;
  public readonly calls: (SubjectQuery & { readonly jurisdiction: string })[] = [];
  private readonly entries = new Map<string, ConsentEntry>();

  public constructor(
    private readonly currentFormVersions: Readonly<Record<string, string>>,
    private mode: 'normal' | 'wrong-patient' | 'hash-mismatch' = 'normal',
  ) {}

  public set(patientId: string, jurisdiction: string, entry: ConsentEntry): void {
    this.entries.set(`${patientId}/${jurisdiction}`, entry);
  }

  public setMode(mode: 'normal' | 'wrong-patient' | 'hash-mismatch'): void {
    this.mode = mode;
  }

  public getCurrentEvidence(
    query: SubjectQuery & { readonly jurisdiction: string },
  ): Promise<TelehealthConsentEvidenceV1> {
    this.calls.push(query);
    const entry = this.entries.get(`${query.patientId}/${query.jurisdiction}`);
    const base = {
      tenantId: query.tenantId,
      patientId: this.mode === 'wrong-patient' ? 'patient-other' : query.patientId,
      visitId: query.visitId,
      appointmentId: query.appointmentId,
      actionAt: query.actionAt,
      queryHash: this.mode === 'hash-mismatch' ? 'f'.repeat(64) : query.queryHash,
      consentType: 'telehealth-informed' as const,
      jurisdiction: query.jurisdiction,
      currentFormVersion: this.currentFormVersions[query.jurisdiction] ?? 'unknown-form',
      synthetic: true,
    };
    if (entry === undefined) {
      return Promise.resolve({
        ...base,
        formVersion: 'none',
        status: 'missing',
        capturedAt: null,
        actorRef: null,
        channel: null,
        sourceVersion: 0,
        observedAt: query.actionAt,
        validThrough: query.actionAt,
        evidenceRef: `consent-missing-${query.jurisdiction.toLowerCase()}`,
        receiptRef: 'consent-ledger-none',
      });
    }
    return Promise.resolve({
      ...base,
      ...entry,
      evidenceRef: `consent-${query.patientId}-${query.jurisdiction.toLowerCase()}-${entry.formVersion}`,
      receiptRef: `consent-ledger-${query.patientId}-${entry.sourceVersion}`,
    });
  }
}

// --- Verified contact -------------------------------------------------------------------

export class RecordingContactPort implements VerifiedContactPortV1 {
  public readonly contractId = 'verified-contact-port/v1' as const;
  private readonly status = new Map<string, VerifiedContactEvidenceV1['status']>();

  public set(patientId: string, status: VerifiedContactEvidenceV1['status']): void {
    this.status.set(patientId, status);
  }

  public getPhoneFallback(query: SubjectQuery): Promise<VerifiedContactEvidenceV1> {
    const status = this.status.get(query.patientId) ?? 'missing';
    return Promise.resolve({
      ...query,
      status,
      endpointRef: status === 'verified' ? `endpoint-${query.patientId}-phone` : null,
      verificationVersion: 1,
      sourceVersion: 1,
      observedAt: query.actionAt,
      validThrough: '2099-01-01T00:00:00Z',
      evidenceRef: `contact-${query.patientId}-${status}`,
      receiptRef: `contact-receipt-${query.patientId}`,
      synthetic: true,
    });
  }
}

// --- Clinical disposition (clinical owner) -----------------------------------------------

export class RecordingClinicalDispositionPort implements ClinicalDispositionPortV1 {
  public readonly contractId = 'clinical-disposition-port/v1' as const;
  public readonly requests: ClinicalDispositionRequest[] = [];
  private readonly byKey = new Map<string, ClinicalDispositionReceipt>();
  private sequence = 0;
  private encounterVersion = 1;
  public mode: 'normal' | 'reject' | 'version-conflict' = 'normal';

  public recordDispositionRequest(
    request: ClinicalDispositionRequest,
  ): Promise<ClinicalDispositionReceipt> {
    this.requests.push(request);
    const prior = this.byKey.get(`${request.tenantId}/${request.idempotencyKey}`);
    if (prior !== undefined) {
      return Promise.resolve(
        prior.inputHash === request.inputHash
          ? { ...prior, status: 'already-applied' }
          : { ...prior, inputHash: request.inputHash, status: 'rejected', dispositionRef: null },
      );
    }
    const base = {
      tenantId: request.tenantId,
      visitId: request.visitId,
      idempotencyKey: request.idempotencyKey,
      inputHash: request.inputHash,
      kind: request.kind,
      synthetic: true,
    };
    if (this.mode === 'reject') {
      return Promise.resolve({
        ...base,
        status: 'rejected',
        encounterRef: null,
        dispositionRef: null,
        encounterVersion: this.encounterVersion,
        followUpRefs: [],
      });
    }
    if (
      this.mode === 'version-conflict' ||
      request.expectedEncounterVersion !== this.encounterVersion
    ) {
      return Promise.resolve({
        ...base,
        status: 'version-conflict',
        encounterRef: `encounter-${request.visitId}`,
        dispositionRef: null,
        encounterVersion: this.encounterVersion,
        followUpRefs: [],
      });
    }
    this.sequence += 1;
    this.encounterVersion += 1;
    const receipt: ClinicalDispositionReceipt = {
      ...base,
      status: 'accepted',
      encounterRef: `encounter-${request.visitId}`,
      dispositionRef: `disposition-${request.kind}-${this.sequence}`,
      encounterVersion: this.encounterVersion,
      followUpRefs:
        request.kind === 'completed' ? [] : [`follow-up-${request.kind}-${this.sequence}`],
    };
    this.byKey.set(`${request.tenantId}/${request.idempotencyKey}`, receipt);
    return Promise.resolve(receipt);
  }

  public currentEncounterVersion(): number {
    return this.encounterVersion;
  }
}

// --- WorkItems / audit / events -------------------------------------------------------

export class RecordingWorkItemPort implements WorkItemPortV1 {
  public readonly contractId = 'workitem-port/v1' as const;
  public readonly opened: WorkItemOpenRequest[] = [];
  private readonly byKey = new Map<
    string,
    { readonly hash: string; readonly receipt: WorkItemReceipt }
  >();

  public open(request: WorkItemOpenRequest): Promise<WorkItemReceipt> {
    const key = `${request.tenantId}/${request.idempotencyKey}`;
    const prior = this.byKey.get(key);
    if (prior !== undefined) {
      return Promise.resolve(
        prior.hash === request.inputHash
          ? { ...prior.receipt, status: 'already-applied' }
          : { ...prior.receipt, status: 'rejected' },
      );
    }
    this.opened.push(request);
    const receipt: WorkItemReceipt = {
      tenantId: request.tenantId,
      workItemId: request.workItemId,
      idempotencyKey: request.idempotencyKey,
      status: 'accepted',
      workItemRef: `workitem-${request.workItemId}`,
      version: 1,
    };
    this.byKey.set(key, { hash: request.inputHash, receipt });
    return Promise.resolve(receipt);
  }

  public ofType(type: WorkItemOpenRequest['type']): readonly WorkItemOpenRequest[] {
    return this.opened.filter((item) => item.type === type);
  }
}

export class RecordingAuditPort implements AuditPortV1 {
  public readonly contractId = 'audit-port/v1' as const;
  public readonly records: TelehealthAuditRecord[] = [];

  public emit(record: TelehealthAuditRecord): Promise<{ readonly receiptRef: string }> {
    this.records.push(record);
    return Promise.resolve({ receiptRef: `audit-receipt-${this.records.length}` });
  }
}

export class RecordingEventPort implements EventPortV1 {
  public readonly contractId = 'event-port/v1' as const;
  public readonly events: TelehealthEvent[] = [];
  private readonly keys = new Set<string>();

  public enqueue(event: TelehealthEvent): Promise<void> {
    const key = `${event.tenantId}/${event.idempotencyKey}`;
    if (!this.keys.has(key)) {
      this.keys.add(key);
      this.events.push(event);
    }
    return Promise.resolve();
  }

  public types(): readonly string[] {
    return this.events.map((event) => event.type);
  }
}

// --- Policy interpretation (EW-025 compliance evidence) ----------------------------------

export class RecordingPolicyInterpretationPort implements PolicyInterpretationPortV1 {
  public readonly contractId = POLICY_INTERPRETATION_PORT_V1;
  private readonly approvals = new Map<string, Omit<PolicyInterpretationEvidenceV1, 'queryHash'>>();

  public approve(entry: Omit<PolicyInterpretationEvidenceV1, 'queryHash'>): void {
    this.approvals.set(`${entry.tenantId}/${entry.jurisdiction}@${entry.packVersion}`, entry);
  }

  public withdraw(tenantId: string, jurisdiction: string, packVersion: number): void {
    const key = `${tenantId}/${jurisdiction}@${packVersion}`;
    const entry = this.approvals.get(key);
    if (entry !== undefined) this.approvals.set(key, { ...entry, status: 'withdrawn' });
  }

  public getApprovedInterpretation(query: {
    readonly tenantId: string;
    readonly jurisdiction: string;
    readonly topic: 'telehealth-licensure';
    readonly packVersion: number;
    readonly actionAt: string;
    readonly queryHash: string;
  }): Promise<PolicyInterpretationEvidenceV1 | 'none'> {
    const entry = this.approvals.get(
      `${query.tenantId}/${query.jurisdiction}@${query.packVersion}`,
    );
    return Promise.resolve(entry === undefined ? 'none' : { ...entry, queryHash: query.queryHash });
  }
}

// --- Shared synthetic harness ----------------------------------------------------------

export const PROVIDER_NV = 'provider-nv-0001';
export const PROVIDER_IL = 'provider-il-0002';
export const SERVICE = 'svc-telehealth-general';
export const PATIENT = 'patient-0001';
export const CURRENT_FORMS: Readonly<Record<string, string>> = {
  NV: 'nv-tele-v2',
  FL: 'fl-tele-v1',
  IL: 'il-tele-v1',
  MN: 'mn-tele-v1',
};

const rosterEntry = (
  overrides: Partial<LicensureRosterEntry> &
    Pick<LicensureRosterEntry, 'jurisdiction' | 'credentialKind'>,
): LicensureRosterEntry => ({
  tenantId: NORTHWIND,
  providerId: PROVIDER_NV,
  status: 'active',
  effectiveAt: '2025-01-01T00:00:00Z',
  expiresAt: '2027-01-01T00:00:00Z',
  serviceIds: [SERVICE],
  prescribingAllowed: true,
  sourceVersion: 1,
  evidenceRef: `license-${overrides.providerId ?? PROVIDER_NV}-${overrides.jurisdiction.toLowerCase()}`,
  receiptRef: `roster-receipt-${overrides.jurisdiction.toLowerCase()}`,
  observedAt: '2026-03-01T00:00:00Z',
  validThrough: '2027-01-01T00:00:00Z',
  synthetic: true,
  ...overrides,
});

/**
 * Synthetic roster: an NV-based provider with an active NV license and an FL
 * telehealth registration without prescribing; nothing in IL; an expired MN
 * compact privilege. A second provider holds IL (the licensed alternative).
 */
export function defaultRoster(): LicensureRosterEntry[] {
  return [
    rosterEntry({ jurisdiction: 'NV', credentialKind: 'license' }),
    rosterEntry({
      jurisdiction: 'FL',
      credentialKind: 'telehealth-registration',
      prescribingAllowed: false,
    }),
    rosterEntry({
      jurisdiction: 'MN',
      credentialKind: 'compact-privilege',
      status: 'expired',
      expiresAt: '2026-01-01T00:00:00Z',
    }),
    rosterEntry({ providerId: PROVIDER_IL, jurisdiction: 'IL', credentialKind: 'license' }),
  ];
}

export interface HarnessOptions {
  readonly visits?: number;
  /** Bind the synthetic interpretation port (repair-2); false = unbound (always blocked). */
  readonly policyBound?: boolean;
  readonly approvePolicy?: boolean;
  readonly roster?: readonly LicensureRosterEntry[];
  readonly locationListMode?: 'exact' | 'leaky';
  readonly start?: string;
}

export type TelehealthHarness = ReturnType<typeof createTelehealthHarness>;

/**
 * Wires the real gate, protective workflow and gated actions over the named
 * synthetic doubles and recorders — every narrow test and every four-class
 * fixture runs the same package code.
 */
export function createTelehealthHarness(options: HarnessOptions = {}) {
  const clock = new FixedClock(options.start);
  const ids = new SequentialIds();
  const location = new RecordingLocationPort([], options.locationListMode ?? 'exact');
  const licensure = new ProviderLicensureDoubleV1(options.roster ?? defaultRoster());
  const consent = new RecordingConsentPort(CURRENT_FORMS);
  for (const state of ['NV', 'FL']) {
    consent.set(PATIENT, state, {
      status: 'accepted',
      formVersion: CURRENT_FORMS[state] ?? 'unknown',
      capturedAt: '2026-02-01T00:00:00Z',
      channel: 'e-signature',
      actorRef: PATIENT,
      sourceVersion: 3,
      validThrough: '2027-01-01T00:00:00Z',
      observedAt: '2026-03-01T00:00:00Z',
    });
  }
  const policy = new RecordingPolicyInterpretationPort();
  if (options.approvePolicy !== false) {
    for (const jurisdiction of ['NV', 'FL', 'IL', 'MN']) {
      policy.approve({
        tenantId: NORTHWIND,
        jurisdiction,
        topic: 'telehealth-licensure',
        packVersion: 1,
        status: 'approved',
        approverRole: 'compliance',
        approvalRef: `interpretation-${jurisdiction.toLowerCase()}-v1`,
        effectiveAt: '2026-01-01T00:00:00Z',
        validThrough: '2027-01-01T00:00:00Z',
        sourceVersion: 1,
        synthetic: true,
      });
    }
  }
  const visitCount = options.visits ?? 8;
  const appointments = Array.from({ length: visitCount }, (_unused, index) => ({
    tenantId: NORTHWIND,
    patientId: PATIENT,
    visitId: `visit-${String(index + 1).padStart(4, '0')}`,
    appointmentId: `appt-${String(index + 1).padStart(4, '0')}`,
    providerId: PROVIDER_NV,
    serviceId: SERVICE,
    version: 1,
    sourceVersion: 1,
    status: 'booked' as const,
    locationReconfirmationRequired: false,
    bookingCaptureRef: null,
    observedAt: '2026-03-01T00:00:00Z',
    synthetic: true,
  }));
  const slots: SchedulingSlot[] = [
    {
      tenantId: NORTHWIND,
      slotId: 'slot-il-telehealth-0001',
      providerId: PROVIDER_IL,
      serviceId: SERVICE,
      licensedStates: ['IL'],
      kind: 'licensed-telehealth',
      startsAt: '2026-03-03T15:00:00Z',
    },
    {
      tenantId: NORTHWIND,
      slotId: 'slot-in-person-0001',
      providerId: PROVIDER_NV,
      serviceId: SERVICE,
      licensedStates: [],
      kind: 'in-person',
      startsAt: '2026-03-04T15:00:00Z',
    },
  ];
  const scheduling = new Wp040SchedulingDoubleV1(appointments, slots);
  const video = new Rail006VideoDoubleV1();
  const contact = new RecordingContactPort();
  contact.set(PATIENT, 'verified');
  const clinical = new RecordingClinicalDispositionPort();
  const workItems = new RecordingWorkItemPort();
  const audit = new RecordingAuditPort();
  const events = new RecordingEventPort();
  const store = new InMemoryTelehealthStore();
  const gate = new LocationLicensureGate({
    location,
    licensure,
    consent,
    ...(options.policyBound === false ? {} : { policy }),
  });
  const workflow = new VisitWorkflow({
    store,
    gate,
    location,
    scheduling,
    contact,
    clinical,
    workItems,
    audit,
    events,
    observation: video,
    clock,
    ids,
  });
  const opener = new MediaSessionOpener(video);
  const gated = new GatedTelehealthActions(workflow, opener, { store, location, clock });

  const fact = (
    state: string | null,
    source = 'patient-attestation',
    at?: string,
  ): NewLocationFact => ({
    captureId: ids.next('cap'),
    stateCode: state,
    source,
    capturedAt: at ?? clock.now(),
  });

  /** Plan a visit for the NV provider with an optional booking-state fact. */
  const plan = async (visitNumber: number, bookingState: string | null = 'NV') =>
    workflow.planVisit({
      tenantId: NORTHWIND,
      patientId: PATIENT,
      visitId: `visit-${String(visitNumber).padStart(4, '0')}`,
      appointmentId: `appt-${String(visitNumber).padStart(4, '0')}`,
      providerId: PROVIDER_NV,
      providerState: 'NV',
      serviceId: SERVICE,
      prescribingRequested: false,
      bookingFact:
        bookingState === undefined ? null : bookingState === null ? null : fact(bookingState),
      actorRef: 'scheduler-0001',
    });

  let keySeq = 0;
  const key = (label: string): string => {
    keySeq += 1;
    return `key-${label}-${keySeq}`;
  };

  /** Plan, confirm the visit-start state and start video (generation 1). */
  const startPermitted = async (visitNumber: number, startState = 'NV') => {
    const planned = await plan(visitNumber, startState);
    clock.advance(60_000);
    const confirmed = await workflow.confirmVisitStartLocation(
      NORTHWIND,
      planned.visit.visitId,
      fact(startState),
      'patient-0001',
    );
    clock.advance(60_000);
    const started = await gated.startVideo({
      tenantId: NORTHWIND,
      visitId: planned.visit.visitId,
      idempotencyKey: key('start'),
      authorityEpoch: 1,
      capabilityVersion: 1,
      actorRef: 'clinician-0001',
      patientAgreementRef: 'agreement-video-0001',
    });
    return { planned, confirmed, started };
  };

  return {
    clock,
    ids,
    location,
    licensure,
    consent,
    policy,
    scheduling,
    video,
    contact,
    clinical,
    workItems,
    audit,
    events,
    store,
    gate,
    workflow,
    opener,
    gated,
    fact,
    plan,
    key,
    startPermitted,
  };
}

// --- In-memory durable state -------------------------------------------------------------

interface StagedWrites {
  decisions: VisitDecision[];
  transitions: VisitTransition[];
  intents: MediaSessionRecord[];
  sessionUpdates: {
    key: string;
    next: Pick<MediaSessionRecord, 'state' | 'providerSessionRef' | 'providerReceiptRef'>;
  }[];
  events: MediaEventRecord[];
  legs: ModalityLeg[];
  emergency: EmergencyGuidanceRecord[];
  reconciliations: ReconciliationRecord[];
}

const visitKey = (tenantId: string, visitId: string): string => `${tenantId}/${visitId}`;
const sessionKey = (tenantId: string, visitId: string, generation: number): string =>
  `${tenantId}/${visitId}/${generation}`;

/**
 * Mirrors the `telehealth` schema's guarantees: tenant-qualified keys, a
 * per-visit lock with CAS version, immutable appends, exact-replay no-op and
 * changed-payload refusal, and all-or-nothing staging (a throwing `apply`
 * leaves no partial mutation).
 */
export class InMemoryTelehealthStore implements TelehealthStore {
  private readonly visits = new Map<string, TelehealthVisit>();
  private readonly decisions = new Map<string, VisitDecision>();
  private readonly transitions: VisitTransition[] = [];
  private readonly sessions = new Map<string, MediaSessionRecord>();
  private readonly mediaEvents = new Map<string, MediaEventRecord>();
  private readonly legs: ModalityLeg[] = [];
  private readonly emergency: EmergencyGuidanceRecord[] = [];
  private readonly reconciliations = new Map<string, ReconciliationRecord>();
  private readonly locks = new Map<string, Promise<unknown>>();

  public loadVisit(tenantId: string, visitId: string): Promise<TelehealthVisit | null> {
    return Promise.resolve(this.visits.get(visitKey(tenantId, visitId)) ?? null);
  }

  public insertVisit(visit: TelehealthVisit): Promise<void> {
    const key = visitKey(visit.tenantId, visit.visitId);
    if (this.visits.has(key))
      return Promise.reject(new TelehealthError('IDEMPOTENCY_CONFLICT', `visit ${key} exists`));
    this.visits.set(key, visit);
    return Promise.resolve();
  }

  public mutateVisit(
    tenantId: string,
    visitId: string,
    expectedVersion: number,
    apply: (visit: TelehealthVisit, tx: TelehealthStoreTx) => Promise<TelehealthVisit>,
  ): Promise<TelehealthVisit> {
    const key = visitKey(tenantId, visitId);
    const previous = this.locks.get(key) ?? Promise.resolve();
    const run = previous.then(async () => {
      const current = this.visits.get(key);
      if (current === undefined) throw new TelehealthError('NOT_FOUND', `visit ${key} not found`);
      if (current.version !== expectedVersion) {
        throw new TelehealthError(
          'STALE_VERSION',
          `visit ${key} is at version ${current.version}, not ${expectedVersion}`,
        );
      }
      const staged: StagedWrites = {
        decisions: [],
        transitions: [],
        intents: [],
        sessionUpdates: [],
        events: [],
        legs: [],
        emergency: [],
        reconciliations: [],
      };
      const next = await apply(current, this.tx(staged));
      if (
        next.version !== expectedVersion + 1 ||
        next.tenantId !== tenantId ||
        next.visitId !== visitId
      ) {
        throw new TelehealthError(
          'STALE_VERSION',
          'a mutation must advance the version by exactly one',
        );
      }
      this.commit(staged);
      this.visits.set(key, next);
      return next;
    });
    this.locks.set(
      key,
      run.catch(() => undefined),
    );
    return run;
  }

  public loadDecision(tenantId: string, decisionId: string): Promise<VisitDecision | null> {
    return Promise.resolve(this.decisions.get(`${tenantId}/${decisionId}`) ?? null);
  }

  public listTransitions(tenantId: string, visitId: string): Promise<readonly VisitTransition[]> {
    return Promise.resolve(
      this.transitions.filter((t) => t.tenantId === tenantId && t.visitId === visitId),
    );
  }

  public listMediaSessions(
    tenantId: string,
    visitId: string,
  ): Promise<readonly MediaSessionRecord[]> {
    return Promise.resolve(
      [...this.sessions.values()]
        .filter((s) => s.tenantId === tenantId && s.visitId === visitId)
        .sort((a, b) => a.generation - b.generation),
    );
  }

  public listMediaEvents(tenantId: string, visitId: string): Promise<readonly MediaEventRecord[]> {
    return Promise.resolve(
      [...this.mediaEvents.values()].filter(
        (e) => e.tenantId === tenantId && e.visitId === visitId,
      ),
    );
  }

  public listModalityLegs(tenantId: string, visitId: string): Promise<readonly ModalityLeg[]> {
    return Promise.resolve(
      this.legs.filter((l) => l.tenantId === tenantId && l.visitId === visitId),
    );
  }

  public listEmergencyGuidance(tenantId: string): Promise<readonly EmergencyGuidanceRecord[]> {
    return Promise.resolve(this.emergency.filter((e) => e.tenantId === tenantId));
  }

  public listReconciliations(
    tenantId: string,
    visitId: string,
  ): Promise<readonly ReconciliationRecord[]> {
    return Promise.resolve(
      [...this.reconciliations.values()].filter(
        (r) => r.tenantId === tenantId && r.visitId === visitId,
      ),
    );
  }

  public listPendingMediaReconciliation(tenantId: string): Promise<readonly string[]> {
    return Promise.resolve(
      [
        ...new Set(
          [...this.sessions.values()]
            .filter(
              (s) =>
                s.tenantId === tenantId &&
                (s.state === 'intent-recorded' || s.state === 'reconciliation-required'),
            )
            .map((s) => s.visitId),
        ),
      ].sort(),
    );
  }

  public appendMediaEvidence(event: MediaEventRecord): Promise<'inserted' | 'duplicate'> {
    try {
      return Promise.resolve(this.insertMediaEvent(event));
    } catch (error) {
      return Promise.reject(error);
    }
  }

  private insertMediaEvent(event: MediaEventRecord): 'inserted' | 'duplicate' {
    const key = `${event.tenantId}/${event.providerEventId}`;
    const prior = this.mediaEvents.get(key);
    if (prior !== undefined) {
      if (prior.payloadHash !== event.payloadHash) {
        throw new TelehealthError(
          'RECEIPT_MISMATCH',
          `provider event ${key} replayed with a changed payload`,
        );
      }
      return 'duplicate';
    }
    this.mediaEvents.set(key, event);
    return 'inserted';
  }

  private tx(staged: StagedWrites): TelehealthStoreTx {
    return {
      appendDecision: (decision) => {
        staged.decisions.push(decision);
        return Promise.resolve();
      },
      appendTransition: (transition) => {
        staged.transitions.push(transition);
        return Promise.resolve();
      },
      recordMediaIntent: (session) => {
        const key = sessionKey(session.tenantId, session.visitId, session.generation);
        const prior =
          this.sessions.get(key) ??
          staged.intents.find((s) => sessionKey(s.tenantId, s.visitId, s.generation) === key);
        if (prior !== undefined) {
          if (
            prior.idempotencyKey === session.idempotencyKey &&
            prior.inputHash === session.inputHash
          ) {
            return Promise.resolve('replayed' as const);
          }
          return Promise.reject(
            new TelehealthError(
              'IDEMPOTENCY_CONFLICT',
              `media generation ${key} exists with a different intent`,
            ),
          );
        }
        staged.intents.push(session);
        return Promise.resolve('inserted' as const);
      },
      updateMediaSessionState: (tenantId, visitId, generation, next) => {
        staged.sessionUpdates.push({ key: sessionKey(tenantId, visitId, generation), next });
        return Promise.resolve();
      },
      appendMediaEvent: (event) => {
        const key = `${event.tenantId}/${event.providerEventId}`;
        const prior =
          this.mediaEvents.get(key) ??
          staged.events.find((e) => `${e.tenantId}/${e.providerEventId}` === key);
        if (prior !== undefined) {
          if (prior.payloadHash !== event.payloadHash) {
            return Promise.reject(
              new TelehealthError('RECEIPT_MISMATCH', `provider event ${key} changed payload`),
            );
          }
          return Promise.resolve('duplicate' as const);
        }
        staged.events.push(event);
        return Promise.resolve('inserted' as const);
      },
      appendModalityLeg: (leg) => {
        staged.legs.push(leg);
        return Promise.resolve();
      },
      appendEmergencyGuidance: (record) => {
        staged.emergency.push(record);
        return Promise.resolve();
      },
      upsertReconciliation: (record) => {
        staged.reconciliations.push(record);
        return Promise.resolve();
      },
    };
  }

  private commit(staged: StagedWrites): void {
    for (const decision of staged.decisions) {
      this.decisions.set(`${decision.tenantId}/${decision.decisionId}`, decision);
    }
    this.transitions.push(...staged.transitions);
    for (const intent of staged.intents) {
      this.sessions.set(sessionKey(intent.tenantId, intent.visitId, intent.generation), intent);
    }
    for (const update of staged.sessionUpdates) {
      const prior = this.sessions.get(update.key);
      if (prior === undefined)
        throw new TelehealthError('NOT_FOUND', `media session ${update.key} missing`);
      this.sessions.set(update.key, { ...prior, ...update.next });
    }
    for (const event of staged.events) this.insertMediaEvent(event);
    this.legs.push(...staged.legs);
    this.emergency.push(...staged.emergency);
    for (const record of staged.reconciliations) {
      this.reconciliations.set(`${record.tenantId}/${record.effectIdentity}`, record);
    }
  }
}
