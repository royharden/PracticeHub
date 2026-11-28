/**
 * WP-048 AC/EX disposition ledger — the 96 criterion-level rows of prep
 * section 10 (62 AC + 34 EX over REQ-TELE-001..013), as accepted by review
 * 0015 and frozen by assignment ruling 7, mapped onto ruling ADR-ADJ-014's two
 * clause dispositions:
 *
 * - `ENCODE` -> `encoded` (pointer to the executing tests/fixtures);
 * - `COMPOSE` -> `encoded` when every other owner is a completed dependency
 *   exercised by this package's DB/heavy acceptance (WP-021/WP-022/audit,
 *   local RAIL-006 parity, compliance review work), otherwise `forwarded` to
 *   the named FWD rows — WP-048's orchestration half is still encoded and
 *   pointed at;
 * - `FORWARD-WHOLE` -> `forwarded`: the named owner delivers the whole clause.
 *
 * A unit double never changes COMPOSE or FORWARD-WHOLE to closed.
 */
export type PrepDisposition = 'ENCODE' | 'COMPOSE' | 'FORWARD-WHOLE';

export interface ForwardObligationProposal {
  readonly fwdId: string;
  readonly owner: string;
  readonly substance: string;
  /** Already present in planning/forward-obligations.csv (integrator-registered). */
  readonly registered: boolean;
}

export const telehealthForwardObligations: readonly ForwardObligationProposal[] = [
  {
    fwdId: 'FWD-LOC-011-TELEHEALTH-CAPTURE-API',
    owner: 'WP-011',
    substance:
      'platform-core-owned append/list API for regulated location capture (tenant/context/stage checks, trusted capture time); telehealth production binding calls it and holds no platform_core grant',
    registered: true,
  },
  {
    fwdId: 'FWD-POL-011-TELEHEALTH-INTERPRETATION',
    owner: 'WP-011',
    substance:
      'real versioned approved-interpretation source for draft telehealth-licensure packs, or counsel-signed packs (EW-025); until then no production permission path exists',
    registered: true,
  },
  {
    fwdId: 'FWD-SCHED-040-TELEHEALTH-SLOTS',
    owner: 'WP-040',
    substance:
      'booking-time physical-state capture before slot offer, licensed-only slot output, zero-eligible alternatives/waitlist/in-person/referral, provisional booking with location-reconfirmation-required marker and no clinical authority, appointment-stored WP-011 capture ref',
    registered: false,
  },
  {
    fwdId: 'FWD-SCHED-040-TELEHEALTH-PARITY',
    owner: 'WP-040',
    substance:
      'replace wp040-scheduling-port/v1 (wp040-scheduling-double/v1) with the integrated WP-040 API: identical four-class corpus, atomic replacement (original live until commit), two-client no-dual-booking proof, failed/no-show-equivalent classification receipt',
    registered: false,
  },
  {
    fwdId: 'FWD-LIC-060-TELEHEALTH-ROSTER',
    owner: 'WP-060',
    substance:
      'versioned provider licensure/registration/compact evidence source (effective/expiry, service and prescribing scope, receipts) replacing provider-licensure-port/v1 with parity; telehealth is never the credential source of truth (best-guess owner: clinical contracts / PractitionerRole)',
    registered: false,
  },
  {
    fwdId: 'FWD-ID-013-TELEHEALTH-CONTACT',
    owner: 'WP-013',
    substance:
      'verified phone endpoint + identity-verification receipts for waiting-room check-in and fallback (replacing verified-contact-port/v1 recording double); phone-based location confirmation evidence path',
    registered: false,
  },
  {
    fwdId: 'FWD-CONSENT-018-TELEHEALTH-STATE',
    owner: 'WP-018',
    substance:
      'state-specific telehealth informed-consent elements and form-version model (NV/FL/IL/MN), e-sign/verbal ledger writes, re-consent on superseded version, consent status visible with the appointment; replaces telehealth-consent-port/v1 recording double',
    registered: false,
  },
  {
    fwdId: 'FWD-VOICE-046-TELEHEALTH-RECORDING',
    owner: 'WP-046',
    substance:
      'both-party state-specific recording consent before any capture, visible refusal with unrecorded workflow, consent/audit receipt with both locations and channel, manual-notes degradation with a no-transcript negative; consumes the telehealth visit-start state',
    registered: false,
  },
  {
    fwdId: 'FWD-CLIN-062-TELEHEALTH-ENCOUNTER',
    owner: 'WP-062',
    substance:
      'signed encounter/note/addenda for telehealth visits: confirmed-location and modality refs, completed/interrupted/failed/urgent-handoff dispositions, follow-up orders/referrals/rechecks with routed queues, documentation-deadline worklist; replaces clinical-disposition-port/v1 recording double (with WP-060 contracts)',
    registered: false,
  },
  {
    fwdId: 'FWD-ATHENA-061-TELEHEALTH-SYNC',
    owner: 'WP-061',
    substance:
      'Athena reconciliation of queued telehealth status updates by source version and idempotency (no duplicate appointment/message), same Athena encounter record across modalities',
    registered: false,
  },
  {
    fwdId: 'FWD-PORTAL-042-TELEHEALTH-INTAKE',
    owner: 'WP-042',
    substance:
      'patient-facing location prompt/confirmation, camera/mic/network tech check with remediation, intake reason/medication/vitals and triage summary visible to the provider before start, portal publication SLA parity',
    registered: false,
  },
  {
    fwdId: 'FWD-ANA-076-TELEHEALTH-GAP',
    owner: 'WP-076',
    substance:
      'licensure-gap analytics projection over immutable telehealth location/decision/disposition evidence',
    registered: false,
  },
];

export interface DispositionRow {
  readonly requirement: string;
  readonly clause: string;
  readonly prep: PrepDisposition;
  readonly owners: string;
  readonly gate: string;
  readonly adr: 'encoded' | 'forwarded';
  readonly forwards: readonly string[];
  /** Executing evidence for WP-048's encoded half (tests + four-class fixtures). */
  readonly evidence: readonly string[];
}

type Raw = readonly [clause: string, prep: PrepDisposition, owners: string, gate: string];

const raw: Readonly<Record<string, readonly Raw[]>> = {
  'REQ-TELE-001': [
    [
      'AC1',
      'COMPOSE',
      'WP-048 + WP-011',
      'real booking LocationFact, tenant/context/timestamp DB proof',
    ],
    [
      'AC2',
      'COMPOSE',
      'WP-048 + WP-011',
      'distinct booking/start facts retained and mismatch test',
    ],
    [
      'AC3',
      'COMPOSE',
      'WP-048 + WP-040 + provider-licensure owner',
      'hard-block plus licensed replacement receipt; safety-only carve-out ruling',
    ],
    ['AC4', 'FORWARD-WHOLE', 'WP-040', 'physical-state prerequisite before slot-query receipt'],
    [
      'AC5',
      'FORWARD-WHOLE',
      'WP-040 + provider-licensure owner',
      'offered-slot corpus proves every provider currently eligible',
    ],
    ['AC6', 'FORWARD-WHOLE', 'WP-040', 'zero-eligible alternatives/waitlist/in-person receipt'],
    [
      'AC7',
      'COMPOSE',
      'WP-040 + WP-011',
      'appointment location ref plus start resurfacing/recheck receipt',
    ],
    [
      'AC8',
      'COMPOSE',
      'WP-048 + WP-011',
      'real two-stage location evidence and mandatory start gate',
    ],
    [
      'AC9',
      'COMPOSE',
      'WP-048 + WP-011 + provider-licensure owner',
      'strictest-law, service and prescribing parity corpus',
    ],
    [
      'AC10',
      'COMPOSE',
      'WP-048 + audit owner',
      'immutable decision/rule/actor/service/ack/time receipt',
    ],
    [
      'AC11',
      'COMPOSE',
      'WP-048 + WP-040',
      'each trigger invalidates old decision and produces new bound decision',
    ],
    [
      'AC12',
      'COMPOSE',
      'WP-011 policy owner + WP-040 + WP-022',
      'affected-appointment enumeration, notice and owned WorkItem receipts',
    ],
    [
      'EX1',
      'FORWARD-WHOLE',
      'WP-040',
      'no-provider reroute/reschedule receipt; no booking mutation by WP-048',
    ],
    ['EX2', 'ENCODE', 'WP-048', 'changed-state start remains held until fresh permitted decision'],
    ['EX3', 'FORWARD-WHOLE', 'WP-040', 'nearest eligible in-person alternative receipt'],
    [
      'EX4',
      'COMPOSE',
      'WP-048 + WP-040',
      'unknown-location block plus eligible alternative receipt',
    ],
    [
      'EX5',
      'COMPOSE',
      'WP-048 + WP-011',
      'post-booking change invalidates decision and prevents start',
    ],
    ['EX6', 'ENCODE', 'WP-048', 'home/billing/phone/IP-only negative fixtures hard-block'],
  ],
  'REQ-TELE-002': [
    [
      'AC1',
      'COMPOSE',
      'WP-048 + WP-013 + WP-040',
      'outage projection, verified contact and approved alternatives receipts',
    ],
    [
      'AC2',
      'COMPOSE',
      'WP-048 + WP-060',
      'immutable modality leg plus patient/clinician approval receipts',
    ],
    [
      'AC3',
      'FORWARD-WHOLE',
      'WP-061 Athena integration',
      'source-version/idempotency parity proves no duplicate appointment/message',
    ],
    [
      'EX1',
      'COMPOSE',
      'WP-048 + consent/accessibility/clinical owners',
      'disallowed modality denied and WP-040 reschedule receipt',
    ],
    [
      'EX2',
      'COMPOSE',
      'WP-048 + WP-060',
      'completion impossible until disposition/follow-up receipt',
    ],
  ],
  'REQ-TELE-003': [
    [
      'AC1',
      'COMPOSE',
      'WP-048 + WP-011 + provider-licensure owner',
      'new fact and current policy/license/service/medication/emergency decision',
    ],
    [
      'AC2',
      'COMPOSE',
      'WP-048 + WP-060',
      'clinician continuation receipt plus appended decision/time/scope evidence',
    ],
    [
      'AC3',
      'COMPOSE',
      'WP-048 + WP-040 + WP-060',
      'restricted activity stop and eligible handoff intent/receipt',
    ],
    [
      'AC4',
      'COMPOSE',
      'WP-048 + WP-060 + WP-022',
      'verified acceptance/follow-up closes terminal interrupted, never complete',
    ],
    ['EX1', 'ENCODE', 'WP-048', 'movement invalidates prior authority and atomically pauses'],
    [
      'EX2',
      'COMPOSE',
      'WP-048 + WP-060',
      'emergency-only actions and authoritative handoff receipt; no abandonment',
    ],
  ],
  'REQ-TELE-004': [
    [
      'AC1',
      'FORWARD-WHOLE',
      'WP-040',
      'expected-location field required before booking confirmation',
    ],
    [
      'AC2',
      'FORWARD-WHOLE',
      'WP-040 + provider-licensure owner',
      'slot output excludes every ineligible credential',
    ],
    [
      'AC3',
      'FORWARD-WHOLE',
      'WP-040',
      'appointment stores WP-011 capture ref distinct from home address',
    ],
    ['AC4', 'FORWARD-WHOLE', 'WP-040', 'zero-eligible UI/result blocks confirmation visibly'],
    [
      'EX1',
      'FORWARD-WHOLE',
      'WP-040, root adjudication',
      'provisional-booking ruling and mandatory-start-recheck marker; no clinical authority',
    ],
    ['EX2', 'COMPOSE', 'WP-040 + WP-048', 'stale booking fact cannot satisfy visit-start gate'],
  ],
  'REQ-TELE-005': [
    [
      'AC1',
      'COMPOSE',
      'WP-048 + WP-011',
      'check-in current fact and changed-state licensure rerun receipt',
    ],
    [
      'AC2',
      'COMPOSE',
      'WP-048 + WP-040',
      'unlicensed start blocked and rebook/in-person/async route receipt',
    ],
    [
      'AC3',
      'FORWARD-WHOLE',
      'WP-042 portal-intake + RAIL-006 owner',
      'camera/mic/network test result and remediation UI evidence',
    ],
    [
      'AC4',
      'FORWARD-WHOLE',
      'WP-042 + WP-060',
      'intake reason/medication/vitals authoritative record visibility',
    ],
    [
      'EX1',
      'COMPOSE',
      'WP-048 + WP-040 + counsel-policy owner',
      'audio-only current-rule evidence or mandatory reschedule receipt',
    ],
  ],
  'REQ-TELE-006': [
    [
      'AC1',
      'FORWARD-WHOLE',
      'WP-046 + WP-018 + counsel-policy owner',
      'both-party state-specific recording prompt before capture',
    ],
    [
      'AC2',
      'FORWARD-WHOLE',
      'WP-046',
      'refusal visibly disables recording while permitting unrecorded workflow',
    ],
    [
      'AC3',
      'FORWARD-WHOLE',
      'WP-046 + WP-018',
      'timestamp/location/channel decision in consent/audit receipt',
    ],
    [
      'EX1',
      'COMPOSE',
      'WP-048 + WP-046',
      'recording rule receives current visit-start state, never booking state',
    ],
    [
      'EX2',
      'FORWARD-WHOLE',
      'WP-046 + WP-060',
      'refusal routes to manual notes and negative proves no transcript',
    ],
  ],
  'REQ-TELE-007': [
    [
      'AC1',
      'FORWARD-WHOLE',
      'WP-040 + WP-011',
      'booking fact drives only licensed-provider offer corpus',
    ],
    [
      'AC2',
      'COMPOSE',
      'WP-048 + WP-011',
      'current attestation/corroboration compared with retained booking fact',
    ],
    [
      'AC3',
      'COMPOSE',
      'WP-048 + WP-011 + WP-040',
      'both-state evidence retained, actual-state authority hard gate, alternatives receipt',
    ],
    ['AC4', 'ENCODE', 'WP-048', 'traveling mismatch cannot use home-state assumption'],
    [
      'AC5',
      'COMPOSE',
      'WP-048 + WP-042',
      'prompt/confirmation and provider-visible location receipt precede care',
    ],
    [
      'AC6',
      'COMPOSE',
      'WP-048 + provider-licensure owner',
      'changed-state query/receipt bound before continuation',
    ],
    [
      'AC7',
      'COMPOSE',
      'WP-048 + WP-040',
      'billable/standard block and licensed alternatives receipt',
    ],
    [
      'AC8',
      'COMPOSE',
      'WP-048 + WP-060',
      'encounter-linked fact and decision receipts with immutable refs',
    ],
    [
      'EX1',
      'COMPOSE',
      'WP-048 + WP-013',
      'held start plus acceptable phone-confirmation evidence path',
    ],
    ['EX2', 'ENCODE', 'WP-048', 'mid-visit movement pauses and records interruption instant'],
    ['EX3', 'ENCODE', 'WP-048', 'equal-time/corroboration conflict deterministically blocks'],
    ['EX4', 'ENCODE', 'WP-048', 'no confirmation means no formal/clinical start or stale fallback'],
    [
      'EX5',
      'FORWARD-WHOLE',
      'WP-040',
      'no-provider urgent in-person/different-provider route receipt',
    ],
  ],
  'REQ-TELE-008': [
    [
      'AC1',
      'COMPOSE',
      'WP-048 + WP-011 + WP-060',
      'pre-start fact linked into authoritative encounter receipt',
    ],
    [
      'AC2',
      'FORWARD-WHOLE',
      'WP-042 + WP-060',
      'provider-visible authoritative triage summary before start',
    ],
    [
      'AC3',
      'FORWARD-WHOLE',
      'WP-060 + WP-061',
      'same Athena encounter record for note/order/prescription across modality',
    ],
    [
      'AC4',
      'FORWARD-WHOLE',
      'WP-060',
      'signed resolved/follow-up/referred disposition, not media-ended',
    ],
    [
      'EX1',
      'COMPOSE',
      'WP-048 + WP-040',
      'out-of-state block plus in-person/licensed-provider redirect receipt',
    ],
  ],
  'REQ-TELE-009': [
    [
      'AC1',
      'FORWARD-WHOLE',
      'WP-060 + WP-061',
      'note stores confirmed-location and modality refs for compliance/billing',
    ],
    [
      'AC2',
      'FORWARD-WHOLE',
      'WP-060 + WP-022 + WP-040',
      'real orders/referrals/recheck/instructions and queue receipts',
    ],
    [
      'AC3',
      'FORWARD-WHOLE',
      'WP-060 + portal owner',
      'patient-record/portal publication meets same configured SLA',
    ],
    [
      'AC4',
      'FORWARD-WHOLE',
      'WP-060 + WP-022',
      'deadline breach creates clinician open-documentation WorkItem',
    ],
    [
      'EX1',
      'FORWARD-WHOLE',
      'WP-060 + WP-022 + WP-040',
      'urgent in-person outcome and urgent, not routine, follow-up receipt',
    ],
  ],
  'REQ-TELE-010': [
    [
      'AC1',
      'FORWARD-WHOLE',
      'WP-040 + provider-licensure owner',
      'unlicensed provider slot never appears in offer response',
    ],
    ['AC2', 'FORWARD-WHOLE', 'WP-040', 'urgent alternative slots/in-person/referral response'],
    [
      'AC3',
      'COMPOSE',
      'WP-048 + compliance owner',
      'evidence-correction-only override, approval/reason/audit, full rerun',
    ],
    [
      'AC4',
      'COMPOSE',
      'WP-011 policy owner + WP-048',
      'signed config version changes decision without code deployment',
    ],
    ['EX1', 'FORWARD-WHOLE', 'WP-040', 'urgent request remains blocked with escalation receipt'],
    [
      'EX2',
      'COMPOSE',
      'WP-048 + WP-011',
      'wrong booking location caught by mandatory fresh start fact',
    ],
    [
      'EX3',
      'COMPOSE',
      'WP-048 + compliance owner + WP-022',
      'improper bypass denied, audited and compliance WorkItem opened',
    ],
  ],
  'REQ-TELE-011': [
    [
      'AC1',
      'COMPOSE',
      'WP-018 + counsel-policy owner + WP-048',
      'current patient/state/form version evidence bound to visit',
    ],
    [
      'AC2',
      'FORWARD-WHOLE',
      'WP-018 + WP-042',
      'state-appropriate e-sign/verbal evidence written to consent ledger',
    ],
    [
      'AC3',
      'COMPOSE',
      'WP-048 + WP-018',
      'changed actual state triggers correct-state consent revalidation/block',
    ],
    [
      'AC4',
      'FORWARD-WHOLE',
      'WP-018 + WP-040 UI owner',
      'consent status/version/state visible alongside appointment',
    ],
    [
      'EX1',
      'COMPOSE',
      'WP-048 + WP-040 + WP-018',
      'refusal blocks start and yields in-person/cancel/reschedule receipt',
    ],
    ['EX2', 'COMPOSE', 'WP-048 + WP-018', 'state mismatch blocks until new-state ledger receipt'],
    [
      'EX3',
      'COMPOSE',
      'WP-018 policy owner + WP-048',
      'superseded version is stale and creates re-consent requirement',
    ],
  ],
  'REQ-TELE-012': [
    [
      'AC1',
      'ENCODE',
      'WP-048',
      'specific active-license mismatch creates standard-care hard block',
    ],
    [
      'AC2',
      'COMPOSE',
      'WP-048 + WP-040',
      'guided licensed-provider reschedule or emergency-only route',
    ],
    [
      'AC3',
      'COMPOSE',
      'WP-048 + WP-060 + WP-022',
      'allowed safety actions, reason, handoff and follow-up receipts',
    ],
    [
      'AC4',
      'COMPOSE',
      'WP-048 + audit/analytics owners',
      'immutable location/decision/disposition evidence and derived analytics input',
    ],
    [
      'EX1',
      'COMPOSE',
      'WP-048 + WP-011',
      'spoofable/failed capture holds; verbal fact must pass conflict checks',
    ],
    [
      'EX2',
      'COMPOSE',
      'WP-048 + compliance owner + WP-022',
      'routine action denied; repeated-use compliance WorkItem receipt',
    ],
    [
      'EX3',
      'COMPOSE',
      'WP-048 + WP-022 + WP-040',
      'urgent-care/ED guidance plus owned follow-up, never silent cancel',
    ],
  ],
  'REQ-TELE-013': [
    [
      'AC1',
      'COMPOSE',
      'WP-048 + WP-013 + WP-018',
      'waiting-room queue plus verified identity/consent readiness receipt',
    ],
    [
      'AC2',
      'COMPOSE',
      'WP-048 + RAIL-006 + WP-013',
      'deterministic failure detection and verified endpoint fallback offer',
    ],
    [
      'AC3',
      'COMPOSE',
      'WP-048 + WP-060',
      'one visit/encounter correlation and immutable phone leg receipt',
    ],
    [
      'AC4',
      'COMPOSE',
      'WP-048 + RAIL-006',
      'new video generation on same visit after both-party availability',
    ],
    [
      'EX1',
      'COMPOSE',
      'WP-013 + WP-022 + WP-048',
      'missing/invalid phone creates manual-outreach WorkItem',
    ],
    [
      'EX2',
      'COMPOSE',
      'WP-048 + WP-040 + WP-060',
      'clinician plus appointment receipts permit terminal failed only',
    ],
    [
      'EX3',
      'ENCODE',
      'WP-048',
      'phone media may connect, but clinical start remains held for location',
    ],
  ],
};

/** Clauses whose closure needs a permitted standard-care decision (repair-2: cite FWD-POL). */
const permittedPathClauses = new Set([
  'REQ-TELE-001:AC3',
  'REQ-TELE-001:AC8',
  'REQ-TELE-001:AC9',
  'REQ-TELE-001:AC11',
  'REQ-TELE-002:AC2',
  'REQ-TELE-003:AC1',
  'REQ-TELE-003:AC2',
  'REQ-TELE-005:AC1',
  'REQ-TELE-007:AC2',
  'REQ-TELE-007:AC3',
  'REQ-TELE-007:AC6',
  'REQ-TELE-010:AC4',
  'REQ-TELE-011:AC1',
  'REQ-TELE-011:AC3',
  'REQ-TELE-013:AC3',
  'REQ-TELE-013:AC4',
]);

function forwardsFor(
  requirement: string,
  clause: string,
  prep: PrepDisposition,
  owners: string,
): readonly string[] {
  const out = new Set<string>();
  const has = (token: string): boolean => owners.includes(token);
  if (/WP-011(?! policy)/.test(owners)) out.add('FWD-LOC-011-TELEHEALTH-CAPTURE-API');
  if (has('WP-011 policy owner') || has('counsel-policy owner'))
    out.add('FWD-POL-011-TELEHEALTH-INTERPRETATION');
  if (permittedPathClauses.has(`${requirement}:${clause}`))
    out.add('FWD-POL-011-TELEHEALTH-INTERPRETATION');
  if (has('WP-040')) {
    out.add(
      prep === 'FORWARD-WHOLE'
        ? 'FWD-SCHED-040-TELEHEALTH-SLOTS'
        : 'FWD-SCHED-040-TELEHEALTH-PARITY',
    );
  }
  if (has('provider-licensure owner')) out.add('FWD-LIC-060-TELEHEALTH-ROSTER');
  if (has('WP-013')) out.add('FWD-ID-013-TELEHEALTH-CONTACT');
  if (has('WP-018') || has('consent/accessibility/clinical owners'))
    out.add('FWD-CONSENT-018-TELEHEALTH-STATE');
  if (has('WP-046')) out.add('FWD-VOICE-046-TELEHEALTH-RECORDING');
  if (has('WP-060') || has('consent/accessibility/clinical owners'))
    out.add('FWD-CLIN-062-TELEHEALTH-ENCOUNTER');
  if (has('WP-061')) out.add('FWD-ATHENA-061-TELEHEALTH-SYNC');
  if (has('WP-042') || has('portal owner')) out.add('FWD-PORTAL-042-TELEHEALTH-INTAKE');
  if (has('analytics owners')) out.add('FWD-ANA-076-TELEHEALTH-GAP');
  return [...out].sort();
}

const evidenceByRequirement: Readonly<Record<string, readonly string[]>> = {
  'REQ-TELE-001': ['location-licensure.test.ts', 'visit-workflow.test.ts'],
  'REQ-TELE-002': ['media-continuity.test.ts', 'recovery.test.ts'],
  'REQ-TELE-003': ['visit-workflow.test.ts'],
  'REQ-TELE-004': ['location-licensure.test.ts'],
  'REQ-TELE-005': ['location-licensure.test.ts', 'visit-workflow.test.ts'],
  'REQ-TELE-006': ['location-licensure.test.ts'],
  'REQ-TELE-007': ['location-licensure.test.ts', 'visit-workflow.test.ts'],
  'REQ-TELE-008': ['visit-workflow.test.ts'],
  'REQ-TELE-009': ['visit-workflow.test.ts'],
  'REQ-TELE-010': ['location-licensure.test.ts', 'visit-workflow.test.ts'],
  'REQ-TELE-011': ['location-licensure.test.ts'],
  'REQ-TELE-012': ['visit-workflow.test.ts', 'telehealth.db.test.ts'],
  'REQ-TELE-013': ['media-continuity.test.ts', 'recovery.test.ts', 'visit-workflow.test.ts'],
};

export const telehealthDispositionLedger: readonly DispositionRow[] = Object.entries(raw).flatMap(
  ([requirement, rows]) =>
    rows.map(([clause, prep, owners, gate]) => {
      const forwards = prep === 'ENCODE' ? [] : forwardsFor(requirement, clause, prep, owners);
      const wp048Encodes = prep !== 'FORWARD-WHOLE' && owners.includes('WP-048');
      return {
        requirement,
        clause,
        prep,
        owners,
        gate,
        adr: forwards.length === 0 ? ('encoded' as const) : ('forwarded' as const),
        forwards,
        evidence: wp048Encodes
          ? [
              ...(evidenceByRequirement[requirement] ?? []),
              `fixtures/${requirement}.HAPPY.json`,
              `fixtures/${requirement}.BOUNDARY.json`,
              `fixtures/${requirement}.FAILURE.json`,
              `fixtures/${requirement}.RECOVERY.json`,
            ]
          : [],
      };
    }),
);

/**
 * Inherited obligation WP-048 discharges at acceptance (planning/forward-
 * obligations.csv row FWD-SR-003-LICENSURE: telehealth licensure hard-block +
 * visit-start re-evaluation flows, owner WP-048). Proposed, never self-applied.
 */
export const inheritedObligationsToDischarge: readonly string[] = ['FWD-SR-003-LICENSURE'];

export interface LedgerCheck {
  readonly ok: boolean;
  readonly problems: readonly string[];
}

/**
 * Structural validation against the canonical AC/EX counts: exactly one row per
 * canonical clause, one allowed disposition, a named owner and closure gate,
 * every forward resolving to a proposal, every WP-048-owned half pointed at.
 */
export function validateDispositionLedger(
  canonicalCounts: Readonly<Record<string, { readonly ac: number; readonly ex: number }>>,
  ledger: readonly DispositionRow[] = telehealthDispositionLedger,
): LedgerCheck {
  const problems: string[] = [];
  const known = new Set(telehealthForwardObligations.map((fwd) => fwd.fwdId));
  const seen = new Set<string>();
  for (const row of ledger) {
    const key = `${row.requirement}:${row.clause}`;
    if (seen.has(key)) problems.push(`duplicate ${key}`);
    seen.add(key);
    if (!['ENCODE', 'COMPOSE', 'FORWARD-WHOLE'].includes(row.prep))
      problems.push(`${key} bad disposition`);
    if (row.owners.trim().length === 0) problems.push(`${key} missing owner`);
    if (row.gate.trim().length === 0) problems.push(`${key} missing gate`);
    if (row.adr === 'forwarded' && row.forwards.length === 0)
      problems.push(`${key} forwarded without FWD`);
    for (const fwd of row.forwards) if (!known.has(fwd)) problems.push(`${key} unknown ${fwd}`);
    if (row.prep === 'ENCODE' && row.evidence.length === 0)
      problems.push(`${key} encoded without evidence`);
    if (row.prep === 'FORWARD-WHOLE' && row.adr !== 'forwarded')
      problems.push(`${key} whole forward closed`);
  }
  for (const [requirement, counts] of Object.entries(canonicalCounts)) {
    for (let i = 1; i <= counts.ac; i += 1)
      if (!seen.has(`${requirement}:AC${i}`)) problems.push(`missing ${requirement}:AC${i}`);
    for (let i = 1; i <= counts.ex; i += 1)
      if (!seen.has(`${requirement}:EX${i}`)) problems.push(`missing ${requirement}:EX${i}`);
  }
  const canonicalTotal = Object.values(canonicalCounts).reduce((sum, c) => sum + c.ac + c.ex, 0);
  if (ledger.length !== canonicalTotal)
    problems.push(`ledger has ${ledger.length} rows, canonical ${canonicalTotal}`);
  return { ok: problems.length === 0, problems };
}
