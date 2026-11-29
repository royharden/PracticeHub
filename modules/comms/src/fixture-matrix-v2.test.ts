/**
 * WP-044 requirement fixture matrix (v2). One JSON per requirement under
 * ../fixtures names four executable cases (HAPPY, FAILURE, BOUNDARY, RECOVERY),
 * each a probe that drives the REAL comms units — preflight joined to the real
 * quiet-hours and suppression evaluators inside the real send orchestrator,
 * receipt/retry/recovery folds, template gates, inbound routing, paging and
 * endpoint safety — and the exact AC/EX clauses it exercises. A probe returns
 * true only when every named check holds; an inverted rule throws with the
 * failing check names. Synthetic data only.
 */

import { existsSync, readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import {
  canonicalConsentScopeKey,
  type ConsentAuditInput,
  type ConsentStateRow,
} from '@practicehub/consent';
import {
  acceptanceEventTypes,
  activeElapsedMinutes,
  applyWorkItemEvent,
  computeTimerState,
  dueAtFor,
  foldTimers,
  foldWorkItem,
  holdingReplyEvents,
  initialWorkItem,
  planCoverageReassignment,
  planEscalation,
  prioritizeWorklist,
  resolveSlaPolicy,
  toWorklistEntry,
  type ContextPackage,
  type CoverageWindow,
  type OnCallSlot,
  type OwnedItemHandoff,
  type SlaPolicy,
  type SlaTimer,
  type WorkItemEvent,
  type WorkItemOpen,
} from '@practicehub/events';

import {
  claimThreadEvents,
  sendAccountableMessage,
  type AccountableMessagePorts,
} from './accountable-message.js';
import { openThread, resolveThread } from './thread.js';

import {
  bindRecycledEndpoint,
  checkProxyReplyScope,
  evaluateFallbackContact,
  handleNewOwnershipSignal,
  preflightRecipient,
  reevaluatePendingOnNewEndpoint,
  reportWrongPerson,
  stopFromEndpointReply,
  type FallbackCandidate,
  type FallbackEvaluationInput,
  type NewOwnershipSignal,
  type ProxyAuthority,
  type RecipientConfirmation,
  type RecipientPreflightInput,
  type WrongPersonReport,
} from './endpoint-safety.js';
import { assertLiveEvidence, emptyHistoryShell, importedHistoryProves } from './history-shell.js';
import { linkCertifiedMatch, routeInboundV2, type InboundRoutingInput } from './inbound-routing.js';
import {
  acknowledgePage,
  onAckTimeout,
  startPaging,
  type AnsweringServiceHandoff,
  type PageIncident,
  type PageSend,
  type PageTransportResult,
  type PagingPolicy,
  type PagingPorts,
} from './paging.js';
import { preflightAttempt, type PreflightDeps, type PreflightInput } from './preflight.js';
import { QuietHoursError, evaluateSendWindow, quietHoursExpiryWork } from './quiet-hours.js';
import {
  foldAttemptReceipts,
  nextRetry,
  planChannelCascade,
  planRecoveryFlush,
  reconcileIntent,
  type AttemptRecord,
  type IntentView,
} from './rail-reconciliation.js';
import {
  sendWithFailover,
  type RailSendRequest,
  type RoutedSendResult,
  type SendPorts,
  type SendRail,
} from './send-orchestrator.js';
import {
  applyReenableSignal,
  evaluateSuppression,
  planStopChannelSwitch,
  planSuppressionPropagation,
  sweepPostSuppression,
  type PendingSend,
  type SentRecord,
  type StopChannelSwitchInput,
  type StopDirective,
} from './suppression.js';
import {
  AFTER_HOURS_ESCALATING_ACK,
  AFTER_HOURS_ROUTINE_ACK,
  AFTER_HOURS_UNMATCHED_ACK,
  BUSINESS_HOURS_ROUTINE_ACK,
  DISCLOSED_BUSINESS_HOURS_SLA_TEXT,
  EMERGENCY_REDIRECT_ACK,
  NO_HUMAN_REACHED_GUIDANCE,
  SAFE_ACK_TEMPLATES,
  SAFE_AFTER_HOURS_TEMPLATES,
  containsEmergencyLine,
  detectMergeFieldLeaks,
  freezeTemplateOnLeak,
  pickAfterHoursAutoAck,
  publishEmergencyTemplateCorrection,
  publishTemplateVersion,
  reassuranceOrDiagnosisIn,
  resolveApprovedTemplate,
  sha256Hex,
  submitTemplateEdit,
  templateBlockedWork,
  type TemplateApproval,
  type TemplateEditSubmission,
} from './template-policy.js';
import { severRecycledEndpoint, type ThreadV2 } from './thread-v2.js';
import {
  QUIET_HOURS_POLICY_VERSION,
  attemptIdFor,
  railContracts,
  type ApprovedTemplate,
  type EffectState,
  type IntentState,
  type PreflightDecision,
  type PreflightFacts,
  type ProviderReceipt,
  type ProviderResult,
  type ProviderStatus,
  type QuietHoursOverride,
  type RailEligibility,
  type RailId,
  type ReceiptOutcome,
  type SendIntent,
  type SendPurpose,
  type SuppressionDirective,
  type VisibleWorkRequest,
} from './v2-contract.js';

// ---------------------------------------------------------------------------
// Fixture contract
// ---------------------------------------------------------------------------

type FixtureClass = 'HAPPY' | 'FAILURE' | 'BOUNDARY' | 'RECOVERY';

interface FixtureCase {
  readonly class: FixtureClass;
  readonly probe: string;
  readonly clauses: readonly string[];
}

interface RequirementFixture {
  readonly requirement: string;
  readonly synthetic: boolean;
  readonly cases: readonly FixtureCase[];
}

interface CanonicalRequirements {
  readonly requirements: readonly {
    readonly id: string;
    readonly acceptance_criteria: readonly unknown[];
    readonly exceptions: readonly unknown[];
  }[];
}

/**
 * One four-class file per requirement. A `.v2` file carries the v2 probe set for
 * a requirement whose v1 fixture (018/020/021/027, run by fixture-matrix.test.ts)
 * stays untouched; it is loaded explicitly here.
 */
const fixtureFiles = [
  'REQ-COMM-001',
  'REQ-COMM-004',
  'REQ-COMM-005',
  'REQ-COMM-006',
  'REQ-COMM-007',
  'REQ-COMM-009',
  'REQ-COMM-010',
  'REQ-COMM-011',
  'REQ-COMM-013',
  'REQ-COMM-014',
  'REQ-COMM-015',
  'REQ-COMM-016',
  'REQ-COMM-017',
  'REQ-COMM-018.v2',
  'REQ-COMM-019',
  'REQ-COMM-020.v2',
  'REQ-COMM-021.v2',
  'REQ-COMM-022',
  'REQ-COMM-023',
  'REQ-COMM-024',
  'REQ-COMM-026',
  'REQ-COMM-027.v2',
  'REQ-COMM-028',
  'REQ-COMM-030',
  'REQ-COMM-033',
  'REQ-COMM-037',
  'REQ-COMM-038',
  'REQ-COMM-039',
  'REQ-COMM-040',
  'REQ-COMM-042',
  'REQ-COMM-043',
  'REQ-COMM-044',
] as const;
const classes: readonly FixtureClass[] = ['HAPPY', 'FAILURE', 'BOUNDARY', 'RECOVERY'];

const requirementOf = (file: string): string => file.replace(/\.v2$/, '');

function load(file: string): RequirementFixture {
  const url = new URL(`../fixtures/${file}.json`, import.meta.url);
  return JSON.parse(readFileSync(url, 'utf8')) as RequirementFixture;
}

/**
 * The contract and the canonical requirements live in the private documents, which are not
 * part of a public clone. Where they are present the clause checks below are enforced; where
 * they are absent those checks are skipped by name and every probe still runs.
 */
function readPrivateDocument(relative: string): string | null {
  const url = new URL(relative, import.meta.url);
  return existsSync(url) ? readFileSync(url, 'utf8') : null;
}

/**
 * Per-clause dispositions from the contract's disposition tables
 * (docs/contracts/thread-api-v2.md): every markdown table row whose cells name
 * an AC<n>/EX<n> clause and a `encoded` / `forwarded …` disposition, under the
 * nearest heading naming a REQ-COMM id (or a REQ-COMM cell in the row itself).
 * Keyed `REQ-COMM-nnn ACn`. Tolerant of section renumbering, not of dropping
 * the table.
 */
function contractDispositions(): ReadonlyMap<string, 'encoded' | 'forwarded'> | null {
  const text = readPrivateDocument('../../../docs/contracts/thread-api-v2.md');
  if (text === null) return null;
  const out = new Map<string, 'encoded' | 'forwarded'>();
  let heading: string | null = null;
  for (const line of text.split(/\r?\n/)) {
    if (/^#{1,6}\s/.test(line)) {
      heading = /\b(REQ-COMM-\d{3})\b/.exec(line)?.[1] ?? null;
      continue;
    }
    if (!line.startsWith('|')) continue;
    const cells = line
      .split('|')
      .slice(1, -1)
      .map((cell) => cell.trim());
    const requirement = cells.find((cell) => /^REQ-COMM-\d{3}$/.test(cell)) ?? heading;
    const clause = cells.find((cell) => /^(AC|EX)[1-9]\d*$/.test(cell));
    const disposition = cells.find((cell) => /^`?(encoded|forwarded)\b/.test(cell));
    if (requirement === null || clause === undefined || disposition === undefined) continue;
    out.set(
      `${requirement} ${clause}`,
      disposition.replace(/^`/, '').startsWith('encoded') ? 'encoded' : 'forwarded',
    );
  }
  return out;
}

const dispositions = contractDispositions();

const canonicalText = readPrivateDocument('../../../docs/requirements/canonical-requirements.json');
const canonical =
  canonicalText === null
    ? null
    : (JSON.parse(
        canonicalText.replace(new RegExp(`^${String.fromCharCode(0xfeff)}`), ''),
      ) as CanonicalRequirements);

/** AC<n> is 1-indexed over acceptance_criteria, EX<n> over exceptions. */
function clauseExists(source: CanonicalRequirements, requirement: string, clause: string): boolean {
  const row = source.requirements.find((candidate) => candidate.id === requirement);
  const match = /^(AC|EX)([1-9]\d*)$/.exec(clause);
  if (row === undefined || match === null) return false;
  const ordinal = Number(match[2]);
  const pool = match[1] === 'AC' ? row.acceptance_criteria : row.exceptions;
  return ordinal <= pool.length;
}

/** True only when every named check holds; otherwise throws naming the failures. */
function all(checks: Readonly<Record<string, boolean>>): boolean {
  const failed = Object.entries(checks)
    .filter(([, ok]) => !ok)
    .map(([name]) => name);
  if (failed.length > 0) throw new Error(`failed checks: ${failed.join(', ')}`);
  return true;
}

async function rejects(run: () => Promise<unknown>): Promise<boolean> {
  try {
    await run();
    return false;
  } catch {
    return true;
  }
}

function throws(run: () => unknown): boolean {
  try {
    run();
    return false;
  } catch {
    return true;
  }
}

const same = (left: unknown, right: unknown): boolean =>
  JSON.stringify(left) === JSON.stringify(right);

// ---------------------------------------------------------------------------
// Synthetic world
// ---------------------------------------------------------------------------

const TENANT = 'northwind-synthetic';
const PATIENT = 'person:synthetic-patient-001';
const CAREGIVER = 'person:synthetic-caregiver-001';
const NEW_HOLDER = 'person:synthetic-holder-002';
const MOBILE = 'endpoint:synthetic-mobile-001';
const EMAIL = 'endpoint:synthetic-email-001';
const PORTAL = 'endpoint:synthetic-portal-001';
const LINE = 'address:synthetic-practice-line-1';
const GUIDE = 'guide:synthetic-1';
const POOL = 'pool:synthetic-front-desk';
const THREAD = 'thread:synthetic-001';
/** 10:00 America/New_York (EDT, UTC-4): inside the send window. */
const DAY = '2026-09-12T14:00:00Z';
/** 21:30 America/New_York: quiet hours. */
const NIGHT = '2026-09-13T01:30:00Z';
/** 08:00 America/New_York on 2026-09-13: the next open minute after NIGHT. */
const REOPEN = '2026-09-13T12:00:00Z';
const STOP_AT = '2026-09-12T13:30:00Z';

const realDeps: PreflightDeps = { evaluateSendWindow, evaluateSuppression };

const COMPLIANCE_APPROVER = 'synthetic:compliance-privacy-officer';
const MANAGER_APPROVER = 'synthetic:practice-manager';
const APPROVED_AT = '2026-09-01T00:00:00Z';

function approved(
  templateRef: string,
  content: string,
  over: Partial<ApprovedTemplate> = {},
): ApprovedTemplate {
  return {
    templateRef,
    version: 'v1',
    state: 'approved',
    channels: ['sms'],
    purposes: ['treatment', 'operations', 'marketing'],
    content,
    contentSha256: sha256Hex(content),
    mergeFields: [],
    approvedBy: [COMPLIANCE_APPROVER, MANAGER_APPROVER],
    approvedAt: APPROVED_AT,
    synthetic: true,
    ...over,
  };
}

/** Role-typed sign-off by two distinct people, each listed in approvedBy (044 AC1). */
const APPROVALS: readonly TemplateApproval[] = [
  { approverRef: COMPLIANCE_APPROVER, role: 'compliance-privacy-officer', approvedAt: APPROVED_AT },
  { approverRef: MANAGER_APPROVER, role: 'practice-manager', approvedAt: APPROVED_AT },
];

const CARE = approved(
  'template:synthetic-care-update',
  'Your care team has an update. Sign in to the portal to read it.',
);

const EMAIL_NOTICE = approved(
  'template:synthetic-email-notice',
  'You have a new secure message. Sign in to the portal to read it. Support: portal help desk. Ref {{notificationRef}}',
  {
    channels: ['email_notification'],
    purposes: ['treatment', 'operations'],
    mergeFields: [{ name: 'notificationRef', class: 'neutral' }],
  },
);

const baseThread: ThreadV2 = {
  tenantId: TENANT,
  threadId: THREAD,
  personRef: PATIENT,
  workItemId: 'work:synthetic-001',
  channel: 'sms',
  purpose: 'treatment',
  ownerRef: GUIDE,
  escalated: false,
  status: 'open',
  messages: [],
  resolutionDisposition: null,
  resolutionEvidenceRef: null,
  endpointRef: MOBILE,
  identityPosture: 'matched',
  subjectRef: PATIENT,
  actorRef: PATIENT,
  proxyAuthorityRef: null,
  owningAddressRef: LINE,
  authorityEpoch: 2,
  historyCompleteness: 'complete',
  historyEvidenceRef: null,
};

const emailThread: ThreadV2 = { ...baseThread, channel: 'email_notification', endpointRef: EMAIL };

function intentFor(over: Partial<SendIntent> = {}): SendIntent {
  return {
    tenantId: TENANT,
    threadId: THREAD,
    messageId: 'message:synthetic-001',
    intentSeq: 1,
    idempotencyKey: 'intent:synthetic-001',
    personRef: PATIENT,
    endpointRef: MOBILE,
    channel: 'sms',
    purpose: 'treatment',
    urgency: 'routine',
    payloadRef: 'payload:synthetic-001',
    templateRef: CARE.templateRef,
    templateVersion: 'v1',
    owningAddressRef: LINE,
    authorityEpoch: 2,
    requestedAt: '2026-09-12T13:00:00Z',
    expiresAt: null,
    ...over,
  };
}

const emailIntent = intentFor({
  channel: 'email_notification',
  endpointRef: EMAIL,
  templateRef: EMAIL_NOTICE.templateRef,
  idempotencyKey: 'intent:synthetic-email-001',
});

function consentRow(over: Partial<ConsentStateRow> = {}): ConsentStateRow {
  const channel = over.channel ?? 'sms';
  const purpose = over.purpose ?? 'treatment';
  return {
    tenantId: TENANT,
    personRef: PATIENT,
    scopeKey: canonicalConsentScopeKey({ channel, purpose, type: 'communication' }),
    scopeType: 'communication',
    channel,
    purpose,
    currentState: 'opted_in',
    effectiveAt: '2026-09-01T00:00:00Z',
    lastEventId: 'consent:synthetic-001',
    quietHoursTz: 'America/New_York',
    jurisdiction: 'virtual',
    synthetic: true,
    ...over,
  };
}

const upstreams: Readonly<Record<RailId, string>> = {
  'RAIL-003': 'upstream:synthetic-a',
  'RAIL-004': 'upstream:synthetic-b',
  'RAIL-009': 'upstream:synthetic-esp',
};

function railElig(railId: RailId, over: Partial<RailEligibility> = {}): RailEligibility {
  return {
    railId,
    baaCovered: true,
    campaign:
      railId === 'RAIL-009'
        ? null
        : {
            state: 'registered',
            registryVersion: 'synthetic-10dlc-registry-v1',
            campaignRef: 'campaign:synthetic-care',
            purposes: ['treatment', 'operations', 'marketing'],
          },
    sendAuthoritativeAddressRefs: [LINE],
    health: 'healthy',
    upstreamRef: upstreams[railId],
    ...over,
  };
}

function baseFacts(over: Partial<PreflightFacts> = {}): PreflightFacts {
  return {
    consentState: consentRow(),
    carrierStopSet: false,
    directives: [],
    rails: [railElig('RAIL-003'), railElig('RAIL-004'), railElig('RAIL-009')],
    template: CARE,
    quietHoursOverride: null,
    ...over,
  };
}

function pfInput(over: Partial<PreflightInput> = {}): PreflightInput {
  return {
    intent: intentFor(),
    thread: baseThread,
    railId: 'RAIL-003',
    facts: baseFacts(),
    attemptAt: DAY,
    actorRef: GUIDE,
    autoAckReply: null,
    ...over,
  };
}

function stop(over: Partial<StopDirective> = {}): StopDirective {
  return {
    kind: 'stop',
    directiveId: 'stop:synthetic-001',
    tenantId: TENANT,
    personRef: PATIENT,
    endpointRef: null,
    channel: 'sms',
    purpose: 'all',
    effectiveAt: STOP_AT,
    evidenceRef: 'evidence:synthetic-stop-001',
    policyVersion: 'stop-policy-synthetic-v1',
    ...over,
  };
}

const unsafeContact = (
  over: Partial<Extract<SuppressionDirective, { kind: 'unsafe-contact' }>> = {},
): Extract<SuppressionDirective, { kind: 'unsafe-contact' }> => ({
  kind: 'unsafe-contact',
  directiveId: 'unsafe:synthetic-001',
  tenantId: TENANT,
  personRef: PATIENT,
  endpointRef: MOBILE,
  channel: 'sms',
  purpose: 'all',
  effectiveAt: STOP_AT,
  evidenceRef: 'evidence:synthetic-safety-report',
  ...over,
});

function providerResult(
  railId: RailId,
  attemptId: string,
  effectState: EffectState,
  status?: ProviderStatus,
  retryAfterSeconds: number | null = null,
): ProviderResult {
  return {
    providerClass: railContracts[railId].providerClass,
    providerContractVersion: railContracts[railId].contractVersion,
    railId,
    attemptId,
    effectKey: `effect:${attemptId}`,
    receiptRef: null,
    status:
      status ??
      (effectState === 'landed'
        ? 'accepted'
        : effectState === 'not-landed'
          ? 'unavailable'
          : 'uncertain'),
    effectState,
    requiresReconciliation: effectState === 'unknown' || effectState === 'partial',
    retryAfterSeconds,
    synthetic: true,
  };
}

// ---------------------------------------------------------------------------
// The real send path: sendWithFailover -> preflightAttempt -> evaluateSendWindow
// + evaluateSuppression + canSend, with recording ports and simulated rails.
// ---------------------------------------------------------------------------

interface RailOutcome {
  readonly effectState: EffectState;
  readonly status?: ProviderStatus;
  readonly retryAfterSeconds?: number;
}

interface Drive {
  readonly thread?: ThreadV2;
  readonly intent?: SendIntent;
  readonly facts?: (railId: RailId) => Partial<PreflightFacts>;
  /** now() per phase; advances after each rail effect (primary, then secondary). */
  readonly clock?: readonly string[];
  readonly primaryRail?: RailId;
  readonly secondaryRail?: RailId | null;
  readonly outcomes?: Partial<Record<RailId, RailOutcome>>;
  readonly persisted?: { readonly created: boolean; readonly state: IntentState };
  readonly autoAckReply?: { readonly inboundReceivedAt: string };
}

interface Trace {
  readonly out: RoutedSendResult;
  readonly calls: readonly string[];
  readonly requests: readonly (RailSendRequest & { readonly railId: RailId })[];
  readonly results: readonly ProviderResult[];
  readonly decisions: readonly { readonly railId: RailId; readonly decision: PreflightDecision }[];
  readonly audits: readonly ConsentAuditInput[];
  readonly work: readonly VisibleWorkRequest[];
  readonly states: readonly IntentState[];
}

async function drive(scenario: Drive = {}): Promise<Trace> {
  const clock = scenario.clock ?? [DAY];
  let tick = 0;
  const now = (): string => clock[Math.min(tick, clock.length - 1)] ?? DAY;
  const calls: string[] = [];
  const requests: (RailSendRequest & { readonly railId: RailId })[] = [];
  const results: ProviderResult[] = [];
  const decisions: { readonly railId: RailId; readonly decision: PreflightDecision }[] = [];
  const audits: ConsentAuditInput[] = [];
  const work: VisibleWorkRequest[] = [];
  const states: IntentState[] = [];
  const ports: SendPorts = {
    persistIntent: async () => {
      calls.push('persist');
      return scenario.persisted ?? { created: true, state: 'prepared' };
    },
    // The store's compare-and-set: only a prepared or deferred intent is claimable.
    // Each probe makes one run of one intent: nothing is recorded before it.
    nextAttemptOrdinal: async () => 1,
    claimIntent: async () => {
      calls.push('claim');
      const state = scenario.persisted?.state ?? 'prepared';
      return state === 'prepared' || state === 'deferred';
    },
    loadFacts: async ({ railId }) => {
      calls.push(`facts:${railId}`);
      return baseFacts(scenario.facts?.(railId) ?? {});
    },
    appendConsentAudit: async (input) => {
      audits.push(input);
    },
    recordDecision: async ({ railId, decision }) => {
      calls.push(`decision:${railId}:${decision.allow ? 'allow' : String(decision.denial)}`);
      decisions.push({ railId, decision });
    },
    recordAttempt: async ({ result }) => {
      results.push(result);
    },
    setIntentState: async ({ state }) => {
      states.push(state);
    },
    queueReconciliation: async ({ railId }) => {
      calls.push(`reconcile:${railId}`);
    },
    openVisibleWork: async (request) => {
      work.push(request);
    },
    now,
  };
  const railFor = (railId: RailId): SendRail => ({
    send: async (request) => {
      calls.push(`send:${railId}`);
      requests.push({ ...request, railId });
      tick += 1;
      const outcome = scenario.outcomes?.[railId] ?? { effectState: 'landed' };
      return providerResult(
        railId,
        request.attemptId,
        outcome.effectState,
        outcome.status,
        outcome.retryAfterSeconds ?? null,
      );
    },
  });
  const primaryRail = scenario.primaryRail ?? 'RAIL-003';
  const secondaryRail = scenario.secondaryRail === undefined ? 'RAIL-004' : scenario.secondaryRail;
  const out = await sendWithFailover({
    deps: realDeps,
    ports,
    thread: scenario.thread ?? baseThread,
    intent: scenario.intent ?? intentFor(),
    actorRef: GUIDE,
    primary: { railId: primaryRail, rail: railFor(primaryRail) },
    secondary:
      secondaryRail === null ? null : { railId: secondaryRail, rail: railFor(secondaryRail) },
    autoAckReply: scenario.autoAckReply ?? null,
  });
  return { out, calls, requests, results, decisions, audits, work, states };
}

const sentOn = (trace: Trace, railId: RailId): boolean =>
  trace.requests.some((request) => request.railId === railId);

// ---------------------------------------------------------------------------
// Receipts, attempts and intent views
// ---------------------------------------------------------------------------

function attemptOf(
  intent: SendIntent,
  railId: RailId,
  effectState: EffectState,
  status?: ProviderStatus,
): AttemptRecord {
  const attemptId = attemptIdFor(intent, railId, 1);
  return {
    tenantId: intent.tenantId,
    idempotencyKey: intent.idempotencyKey,
    attemptId,
    railId,
    result: providerResult(railId, attemptId, effectState, status),
    occurredAt: DAY,
  };
}

function receiptFor(
  attempt: AttemptRecord,
  outcome: ReceiptOutcome,
  receiptEventKey: string,
  observedAt: string,
): ProviderReceipt {
  return {
    tenantId: attempt.tenantId,
    railId: attempt.railId,
    receiptEventKey,
    attemptId: attempt.attemptId,
    effectKey: attempt.result.effectKey,
    outcome,
    observedAt,
    providerSeq: null,
    synthetic: true,
  };
}

function viewOf(
  intent: SendIntent,
  attempts: readonly AttemptRecord[],
  receipts: readonly ProviderReceipt[] = [],
  plannedUnsentAttemptIds: readonly string[] = [],
): IntentView {
  return reconcileIntent({ intent, attempts, receipts, plannedUnsentAttemptIds, cancelled: false });
}

// ---------------------------------------------------------------------------
// Inbound routing
// ---------------------------------------------------------------------------

/** 23:00 America/New_York: after hours. */
const RECEIVED = '2026-09-13T03:00:00Z';

const intakePolicy: SlaPolicy = {
  policyId: 'sla-synthetic-unmatched-intake',
  version: 1,
  effectiveOn: '2026-01-01',
  memberTier: 'unmatched-intake',
  hoursMode: 'after_hours',
  firstResponseTargetMinutes: 30,
  nextResponseTargetMinutes: 60,
  resolutionTargetMinutes: null,
  escalationChain: [],
  quietHoursExempt: false,
};

function inbound(over: Partial<InboundRoutingInput> = {}): InboundRoutingInput {
  return {
    tenantId: TENANT,
    source: 'RAIL-003',
    providerEventKey: 'evt:synthetic-001',
    receivingAddressRef: LINE,
    endpointRef: MOBILE,
    channel: 'sms',
    receivedAt: RECEIVED,
    contentRef: 'content:synthetic-inbound-001',
    authorityEpoch: 2,
    personMatches: [PATIENT],
    endpointOwnership: { personRef: PATIENT, status: 'verified', verifiedAtEpoch: 2 },
    proxy: null,
    messageScope: 'general',
    urgency: {
      level: 'routine',
      rulesetVersion: 'urgency-ruleset-synthetic-v1',
      source: 'keyword-screen',
    },
    afterHours: true,
    stopActive: false,
    intake: { poolId: POOL, serviceTier: 'unmatched-intake', policy: intakePolicy },
    templates: SAFE_AFTER_HOURS_TEMPLATES,
    priorDeliveries: [],
    ...over,
  };
}

const caregiverSender: Partial<InboundRoutingInput> = {
  personMatches: [CAREGIVER],
  endpointOwnership: { personRef: CAREGIVER, status: 'verified', verifiedAtEpoch: 2 },
};

const proxyClaim = (
  over: Partial<NonNullable<InboundRoutingInput['proxy']>> = {},
): NonNullable<InboundRoutingInput['proxy']> => ({
  actorRef: CAREGIVER,
  subjectRef: PATIENT,
  relationship: 'caregiver',
  authorityRef: 'proxy-authority:synthetic-1',
  status: 'active',
  scopes: ['scheduling'],
  ...over,
});

function proxyAuthority(over: Partial<ProxyAuthority> = {}): ProxyAuthority {
  return {
    proxyAuthorityRef: 'proxy-authority:synthetic-1',
    actorRef: CAREGIVER,
    subjectPersonRef: PATIENT,
    purposes: ['operations'],
    contentClasses: ['scheduling'],
    validFrom: '2026-09-01T00:00:00Z',
    expiresAt: '2026-12-31T00:00:00Z',
    revokedAt: null,
    ...over,
  };
}

const clockSatisfying = ['reply_sent', 'timer_met', 'timer_paused', 'holding_reply', 'resolved'];

// ---------------------------------------------------------------------------
// Paging
// ---------------------------------------------------------------------------

const T_PAGE = RECEIVED;
const ONCALL_A = 'clinician:synthetic-oncall-a';
const ONCALL_B = 'clinician:synthetic-oncall-b';

const slot = (slotId: string, memberRef: string): OnCallSlot => ({
  slotId,
  rotationId: 'rot:synthetic-1',
  kind: 'rotation',
  memberRef,
  serviceScopes: ['clinical'],
  windowStart: '2026-09-12T23:00:00Z',
  windowEnd: '2026-09-13T13:00:00Z',
  status: 'scheduled',
});

const pagingPolicy = (over: Partial<PagingPolicy> = {}): PagingPolicy => ({
  ackTimeoutMinutes: 10,
  primaryTransport: 'push',
  alternateTransports: ['voice'],
  tiers: [
    {
      tierIndex: 0,
      label: 'primary-oncall',
      slots: [slot('slot:t0', ONCALL_A)],
      requiredServiceScope: 'clinical',
    },
    {
      tierIndex: 1,
      label: 'backup-oncall',
      slots: [slot('slot:t1', ONCALL_B)],
      requiredServiceScope: 'clinical',
    },
  ],
  leadershipRefs: ['leader:synthetic-medical-director'],
  managerRefs: ['manager:synthetic-pm-2', 'manager:synthetic-pm-1'],
  answeringServiceRef: 'answering:synthetic-service',
  answeringServiceScriptRef: 'script:synthetic-after-hours-v1',
  ...over,
});

const pageIncident: PageIncident = {
  tenantId: TENANT,
  incidentKey: 'page:synthetic-intake-001',
  threadId: THREAD,
  workItemId: 'work:synthetic-001',
  subjectRef: PATIENT,
  memberCallbackRef: MOBILE,
  contextPackageRef: 'context:thread:synthetic-001',
  openedAt: T_PAGE,
};

function pagingPorts(
  script: {
    readonly page?: (send: PageSend) => PageTransportResult;
    readonly answering?: 'accepted' | 'unreachable';
  } = {},
) {
  const sends: PageSend[] = [];
  const handoffs: AnsweringServiceHandoff[] = [];
  const ports: PagingPorts = {
    sendPage: (send) => {
      sends.push(send);
      return Promise.resolve(script.page?.(send) ?? 'delivered');
    },
    handoffToAnsweringService: (handoff) => {
      handoffs.push(handoff);
      return Promise.resolve(script.answering ?? 'accepted');
    },
  };
  return { ports, sends, handoffs };
}

async function exhaustedChain(answering: 'accepted' | 'unreachable' = 'accepted') {
  const fake = pagingPorts({ answering });
  const policy = pagingPolicy();
  let state = await startPaging(fake.ports, policy, pageIncident, T_PAGE);
  state = await onAckTimeout(fake.ports, policy, state, '2026-09-13T03:10:00Z');
  state = await onAckTimeout(fake.ports, policy, state, '2026-09-13T03:20:00Z');
  return { ...fake, policy, state };
}

// ---------------------------------------------------------------------------
// Suppression / endpoint helpers
// ---------------------------------------------------------------------------

function pending(intentKey: string, over: Partial<PendingSend> = {}): PendingSend {
  return {
    tenantId: TENANT,
    personRef: PATIENT,
    endpointRef: MOBILE,
    channel: 'sms',
    purpose: 'marketing',
    urgency: 'routine',
    intentKey,
    rail: 'RAIL-003',
    scheduledAt: '2026-09-12T15:00:00Z',
    state: 'queued',
    sentAt: null,
    origin: 'direct',
    ...over,
  };
}

function sentRecord(intentKey: string, over: Partial<SentRecord> = {}): SentRecord {
  return {
    tenantId: TENANT,
    personRef: PATIENT,
    endpointRef: MOBILE,
    channel: 'sms',
    purpose: 'treatment',
    urgency: 'routine',
    intentKey,
    threadId: THREAD,
    rail: 'RAIL-003',
    sentAt: DAY,
    receiptRef: null,
    ...over,
  };
}

function candidate(
  candidateRef: string,
  relationship: FallbackCandidate['relationship'],
  over: Partial<FallbackCandidate> = {},
): FallbackCandidate {
  return {
    candidateRef,
    endpointRef: `endpoint:synthetic-${relationship}-${candidateRef.slice(-3)}`,
    channel: 'email_notification',
    relationship,
    claimedBasis: [],
    endpointVerifiedAt: '2026-09-01T00:00:00Z',
    consented: true,
    guarantorScope: null,
    proxyAuthority: null,
    ...over,
  };
}

function fallbackInput(over: Partial<FallbackEvaluationInput> = {}): FallbackEvaluationInput {
  return {
    tenantId: TENANT,
    personRef: PATIENT,
    threadId: THREAD,
    trigger: 'email-bounce',
    failedEndpointRef: EMAIL,
    contentClass: 'clinical',
    purpose: 'treatment',
    urgency: 'routine',
    evaluatedAt: DAY,
    candidates: [],
    directives: [],
    ...over,
  };
}

function ownershipSignal(over: Partial<NewOwnershipSignal> = {}): NewOwnershipSignal {
  return {
    tenantId: TENANT,
    directiveId: 'recycled:synthetic-001',
    endpointRef: MOBILE,
    priorPersonRef: PATIENT,
    signal: 'carrier-reassignment-notice',
    evidenceRef: 'evidence:synthetic-carrier-notice',
    observedAt: STOP_AT,
    priorThreadIds: [THREAD],
    authorityEpoch: 2,
    ...over,
  };
}

const PREVIEW = 'Your synthetic refill is ready for pickup.';

const confirmation: RecipientConfirmation = {
  mode: 'explicit',
  actorRef: GUIDE,
  confirmedAt: '2026-09-12T13:59:30Z',
  personRef: PATIENT,
  endpointRef: MOBILE,
  contentRef: 'content:synthetic-refill-note',
  surfacedPreview: PREVIEW,
};

function recipient(over: Partial<RecipientPreflightInput> = {}): RecipientPreflightInput {
  return {
    tenantId: TENANT,
    threadId: THREAD,
    actorRef: GUIDE,
    attemptedAt: DAY,
    intended: { personRef: PATIENT, displayName: 'Synthetic Patient One', endpointRef: MOBILE },
    bound: {
      personRef: PATIENT,
      displayName: 'Synthetic Patient One',
      endpointRef: MOBILE,
      boundSince: '2026-09-10T00:00:00Z',
    },
    lowConfidence: ['recent-reassignment'],
    content: {
      contentRef: 'content:synthetic-refill-note',
      renderedPreview: PREVIEW,
      containsPhi: true,
    },
    confirmation: null,
    ...over,
  };
}

/** A broadcast recipient n: its own thread, endpoint, consent and intent. */
function recipientPair(n: number, purpose: SendPurpose) {
  const personRef = `person:synthetic-patient-00${n}`;
  const endpointRef = `endpoint:synthetic-mobile-00${n}`;
  const threadId = `thread:synthetic-broadcast-00${n}`;
  const thread: ThreadV2 = {
    ...baseThread,
    threadId,
    personRef,
    subjectRef: personRef,
    actorRef: personRef,
    endpointRef,
  };
  const intent = intentFor({
    threadId,
    personRef,
    endpointRef,
    purpose,
    intentSeq: n,
    messageId: `message:synthetic-broadcast-00${n}`,
    idempotencyKey: `intent:synthetic-broadcast-00${n}`,
  });
  const consentState = consentRow({ personRef, purpose });
  return { personRef, endpointRef, thread, intent, consentState };
}

// ---------------------------------------------------------------------------
// Delivered packages driven by thin v2 probes: WP-022 SLA engine / WorkItem,
// WP-023 coverage, WP-030 v1 thread (the real functions, synthetic inputs)
// ---------------------------------------------------------------------------

const WI = 'work:synthetic-001';
const T8 = '2026-09-12T08:00:00Z';
const T9 = '2026-09-12T09:00:00Z';
const COVER = 'guide:synthetic-2';
const SUPERVISOR = 'supervisor:synthetic-pod-a';

const conciergeV1: SlaPolicy = {
  policyId: 'sla-synthetic-concierge',
  version: 1,
  effectiveOn: '2026-01-01',
  memberTier: 'concierge',
  hoursMode: 'after_hours',
  firstResponseTargetMinutes: 60,
  nextResponseTargetMinutes: 60,
  resolutionTargetMinutes: 240,
  escalationChain: [
    { afterMinutes: 60, action: 'notify_owner', target: 'role:synthetic-owner' },
    { afterMinutes: 60, action: 'notify_supervisor', target: SUPERVISOR },
    { afterMinutes: 300, action: 'notify_supervisor', target: SUPERVISOR },
    { afterMinutes: 300, action: 'mark_priority_high', target: 'queue:synthetic-escalation-pod-a' },
  ],
  quietHoursExempt: true,
};
const conciergeV2: SlaPolicy = {
  ...conciergeV1,
  version: 2,
  effectiveOn: '2026-06-01',
  firstResponseTargetMinutes: 30,
};

function slaTimer(over: Partial<SlaTimer> = {}): SlaTimer {
  return {
    timerType: 'next_response',
    startedAt: T8,
    dueAt: T9,
    pausedTotalSeconds: 0,
    state: 'running',
    ...over,
  };
}

/** `iso` minus whole seconds, in the engine's second-precision instant form. */
const minusSeconds = (iso: string, seconds: number): string =>
  `${new Date(Date.parse(iso) - seconds * 1000).toISOString().slice(0, 19)}Z`;

const workOpen: WorkItemOpen = {
  workItemId: WI,
  origin: 'thread',
  subjectRef: `thread:${THREAD}`,
  purpose: 'member-message',
  risk: 'routine',
  serviceTier: 'concierge',
  slaPolicyId: conciergeV1.policyId,
  policyVersion: 1,
  responseDueAt: T9,
  poolId: null,
  openedAt: T8,
};

const handoffContext: ContextPackage = {
  transcriptRef: 'transcript:synthetic-001',
  priorOwnerNotesRef: 'note:synthetic-handoff-001',
  timerState: [],
};

function wiEvent(
  eventSeq: number,
  eventType: WorkItemEvent['eventType'],
  occurredAt: string,
  extra: Partial<WorkItemEvent> = {},
): WorkItemEvent {
  return { workItemId: WI, eventSeq, eventType, occurredAt, ...extra };
}

/** Opened, queued, inbound, next_response running, assigned to GUIDE. */
const ownedLog: readonly WorkItemEvent[] = [
  wiEvent(1, 'opened', T8),
  wiEvent(2, 'queued', T8),
  wiEvent(3, 'inbound_received', T8),
  wiEvent(4, 'timer_started', T8, { timerType: 'next_response', dueAt: T9 }),
  wiEvent(5, 'assigned', '2026-09-12T08:02:00Z', { toOwnerRef: GUIDE, reason: 'assignment' }),
];

/** ownedLog plus the breach and every escalation step the real planner fires at `at`. */
function escalatedLog(at: string): readonly WorkItemEvent[] {
  const fired = planEscalation(conciergeV1, slaTimer(), at);
  return [
    ...ownedLog,
    wiEvent(6, 'timer_breached', T9, { timerType: 'next_response' }),
    ...fired.map((entry, index) =>
      wiEvent(7 + index, 'escalated', at, {
        escalationStep: index,
        escalationAction: entry.step.action,
        escalationTarget: entry.step.target,
      }),
    ),
  ];
}

function reassignment(
  eventSeq: number,
  fromOwnerRef: string,
  toOwnerRef: string,
  occurredAt: string,
  context: ContextPackage | null = handoffContext,
): WorkItemEvent {
  return wiEvent(eventSeq, 'reassigned', occurredAt, {
    actorRef: SUPERVISOR,
    fromOwnerRef,
    toOwnerRef,
    reason: 'escalation',
    ...(context === null ? {} : { contextPackage: context }),
  });
}

function v1Thread() {
  return openThread({
    tenantId: TENANT,
    threadId: THREAD,
    personRef: PATIENT,
    workItemId: WI,
    channel: 'sms',
    purpose: 'treatment',
    ownerRef: GUIDE,
  });
}

function v1Ports(sent: string[]): AccountableMessagePorts {
  return {
    cpaas: {
      sendMessage: async () => {
        sent.push('send');
        return {
          status: 'accepted',
          effectKey: 'effect:synthetic-v1',
          receiptRef: null,
          requiresReconciliation: true,
          deliveryState: 'accepted',
          synthetic: true,
        };
      },
    },
    appendConsentAudit: async () => undefined,
    // The synthetic ledger is unchanged between the decision and the attempt.
    readConsentAtAttempt: async () => consentRow(),
    now: () => DAY,
    appendTaskEventsOnce: async () => undefined,
  };
}

const v1Consent = {
  tenantId: TENANT,
  personRef: PATIENT,
  channel: 'sms' as const,
  purpose: 'treatment' as const,
  state: consentRow(),
  urgency: 'routine' as const,
  asOf: DAY,
  actorRef: GUIDE,
  occurredAt: DAY,
};

function worklistItem(workItemId: string, openedAt: string, sla: boolean) {
  return initialWorkItem({
    workItemId,
    origin: sla ? 'thread' : 'admin',
    purpose: sla ? 'member-message' : 'inventory-count',
    risk: 'routine',
    serviceTier: sla ? 'concierge' : 'internal',
    slaPolicyId: sla ? conciergeV1.policyId : null,
    policyVersion: sla ? 1 : null,
    responseDueAt: sla ? openedAt : null,
    poolId: null,
    openedAt,
  });
}

const ptoWindow: CoverageWindow = {
  coverageId: 'cov:synthetic-001',
  ownerRef: GUIDE,
  fromAt: '2026-09-14T00:00:00Z',
  toAt: '2026-09-18T00:00:00Z',
  coverageTargetRef: COVER,
  targetKind: 'owner',
  reason: 'pto',
  status: 'planned',
};

function wrongPersonReport(over: Partial<WrongPersonReport> = {}): WrongPersonReport {
  return {
    tenantId: TENANT,
    directiveId: 'freeze:synthetic-patient-report',
    endpointRef: MOBILE,
    personRef: PATIENT,
    threadId: THREAD,
    reportedBy: PATIENT,
    reportSource: 'patient',
    reportedAt: STOP_AT,
    evidence: {
      carrierEvidenceRefs: [],
      sentContentRefs: ['content:synthetic-sent-001'],
      receiptRefs: ['receipt:synthetic-001'],
      accessLinkRefs: [],
      recipientResponseRefs: [],
      windowStart: '2026-09-12T10:00:00Z',
      windowEnd: '2026-09-12T13:00:00Z',
    },
    ...over,
  };
}

type DeceasedDirective = Extract<SuppressionDirective, { kind: 'deceased-suppression' }>;

const deceased = (over: Partial<DeceasedDirective> = {}): DeceasedDirective => ({
  kind: 'deceased-suppression',
  directiveId: 'deceased:synthetic-001',
  tenantId: TENANT,
  personRef: PATIENT,
  effectiveAt: STOP_AT,
  evidenceRef: 'evidence:synthetic-death-record',
  vendorSidePropagationRequired: true,
  gracePeriodSends: 0,
  ...over,
});

/** A 10DLC-class campaign covering care purposes only (no marketing). */
const careOnlyCampaign = (state: 'registered' | 'pending'): RailEligibility['campaign'] => ({
  state,
  registryVersion: 'synthetic-10dlc-registry-v1',
  campaignRef: 'campaign:synthetic-care',
  purposes: ['treatment', 'operations'],
});

const ackTemplate = (templateRef: string | undefined): ApprovedTemplate | undefined =>
  SAFE_ACK_TEMPLATES.find((template) => template.templateRef === templateRef);

// ---------------------------------------------------------------------------
// Probe registry
// ---------------------------------------------------------------------------

type Probe = () => Promise<boolean>;

const probes: Readonly<Record<string, Probe>> = {
  // ---- REQ-COMM-001 after-hours inbound ---------------------------------
  'after-hours-routine-ack-sends-with-911': async () => {
    const decision = routeInboundV2(inbound());
    const plan = decision.autoAck;
    if (plan === null) return false;
    const template = SAFE_AFTER_HOURS_TEMPLATES.find(
      (candidateTemplate) =>
        candidateTemplate.templateRef === plan.templateRef &&
        candidateTemplate.version === plan.version,
    );
    if (template === undefined) return false;
    const ackIntent = intentFor({
      templateRef: plan.templateRef,
      templateVersion: plan.version,
      idempotencyKey: plan.idempotencyKey,
      endpointRef: plan.endpointRef,
      purpose: plan.purpose,
      urgency: plan.urgency,
      requestedAt: RECEIVED,
    });
    const trace = await drive({
      intent: ackIntent,
      facts: () => ({ template }),
      clock: ['2026-09-13T03:05:00Z'],
      autoAckReply: { inboundReceivedAt: decision.receivedAt },
    });
    const [first] = trace.decisions;
    return all({
      routineScreenLogged:
        decision.urgency.effective === 'routine' &&
        decision.urgency.rulesetVersion === 'urgency-ruleset-synthetic-v1' &&
        decision.escalation === 'none',
      routineAckChosen: plan.templateRef === AFTER_HOURS_ROUTINE_ACK.templateRef,
      carries911: containsEmergencyLine(template.content),
      noReassurance: !reassuranceOrDiagnosisIn(template.content),
      ackIsNotAHumanResponse: plan.countsAsHumanResponse === false,
      sentDuringQuietHours: trace.out.outcome === 'primary' && trace.requests.length === 1,
      windowExemptOnlyAsAck: first !== undefined && first.decision.window === null,
    });
  },

  'uncertain-urgency-pages-oncall-immediately': async () => {
    const decision = routeInboundV2(
      inbound({
        urgency: {
          level: 'uncertain',
          rulesetVersion: 'urgency-ruleset-synthetic-v1',
          source: 'ai-assisted-screen',
        },
      }),
    );
    const fake = pagingPorts();
    const state = await startPaging(fake.ports, pagingPolicy(), pageIncident, decision.receivedAt);
    const ack = pickAfterHoursAutoAck({
      effectiveUrgency: decision.urgency.effective,
      identityPosture: decision.identityPosture,
    });
    const [firstPage] = fake.sends;
    const [entry] = state.timeline;
    return all({
      failsSafeToUrgent: decision.urgency.effective === 'urgent' && decision.urgency.failSafe,
      pagesOnCall: decision.escalation === 'page-oncall',
      pagedImmediately:
        firstPage !== undefined &&
        firstPage.sentAt === decision.receivedAt &&
        firstPage.targetRef === ONCALL_A &&
        firstPage.contextPackageRef === pageIncident.contextPackageRef,
      ackClockStarted:
        entry !== undefined &&
        entry.outcome === 'awaiting-ack' &&
        entry.ackDueAt === '2026-09-13T03:10:00Z',
      businessHoursUrgentJumpsQueue:
        routeInboundV2(
          inbound({
            afterHours: false,
            urgency: {
              level: 'urgent',
              rulesetVersion: 'urgency-ruleset-synthetic-v1',
              source: 'keyword-screen',
            },
          }),
        ).escalation === 'urgent-queue',
      escalatingAckPlanned:
        decision.autoAck?.templateRef === AFTER_HOURS_ESCALATING_ACK.templateRef,
      escalatingAckSafe:
        ack.templateRef === AFTER_HOURS_ESCALATING_ACK.templateRef &&
        containsEmergencyLine(ack.content) &&
        !reassuranceOrDiagnosisIn(ack.content),
    });
  },

  'unmatched-intake-timer-and-ack-window-edge': async () => {
    const decision = routeInboundV2(inbound({ personMatches: [], endpointOwnership: null }));
    const plan = decision.autoAck;
    if (plan === null) return false;
    const unmatchedThread: ThreadV2 = {
      ...baseThread,
      personRef: null,
      subjectRef: null,
      actorRef: null,
      identityPosture: 'unmatched',
    };
    const ackIntent = intentFor({
      personRef: null,
      templateRef: plan.templateRef,
      templateVersion: plan.version,
      idempotencyKey: plan.idempotencyKey,
      purpose: plan.purpose,
      urgency: plan.urgency,
      requestedAt: RECEIVED,
    });
    const ack = (at: string) =>
      drive({
        thread: unmatchedThread,
        intent: ackIntent,
        facts: () => ({ template: AFTER_HOURS_UNMATCHED_ACK }),
        clock: [at],
        autoAckReply: { inboundReceivedAt: RECEIVED },
      });
    const edge = await ack('2026-09-13T03:15:00Z');
    const late = await ack('2026-09-13T03:15:01Z');
    const [edgeDecision] = edge.decisions;
    return all({
      quarantinedNotGuessed:
        decision.attachToSubjectRef === null &&
        decision.identityPosture === 'unmatched' &&
        decision.workItemOpen?.poolId === POOL,
      firstResponseTimerRunning:
        same(
          decision.timerEvents.map((event) => event.eventType),
          ['opened', 'queued', 'timer_started'],
        ) &&
        decision.workItemOpen?.responseDueAt ===
          dueAtFor(intakePolicy, 'first_response', RECEIVED) &&
        Date.parse(decision.workItemOpen.responseDueAt) > Date.parse(RECEIVED),
      noClockSatisfied: !decision.timerEvents.some((event) =>
        clockSatisfying.includes(event.eventType),
      ),
      phiFreeAckWith911:
        plan.templateRef === AFTER_HOURS_UNMATCHED_ACK.templateRef &&
        AFTER_HOURS_UNMATCHED_ACK.mergeFields.length === 0 &&
        containsEmergencyLine(AFTER_HOURS_UNMATCHED_ACK.content),
      ackAtNineHundredSecondsSends:
        edge.out.outcome === 'primary' &&
        edgeDecision !== undefined &&
        edgeDecision.decision.consent === null,
      // Past the reply window a person-less intake has no recipient zone of its
      // own, so the send window fails closed rather than borrowing another row.
      ackOneSecondLaterFailsClosed:
        late.out.outcome === 'blocked' &&
        late.out.denial === 'invalid-timezone' &&
        late.requests.length === 0,
    });
  },

  'unacked-page-repages-next-tier-via-voice': async () => {
    const fake = pagingPorts({
      page: (send) =>
        send.transport === 'push' && send.targetRef === ONCALL_A ? 'failed' : 'delivered',
    });
    const policy = pagingPolicy();
    const paged = await startPaging(fake.ports, policy, pageIncident, T_PAGE);
    const early = await onAckTimeout(fake.ports, policy, paged, '2026-09-13T03:09:59Z');
    const next = await onAckTimeout(fake.ports, policy, paged, '2026-09-13T03:10:00Z');
    const [pagedFirst] = paged.timeline;
    const [missed, backup] = next.timeline;
    const dead = pagingPorts({ page: () => 'failed' });
    const unreachable = await startPaging(dead.ports, policy, pageIncident, T_PAGE);
    return all({
      totalFailureOpensVisibleWork: unreachable.visibleWork.some(
        (entry) => entry.kind === 'page-failure' && entry.risk === 'critical',
      ),
      totalFailureReachesLeadership: unreachable.timeline.some(
        (entry) => entry.audience === 'leadership',
      ),
      voiceFallbackOnPushFailure:
        pagedFirst !== undefined && pagedFirst.deliveredVia === 'voice' && paged.primaryPathFailed,
      noRepageBeforeTimer: early === paged,
      failedHandoffVisible:
        missed !== undefined && missed.outcome === 'no-ack' && missed.targetRef === ONCALL_A,
      nextTierPaged:
        backup !== undefined &&
        backup.tierIndex === 1 &&
        backup.targetRef === ONCALL_B &&
        backup.outcome === 'awaiting-ack' &&
        next.currentTier === 1,
      repagedWithinTenMinutes:
        backup !== undefined && Date.parse(backup.pagedAt) - Date.parse(T_PAGE) <= 10 * 60_000,
    });
  },

  // ---- REQ-COMM-005 STOP scope -------------------------------------------
  'marketing-stop-leaves-treatment-sending': async () => {
    const directives = [stop({ purpose: 'marketing' })];
    const care = await drive({ facts: () => ({ directives }) });
    const promo = await drive({
      intent: intentFor({ purpose: 'marketing', idempotencyKey: 'intent:synthetic-promo-001' }),
      facts: () => ({ directives, consentState: consentRow({ purpose: 'marketing' }) }),
    });
    return all({
      treatmentStillSends: care.out.outcome === 'primary' && sentOn(care, 'RAIL-003'),
      marketingSuppressed: promo.out.outcome === 'blocked' && promo.out.denial === 'suppressed',
      marketingNeverReachesRail: promo.requests.length === 0,
      marketingOpensNoCareWork: promo.work.length === 0,
    });
  },

  'stop-effective-between-attempts-blocks-failover': async () => {
    const directives = [stop({ effectiveAt: '2026-09-12T14:00:10Z' })];
    const trace = await drive({
      facts: () => ({ directives }),
      clock: [DAY, '2026-09-12T14:00:30Z'],
      outcomes: { 'RAIL-003': { effectState: 'not-landed', status: 'unavailable' } },
    });
    const [, secondary] = trace.decisions;
    return all({
      primaryAttemptedBeforeStop: sentOn(trace, 'RAIL-003'),
      secondaryBlocked: trace.out.outcome === 'blocked' && trace.out.denial === 'suppressed',
      vendorRetryNeverSupersedes: !sentOn(trace, 'RAIL-004'),
      decidedAtOwnInstant:
        secondary !== undefined &&
        secondary.railId === 'RAIL-004' &&
        secondary.decision.evaluatedAt === '2026-09-12T14:00:30Z',
      evidenceOnWork: trace.work.some((entry) => entry.evidenceRefs.includes('stop:synthetic-001')),
    });
  },

  'stop-zero-grace-at-effective-instant': async () => {
    const facts = baseFacts({ directives: [stop({ effectiveAt: DAY })] });
    const atInstant = preflightAttempt(realDeps, pfInput({ facts, attemptAt: DAY }));
    const before = preflightAttempt(
      realDeps,
      pfInput({ facts, attemptAt: '2026-09-12T13:59:59Z' }),
    );
    // Two conflicting-scope directives at the instant: both are reported; the
    // more restrictive one (all purposes) still wins for a marketing send.
    const layered = preflightAttempt(
      realDeps,
      pfInput({
        intent: intentFor({ purpose: 'marketing' }),
        attemptAt: DAY,
        facts: baseFacts({
          consentState: consentRow({ purpose: 'marketing' }),
          directives: [
            stop({ purpose: 'marketing', directiveId: 'stop:synthetic-marketing' }),
            stop({ effectiveAt: DAY }),
          ],
        }),
      }),
    );
    return all({
      everyMatchingDirectiveReported:
        layered.denial === 'suppressed' &&
        same(layered.suppression?.directiveIds, ['stop:synthetic-001', 'stop:synthetic-marketing']),
      suppressedAtEffectiveInstant:
        atInstant.denial === 'suppressed' &&
        atInstant.suppression !== null &&
        atInstant.suppression.kinds.includes('stop'),
      allowedOneSecondBefore: before.allow && before.denial === null,
    });
  },

  'propagation-cancels-every-queue-and-sweeps-leak': async () => {
    const directive = stop({ purpose: 'marketing' });
    const plan = planSuppressionPropagation(directive, [
      pending('q-list-import', { origin: 'list-import' }),
      pending('q-staff-tag', { rail: 'RAIL-004', origin: 'staff-tag' }),
      pending('q-scheduled', {
        rail: 'local-queue',
        origin: 'scheduled-send',
        scheduledAt: '2026-09-12T13:00:00Z',
      }),
      pending('q-reminder', { purpose: 'treatment' }),
      pending('s-leaked', { rail: 'RAIL-004', state: 'sent', sentAt: '2026-09-12T13:45:00Z' }),
    ]);
    const sweep = sweepPostSuppression(
      [
        sentRecord('s-leaked', {
          purpose: 'marketing',
          rail: 'RAIL-004',
          sentAt: '2026-09-12T13:45:00Z',
        }),
      ],
      [directive],
      '2026-09-13T06:00:00Z',
    );
    const tagged = applyReenableSignal([directive], {
      kind: 'staff-tag',
      tenantId: TENANT,
      evidenceRef: 'evidence:synthetic-tag',
      occurredAt: '2026-09-12T16:00:00Z',
    });
    return all({
      unsentMarketingCancelledEverywhere: same(
        plan.cancelled.map((entry) => entry.intentKey),
        ['q-list-import', 'q-staff-tag', 'q-scheduled'],
      ),
      vendorCancelsForRails: same(
        plan.vendorCancellationRequests.map((entry) => entry.railId),
        ['RAIL-003', 'RAIL-004'],
      ),
      treatmentUntouched: same(plan.untouched, ['q-reminder']),
      sentPreservedForIncident: plan.incidentAssessment.some(
        (entry) => entry.intentKey === 's-leaked' && entry.sentAtOrAfterEffective,
      ),
      leakPreservedWithIncident:
        sweep.leaks.length === 1 &&
        sweep.leaks.every((leak) => leak.preserved) &&
        sweep.incidents.every((incident) => incident.kind === 'suppression-leak-incident'),
      tagCannotOverride: tagged.outcome === 'refused' && tagged.directives.length === 1,
    });
  },

  // ---- REQ-COMM-006 undeliverable SMS ------------------------------------
  'throttled-attempt-retries-same-key-after-hint': async () => {
    const intent = intentFor();
    const trace = await drive({
      secondaryRail: null,
      outcomes: {
        'RAIL-003': { effectState: 'not-landed', status: 'throttled', retryAfterSeconds: 120 },
      },
    });
    const [first] = trace.results;
    const [request] = trace.requests;
    if (first === undefined || request === undefined) return false;
    const decision = nextRetry({
      policy: { maxAttempts: 3, baseSeconds: 30, capSeconds: 600 },
      history: [first],
      lastAttemptAt: DAY,
      expiresAt: null,
    });
    const nextAttemptId = attemptIdFor(intent, 'RAIL-003', 2);
    return all({
      retryNotFailover:
        trace.out.outcome === 'retry' &&
        trace.out.retryAfterSeconds === 120 &&
        !sentOn(trace, 'RAIL-004'),
      oneVisibleSend: trace.requests.length === 1,
      boundedBackoffHonoursHint:
        decision.action === 'retry' &&
        decision.ordinal === 2 &&
        decision.notBefore === '2026-09-12T14:02:00.000Z',
      sameIdempotencyKey:
        (JSON.parse(nextAttemptId) as unknown[])[1] === intent.idempotencyKey &&
        nextAttemptId !== request.attemptId,
    });
  },

  'permanent-rejection-hard-failure-with-carrier-evidence': async () => {
    // A second rail is available, yet a carrier rejection never rotates to it.
    const trace = await drive({
      outcomes: { 'RAIL-003': { effectState: 'not-landed', status: 'rejected' } },
    });
    const [first] = trace.results;
    if (first === undefined) return false;
    const decision = nextRetry({
      policy: { maxAttempts: 5, baseSeconds: 30, capSeconds: 600 },
      history: [first],
      lastAttemptAt: DAY,
      expiresAt: null,
    });
    return all({
      failedNotLooped: trace.out.outcome === 'failed' && trace.states.at(-1) === 'failed',
      rejectionNeverFailsOver: !sentOn(trace, 'RAIL-004'),
      humanTaskWithCarrierEvidence: trace.work.some(
        (entry) =>
          entry.kind === 'hard-failure' &&
          entry.ownerHint === GUIDE &&
          entry.threadId === THREAD &&
          entry.evidenceRefs.includes(first.effectKey),
      ),
      ladderStopsOnPermanent:
        decision.action === 'hard-failure' && decision.reason === 'permanent-failure',
      slaUntouched: !trace.calls.some((call) => /timer|reply_sent|resolved/.test(call)),
    });
  },

  'retry-ladder-bounds': async () => {
    const intent = intentFor();
    const nl = (ordinal: number) =>
      providerResult('RAIL-003', attemptIdFor(intent, 'RAIL-003', ordinal), 'not-landed');
    const policy = { maxAttempts: 3, baseSeconds: 30, capSeconds: 45 };
    const third = nextRetry({
      policy,
      history: [nl(1), nl(2)],
      lastAttemptAt: DAY,
      expiresAt: null,
    });
    const exhausted = nextRetry({
      policy,
      history: [nl(1), nl(2), nl(3)],
      lastAttemptAt: DAY,
      expiresAt: null,
    });
    const expiring = nextRetry({
      policy,
      history: [nl(1)],
      lastAttemptAt: DAY,
      expiresAt: '2026-09-12T14:00:30Z',
    });
    const justInside = nextRetry({
      policy,
      history: [nl(1)],
      lastAttemptAt: DAY,
      expiresAt: '2026-09-12T14:00:31Z',
    });
    return all({
      lastAllowedRetryCapped:
        third.action === 'retry' &&
        third.ordinal === 3 &&
        third.notBefore === '2026-09-12T14:00:45.000Z',
      exhaustedAtMax:
        exhausted.action === 'hard-failure' && exhausted.reason === 'attempts-exhausted',
      expiryAtNotBeforeIsHardFailure:
        expiring.action === 'hard-failure' && expiring.reason === 'intent-expired',
      expiryOneSecondLaterRetries: justInside.action === 'retry',
    });
  },

  'late-delivered-receipt-cancels-fallback': async () => {
    const intent = intentFor();
    const primary = attemptOf(intent, 'RAIL-003', 'not-landed');
    const fallbackId = attemptIdFor(intent, 'RAIL-004', 1);
    const before = viewOf(intent, [primary], [], [fallbackId]);
    const late = viewOf(
      intent,
      [primary],
      [receiptFor(primary, 'delivered', 'rcpt:synthetic-late', '2026-09-12T14:05:00Z')],
      [fallbackId],
    );
    const acceptedOnly = foldAttemptReceipts(attemptOf(intent, 'RAIL-003', 'landed'), []);
    // A restart that finds the intent mid-attempt reconciles; it never re-sends.
    const restart = await drive({ persisted: { created: false, state: 'attempting' } });
    return all({
      restartReconcilesNotResends:
        restart.out.outcome === 'already-persisted' &&
        restart.requests.length === 0 &&
        restart.calls.includes('reconcile:RAIL-003') &&
        restart.work.some((entry) => entry.kind === 'reconciliation'),
      beforeReceiptNothingCancelled:
        before.state === 'failed' && before.cancelAttemptIds.length === 0,
      lateReceiptLands: late.state === 'landed' && same(late.landedAttemptIds, [primary.attemptId]),
      fallbackCancelled: same(late.cancelAttemptIds, [fallbackId]),
      noDuplicateOutreach: !late.duplicateOutreach,
      acceptanceIsNotDelivery: acceptedOnly.delivery === 'accepted',
    });
  },

  // ---- REQ-COMM-007 PHI-free email ---------------------------------------
  'neutral-email-notification-sends-on-esp': async () => {
    const gate = resolveApprovedTemplate([EMAIL_NOTICE], {
      templateRef: EMAIL_NOTICE.templateRef,
      version: 'v1',
      channel: 'email_notification',
      purpose: 'treatment',
      autoAck: false,
    });
    const trace = await drive({
      thread: emailThread,
      intent: emailIntent,
      primaryRail: 'RAIL-009',
      secondaryRail: null,
      facts: () => ({ template: EMAIL_NOTICE, consentState: consentRow({ channel: 'email' }) }),
    });
    const [request] = trace.requests;
    return all({
      neutralTemplatePasses: gate.ok,
      sentOnEsp: trace.out.outcome === 'primary' && sentOn(trace, 'RAIL-009'),
      exactVersion:
        request !== undefined &&
        request.templateRef === EMAIL_NOTICE.templateRef &&
        request.templateVersion === 'v1',
      onlyNeutralFields: EMAIL_NOTICE.mergeFields.every((field) => field.class === 'neutral'),
    });
  },

  'non-neutral-email-field-refused-with-task': async () => {
    const named = approved(
      'template:synthetic-email-named',
      'Hello {{firstName}}, sign in to read your message.',
      {
        channels: ['email_notification'],
        mergeFields: [{ name: 'firstName', class: 'identifying' }],
      },
    );
    const clinical = approved(
      'template:synthetic-email-result',
      'Result: {{resultSummary}}. Sign in.',
      {
        channels: ['email_notification'],
        mergeFields: [{ name: 'resultSummary', class: 'clinical' }],
      },
    );
    const request = {
      version: 'v1',
      channel: 'email_notification',
      purpose: 'treatment',
      autoAck: false,
    } as const;
    const nameGate = resolveApprovedTemplate([named], {
      ...request,
      templateRef: named.templateRef,
    });
    const clinicalGate = resolveApprovedTemplate([clinical], {
      ...request,
      templateRef: clinical.templateRef,
    });
    if (nameGate.ok || clinicalGate.ok) return false;
    const task = templateBlockedWork({
      tenantId: TENANT,
      refusal: nameGate,
      intentKey: 'intent:synthetic-email-named',
      threadId: THREAD,
      subjectRef: PATIENT,
      openedAt: DAY,
      ownerHint: GUIDE,
    });
    return all({
      identifyingFieldRefused: nameGate.reason === 'non-neutral-merge-field-on-email',
      clinicalFieldRefused: clinicalGate.reason === 'clinical-merge-field-on-channel',
      ownerGetsCorrectionTask:
        task.kind === 'template-blocked' &&
        task.ownerHint === GUIDE &&
        task.reason === 'non-neutral-merge-field-on-email',
    });
  },

  'token-and-content-tamper-refused': async () => {
    const request = {
      templateRef: EMAIL_NOTICE.templateRef,
      version: 'v1',
      channel: 'email_notification',
      purpose: 'treatment',
      autoAck: false,
    } as const;
    const undeclared = approved(EMAIL_NOTICE.templateRef, 'Sign in to read about {{diagnosis}}.', {
      channels: ['email_notification'],
    });
    const altered: ApprovedTemplate = { ...EMAIL_NOTICE, content: `${EMAIL_NOTICE.content} ` };
    const tokenGate = resolveApprovedTemplate([undeclared], request);
    const alteredGate = resolveApprovedTemplate([altered], request);
    const exactGate = resolveApprovedTemplate([EMAIL_NOTICE], request);
    return all({
      undeclaredTokenRefused: !tokenGate.ok && tokenGate.reason === 'undeclared-merge-field',
      oneByteAlterationRefused:
        !alteredGate.ok && alteredGate.reason === 'template-content-altered',
      exactApprovedPasses: exactGate.ok,
    });
  },

  'neutral-version-supersedes-unsafe-email-template': async () => {
    const ref = 'template:synthetic-email-greeting';
    const unsafe = approved(ref, 'Hello {{firstName}}, sign in to read your message.', {
      channels: ['email_notification'],
      purposes: ['treatment'],
      mergeFields: [{ name: 'firstName', class: 'identifying' }],
    });
    const neutral = approved(
      ref,
      'You have a new secure message. Sign in to the portal to read it.',
      {
        version: 'v2',
        channels: ['email_notification'],
        purposes: ['treatment'],
      },
    );
    const registry = publishTemplateVersion([unsafe], neutral, APPROVALS);
    const request = {
      templateRef: ref,
      channel: 'email_notification',
      purpose: 'treatment',
      autoAck: false,
    } as const;
    const v1 = resolveApprovedTemplate(registry, { ...request, version: 'v1' });
    const v2 = resolveApprovedTemplate(registry, { ...request, version: 'v2' });
    const trace = await drive({
      thread: emailThread,
      intent: { ...emailIntent, templateRef: ref, templateVersion: 'v2' },
      primaryRail: 'RAIL-009',
      secondaryRail: null,
      facts: () => ({ template: neutral, consentState: consentRow({ channel: 'email' }) }),
    });
    return all({
      priorKeptAsSuperseded: registry.some(
        (entry) =>
          entry.version === 'v1' &&
          entry.state === 'superseded' &&
          entry.content === unsafe.content,
      ),
      priorNoLongerUsable: !v1.ok && v1.reason === 'template-not-approved',
      correctedVersionPasses: v2.ok,
      correctedVersionSends: trace.out.outcome === 'primary',
    });
  },

  // ---- REQ-COMM-010 proxy -----------------------------------------------
  'in-scope-proxy-attributed-and-reply-allowed': async () => {
    const decision = routeInboundV2(
      inbound({
        ...caregiverSender,
        proxy: proxyClaim(),
        messageScope: 'scheduling',
        afterHours: false,
      }),
    );
    const reply = checkProxyReplyScope({
      tenantId: TENANT,
      threadId: THREAD,
      subjectPersonRef: PATIENT,
      audience: { kind: 'proxy', actorRef: CAREGIVER },
      proxyAuthority: proxyAuthority(),
      replyPurpose: 'operations',
      contentClass: 'scheduling',
      evaluatedAt: DAY,
    });
    return all({
      proxyAttribution:
        decision.attribution === 'proxy' && same(decision.proxyFlags, ['proxy-authored']),
      subjectAndActorDistinct: decision.subjectRef === PATIENT && decision.actorRef === CAREGIVER,
      relationshipAndAuthorityRecorded:
        decision.proxyRelationship === 'caregiver' &&
        decision.proxyAuthorityRef === 'proxy-authority:synthetic-1',
      routedToPatientContext: decision.attachToSubjectRef === PATIENT && !decision.detailBlocked,
      accessNeverWidened: decision.accessWidened === false,
      replyInScopeAllowed: reply.outcome === 'allow',
    });
  },

  'revoked-proxy-blocks-detail-and-alerts-team': async () => {
    const decision = routeInboundV2(
      inbound({ ...caregiverSender, proxy: proxyClaim({ status: 'revoked' }) }),
    );
    const reply = checkProxyReplyScope({
      tenantId: TENANT,
      threadId: THREAD,
      subjectPersonRef: PATIENT,
      audience: { kind: 'proxy', actorRef: CAREGIVER },
      proxyAuthority: proxyAuthority({ revokedAt: '2026-09-12T12:00:00Z' }),
      replyPurpose: 'operations',
      contentClass: 'scheduling',
      evaluatedAt: DAY,
    });
    return all({
      detailBlocked:
        decision.detailBlocked && decision.proxyFlags.includes('proxy-authority-revoked'),
      reverificationRouted:
        decision.identityPosture === 'reverification-required' &&
        decision.visibleWork.some((entry) => entry.kind === 'identity-reverification'),
      replyBlocked: reply.outcome === 'blocked-detail' && reply.reason === 'proxy-revoked',
      careTeamAlerted:
        reply.outcome === 'blocked-detail' &&
        reply.careTeamAlert &&
        reply.reverification.kind === 'identity-reverification',
    });
  },

  'out-of-scope-urgent-escalates-and-expiry-instant': async () => {
    const decision = routeInboundV2(
      inbound({
        ...caregiverSender,
        proxy: proxyClaim(),
        messageScope: 'clinical',
        afterHours: false,
        urgency: {
          level: 'urgent',
          rulesetVersion: 'urgency-ruleset-synthetic-v1',
          source: 'keyword-screen',
        },
      }),
    );
    const replyAt = (evaluatedAt: string) =>
      checkProxyReplyScope({
        tenantId: TENANT,
        threadId: THREAD,
        subjectPersonRef: PATIENT,
        audience: { kind: 'proxy', actorRef: CAREGIVER },
        proxyAuthority: proxyAuthority({ expiresAt: DAY }),
        replyPurpose: 'operations',
        contentClass: 'scheduling',
        evaluatedAt,
      });
    const atExpiry = replyAt(DAY);
    const before = replyAt('2026-09-12T13:59:59Z');
    return all({
      scopeFlagged: decision.proxyFlags.includes('out-of-proxy-scope'),
      clinicalEscalation: decision.clinicalEscalation && decision.escalation === 'urgent-queue',
      accessNotWidened: decision.accessWidened === false,
      expiredAtInstant:
        atExpiry.outcome === 'blocked-detail' && atExpiry.reason === 'proxy-expired',
      validOneSecondBefore: before.outcome === 'allow',
    });
  },

  'unverified-caregiver-number-held-then-linked': async () => {
    const decision = routeInboundV2(
      inbound({ personMatches: [], endpointOwnership: null, proxy: proxyClaim() }),
    );
    const link = linkCertifiedMatch(
      decision,
      {
        personRef: CAREGIVER,
        certifiedBy: GUIDE,
        certifiedAt: '2026-09-13T13:00:00Z',
        evidenceRef: 'evidence:synthetic-callback-verification',
        authorityEpoch: 2,
      },
      2,
    );
    return all({
      heldForVerification:
        decision.proxyFlags.includes('proxy-sender-unverified') &&
        decision.detailBlocked &&
        decision.attachToSubjectRef === null,
      subjectAndActorRecorded: decision.subjectRef === PATIENT && decision.actorRef === CAREGIVER,
      ownedVerificationWork:
        decision.workItemOpen !== null &&
        decision.visibleWork.some((entry) => entry.kind === 'identity-reverification'),
      linkedProspectively:
        link.rewritesOriginal === false &&
        link.originalPosture === decision.identityPosture &&
        link.effectiveFrom === '2026-09-13T13:00:00Z',
    });
  },

  // ---- REQ-COMM-011 unsafe name/destination ------------------------------
  'safety-report-suppresses-send-before-rail': async () => {
    const directive = unsafeContact();
    const trace = await drive({ facts: () => ({ directives: [directive] }) });
    const [decision] = trace.decisions;
    const otherPath = evaluateSuppression(
      {
        tenantId: TENANT,
        personRef: PATIENT,
        endpointRef: PORTAL,
        channel: 'secure_portal',
        purpose: 'treatment',
        urgency: 'routine',
        attemptAt: DAY,
      },
      [directive],
    );
    return all({
      suppressedImmediately: trace.out.outcome === 'blocked' && trace.out.denial === 'suppressed',
      noProviderCall: trace.requests.length === 0,
      unsafeContactReported:
        decision !== undefined &&
        decision.decision.suppression !== null &&
        decision.decision.suppression.kinds.includes('unsafe-contact'),
      careWorkStaysVisible: trace.work.some(
        (entry) =>
          entry.kind === 'consent-gap-outreach' &&
          entry.evidenceRefs.includes('unsafe:synthetic-001'),
      ),
      scopedToCombination: !otherPath.suppressed,
    });
  },

  'household-guarantor-prior-proxy-cannot-override': async () => {
    const decision = evaluateFallbackContact(
      fallbackInput({
        trigger: 'unsafe-destination',
        failedEndpointRef: MOBILE,
        directives: [unsafeContact({ endpointRef: null, channel: 'all' })],
        candidates: [
          candidate('person:synthetic-household-001', 'household', {
            claimedBasis: ['household-relationship'],
          }),
          candidate('person:synthetic-guarantor-001', 'guarantor', {
            guarantorScope: 'financial-and-scheduling',
            claimedBasis: ['guarantor-status'],
          }),
          candidate(CAREGIVER, 'proxy', {
            claimedBasis: ['prior-proxy'],
            proxyAuthority: proxyAuthority({
              purposes: ['treatment'],
              contentClasses: ['clinical'],
            }),
          }),
        ],
      }),
    );
    return all({
      noFallbackPermitted: decision.outcome === 'contact-recovery',
      everyOverrideRefused:
        decision.rejected.length === 3 &&
        decision.rejected.every((entry) => entry.reason === 'safe-contact-restriction'),
    });
  },

  'urgent-without-safe-channel-goes-clinician-led': async () => {
    const urgent = evaluateFallbackContact(
      fallbackInput({
        trigger: 'unsafe-destination',
        failedEndpointRef: MOBILE,
        urgency: 'urgent',
      }),
    );
    const routine = evaluateFallbackContact(
      fallbackInput({ trigger: 'unsafe-destination', failedEndpointRef: MOBILE }),
    );
    return all({
      urgentClinicianLed:
        urgent.outcome === 'contact-recovery' &&
        urgent.work.ownerHint === 'clinician-led-contact-planning' &&
        urgent.work.risk === 'urgent',
      routineStaffRecovery:
        routine.outcome === 'contact-recovery' &&
        routine.work.ownerHint === 'authorized-staff' &&
        routine.work.risk === 'elevated',
    });
  },

  'held-sent-assessed-then-safe-resume': async () => {
    const directive = unsafeContact();
    const plan = planSuppressionPropagation(directive, [
      pending('q-held', { purpose: 'treatment' }),
      pending('s-sent', {
        purpose: 'treatment',
        rail: 'RAIL-004',
        state: 'sent',
        sentAt: '2026-09-12T13:40:00Z',
      }),
      pending('a-inflight', { purpose: 'treatment', state: 'attempting' }),
    ]);
    const resumed = evaluateFallbackContact(
      fallbackInput({
        trigger: 'unsafe-destination',
        failedEndpointRef: MOBILE,
        directives: [directive],
        candidates: [
          candidate(PATIENT, 'self', { endpointRef: EMAIL, consented: false }),
          candidate(PATIENT, 'self', { endpointRef: PORTAL, channel: 'secure_portal' }),
        ],
      }),
    );
    return all({
      unsentHeld: same(
        plan.cancelled.map((entry) => entry.intentKey),
        ['q-held'],
      ),
      sentIdentifiedForIncident: plan.incidentAssessment.some(
        (entry) => entry.intentKey === 's-sent' && entry.sentAtOrAfterEffective,
      ),
      inFlightReconciled: plan.reconciliation.some((entry) => entry.intentKey === 'a-inflight'),
      resumesOnlyWhereConsented:
        resumed.outcome === 'fallback-permitted' &&
        resumed.endpointRef === PORTAL &&
        resumed.authority === 'verified-self-endpoint' &&
        same(
          resumed.rejected.map((entry) => entry.reason),
          ['no-consent'],
        ),
    });
  },

  // ---- REQ-COMM-013 recycled mobile number -------------------------------
  'wrong-person-report-freezes-cancels-and-preserves': async () => {
    const report: WrongPersonReport = {
      tenantId: TENANT,
      directiveId: 'freeze:synthetic-001',
      endpointRef: MOBILE,
      personRef: PATIENT,
      threadId: THREAD,
      reportedBy: GUIDE,
      reportSource: 'recipient',
      reportedAt: STOP_AT,
      evidence: {
        carrierEvidenceRefs: ['carrier:synthetic-001'],
        sentContentRefs: ['content:synthetic-sent-001'],
        receiptRefs: ['receipt:synthetic-001'],
        accessLinkRefs: ['link:synthetic-001'],
        recipientResponseRefs: ['content:synthetic-reply-001'],
        windowStart: '2026-09-12T10:00:00Z',
        windowEnd: '2026-09-12T13:00:00Z',
      },
    };
    const containment = reportWrongPerson(report, [
      pending('q-retry', { purpose: 'treatment', origin: 'vendor-retry' }),
      pending('q-campaign', { rail: 'RAIL-004', origin: 'scheduled-send' }),
      pending('q-unmatched', { personRef: null, purpose: 'operations' }),
    ]);
    const trace = await drive({ facts: () => ({ directives: [containment.directive] }) });
    return all({
      retriesAndCampaignsCancelled: same(
        containment.siblingHold.cancelled.map((entry) => entry.intentKey),
        ['q-retry', 'q-campaign'],
      ),
      unmatchedHeldToo: same(containment.heldUnmatchedIntentKeys, ['q-unmatched']),
      evidencePreserved:
        containment.preservedEvidence.preserved &&
        containment.preservedEvidence.accessLinkRefs.includes('link:synthetic-001'),
      privacyReview:
        containment.privacyEvaluation.kind === 'privacy-evaluation' &&
        containment.privacyEvaluation.risk === 'critical' &&
        containment.breachIntake.adjudicated === false,
      outboundStopsImmediately:
        trace.out.outcome === 'blocked' &&
        trace.out.denial === 'suppressed' &&
        trace.requests.length === 0,
    });
  },

  'stop-reply-and-staff-shortcuts-never-rebind': async () => {
    const recycled = handleNewOwnershipSignal(ownershipSignal());
    const bind = (path: 'stop-reply' | 'number-reassignment') =>
      bindRecycledEndpoint({
        tenantId: TENANT,
        endpointRef: MOBILE,
        candidatePersonRef: NEW_HOLDER,
        path,
        evidenceRef: 'evidence:synthetic-reply',
        verifiedAt: '2026-09-12T15:00:00Z',
        newConsentRef: 'consent:synthetic-new-holder',
        directives: [recycled.directive],
      });
    const replyStop = stopFromEndpointReply({
      tenantId: TENANT,
      directiveId: 'stop:synthetic-endpoint-reply',
      endpointRef: MOBILE,
      channel: 'sms',
      purpose: 'all',
      receivedAt: '2026-09-12T15:00:00Z',
      evidenceRef: 'evidence:synthetic-stop-reply',
      policyVersion: 'stop-policy-synthetic-v1',
      candidatePersonRefs: [PATIENT, NEW_HOLDER],
    });
    const suppresses = (personRef: string) =>
      evaluateSuppression(
        {
          tenantId: TENANT,
          personRef,
          endpointRef: MOBILE,
          channel: 'sms',
          purpose: 'treatment',
          urgency: 'routine',
          attemptAt: '2026-09-12T15:00:00Z',
        },
        [replyStop.directive],
      ).suppressed;
    const reply = bind('stop-reply');
    const reassign = bind('number-reassignment');
    return all({
      replyDoesNotProveIdentity:
        reply.outcome === 'refused' && reply.reason === 'reply-does-not-prove-identity',
      staffReassignRefused:
        reassign.outcome === 'refused' && reassign.reason === 'staff-override-not-permitted',
      stopIsEndpointScoped:
        replyStop.provesIdentity === false && replyStop.directive.personRef === null,
      stopBlocksEveryCandidate: suppresses(PATIENT) && suppresses(NEW_HOLDER),
    });
  },

  'independent-verification-not-before-signal': async () => {
    const recycled = handleNewOwnershipSignal(ownershipSignal());
    const bind = (verifiedAt: string, newConsentRef: string | null, evidenceRef: string | null) =>
      bindRecycledEndpoint({
        tenantId: TENANT,
        endpointRef: MOBILE,
        candidatePersonRef: NEW_HOLDER,
        path: 'independent-verification',
        evidenceRef,
        verifiedAt,
        newConsentRef,
        directives: [recycled.directive],
      });
    const early = bind(
      '2026-09-12T13:29:59Z',
      'consent:synthetic-new-holder',
      'evidence:synthetic-id-check',
    );
    const noConsent = bind(STOP_AT, null, 'evidence:synthetic-id-check');
    const noEvidence = bind(STOP_AT, 'consent:synthetic-new-holder', null);
    const bound = bind(STOP_AT, 'consent:synthetic-new-holder', 'evidence:synthetic-id-check');
    return all({
      verificationBeforeSignalRefused:
        early.outcome === 'refused' && early.reason === 'verification-precedes-signal',
      newConsentRequired:
        noConsent.outcome === 'refused' && noConsent.reason === 'new-consent-required',
      independentEvidenceRequired:
        noEvidence.outcome === 'refused' && noEvidence.reason === 'independent-evidence-required',
      bindsAtSignalInstant:
        bound.outcome === 'bound' &&
        same(bound.resolvesDirectiveIds, ['recycled:synthetic-001']) &&
        bound.priorHistoryExposed === false,
    });
  },

  'severed-number-quarantines-inbound-and-blocks-old-intent': async () => {
    const recycled = handleNewOwnershipSignal(ownershipSignal());
    const severed = severRecycledEndpoint(baseThread, recycled.directive.evidenceRef);
    const decision = routeInboundV2(
      inbound({
        authorityEpoch: recycled.severance.nextAuthorityEpoch,
        providerEventKey: 'evt:synthetic-new-holder',
      }),
    );
    const old = await drive({
      thread: severed,
      facts: () => ({ directives: [recycled.directive] }),
    });
    return all({
      continuitySevered:
        recycled.severance.continuitySevered &&
        recycled.severance.priorHistoryExposedToNewHolder === false &&
        severed.authorityEpoch === 3 &&
        severed.personRef === null,
      newHolderQuarantined:
        decision.identityPosture === 'reverification-required' &&
        decision.quarantineReason === 'endpoint-epoch-stale' &&
        decision.attachToSubjectRef === null,
      queueTimerRunning:
        decision.workItemOpen !== null &&
        decision.timerEvents.some((event) => event.eventType === 'timer_started'),
      oldIntentBlocked:
        old.out.outcome === 'blocked' &&
        old.out.denial === 'thread-authority-mismatch' &&
        old.requests.length === 0,
      reverificationWork: old.work.some((entry) => entry.kind === 'identity-reverification'),
    });
  },

  // ---- REQ-COMM-014 quiet hours before expiry ----------------------------
  'quiet-hours-defers-to-next-open-with-policy': async () => {
    const trace = await drive({ clock: [NIGHT] });
    const [first] = trace.decisions;
    return all({
      deferredToEarliestAllowed:
        trace.out.outcome === 'deferred' && trace.out.nextOpenAt === REOPEN,
      noProviderCall: trace.requests.length === 0,
      noWorkNoClock: trace.work.length === 0 && same(trace.states, ['deferred']),
      policyVersionRecorded:
        first !== undefined &&
        first.decision.window !== null &&
        first.decision.window.policyVersion === QUIET_HOURS_POLICY_VERSION &&
        first.decision.window.localHour === 21,
    });
  },

  'expiry-before-reopen-opens-owned-work': async () => {
    const trace = await drive({
      intent: intentFor({ expiresAt: '2026-09-13T11:00:00Z' }),
      clock: [NIGHT],
    });
    const stale = await drive({ intent: intentFor({ expiresAt: DAY }), clock: [DAY] });
    const window = trace.decisions[0]?.decision.window ?? null;
    if (window === null) return false;
    const owned = quietHoursExpiryWork({
      tenantId: TENANT,
      threadId: THREAD,
      subjectRef: PATIENT,
      intentKey: 'intent:synthetic-001',
      decision: window,
      openedAt: NIGHT,
      ownerRef: GUIDE,
      evidenceRefs: [],
    });
    return all({
      notSentStale:
        trace.out.outcome === 'blocked' &&
        trace.out.denial === 'expired-before-open' &&
        trace.requests.length === 0,
      namedOwnerTask: trace.work.some(
        (entry) => entry.kind === 'quiet-hours-expiry' && entry.ownerHint === GUIDE,
      ),
      alternateChannelTask: owned.kind === 'quiet-hours-expiry' && owned.ownerHint === GUIDE,
      expiredContentNeverSent: stale.out.denial === 'intent-expired' && stale.requests.length === 0,
    });
  },

  'send-window-minute-edges': async () => {
    const at = (instant: string, expiresAt: string | null = null) =>
      drive({ intent: intentFor({ expiresAt }), clock: [instant] });
    const beforeOpen = await at('2026-09-12T11:59:00Z');
    const atOpen = await at('2026-09-12T12:00:00Z');
    const beforeClose = await at('2026-09-13T00:59:00Z');
    const atClose = await at('2026-09-13T01:00:00Z');
    const expiresAtOpen = await at('2026-09-12T11:59:00Z', '2026-09-12T12:00:00Z');
    const expiresAfterOpen = await at('2026-09-12T11:59:00Z', '2026-09-12T12:00:01Z');
    return all({
      minute0759Deferred:
        beforeOpen.out.outcome === 'deferred' &&
        beforeOpen.out.nextOpenAt === '2026-09-12T12:00:00Z',
      minute0800Sends: atOpen.out.outcome === 'primary',
      minute2059Sends: beforeClose.out.outcome === 'primary',
      minute2100Deferred: atClose.out.outcome === 'deferred' && atClose.out.nextOpenAt === REOPEN,
      expiryAtOpenMinuteIsExpired: expiresAtOpen.out.denial === 'expired-before-open',
      expiryAfterOpenStillDefers: expiresAfterOpen.out.outcome === 'deferred',
    });
  },

  'deferred-intent-resumes-once-at-reopen': async () => {
    const first = await drive({ clock: [NIGHT] });
    const reopen = first.out.nextOpenAt;
    if (reopen === null) return false;
    const resumed = await drive({
      persisted: { created: false, state: 'deferred' },
      clock: [reopen],
    });
    const replay = await drive({ persisted: { created: false, state: 'landed' }, clock: [reopen] });
    const [request] = resumed.requests;
    return all({
      deferredFirst: first.out.outcome === 'deferred',
      resumedAtReopen:
        resumed.out.outcome === 'primary' &&
        request !== undefined &&
        request.requestedAt === REOPEN,
      sameAttemptIdentity:
        request !== undefined && request.attemptId === attemptIdFor(intentFor(), 'RAIL-003', 1),
      replayMakesNoSecondEffect:
        replay.out.outcome === 'already-persisted' && replay.requests.length === 0,
    });
  },

  // ---- REQ-COMM-017 household fallback after bounce ----------------------
  'esp-bounce-folds-then-self-endpoint-permitted': async () => {
    const attempt = attemptOf(emailIntent, 'RAIL-009', 'landed');
    const view = foldAttemptReceipts(attempt, [
      receiptFor(attempt, 'bounced', 'rcpt:synthetic-bounce', '2026-09-12T14:01:00Z'),
    ]);
    const decision = evaluateFallbackContact(
      fallbackInput({
        contentClass: 'scheduling',
        purpose: 'operations',
        candidates: [
          candidate('person:synthetic-household-001', 'household', {
            claimedBasis: ['shared-address'],
          }),
          candidate(PATIENT, 'self', { endpointRef: PORTAL, channel: 'secure_portal' }),
        ],
      }),
    );
    return all({
      bounceFolded: view.bounced && view.delivery === 'failed' && view.effectState === 'not-landed',
      selfEndpointPermitted:
        decision.outcome === 'fallback-permitted' &&
        decision.endpointRef === PORTAL &&
        decision.authority === 'verified-self-endpoint',
      householdRejected:
        decision.outcome === 'fallback-permitted' &&
        same(decision.rejected, [
          { candidateRef: 'person:synthetic-household-001', reason: 'relationship-not-authority' },
        ]),
    });
  },

  'financial-only-guarantor-unavailable-for-clinical': async () => {
    const decision = evaluateFallbackContact(
      fallbackInput({
        candidates: [
          candidate('person:synthetic-guarantor-001', 'guarantor', {
            guarantorScope: 'financial-only',
            claimedBasis: ['guarantor-status', 'prior-payment'],
          }),
          candidate('person:synthetic-household-001', 'household', {
            claimedBasis: ['household-relationship', 'shared-address'],
          }),
        ],
      }),
    );
    return all({
      noClinicalFallback: decision.outcome === 'contact-recovery',
      reasonsRecorded: same(
        decision.rejected.map((entry) => entry.reason),
        ['guarantor-financial-only', 'relationship-not-authority'],
      ),
      staffRecoveryTask:
        decision.outcome === 'contact-recovery' &&
        decision.work.kind === 'contact-recovery' &&
        decision.work.ownerHint === 'authorized-staff',
    });
  },

  'proxy-expiry-instant-and-financial-scope': async () => {
    const proxyAt = (evaluatedAt: string) =>
      evaluateFallbackContact(
        fallbackInput({
          contentClass: 'scheduling',
          purpose: 'operations',
          evaluatedAt,
          candidates: [
            candidate(CAREGIVER, 'proxy', { proxyAuthority: proxyAuthority({ expiresAt: DAY }) }),
          ],
        }),
      );
    const atExpiry = proxyAt(DAY);
    const before = proxyAt('2026-09-12T13:59:59Z');
    const financial = evaluateFallbackContact(
      fallbackInput({
        contentClass: 'financial',
        purpose: 'payment',
        candidates: [
          candidate('person:synthetic-guarantor-001', 'guarantor', {
            guarantorScope: 'financial-only',
          }),
        ],
      }),
    );
    return all({
      proxyExpiredAtInstant:
        atExpiry.outcome === 'contact-recovery' &&
        same(
          atExpiry.rejected.map((entry) => entry.reason),
          ['proxy-expired'],
        ),
      proxyValidOneSecondBefore:
        before.outcome === 'fallback-permitted' && before.authority === 'current-proxy-authority',
      guarantorOnlyForFinancial:
        financial.outcome === 'fallback-permitted' && financial.authority === 'financial-guarantor',
    });
  },

  'new-endpoint-reevaluates-pending-without-stale-phi': async () => {
    const dispositions = reevaluatePendingOnNewEndpoint({
      newEndpointRef: PORTAL,
      verifiedAt: DAY,
      pending: [
        {
          notificationRef: 'n-stale',
          payloadRef: 'payload:synthetic-stale',
          contentClass: 'scheduling',
          containsPhi: false,
          createdAt: '2026-09-10T00:00:00Z',
          relevantUntil: DAY,
        },
        {
          notificationRef: 'n-phi',
          payloadRef: 'payload:synthetic-phi',
          contentClass: 'clinical',
          containsPhi: true,
          createdAt: '2026-09-11T00:00:00Z',
          relevantUntil: null,
        },
        {
          notificationRef: 'n-neutral',
          payloadRef: 'payload:synthetic-neutral',
          contentClass: 'neutral-notification',
          containsPhi: false,
          createdAt: '2026-09-11T00:00:00Z',
          relevantUntil: '2026-09-20T00:00:00Z',
        },
      ],
    });
    return all({
      staleRetired: same(dispositions[0], {
        notificationRef: 'n-stale',
        action: 'retire-stale',
        forwardsOriginalPayload: false,
      }),
      phiReissuedNeutral:
        dispositions[1]?.action === 'reissue-as-neutral-notification' &&
        dispositions[1].forwardsOriginalPayload === false,
      neutralDelivered:
        dispositions[2]?.action === 'deliver-to-new-endpoint' &&
        dispositions[2].forwardsOriginalPayload,
    });
  },

  // ---- REQ-COMM-022 revocation propagation -------------------------------
  'one-directive-blocks-every-send-path': async () => {
    const revocation = stop({ channel: 'all', purpose: 'all' });
    const facts = () => ({ directives: [revocation], consentState: consentRow() });
    const railA = await drive({ facts, secondaryRail: null });
    const railB = await drive({ facts, primaryRail: 'RAIL-004', secondaryRail: null });
    const email = await drive({
      thread: emailThread,
      intent: emailIntent,
      primaryRail: 'RAIL-009',
      secondaryRail: null,
      facts: () => ({
        directives: [revocation],
        template: EMAIL_NOTICE,
        consentState: consentRow({ channel: 'email' }),
      }),
    });
    return all({
      cpaasABlocked: railA.out.denial === 'suppressed' && railA.requests.length === 0,
      cpaasBBlocked: railB.out.denial === 'suppressed' && railB.requests.length === 0,
      espBlocked: email.out.denial === 'suppressed' && email.requests.length === 0,
      sameLedgerDirective: [railA, railB, email].every((trace) =>
        trace.decisions.every((entry) =>
          same(entry.decision.suppression?.directiveIds, ['stop:synthetic-001']),
        ),
      ),
    });
  },

  'ambiguous-stop-blocks-all-but-urgent-care': async () => {
    const ambiguous = stop({ purpose: 'all-non-essential' });
    const check = (purpose: SendPurpose, directive: StopDirective = ambiguous) =>
      evaluateSuppression(
        {
          tenantId: TENANT,
          personRef: PATIENT,
          endpointRef: MOBILE,
          channel: 'sms',
          purpose,
          urgency: 'routine',
          attemptAt: DAY,
        },
        [directive],
      ).suppressed;
    const routineCare = await drive({ facts: () => ({ directives: [ambiguous] }) });
    const urgentCare = await drive({
      intent: intentFor({ urgency: 'urgent', idempotencyKey: 'intent:synthetic-urgent' }),
      facts: () => ({ directives: [ambiguous] }),
    });
    return all({
      routineTreatmentBlocked:
        routineCare.out.denial === 'suppressed' && routineCare.requests.length === 0,
      operationsAndMarketingBlocked: check('operations') && check('marketing'),
      urgentTreatmentStillSends: urgentCare.out.outcome === 'primary',
      explicitMarketingStopIsPrecise:
        !check('treatment', stop({ purpose: 'marketing' })) &&
        check('marketing', stop({ purpose: 'marketing' })),
    });
  },

  'queued-after-revocation-cancelled-scope-precise': async () => {
    const plan = planSuppressionPropagation(stop({ purpose: 'marketing' }), [
      pending('q-marketing', { scheduledAt: '2026-09-12T15:00:00Z' }),
      pending('q-reminder', { purpose: 'treatment' }),
      pending('s-before', { state: 'sent', sentAt: '2026-09-12T13:29:59Z' }),
      pending('s-at', { state: 'sent', sentAt: STOP_AT }),
    ]);
    return all({
      queuedMarketingCancelled: same(
        plan.cancelled.map((entry) => entry.intentKey),
        ['q-marketing'],
      ),
      reminderNotRevoked: same(plan.untouched, ['q-reminder']),
      sentBeforeRevocationNotALeak: plan.incidentAssessment.some(
        (entry) => entry.intentKey === 's-before' && !entry.sentAtOrAfterEffective,
      ),
      sentAtRevocationIsALeak: plan.incidentAssessment.some(
        (entry) => entry.intentKey === 's-at' && entry.sentAtOrAfterEffective,
      ),
    });
  },

  'propagation-replay-idempotent-and-as-of-consistent': async () => {
    const revocation = stop({ channel: 'all', purpose: 'all' });
    const queue = [
      pending('q-a', { purpose: 'treatment' }),
      pending('q-b', { rail: 'RAIL-004', purpose: 'operations' }),
      pending('q-esp', { rail: 'RAIL-009', channel: 'email_notification', endpointRef: EMAIL }),
      pending('q-local', { rail: 'local-queue' }),
      pending('a-inflight', { state: 'attempting' }),
    ];
    const first = planSuppressionPropagation(revocation, queue);
    const replay = planSuppressionPropagation(revocation, queue);
    const asOf = (attemptAt: string) =>
      (['sms', 'email_notification', 'secure_portal', 'webchat'] as const).map(
        (channel) =>
          evaluateSuppression(
            {
              tenantId: TENANT,
              personRef: PATIENT,
              endpointRef: MOBILE,
              channel,
              purpose: 'treatment',
              urgency: 'routine',
              attemptAt,
            },
            [revocation],
          ).suppressed,
      );
    return all({
      replayIdentical: same(first, replay),
      everyRailRequested: same(
        [...new Set(first.vendorCancellationRequests.map((entry) => entry.railId))].sort(),
        ['RAIL-003', 'RAIL-004', 'RAIL-009'],
      ),
      inFlightReconciled:
        first.reconciliation.some((entry) => entry.intentKey === 'a-inflight') &&
        first.vendorCancellationRequests.some(
          (entry) => entry.intentKey === 'a-inflight' && entry.request === 'cancel-in-flight',
        ),
      consistentBeforeAsOf: asOf('2026-09-12T13:29:59Z').every((suppressed) => !suppressed),
      consistentAtAsOf: asOf(STOP_AT).every((suppressed) => suppressed),
    });
  },

  // ---- REQ-COMM-023 mid-thread STOP with open clinical matter ------------
  'stop-halts-text-and-continues-care-by-voice': async () => {
    const textStop = stop({ channel: 'sms' });
    const switchInput: StopChannelSwitchInput = {
      tenantId: TENANT,
      threadId: THREAD,
      personRef: PATIENT,
      matterRef: 'matter:synthetic-001',
      stop: textStop,
      urgency: 'routine',
      stopConfirmationsSent: 0,
      confirmationPermitted: true,
      candidates: [
        { channel: 'voice', endpointRef: MOBILE, consented: true, available: true },
        { channel: 'secure_portal', endpointRef: PORTAL, consented: true, available: true },
      ],
      directives: [],
      detectedAt: STOP_AT,
      continueWithinMinutes: 60,
      ownerHint: GUIDE,
    };
    const plan = planStopChannelSwitch(switchInput);
    const text = await drive({ facts: () => ({ directives: [textStop] }) });
    return all({
      textingHalted: text.out.denial === 'suppressed' && text.requests.length === 0,
      careContinuesByVoice:
        plan.continuation !== null &&
        plan.continuation.channel === 'voice' &&
        plan.continuation.dueAt === '2026-09-12T14:30:00.000Z' &&
        plan.continuation.ownerHint === GUIDE,
      loggedAgainstMatter:
        plan.matterLog !== null &&
        plan.matterLog.event === 'continued-via-allowed-channel' &&
        plan.matterLog.stopDirectiveId === textStop.directiveId,
      careWorkNotSilentlyClosed: text.work.some((entry) => entry.kind === 'consent-gap-outreach'),
    });
  },

  'no-reachable-channel-escalates-not-dropped': async () => {
    const plan = planStopChannelSwitch({
      tenantId: TENANT,
      threadId: THREAD,
      personRef: PATIENT,
      matterRef: 'matter:synthetic-001',
      stop: stop({ channel: 'sms' }),
      urgency: 'routine',
      stopConfirmationsSent: 0,
      confirmationPermitted: true,
      candidates: [
        { channel: 'voice', endpointRef: MOBILE, consented: false, available: true },
        { channel: 'email_notification', endpointRef: EMAIL, consented: true, available: false },
      ],
      directives: [],
      detectedAt: STOP_AT,
      continueWithinMinutes: 60,
      ownerHint: GUIDE,
    });
    return all({
      noContinuationForced: plan.continuation === null,
      escalatedForReview:
        plan.escalation !== null &&
        plan.escalation.kind === 'no-reachable-channel' &&
        plan.escalation.ownerHint === 'practice-manager-physician-review' &&
        plan.escalation.risk === 'urgent',
      matterLogged: plan.matterLog !== null && plan.matterLog.event === 'no-reachable-channel',
    });
  },

  'single-confirmation-and-stop-scope-edge': async () => {
    const plan = (
      stopConfirmationsSent: number,
      confirmationPermitted: boolean,
      channel: 'sms' | 'all',
    ) =>
      planStopChannelSwitch({
        tenantId: TENANT,
        threadId: THREAD,
        personRef: PATIENT,
        matterRef: 'matter:synthetic-001',
        stop: stop({ channel }),
        urgency: 'routine',
        stopConfirmationsSent,
        confirmationPermitted,
        candidates: [
          { channel: 'voice', endpointRef: MOBILE, consented: true, available: false },
          { channel: 'secure_portal', endpointRef: PORTAL, consented: true, available: true },
        ],
        directives: [],
        detectedAt: STOP_AT,
        continueWithinMinutes: 30,
        ownerHint: GUIDE,
      });
    const firstConfirm = plan(0, true, 'sms');
    const secondConfirm = plan(1, true, 'sms');
    const notPermitted = plan(0, false, 'sms');
    const stopAll = plan(0, true, 'all');
    return all({
      exactlyOneConfirmation:
        firstConfirm.stopConfirmation === 'send-single-confirmation' &&
        secondConfirm.stopConfirmation === 'already-confirmed' &&
        notPermitted.stopConfirmation === 'not-permitted',
      textStopKeepsPortal: firstConfirm.continuation?.channel === 'secure_portal',
      stopAllClosesPortalToo: stopAll.continuation === null && stopAll.escalation !== null,
    });
  },

  'inbound-after-stop-readable-for-triage': async () => {
    const decision = routeInboundV2(
      inbound({
        stopActive: true,
        urgency: {
          level: 'urgent',
          rulesetVersion: 'urgency-ruleset-synthetic-v1',
          source: 'keyword-screen',
        },
      }),
    );
    return all({
      readableForTriage: decision.readableForTriage && decision.attachToSubjectRef === PATIENT,
      outboundStillHalted:
        decision.outboundSuppressed &&
        decision.autoAck === null &&
        decision.autoAckSkipped === 'stop-active',
      safetyTriageRuns: decision.escalation === 'page-oncall',
    });
  },

  // ---- REQ-COMM-024 post-STOP enforcement and audit ----------------------
  'queued-intent-rechecked-at-send-time': async () => {
    const directives = [stop()];
    const blocked = await drive({ facts: () => ({ directives }) });
    const beforeStop = await drive({
      facts: () => ({ directives }),
      clock: ['2026-09-12T13:29:59Z'],
    });
    const [decision] = blocked.decisions;
    // The sweep cross-references the send log against the STOP instant: the send
    // that landed before the STOP is clean; one that slipped past it is a leak.
    const sweep = sweepPostSuppression(
      [
        sentRecord('s-before-stop', { sentAt: '2026-09-12T13:29:59Z' }),
        sentRecord('s-slipped', { sentAt: DAY }),
      ],
      directives,
      '2026-09-13T06:00:00Z',
    );
    return all({
      sweepFlagsOnlyTheSlip:
        same(
          sweep.leaks.map((leak) => leak.intentKey),
          ['s-slipped'],
        ) && sweep.incidents.length === 1,
      queuedBeforeStopStillBlocked:
        intentFor().requestedAt < STOP_AT &&
        blocked.out.denial === 'suppressed' &&
        blocked.requests.length === 0,
      decisionRecordsDirective:
        decision !== undefined &&
        same(decision.decision.suppression?.directiveIds, ['stop:synthetic-001']),
      attemptBeforeStopLands: beforeStop.out.outcome === 'primary',
    });
  },

  'vendor-side-leak-routed-to-it-security': async () => {
    const sweep = sweepPostSuppression(
      [
        sentRecord('s-vendor', {
          rail: 'RAIL-004',
          sentAt: DAY,
          receiptRef: 'receipt:synthetic-009',
        }),
        sentRecord('s-local', { rail: 'local-queue', sentAt: '2026-09-12T14:05:00Z' }),
        sentRecord('s-before', { sentAt: '2026-09-12T13:00:00Z' }),
      ],
      [stop()],
      '2026-09-13T06:00:00Z',
    );
    const vendor = sweep.incidents.find((incident) =>
      incident.evidenceRefs.includes('receipt:synthetic-009'),
    );
    return all({
      leaksDetected: same(
        sweep.leaks.map((leak) => leak.intentKey),
        ['s-vendor', 's-local'],
      ),
      vendorLeakToItSecurity:
        vendor !== undefined &&
        vendor.ownerHint === 'it-security-vendor-remediation' &&
        vendor.kind === 'suppression-leak-incident',
      localLeakToCompliance: sweep.incidents.some(
        (incident) => incident.ownerHint === 'compliance-privacy-officer',
      ),
      vendorFlagged: sweep.leaks.some((leak) => leak.intentKey === 's-vendor' && leak.vendorSide),
    });
  },

  'sweep-effective-instant-edge': async () => {
    const at = sweepPostSuppression([sentRecord('s-at', { sentAt: STOP_AT })], [stop()], DAY);
    const before = sweepPostSuppression(
      [sentRecord('s-before', { sentAt: '2026-09-12T13:29:59Z' })],
      [stop()],
      DAY,
    );
    return all({
      sendAtEffectiveInstantIsALeak: at.leaks.length === 1 && at.incidents.length === 1,
      sendOneSecondBeforeIsNot: before.leaks.length === 0 && before.incidents.length === 0,
    });
  },

  'reenable-only-by-explicit-logged-action': async () => {
    const directive = stop();
    const directives = [directive];
    const explicit = (occurredAt: string) =>
      applyReenableSignal(directives, {
        kind: 'explicit-reenable',
        tenantId: TENANT,
        stopDirectiveId: directive.directiveId,
        actorRef: GUIDE,
        evidenceRef: 'evidence:synthetic-start-request',
        auditRef: 'audit:synthetic-reenable',
        occurredAt,
      });
    const reply = applyReenableSignal(directives, {
      kind: 'inbound-message',
      tenantId: TENANT,
      evidenceRef: 'content:synthetic-reply',
      occurredAt: '2026-09-12T13:31:00Z',
    });
    const early = explicit('2026-09-12T13:29:00Z');
    const lifted = explicit('2026-09-12T13:45:00Z');
    const blocked = await drive({ facts: () => ({ directives }) });
    const resumed = await drive({ facts: () => ({ directives: lifted.directives }) });
    return all({
      replyIsNotConsent: reply.outcome === 'refused' && reply.reason === 'not-an-explicit-reenable',
      importedHistoryIsNotConsent: throws(() =>
        assertLiveEvidence(
          { origin: 'imported-history', ref: 'import:synthetic-optin' },
          'consent',
        ),
      ),
      cannotPrecedeRevocation:
        early.outcome === 'refused' && early.reason === 'precedes-revocation',
      explicitActionLogged:
        lifted.outcome === 'reenabled' &&
        lifted.auditRef === 'audit:synthetic-reenable' &&
        lifted.actorRef === GUIDE,
      blockedUntilReenabled: blocked.out.denial === 'suppressed',
      sendsAfterReenable: resumed.out.outcome === 'primary',
    });
  },

  // ---- REQ-COMM-037 wrong-patient near-miss ------------------------------
  'explicit-confirmation-releases-low-confidence-send': async () => {
    const unconfirmed = preflightRecipient(recipient());
    const confirmed = preflightRecipient(recipient({ confirmation }));
    const trace = confirmed.providerCallPermitted ? await drive() : null;
    return all({
      bannerShowsBelievedOwner:
        unconfirmed.decision === 'confirm-recipient-required' &&
        unconfirmed.prompt.believedOwnerPersonRef === PATIENT &&
        unconfirmed.prompt.believedOwnerSince === '2026-09-10T00:00:00Z',
      confirmStepSurfacesContent:
        unconfirmed.decision === 'confirm-recipient-required' &&
        unconfirmed.prompt.contentPreview === PREVIEW &&
        unconfirmed.prompt.containsPhi &&
        !unconfirmed.providerCallPermitted,
      explicitConfirmAllows: confirmed.decision === 'allow' && confirmed.confirmedBy === GUIDE,
      thenSends: trace !== null && trace.out.outcome === 'primary',
    });
  },

  'phi-never-auto-sends-on-low-confidence': async () => {
    const variants = [
      { ...confirmation, mode: 'timeout-default' as unknown as 'explicit' },
      { ...confirmation, confirmedAt: '2026-09-12T14:00:01Z' },
      { ...confirmation, surfacedPreview: 'Confirm recipient?' },
    ];
    const decisions = variants.map((variant) =>
      preflightRecipient(recipient({ confirmation: variant })),
    );
    return all({
      noneReachesProvider: decisions.every((decision) => !decision.providerCallPermitted),
      reasonsExact: same(
        decisions.map((decision) =>
          decision.decision === 'confirm-recipient-required'
            ? decision.confirmationRejected
            : decision.decision,
        ),
        ['not-explicit', 'after-attempt', 'content-not-surfaced'],
      ),
    });
  },

  'destination-mismatch-logs-near-miss': async () => {
    const bound = recipient().bound;
    const mismatch = () =>
      preflightRecipient(
        recipient({
          lowConfidence: [],
          bound: { ...bound, endpointRef: 'endpoint:synthetic-mobile-002' },
        }),
      );
    const first = mismatch();
    const again = mismatch();
    const normalized = preflightRecipient(
      recipient({
        lowConfidence: [],
        bound: { ...bound, displayName: '  synthetic   PATIENT one ' },
      }),
    );
    const otherName = preflightRecipient(
      recipient({ lowConfidence: [], bound: { ...bound, displayName: 'Synthetic Patient Two' } }),
    );
    return all({
      blockedBeforeProvider:
        first.decision === 'blocked' &&
        first.reason === 'destination-mismatch' &&
        !first.providerCallPermitted,
      nearMissLogged:
        first.decision === 'blocked' &&
        first.nearMiss.threadId === THREAD &&
        first.nearMiss.actorRef === GUIDE &&
        first.nearMiss.contentRef === 'content:synthetic-refill-note' &&
        first.nearMiss.caught === 'destination-mismatch',
      nearMissIdempotent:
        first.decision === 'blocked' &&
        again.decision === 'blocked' &&
        first.nearMiss.idempotencyKey === again.nearMiss.idempotencyKey,
      whitespaceCaseNormalized: normalized.decision === 'allow',
      differentNameCaught: otherName.decision === 'blocked' && otherName.reason === 'name-mismatch',
    });
  },

  'port-mid-conversation-severs-outbound': async () => {
    const recycled = handleNewOwnershipSignal(
      ownershipSignal({ signal: 'resolves-to-different-person' }),
    );
    const severed = severRecycledEndpoint(baseThread, recycled.directive.evidenceRef);
    const oldEpoch = await drive({ thread: severed });
    const newEpoch = await drive({ thread: severed, intent: intentFor({ authorityEpoch: 3 }) });
    return all({
      continuitySevered:
        recycled.severance.continuitySevered &&
        recycled.severance.priorHistoryPreserved &&
        recycled.severance.priorHistoryExposedToNewHolder === false,
      oldAuthorityRefused:
        oldEpoch.out.denial === 'thread-authority-mismatch' && oldEpoch.requests.length === 0,
      newEpochStillNeedsVerification:
        newEpoch.out.denial === 'endpoint-not-verified' && newEpoch.requests.length === 0,
      reverificationOwned: [oldEpoch, newEpoch].every((trace) =>
        trace.work.some((entry) => entry.kind === 'identity-reverification'),
      ),
    });
  },

  // ---- REQ-COMM-039 SMS rail outage --------------------------------------
  'second-rail-drill-preserves-continuity': async () => {
    const intent = intentFor();
    const trace = await drive({
      clock: [DAY, '2026-09-12T14:00:20Z'],
      outcomes: { 'RAIL-003': { effectState: 'not-landed', status: 'unavailable' } },
    });
    const [primary, secondary] = trace.requests;
    if (primary === undefined || secondary === undefined) return false;
    const continuity = (
      [
        'threadId',
        'messageId',
        'payloadRef',
        'templateRef',
        'templateVersion',
        'owningAddressRef',
        'authorityEpoch',
      ] as const
    ).every((field) => primary[field] === secondary[field]);
    return all({
      landedOnSecondRail: trace.out.outcome === 'secondary' && trace.states.at(-1) === 'landed',
      threadContinuityPreserved: continuity && secondary.owningAddressRef === LINE,
      distinctAttemptsSameIntent:
        primary.attemptId === attemptIdFor(intent, 'RAIL-003', 1) &&
        secondary.attemptId === attemptIdFor(intent, 'RAIL-004', 1),
      eachAttemptLoggedWithTime:
        same(
          trace.results.map((result) => result.railId),
          ['RAIL-003', 'RAIL-004'],
        ) && secondary.requestedAt === '2026-09-12T14:00:20Z',
      consentFreshPerAttempt: same(
        trace.audits.map((audit) => [audit.decision, audit.occurredAt]),
        [
          ['allow', DAY],
          ['allow', '2026-09-12T14:00:20Z'],
        ],
      ),
      suppressionCheckedPerAttempt: trace.decisions.every(
        (entry) => entry.decision.suppression !== null,
      ),
    });
  },

  'both-rails-down-hard-failure-and-degraded-cascade': async () => {
    const trace = await drive({
      outcomes: {
        'RAIL-003': { effectState: 'not-landed', status: 'unavailable' },
        'RAIL-004': { effectState: 'not-landed', status: 'unavailable' },
      },
    });
    const cascade = planChannelCascade({
      consented: new Set(['secure_portal', 'email_notification'] as const),
      health: { secure_portal: 'down', email_notification: 'down' },
      exhausted: new Set(),
    });
    return all({
      hardFailureNotLoop: trace.out.outcome === 'failed' && trace.requests.length === 2,
      namedOwnerWithBothEffects: trace.work.some(
        (entry) =>
          entry.kind === 'hard-failure' &&
          entry.ownerHint === GUIDE &&
          entry.evidenceRefs.length === 2,
      ),
      manualOutreachDegraded:
        cascade.next === 'phone-outreach-task' && cascade.degradedDelivery && !cascade.consentGap,
    });
  },

  'failover-rechecks-consent-and-cascade-consent': async () => {
    const primaryDown = {
      'RAIL-003': { effectState: 'not-landed', status: 'unavailable' },
    } as const;
    const revoked = await drive({
      outcomes: primaryDown,
      facts: (railId) =>
        railId === 'RAIL-004' ? { consentState: consentRow({ currentState: 'opted_out' }) } : {},
    });
    const stopped = await drive({
      outcomes: primaryDown,
      facts: (railId) => (railId === 'RAIL-004' ? { directives: [stop()] } : {}),
    });
    const portalOnly = planChannelCascade({
      consented: new Set(['secure_portal'] as const),
      health: { secure_portal: 'healthy', email_notification: 'healthy' },
      exhausted: new Set(),
    });
    const noConsent = planChannelCascade({
      consented: new Set(),
      health: { secure_portal: 'healthy', email_notification: 'healthy' },
      exhausted: new Set(),
    });
    return all({
      consentReEvaluatedOnSecondary:
        revoked.out.denial === 'consent-denied' &&
        !sentOn(revoked, 'RAIL-004') &&
        same(
          revoked.audits.map((audit) => audit.decision),
          ['allow', 'deny'],
        ),
      suppressionReEvaluatedOnSecondary:
        stopped.out.denial === 'suppressed' && !sentOn(stopped, 'RAIL-004'),
      cascadeRespectsPerChannelConsent: portalOnly.next === 'secure_portal',
      noForcedUnconsentedSend:
        noConsent.next === 'phone-outreach-task' &&
        noConsent.consentGap &&
        !noConsent.degradedDelivery,
    });
  },

  'restored-rail-flushes-in-order-without-duplicates': async () => {
    const now = '2026-09-12T16:00:00Z';
    const queued = (seq: number, over: Partial<SendIntent> = {}) =>
      intentFor({
        intentSeq: seq,
        idempotencyKey: `intent:synthetic-q${seq}`,
        messageId: `message:synthetic-q${seq}`,
        ...over,
      });
    const failed = (intent: SendIntent) =>
      viewOf(intent, [attemptOf(intent, 'RAIL-003', 'not-landed')]);
    const q1 = queued(1);
    const q2 = queued(2);
    const q3 = queued(3);
    const q4 = queued(4, { personRef: 'person:synthetic-patient-004' });
    const q5 = queued(5, { expiresAt: '2026-09-12T15:00:00Z' });
    const cascadedAttempt = attemptOf(q2, 'RAIL-009', 'landed');
    const directives = [stop({ personRef: 'person:synthetic-patient-004' })];
    const isSuppressed = (intent: SendIntent) =>
      evaluateSuppression(
        {
          tenantId: intent.tenantId,
          personRef: intent.personRef,
          endpointRef: intent.endpointRef,
          channel: intent.channel,
          purpose: intent.purpose,
          urgency: intent.urgency,
          attemptAt: now,
        },
        directives,
      ).suppressed;
    const queue = [
      { intent: q3, view: failed(q3) },
      { intent: q5, view: failed(q5) },
      { intent: q1, view: failed(q1) },
      {
        intent: q2,
        view: viewOf(
          q2,
          [cascadedAttempt],
          [receiptFor(cascadedAttempt, 'delivered', 'rcpt:synthetic-q2', now)],
        ),
      },
      { intent: q4, view: failed(q4) },
    ];
    const held = planRecoveryFlush({ queue, railHealth: 'degraded', now, isSuppressed });
    const restored = planRecoveryFlush({ queue, railHealth: 'healthy', now, isSuppressed });
    return all({
      nothingDroppedWhileDown: held.held && held.flush.length === 0,
      flushInOriginalOrder: same(
        restored.flush.map((intent) => intent.intentSeq),
        [1, 3],
      ),
      skipsWithEvidence: same(
        restored.skipped.map((entry) => [entry.intent.intentSeq, entry.reason]),
        [
          [2, 'already-landed'],
          [4, 'suppressed'],
          [5, 'expired'],
        ],
      ),
    });
  },

  // ---- REQ-COMM-040 escalation chain exhausted ---------------------------
  'exhausted-chain-pages-all-and-hands-off': async () => {
    const { state, sends, handoffs } = await exhaustedChain();
    const pageAll = sends.filter((send) => send.audience === 'page-all');
    const [handoff] = handoffs;
    const tier0 = state.incidentTimeline?.find(
      (entry) => entry.audience === 'tier' && entry.tierIndex === 0,
    );
    return all({
      chainExhausted: state.status === 'chain-exhausted' && state.answeringService === 'accepted',
      pageAllManagersSimultaneously:
        same(
          pageAll.map((send) => send.targetRef),
          ['manager:synthetic-pm-1', 'manager:synthetic-pm-2'],
        ) && pageAll.every((send) => send.sentAt === '2026-09-13T03:20:00Z'),
      answeringServiceGivenCallbackAndScript:
        handoff !== undefined &&
        handoff.memberCallbackRef === MOBILE &&
        handoff.scriptRef === 'script:synthetic-after-hours-v1' &&
        handoff.handedOffAt === '2026-09-13T03:20:00Z',
      unacknowledgedTimelineCaptured: tier0?.noAckSeconds === 1200 && tier0.outcome === 'no-ack',
      incidentOpened: state.visibleWork.some(
        (entry) => entry.kind === 'page-chain-exhausted' && entry.risk === 'critical',
      ),
    });
  },

  'answering-service-unreachable-no-human-reached': async () => {
    const { state } = await exhaustedChain('unreachable');
    return all({
      noHumanReached:
        state.status === 'no-human-reached' && state.answeringService === 'unreachable',
      emergencyGuidanceToMember:
        state.memberGuidance?.templateRef === NO_HUMAN_REACHED_GUIDANCE.templateRef &&
        containsEmergencyLine(NO_HUMAN_REACHED_GUIDANCE.content),
      highestSeverityIncident: state.visibleWork.some(
        (entry) =>
          entry.kind === 'page-chain-exhausted' &&
          entry.risk === 'critical' &&
          entry.reason.includes('no human reached'),
      ),
    });
  },

  'only-clinical-ack-stops-paging': async () => {
    const { state, ports, policy } = await exhaustedChain();
    const nonClinical = acknowledgePage(state, {
      responderRef: 'manager:synthetic-pm-2',
      at: '2026-09-13T03:21:00Z',
      clinical: false,
    });
    const clinical = acknowledgePage(nonClinical, {
      responderRef: 'manager:synthetic-pm-1',
      at: '2026-09-13T03:22:00Z',
      clinical: true,
    });
    const afterAck = await onAckTimeout(ports, policy, clinical, '2026-09-13T04:00:00Z');
    const outcomeOf = (ref: string) =>
      clinical.timeline.find((entry) => entry.targetRef === ref)?.outcome;
    return all({
      nonClinicalKeptOpen:
        nonClinical.status === 'chain-exhausted' &&
        nonClinical.acknowledgement === null &&
        nonClinical.nonClinicalAcks.length === 1,
      clinicalAckRecorded:
        clinical.status === 'acknowledged' &&
        clinical.acknowledgement?.at === '2026-09-13T03:22:00Z',
      othersStopped:
        outcomeOf('manager:synthetic-pm-1') === 'acknowledged' &&
        outcomeOf('manager:synthetic-pm-2') === 'stopped',
      noFurtherPaging: afterAck === clinical,
    });
  },

  'paging-vendor-down-switches-to-voice': async () => {
    const script = {
      page: (send: PageSend): PageTransportResult =>
        send.transport === 'push' ? 'vendor-down' : 'delivered',
    };
    const first = pagingPorts(script);
    const replay = pagingPorts(script);
    const state = await startPaging(first.ports, pagingPolicy(), pageIncident, T_PAGE);
    await startPaging(replay.ports, pagingPolicy(), pageIncident, T_PAGE);
    const [entry] = state.timeline;
    return all({
      switchedToVoice:
        entry !== undefined && entry.deliveredVia === 'voice' && entry.outcome === 'awaiting-ack',
      primaryPathFlagged: state.primaryPathFailed,
      laddered: same(
        first.sends.map((send) => send.transport),
        ['push', 'voice'],
      ),
      replayIdempotent: same(
        first.sends.map((send) => send.idempotencyKey),
        replay.sends.map((send) => send.idempotencyKey),
      ),
    });
  },

  // ---- REQ-COMM-043 broadcast throttling ---------------------------------
  'opted-out-recipient-excluded-before-broadcast-send': async () => {
    const recipients = [1, 2, 3].map((n) => recipientPair(n, 'marketing'));
    const optedOut = recipients[1];
    if (optedOut === undefined) return false;
    const directives = [stop({ personRef: optedOut.personRef, purpose: 'marketing' })];
    const traces = await Promise.all(
      recipients.map((entry) =>
        drive({
          thread: entry.thread,
          intent: entry.intent,
          facts: () => ({ directives, consentState: entry.consentState }),
        }),
      ),
    );
    return all({
      optedOutExcludedBeforeSend: same(
        traces.map((trace) => trace.out.outcome),
        ['primary', 'blocked', 'primary'],
      ),
      optedOutNeverReachesRail: traces[1]?.requests.length === 0,
      othersSentOnce: traces[0]?.requests.length === 1 && traces[2]?.requests.length === 1,
      noMarketingWorkNoise: traces.every((trace) => trace.work.length === 0),
    });
  },

  'quiet-hours-override-needs-role-and-prior-approval': async () => {
    const closure = recipientPair(1, 'operations');
    const override: QuietHoursOverride = {
      justificationRef: 'justification:synthetic-clinic-closure',
      approverRef: 'manager:synthetic-pm-1',
      approverRole: 'practice-manager',
      approvedAt: '2026-09-13T00:30:00Z',
    };
    const windowWith = (candidateOverride: QuietHoursOverride) =>
      evaluateSendWindow({
        instant: '2026-09-13T01:00:00Z',
        timeZone: 'America/New_York',
        purpose: 'operations',
        urgency: 'routine',
        expiresAt: null,
        override: candidateOverride,
      });
    const lateApproval = { ...override, approvedAt: '2026-09-13T01:00:01Z' };
    const lateSend = await drive({
      thread: closure.thread,
      intent: closure.intent,
      clock: ['2026-09-13T01:00:00Z'],
      facts: () => ({ consentState: closure.consentState, quietHoursOverride: lateApproval }),
    });
    return all({
      approvedBeforeAttemptOpens:
        windowWith(override).state === 'open' &&
        windowWith({ ...override, approverRole: 'compliance-privacy-officer' }).state === 'open',
      approvalAfterAttemptDoesNotOpen:
        windowWith(lateApproval).state === 'deferred' &&
        lateSend.out.outcome === 'deferred' &&
        lateSend.requests.length === 0,
      unauthorizedRoleRefused: throws(() =>
        windowWith({ ...override, approverRole: 'guide' as unknown as 'practice-manager' }),
      ),
      justificationRequired: throws(() => windowWith({ ...override, justificationRef: '' })),
    });
  },

  'broadcast-quiet-hours-minute-edges': async () => {
    const closure = recipientPair(1, 'operations');
    const promo = recipientPair(2, 'marketing');
    const override: QuietHoursOverride = {
      justificationRef: 'justification:synthetic-clinic-closure',
      approverRef: 'manager:synthetic-pm-1',
      approverRole: 'practice-manager',
      approvedAt: '2026-09-13T00:30:00Z',
    };
    const at = (
      entry: ReturnType<typeof recipientPair>,
      instant: string,
      quietHoursOverride: QuietHoursOverride | null = null,
    ) =>
      drive({
        thread: entry.thread,
        intent: entry.intent,
        clock: [instant],
        facts: () => ({ consentState: entry.consentState, quietHoursOverride }),
      });
    const lastOpenMinute = await at(closure, '2026-09-13T00:59:00Z');
    const firstQuietMinute = await at(closure, '2026-09-13T01:00:00Z');
    const promoWithOverride = await at(promo, '2026-09-13T01:00:00Z', override);
    const unjustified = await rejects(() =>
      at(closure, '2026-09-13T01:00:00Z', { ...override, justificationRef: ' ' }),
    );
    return all({
      sendsAt2059: lastOpenMinute.out.outcome === 'primary',
      heldAt2100UntilOpen:
        firstQuietMinute.out.outcome === 'deferred' &&
        firstQuietMinute.out.nextOpenAt === REOPEN &&
        firstQuietMinute.requests.length === 0,
      overrideNeverOpensMarketing:
        promoWithOverride.out.outcome === 'deferred' && promoWithOverride.requests.length === 0,
      overrideOpensOperations:
        (await at(closure, '2026-09-13T01:00:00Z', override)).out.outcome === 'primary',
      overrideNeedsJustification: unjustified,
      unjustifiedErrorIsPolicy: await drive({
        thread: closure.thread,
        intent: closure.intent,
        clock: ['2026-09-13T01:00:00Z'],
        facts: () => ({
          consentState: closure.consentState,
          quietHoursOverride: { ...override, approverRef: '' },
        }),
      }).then(
        () => false,
        (error: unknown) => error instanceof QuietHoursError,
      ),
    });
  },

  'mid-flight-stop-cancels-remaining-sends': async () => {
    const first = recipientPair(1, 'marketing');
    const second = recipientPair(2, 'marketing');
    const replyStop = stopFromEndpointReply({
      tenantId: TENANT,
      directiveId: 'stop:synthetic-mid-broadcast',
      endpointRef: first.endpointRef,
      channel: 'sms',
      purpose: 'all',
      receivedAt: '2026-09-12T15:00:00Z',
      evidenceRef: 'evidence:synthetic-stop-reply',
      policyVersion: 'stop-policy-synthetic-v1',
      candidatePersonRefs: [first.personRef],
    }).directive;
    const plan = planSuppressionPropagation(replyStop, [
      pending('b1-sent', {
        personRef: first.personRef,
        endpointRef: first.endpointRef,
        state: 'sent',
        sentAt: '2026-09-12T14:55:00Z',
      }),
      pending('b1-followup', {
        personRef: first.personRef,
        endpointRef: first.endpointRef,
        rail: 'RAIL-004',
      }),
      pending('b2-queued', { personRef: second.personRef, endpointRef: second.endpointRef }),
    ]);
    const next = await drive({
      thread: first.thread,
      intent: first.intent,
      clock: ['2026-09-12T15:01:00Z'],
      facts: () => ({ directives: [replyStop], consentState: first.consentState }),
    });
    return all({
      notYetSentCancelled: same(
        plan.cancelled.map((entry) => entry.intentKey),
        ['b1-followup'],
      ),
      vendorAskedToCancel: plan.vendorCancellationRequests.some(
        (entry) => entry.intentKey === 'b1-followup' && entry.railId === 'RAIL-004',
      ),
      otherRecipientsContinue: same(plan.untouched, ['b2-queued']),
      alreadySentNotALeak: plan.incidentAssessment.some(
        (entry) => entry.intentKey === 'b1-sent' && !entry.sentAtOrAfterEffective,
      ),
      currentSendSuppressed: next.out.denial === 'suppressed' && next.requests.length === 0,
    });
  },

  // ---- REQ-COMM-044 template governance ----------------------------------
  'published-version-supersedes-and-only-current-sends': async () => {
    const v2 = approved(
      CARE.templateRef,
      'Your care team posted an update. Sign in to the portal to read it.',
      {
        version: 'v2',
      },
    );
    const registry = publishTemplateVersion([CARE], v2, APPROVALS);
    const superseded = registry.find((entry) => entry.version === 'v1');
    if (superseded === undefined) return false;
    const request = {
      templateRef: CARE.templateRef,
      channel: 'sms',
      purpose: 'treatment',
      autoAck: false,
    } as const;
    const current = await drive({
      intent: intentFor({ templateVersion: 'v2' }),
      facts: () => ({ template: v2 }),
    });
    const stale = await drive({ facts: () => ({ template: superseded }) });
    const [complianceApproval] = APPROVALS;
    if (complianceApproval === undefined) return false;
    return all({
      publicationNeedsBothRoles: throws(() =>
        publishTemplateVersion([CARE], v2, [complianceApproval]),
      ),
      publicationNeedsTwoPeople: throws(() =>
        publishTemplateVersion([CARE], v2, [
          complianceApproval,
          { ...complianceApproval, role: 'practice-manager' },
        ]),
      ),
      priorRetainedSuperseded:
        superseded.state === 'superseded' && superseded.content === CARE.content,
      versionedWithApprovers: v2.approvedBy.length === 2 && v2.approvedAt !== '',
      gateMatchesVersions:
        resolveApprovedTemplate(registry, { ...request, version: 'v2' }).ok &&
        !resolveApprovedTemplate(registry, { ...request, version: 'v1' }).ok,
      currentSends: current.out.outcome === 'primary',
      supersededBlocked: stale.out.denial === 'template-unapproved' && stale.requests.length === 0,
    });
  },

  'ad-hoc-template-blocked-with-work': async () => {
    const adHoc = intentFor({
      templateRef: 'template:synthetic-ad-hoc',
      idempotencyKey: 'intent:synthetic-ad-hoc',
    });
    const trace = await drive({ intent: adHoc, facts: () => ({ template: null }) });
    const gate = resolveApprovedTemplate([CARE], {
      templateRef: 'template:synthetic-ad-hoc',
      version: 'v1',
      channel: 'sms',
      purpose: 'treatment',
      autoAck: false,
    });
    return all({
      sendBlocked: trace.out.denial === 'template-unapproved' && trace.requests.length === 0,
      templateBlockedWork: same(
        trace.work.map((entry) => entry.kind),
        ['template-blocked'],
      ),
      gateRefusesMissing: !gate.ok && gate.reason === 'template-missing',
    });
  },

  'merge-field-leak-freezes-version': async () => {
    const greeting = approved(
      'template:synthetic-greeting',
      'Hi {{firstName}}, your visit is confirmed.',
      {
        mergeFields: [{ name: 'firstName', class: 'identifying' }],
      },
    );
    const equalClass = detectMergeFieldLeaks(greeting, [
      { name: 'firstName', observedClass: 'identifying' },
    ]);
    const lowerClass = detectMergeFieldLeaks(greeting, [
      { name: 'firstName', observedClass: 'neutral' },
    ]);
    const leaks = detectMergeFieldLeaks(greeting, [
      { name: 'firstName', observedClass: 'clinical' },
      { name: 'noteField', observedClass: 'clinical' },
    ]);
    const frozen = freezeTemplateOnLeak(greeting, {
      leaks,
      detectedAt: DAY,
      evidenceRef: 'evidence:synthetic-leak',
    });
    const blocked = await drive({
      intent: intentFor({ templateRef: greeting.templateRef }),
      facts: () => ({ template: frozen.template }),
    });
    const clinicalSms = resolveApprovedTemplate(
      [
        approved('template:synthetic-dx', 'Your {{diagnosis}} follow-up is due.', {
          mergeFields: [{ name: 'diagnosis', class: 'clinical' }],
        }),
      ],
      {
        templateRef: 'template:synthetic-dx',
        version: 'v1',
        channel: 'sms',
        purpose: 'treatment',
        autoAck: false,
      },
    );
    return all({
      withinDeclaredClassIsNoLeak: equalClass.length === 0 && lowerClass.length === 0,
      escalatedClassAndUndeclaredLeak: same(
        leaks.map((leak) => [leak.name, leak.declaredClass]),
        [
          ['firstName', 'identifying'],
          ['noteField', null],
        ],
      ),
      frozenPendingReReview:
        frozen.template.state === 'frozen' && frozen.template.content === greeting.content,
      frozenVersionCannotSend:
        blocked.out.denial === 'template-unapproved' && blocked.requests.length === 0,
      clinicalFieldRefusedOnSms:
        !clinicalSms.ok && clinicalSms.reason === 'clinical-merge-field-on-channel',
    });
  },

  'concurrent-edits-serialized-without-bypass': async () => {
    const edit = (
      submissionId: string,
      submittedBy: string,
      baseVersion = 'v1',
    ): TemplateEditSubmission => ({
      submissionId,
      templateRef: CARE.templateRef,
      baseVersion,
      submittedBy,
      submittedAt: DAY,
      status: 'pending',
    });
    const first = submitTemplateEdit([], edit('edit:synthetic-1', GUIDE), 'v1');
    if (!first.accepted) return false;
    const concurrent = submitTemplateEdit(
      first.pending,
      edit('edit:synthetic-2', 'guide:synthetic-2'),
      'v1',
    );
    const resubmit = submitTemplateEdit(first.pending, edit('edit:synthetic-1', GUIDE), 'v1');
    const stale = submitTemplateEdit([], edit('edit:synthetic-3', GUIDE, 'v0'), 'v1');
    const frozen = freezeTemplateOnLeak(CARE, {
      leaks: [{ name: 'noteField', declaredClass: null, observedClass: 'clinical' }],
      detectedAt: DAY,
      evidenceRef: 'evidence:synthetic-leak',
    }).template;
    const emergency = approved(
      CARE.templateRef,
      'Corrected: your care team has an update. Sign in to read it.',
      {
        version: 'v2',
      },
    );
    return all({
      secondEditRefused:
        !concurrent.accepted &&
        concurrent.reason === 'edit-already-pending' &&
        concurrent.blockingSubmissionId === 'edit:synthetic-1',
      resubmitIdempotent: resubmit.accepted && resubmit.pending.length === 1,
      staleBaseRefused: !stale.accepted && stale.reason === 'stale-base-version',
      emergencyEditNeedsSignOff: throws(() =>
        publishTemplateVersion([CARE], { ...emergency, approvedBy: [] }, APPROVALS),
      ),
      frozenNeedsReReviewFirst: throws(() =>
        publishTemplateVersion([frozen], emergency, APPROVALS),
      ),
      signedOffEditPublishes: publishTemplateVersion([CARE], emergency, APPROVALS).length === 2,
      emergencyCorrectionNeedsJustification: throws(() =>
        publishEmergencyTemplateCorrection([CARE], emergency, APPROVALS, {
          justificationRef: '',
          correctsVersion: 'v1',
        }),
      ),
      emergencyCorrectionNeedsFullSignOff: throws(() =>
        publishEmergencyTemplateCorrection([CARE], emergency, APPROVALS.slice(0, 1), {
          justificationRef: 'justification:synthetic-factual-error',
          correctsVersion: 'v1',
        }),
      ),
      expeditedCorrectionPublishes: publishEmergencyTemplateCorrection(
        [CARE],
        emergency,
        APPROVALS,
        { justificationRef: 'justification:synthetic-factual-error', correctsVersion: 'v1' },
      ).some((entry) => entry.version === 'v2' && entry.state === 'approved'),
    });
  },
};

const newProbes: Readonly<Record<string, Probe>> = {
  // ---- REQ-COMM-004 interim-touch vs resolution clocks (WP-022, WP-030 v1) --
  'interim-touch-pauses-only-next-response': async () => {
    const sent: string[] = [];
    const outcome = await sendAccountableMessage(v1Ports(sent), {
      thread: v1Thread(),
      consent: v1Consent,
      actorRef: GUIDE,
      messageId: 'message:synthetic-holding',
      payloadRef: 'payload:synthetic-holding',
      occurredAt: DAY,
      holding: { resolutionDueAt: '2026-09-12T18:00:00Z', taskBaseSeq: ownedLog.length },
    });
    const types = outcome.taskEvents.map((event) => event.eventType);
    const timers = foldTimers([...ownedLog, ...outcome.taskEvents]);
    return all({
      sentOnce: sent.length === 1,
      interimEventsOnly: same(types, ['holding_reply', 'timer_paused', 'timer_started']),
      nothingMetOrResolved: !types.some((type) =>
        ['timer_met', 'reply_sent', 'resolved'].includes(type),
      ),
      nextResponsePaused:
        timers.find((timer) => timer.timerType === 'next_response')?.state === 'paused',
      resolutionRunning:
        timers.find((timer) => timer.timerType === 'resolution')?.state === 'running',
    });
  },

  'auto-ack-and-acceptance-close-nothing': async () => {
    const decision = routeInboundV2(inbound({ personMatches: [], endpointOwnership: null }));
    const [timer] = foldTimers(decision.timerEvents);
    const accepted = foldAttemptReceipts(attemptOf(intentFor(), 'RAIL-003', 'landed'), []);
    const due = dueAtFor(intakePolicy, 'first_response', RECEIVED);
    return all({
      ackIsNotAResponse:
        decision.autoAck !== null && decision.autoAck.countsAsHumanResponse === false,
      noClockSatisfied: !decision.timerEvents.some((event) =>
        clockSatisfying.includes(event.eventType),
      ),
      clockStillBreachesAtDue:
        timer !== undefined &&
        timer.state === 'running' &&
        computeTimerState(timer, due) === 'breached',
      acceptanceIsNotDelivery: accepted.delivery === 'accepted',
      bareNoteCannotClose: throws(() =>
        resolveThread(v1Thread(), { disposition: '', evidenceRef: '' }),
      ),
    });
  },

  'interim-touch-leaves-resolution-due-honest': async () => {
    const events = holdingReplyEvents({
      workItemId: WI,
      baseSeq: ownedLog.length,
      occurredAt: DAY,
      actorRef: GUIDE,
      resolutionDueAt: '2026-09-12T18:00:00Z',
    });
    const timers = foldTimers([...ownedLog, ...events]);
    const next = timers.find((timer) => timer.timerType === 'next_response');
    const resolution = timers.find((timer) => timer.timerType === 'resolution');
    if (next === undefined || resolution === undefined) return false;
    return all({
      resolutionRunsToItsDue:
        computeTimerState(resolution, '2026-09-12T17:59:59Z') === 'running' &&
        computeTimerState(resolution, '2026-09-12T18:00:00Z') === 'breached',
      nextResponseFrozenNotMet:
        next.state === 'paused' && computeTimerState(next, '2026-09-13T00:00:00Z') === 'paused',
    });
  },

  'closure-requires-disposition-and-evidence': async () => {
    const sent: string[] = [];
    const resolved = resolveThread(v1Thread(), {
      disposition: 'answered',
      evidenceRef: 'audit:synthetic-001',
    });
    const refusedSend = await rejects(() =>
      sendAccountableMessage(v1Ports(sent), {
        thread: resolved,
        consent: v1Consent,
        actorRef: GUIDE,
        messageId: 'message:synthetic-after-close',
        payloadRef: 'payload:synthetic-after-close',
        occurredAt: DAY,
      }),
    );
    return all({
      emptyClosureRefused: throws(() =>
        resolveThread(v1Thread(), { disposition: '', evidenceRef: '' }),
      ),
      evidencedClosure:
        resolved.status === 'resolved' && resolved.resolutionEvidenceRef === 'audit:synthetic-001',
      resolvedThreadSendsNothing: refusedSend && sent.length === 0,
    });
  },

  // ---- REQ-COMM-009 low-scored messages stay visible and aging -----------
  'low-scored-intake-visible-in-pool-with-due-clock': async () => {
    const decision = routeInboundV2(
      inbound({ personMatches: [], endpointOwnership: null, afterHours: false }),
    );
    const open = decision.workItemOpen;
    if (open === null) return false;
    const item = foldWorkItem(open, decision.timerEvents);
    return all({
      visibleInBoundedQueue:
        open.poolId === POOL &&
        item.ownerRef === null &&
        item.status === 'unmatched' &&
        item.hasSla,
      dueClockSet: open.responseDueAt === dueAtFor(intakePolicy, 'first_response', RECEIVED),
      lowScoreStaysRoutine: open.risk === 'routine' && decision.urgency.effective === 'routine',
      screenVersionRecorded: decision.urgency.rulesetVersion === 'urgency-ruleset-synthetic-v1',
      ownedPoolWork: decision.visibleWork.some(
        (entry) => entry.kind === 'unmatched-intake' && entry.ownerHint === POOL,
      ),
    });
  },

  'low-score-ages-on-same-clock-as-urgent': async () => {
    const routine = routeInboundV2(inbound({ personMatches: [], endpointOwnership: null }));
    const urgent = routeInboundV2(
      inbound({
        personMatches: [],
        endpointOwnership: null,
        providerEventKey: 'evt:synthetic-urgent',
        urgency: {
          level: 'urgent',
          rulesetVersion: 'urgency-ruleset-synthetic-v1',
          source: 'keyword-screen',
        },
      }),
    );
    return all({
      scoreChangesRiskOnly:
        routine.workItemOpen?.risk === 'routine' && urgent.workItemOpen?.risk === 'urgent',
      sameAgingClock:
        routine.workItemOpen !== null &&
        routine.workItemOpen.responseDueAt === urgent.workItemOpen?.responseDueAt,
    });
  },

  'low-scored-intake-breaches-at-due-instant': async () => {
    const decision = routeInboundV2(inbound({ personMatches: [], endpointOwnership: null }));
    const [timer] = foldTimers(decision.timerEvents);
    const due = decision.workItemOpen?.responseDueAt ?? null;
    if (timer === undefined || due === null) return false;
    return all({
      runningOneSecondBefore: computeTimerState(timer, minusSeconds(due, 1)) === 'running',
      breachedAtDue: computeTimerState(timer, due) === 'breached',
    });
  },

  'duplicate-delivery-never-resets-aging': async () => {
    const first = routeInboundV2(inbound({ personMatches: [], endpointOwnership: null }));
    const prior = [
      { correlationKey: first.correlationKey, contentRef: 'content:synthetic-inbound-001' },
    ];
    const replay = routeInboundV2(
      inbound({
        personMatches: [],
        endpointOwnership: null,
        receivedAt: '2026-09-13T03:20:00Z',
        priorDeliveries: prior,
      }),
    );
    return all({
      replayOpensNothing:
        replay.duplicate && replay.workItemOpen === null && replay.timerEvents.length === 0,
      originalClockStands:
        first.workItemOpen?.responseDueAt === dueAtFor(intakePolicy, 'first_response', RECEIVED),
      changedReplayRefused: throws(() =>
        routeInboundV2(
          inbound({
            personMatches: [],
            endpointOwnership: null,
            contentRef: 'content:synthetic-other',
            priorDeliveries: prior,
          }),
        ),
      ),
    });
  },

  // ---- REQ-COMM-015 10DLC: no rotation, disguise or unapproved rail ------
  'registered-purpose-sends-on-approved-rail': async () => {
    const trace = await drive();
    const [decision] = trace.decisions;
    return all({
      sentOnRegisteredRail:
        trace.out.outcome === 'primary' && sentOn(trace, 'RAIL-003') && !sentOn(trace, 'RAIL-004'),
      sameOwningAddress: trace.requests.every((request) => request.owningAddressRef === LINE),
      campaignGatePassed: decision !== undefined && decision.decision.allow,
    });
  },

  'unregistered-primary-never-rotates': async () => {
    const trace = await drive({
      facts: () => ({
        rails: [
          railElig('RAIL-003', { campaign: null }),
          railElig('RAIL-004'),
          railElig('RAIL-009'),
        ],
      }),
    });
    return all({
      blocked: trace.out.outcome === 'blocked' && trace.out.denial === 'campaign-unregistered',
      noRailUsed: trace.requests.length === 0,
      ownedHardFailure: same(
        trace.work.map((entry) => entry.kind),
        ['hard-failure'],
      ),
    });
  },

  'disguised-purpose-or-pending-registration-blocks': async () => {
    const disguised = await drive({
      intent: intentFor({ purpose: 'marketing', idempotencyKey: 'intent:synthetic-disguised' }),
      facts: () => ({
        consentState: consentRow({ purpose: 'marketing' }),
        rails: [
          railElig('RAIL-003', { campaign: careOnlyCampaign('registered') }),
          railElig('RAIL-004', { campaign: careOnlyCampaign('registered') }),
        ],
      }),
    });
    const pendingRegistration = await drive({
      facts: () => ({
        rails: [
          railElig('RAIL-003', { campaign: careOnlyCampaign('pending') }),
          railElig('RAIL-004', { campaign: careOnlyCampaign('pending') }),
        ],
      }),
    });
    return all({
      disguisedUseCaseBlocked:
        disguised.out.denial === 'campaign-unregistered' && disguised.requests.length === 0,
      pendingRegistrationBlocks:
        pendingRegistration.out.denial === 'campaign-unregistered' &&
        pendingRegistration.requests.length === 0,
    });
  },

  'rail-down-fails-over-only-to-registered-rail': async () => {
    const down = railElig('RAIL-003', { health: 'down' });
    const toRegistered = await drive({ facts: () => ({ rails: [down, railElig('RAIL-004')] }) });
    const toRejected = await drive({
      facts: () => ({
        rails: [
          down,
          railElig('RAIL-004', {
            campaign: {
              state: 'rejected',
              registryVersion: 'synthetic-10dlc-registry-v1',
              campaignRef: 'campaign:synthetic-care',
              purposes: ['treatment'],
            },
          }),
        ],
      }),
    });
    const carrierRejection = await drive({
      outcomes: { 'RAIL-003': { effectState: 'not-landed', status: 'rejected' } },
    });
    return all({
      downPrimaryUsesRegisteredSecondary:
        toRegistered.out.outcome === 'secondary' && !sentOn(toRegistered, 'RAIL-003'),
      neverToAnUnapprovedRail:
        toRejected.out.denial === 'campaign-unregistered' && toRejected.requests.length === 0,
      carrierRejectionNeverRotates:
        carrierRejection.out.outcome === 'failed' && !sentOn(carrierRejection, 'RAIL-004'),
    });
  },

  // ---- REQ-COMM-016 delivered status is not comprehension ----------------
  'landed-send-emits-no-milestone-event': async () => {
    const trace = await drive();
    const [request] = trace.requests;
    if (request === undefined) return false;
    const attempt: AttemptRecord = {
      tenantId: TENANT,
      idempotencyKey: intentFor().idempotencyKey,
      attemptId: request.attemptId,
      railId: 'RAIL-003',
      result: providerResult('RAIL-003', request.attemptId, 'landed'),
      occurredAt: DAY,
    };
    const delivered = foldAttemptReceipts(attempt, [
      receiptFor(attempt, 'delivered', 'rcpt:synthetic-delivered', '2026-09-12T14:01:00Z'),
    ]);
    return all({
      landed: trace.out.outcome === 'primary' && trace.states.at(-1) === 'landed',
      deliveredIsDeliveryOnly:
        delivered.delivery === 'delivered' && delivered.effectState === 'landed',
      resultCarriesNoMilestone: same(Object.keys(trace.out).sort(), [
        'denial',
        'nextOpenAt',
        'outcome',
        'primary',
        'retryAfterSeconds',
        'secondary',
      ]),
    });
  },

  'accepted-is-not-delivered': async () => {
    const attempt = attemptOf(intentFor(), 'RAIL-003', 'landed');
    const accepted = foldAttemptReceipts(attempt, []);
    const stopOnly = foldAttemptReceipts(attempt, [
      receiptFor(attempt, 'stop', 'rcpt:synthetic-stop', '2026-09-12T14:02:00Z'),
    ]);
    return all({
      acceptanceIsNotDelivery: accepted.delivery === 'accepted',
      aReplyIsNotDelivery: stopOnly.delivery === 'accepted' && stopOnly.stopReceived,
    });
  },

  'imported-delivered-status-proves-nothing': async () => {
    const shell = emptyHistoryShell({
      tenantId: TENANT,
      sourceSystem: 'legacy-synthetic',
      externalThreadRef: 'legacy-thread:synthetic-001',
      evidenceRef: 'import:synthetic-evidence',
    });
    return all({
      importedDeliveryUnproven: importedHistoryProves(shell, 'delivery').proven === false,
      importedEvidenceRefused: throws(() =>
        assertLiveEvidence(
          { origin: 'imported-history', ref: 'import:synthetic-delivered' },
          'delivery',
        ),
      ),
      liveReceiptAccepted: !throws(() =>
        assertLiveEvidence(
          { origin: 'provider-receipt', ref: 'rcpt:synthetic-delivered' },
          'delivery',
        ),
      ),
    });
  },

  'reissue-keeps-original-obligation-open': async () => {
    const reissue = await drive({
      intent: intentFor({
        idempotencyKey: 'intent:synthetic-reissue',
        messageId: 'message:synthetic-reissue',
      }),
    });
    const item = foldWorkItem(workOpen, ownedLog);
    const [timer] = foldTimers(ownedLog);
    return all({
      reissueLands: reissue.out.outcome === 'primary',
      obligationStillOwnedAndOpen: item.status !== 'resolved' && item.ownerRef === GUIDE,
      clockUnmet: timer !== undefined && timer.state === 'running',
    });
  },

  // ---- REQ-COMM-018 (v2) unmatched queue timers -------------------------
  'unmatched-sender-queued-to-pool-with-timer': async () => {
    const decision = routeInboundV2(
      inbound({ personMatches: [], endpointOwnership: null, afterHours: false }),
    );
    const open = decision.workItemOpen;
    if (open === null) return false;
    const item = foldWorkItem(open, decision.timerEvents);
    const [timer] = foldTimers(decision.timerEvents);
    return all({
      routedToUnmatchedQueue:
        decision.attachToSubjectRef === null &&
        item.status === 'unmatched' &&
        item.ownerRef === null &&
        open.poolId === POOL,
      firstResponseRunning:
        timer !== undefined && timer.timerType === 'first_response' && timer.state === 'running',
      poolOwnedWork: decision.visibleWork.some(
        (entry) =>
          entry.kind === 'unmatched-intake' &&
          entry.ownerHint === POOL &&
          entry.subjectRef === null,
      ),
      contentStillScreened: decision.urgency.rulesetVersion === 'urgency-ruleset-synthetic-v1',
    });
  },

  'multi-match-never-attached-by-guess': async () => {
    const decision = routeInboundV2(
      inbound({
        personMatches: [PATIENT, 'person:synthetic-patient-002'],
        endpointOwnership: null,
      }),
    );
    return all({
      notAttached:
        decision.attachToSubjectRef === null &&
        decision.quarantineReason === 'multiple-person-matches',
      flaggedForManualMatch: decision.visibleWork.some(
        (entry) => entry.kind === 'unmatched-intake' && entry.subjectRef === null,
      ),
      timerRunsMeanwhile: decision.timerEvents.some((event) => event.eventType === 'timer_started'),
    });
  },

  'automated-ack-never-stops-first-response': async () => {
    const acked = routeInboundV2(inbound({ personMatches: [], endpointOwnership: null }));
    const stopped = routeInboundV2(
      inbound({
        personMatches: [],
        endpointOwnership: null,
        stopActive: true,
        providerEventKey: 'evt:synthetic-stop',
      }),
    );
    const running = (decision: typeof acked) =>
      foldTimers(decision.timerEvents).every(
        (timer) =>
          computeTimerState(
            timer,
            minusSeconds(dueAtFor(intakePolicy, 'first_response', RECEIVED), 1),
          ) === 'running',
      ) && !decision.timerEvents.some((event) => clockSatisfying.includes(event.eventType));
    return all({
      ackIsNotAHumanResponse:
        acked.autoAck !== null && acked.autoAck.countsAsHumanResponse === false,
      ackedTimerRuns: running(acked) && acked.timerEvents.length > 0,
      stopSuppressesAckNotTimer:
        stopped.autoAckSkipped === 'stop-active' &&
        running(stopped) &&
        stopped.timerEvents.some((event) => event.eventType === 'timer_started'),
    });
  },

  'unverified-number-flagged-then-certified': async () => {
    const decision = routeInboundV2(
      inbound({
        endpointOwnership: { personRef: PATIENT, status: 'unverified', verifiedAtEpoch: null },
      }),
    );
    const link = linkCertifiedMatch(
      decision,
      {
        personRef: PATIENT,
        certifiedBy: GUIDE,
        certifiedAt: '2026-09-13T13:00:00Z',
        evidenceRef: 'evidence:synthetic-identity-check',
        authorityEpoch: 2,
      },
      2,
    );
    return all({
      flaggedForManualMatch:
        decision.quarantineReason === 'endpoint-unverified' &&
        decision.attachToSubjectRef === null &&
        decision.visibleWork.some((entry) => entry.kind === 'unmatched-intake'),
      linkedOnlyProspectively:
        link.rewritesOriginal === false && link.originalPosture === 'unmatched',
    });
  },

  // ---- REQ-COMM-019 tier SLA policy and time-to-breach order (WP-022) ----
  'tier-policy-selected-as-of-date': async () => {
    const policies = [conciergeV1, conciergeV2];
    const march = resolveSlaPolicy(policies, 'concierge', '2026-03-01');
    const july = resolveSlaPolicy(policies, 'concierge', '2026-07-01');
    if (july === undefined) return false;
    return all({
      versionAsOfDate: march?.version === 1 && july.version === 2,
      durationFromTierPolicy: dueAtFor(july, 'first_response', T8) === '2026-09-12T08:30:00Z',
    });
  },

  'unknown-tier-gets-no-invented-policy': async () => {
    return all({
      unknownTierUndefined:
        resolveSlaPolicy([conciergeV1, conciergeV2], 'no-such-tier', '2026-07-01') === undefined,
    });
  },

  'future-version-inert-until-effective-date': async () => {
    const policies = [conciergeV1, conciergeV2];
    return all({
      dayBeforeUsesPrior:
        resolveSlaPolicy(policies, 'concierge', '2026-05-31')?.firstResponseTargetMinutes === 60,
      effectiveDayUsesNew:
        resolveSlaPolicy(policies, 'concierge', '2026-06-01')?.firstResponseTargetMinutes === 30,
    });
  },

  'worklist-orders-by-time-to-breach': async () => {
    const now = '2026-09-12T10:00:00Z';
    const entry = (id: string, dueAt: string | null) =>
      toWorklistEntry(
        worklistItem(id, T8, dueAt !== null),
        dueAt === null ? [] : [slaTimer({ dueAt })],
        now,
      );
    const sorted = prioritizeWorklist([
      entry('wi-admin', null),
      entry('wi-later', '2026-09-12T12:00:00Z'),
      entry('wi-soon', '2026-09-12T10:30:00Z'),
      entry('wi-breached', T9),
    ]);
    return all({
      breachedThenNearestThenNonSla: same(
        sorted.map((item) => item.item.workItemId),
        ['wi-breached', 'wi-soon', 'wi-later', 'wi-admin'],
      ),
    });
  },

  // ---- REQ-COMM-020 (v2) hard escalation (WP-022, WP-030 v1) ------------
  'target-elapsed-notifies-owner-then-supervisor': async () => {
    const atTarget = planEscalation(conciergeV1, slaTimer(), T9);
    const before = planEscalation(conciergeV1, slaTimer(), '2026-09-12T08:59:00Z');
    return all({
      ownerThenSupervisor: same(
        atTarget.map((step) => step.step.action),
        ['notify_owner', 'notify_supervisor'],
      ),
      supervisorWatches: atTarget.some((step) => step.step.target === SUPERVISOR),
      nothingBeforeTarget: before.length === 0,
    });
  },

  'five-hour-breach-hard-escalates-high-priority': async () => {
    const at = '2026-09-12T13:00:00Z';
    const fired = planEscalation(conciergeV1, slaTimer(), at);
    const log = escalatedLog(at);
    const item = foldWorkItem(workOpen, log);
    const [timer] = foldTimers(log);
    const last = fired.at(-1);
    return all({
      hardStepAtFiveHours:
        last !== undefined &&
        last.step.afterMinutes === 300 &&
        last.step.action === 'mark_priority_high',
      teamQueueHighPriority: item.escalated && item.priority === 'high',
      appendOnlyAuditInOrder: same(
        log
          .filter((event) => event.eventType === 'escalated')
          .map((event) => [event.escalationAction, event.occurredAt]),
        fired.map((step) => [step.step.action, at]),
      ),
      timerStateCarried: timer !== undefined && computeTimerState(timer, at) === 'breached',
    });
  },

  'paused-interval-delays-hard-escalation': async () => {
    const paused = slaTimer({ pausedTotalSeconds: 7200 });
    const atFiveWall = planEscalation(conciergeV1, paused, '2026-09-12T13:00:00Z');
    const atFiveActive = planEscalation(conciergeV1, paused, '2026-09-12T15:00:00Z');
    return all({
      activeElapsedOnly:
        Math.abs(activeElapsedMinutes(paused, '2026-09-12T13:00:00Z') - 180) < 1e-6,
      notPremature: !atFiveWall.some((step) => step.step.afterMinutes === 300),
      firesAtFiveActiveHours: atFiveActive.some((step) => step.step.afterMinutes === 300),
    });
  },

  'escalated-thread-stays-with-owner-until-claimed': async () => {
    const log = escalatedLog('2026-09-12T13:00:00Z');
    const before = foldWorkItem(workOpen, log);
    const claim = claimThreadEvents({
      thread: { ...v1Thread(), escalated: true },
      taskBaseSeq: log.length,
      actorRef: COVER,
      occurredAt: '2026-09-12T13:15:00Z',
      context: handoffContext,
    });
    const [event] = claim;
    const full = [...log, ...claim];
    const after = foldWorkItem(workOpen, full);
    return all({
      staysWithOriginalOwner: before.ownerRef === GUIDE && before.escalated,
      claimIsAReassignment:
        event !== undefined && event.eventType === 'reassigned' && event.fromOwnerRef === GUIDE,
      claimantOwnsAfterwards: after.ownerRef === COVER && after.watchers.includes(GUIDE),
      ownershipHistoryReconstructable: same(
        full
          .filter((entry) => entry.eventType === 'assigned' || entry.eventType === 'reassigned')
          .map((entry) => entry.toOwnerRef),
        [GUIDE, COVER],
      ),
    });
  },

  // ---- REQ-COMM-021 (v2) supervisor force-reassignment (WP-022, WP-030) --
  'supervisor-force-reassign-with-context': async () => {
    const item = foldWorkItem(workOpen, [
      ...ownedLog,
      reassignment(6, GUIDE, COVER, '2026-09-12T13:15:00Z'),
    ]);
    return all({
      namedGuideOwns: item.ownerRef === COVER,
      priorOwnerDemotedToWatcher: item.watchers.includes(GUIDE) && !item.watchers.includes(COVER),
    });
  },

  'force-reassign-without-context-refused': async () => {
    return all({
      contextRequired: throws(() =>
        applyWorkItemEvent(
          foldWorkItem(workOpen, ownedLog),
          reassignment(6, GUIDE, COVER, '2026-09-12T13:15:00Z', null),
        ),
      ),
    });
  },

  'successive-reassignments-keep-one-owner': async () => {
    const third = 'guide:synthetic-3';
    const item = foldWorkItem(workOpen, [
      ...ownedLog,
      reassignment(6, GUIDE, COVER, '2026-09-12T13:15:00Z'),
      reassignment(7, COVER, third, '2026-09-12T13:20:00Z'),
    ]);
    return all({
      exactlyOneOwner: item.ownerRef === third,
      everyPriorOwnerWatches:
        item.watchers.includes(GUIDE) &&
        item.watchers.includes(COVER) &&
        !item.watchers.includes(third),
    });
  },

  'takeover-claim-carries-thread-context': async () => {
    const [event] = claimThreadEvents({
      thread: { ...v1Thread(), escalated: true },
      taskBaseSeq: ownedLog.length,
      actorRef: COVER,
      occurredAt: '2026-09-12T13:15:00Z',
      context: handoffContext,
    });
    return all({
      contextTravels:
        event !== undefined &&
        event.contextPackage === handoffContext &&
        event.reason === 'escalation' &&
        event.toOwnerRef === COVER,
      unescalatedOwnedRefused: throws(() =>
        claimThreadEvents({
          thread: v1Thread(),
          taskBaseSeq: ownedLog.length,
          actorRef: COVER,
          occurredAt: '2026-09-12T13:15:00Z',
          context: handoffContext,
        }),
      ),
    });
  },

  // ---- REQ-COMM-026 incident openable from a patient report -------------
  'patient-report-opens-structural-intake': async () => {
    const containment = reportWrongPerson(wrongPersonReport(), []);
    return all({
      structuralIntakeOnly:
        containment.breachIntake.intakeKind === 'wrong-disclosure' &&
        containment.breachIntake.reportSource === 'patient' &&
        containment.breachIntake.adjudicated === false &&
        containment.breachIntake.forwardOwner === 'WP-098' &&
        containment.breachIntake.discoveredAt === STOP_AT,
      privacyReviewOpened:
        containment.privacyEvaluation.kind === 'privacy-evaluation' &&
        containment.privacyEvaluation.risk === 'critical',
    });
  },

  'patient-report-without-sent-content-refused': async () => {
    const base = wrongPersonReport();
    return all({
      sentContentRequired: throws(() =>
        reportWrongPerson(
          wrongPersonReport({ evidence: { ...base.evidence, sentContentRefs: [] } }),
          [],
        ),
      ),
    });
  },

  'patient-report-window-must-end-by-report': async () => {
    const base = wrongPersonReport();
    return all({
      windowEndingAtReportAccepted: !throws(() =>
        reportWrongPerson(
          wrongPersonReport({ evidence: { ...base.evidence, windowEnd: STOP_AT } }),
          [],
        ),
      ),
      windowPastReportRefused: throws(() =>
        reportWrongPerson(
          wrongPersonReport({ evidence: { ...base.evidence, windowEnd: '2026-09-12T13:30:01Z' } }),
          [],
        ),
      ),
      reversedWindowRefused: throws(() =>
        reportWrongPerson(
          wrongPersonReport({
            evidence: {
              ...base.evidence,
              windowStart: '2026-09-12T13:10:00Z',
              windowEnd: '2026-09-12T13:00:00Z',
            },
          }),
          [],
        ),
      ),
    });
  },

  'patient-report-freezes-later-sends': async () => {
    const first = reportWrongPerson(wrongPersonReport(), []);
    const replay = reportWrongPerson(wrongPersonReport(), []);
    const trace = await drive({ facts: () => ({ directives: [first.directive] }) });
    return all({
      laterSendBlocked: trace.out.denial === 'suppressed' && trace.requests.length === 0,
      replayIdempotent:
        first.privacyEvaluation.idempotencyKey === replay.privacyEvaluation.idempotencyKey &&
        same(first.directive, replay.directive),
    });
  },

  // ---- REQ-COMM-027 (v2) quick touch (WP-022) ---------------------------
  'quick-touch-keeps-owner-and-thread-open': async () => {
    const touch = holdingReplyEvents({
      workItemId: WI,
      baseSeq: ownedLog.length,
      occurredAt: DAY,
      actorRef: GUIDE,
      resolutionDueAt: '2026-09-12T18:00:00Z',
    });
    const item = foldWorkItem(workOpen, [...ownedLog, ...touch]);
    return all({
      stillAssignedToSender: item.ownerRef === GUIDE,
      stillOpen:
        item.status !== 'resolved' && !touch.some((event) => event.eventType === 'resolved'),
    });
  },

  'holding-reply-never-claims-ownership': async () => {
    const unowned = ownedLog.slice(0, 4);
    const touch = holdingReplyEvents({
      workItemId: WI,
      baseSeq: unowned.length,
      occurredAt: DAY,
      actorRef: GUIDE,
      resolutionDueAt: '2026-09-12T18:00:00Z',
    });
    return all({
      notAnAcceptanceEvent: !acceptanceEventTypes.includes('holding_reply'),
      noOwnerFromATouch: foldWorkItem(workOpen, [...unowned, ...touch]).ownerRef === null,
    });
  },

  'resolution-window-starts-at-the-touch': async () => {
    const touch = holdingReplyEvents({
      workItemId: WI,
      baseSeq: ownedLog.length,
      occurredAt: DAY,
      actorRef: GUIDE,
      resolutionDueAt: '2026-09-12T18:00:00Z',
    });
    const resolution = foldTimers([...ownedLog, ...touch]).find(
      (timer) => timer.timerType === 'resolution',
    );
    if (resolution === undefined) return false;
    return all({
      startsAtTouch: resolution.startedAt === DAY && resolution.dueAt === '2026-09-12T18:00:00Z',
      runsUntilDue: computeTimerState(resolution, '2026-09-12T17:59:59Z') === 'running',
      breachesAtDue: computeTimerState(resolution, '2026-09-12T18:00:00Z') === 'breached',
    });
  },

  'resolution-window-escalates-on-its-own': async () => {
    const resolution = slaTimer({
      timerType: 'resolution',
      startedAt: DAY,
      dueAt: '2026-09-12T18:00:00Z',
    });
    return all({
      quietBeforeItsTarget:
        planEscalation(conciergeV1, resolution, '2026-09-12T14:59:59Z').length === 0,
      escalatesFromItsOwnStart:
        planEscalation(conciergeV1, resolution, '2026-09-12T15:00:00Z').length === 2,
    });
  },

  // ---- REQ-COMM-028 PTO reassignment carries context (WP-023) -----------
  'pto-reassignment-carries-full-context': async () => {
    const plan = planCoverageReassignment({
      window: ptoWindow,
      ownedItems: [
        { workItemId: WI, contextPackage: handoffContext },
        { workItemId: 'work:synthetic-002', contextPackage: handoffContext },
      ],
    });
    return all({
      everyItemPlanned: same(
        plan.map((entry) => entry.workItemId),
        [WI, 'work:synthetic-002'],
      ),
      toCoverageOwnerWithContext: plan.every(
        (entry) =>
          entry.toOwnerRef === COVER &&
          entry.reason === 'pto' &&
          entry.contextPackage === handoffContext,
      ),
    });
  },

  'owned-item-without-context-refused': async () => {
    return all({
      contextRequired: throws(() =>
        planCoverageReassignment({
          window: ptoWindow,
          ownedItems: [{ workItemId: WI } as OwnedItemHandoff],
        }),
      ),
    });
  },

  'duplicate-or-empty-coverage-plan-refused': async () => {
    return all({
      duplicateRefused: throws(() =>
        planCoverageReassignment({
          window: ptoWindow,
          ownedItems: [
            { workItemId: WI, contextPackage: handoffContext },
            { workItemId: WI, contextPackage: handoffContext },
          ],
        }),
      ),
      emptyRefused: throws(() => planCoverageReassignment({ window: ptoWindow, ownedItems: [] })),
    });
  },

  'coverage-reassignment-folds-to-coverer': async () => {
    const [entry] = planCoverageReassignment({
      window: ptoWindow,
      ownedItems: [{ workItemId: WI, contextPackage: handoffContext }],
    });
    if (entry === undefined) return false;
    const item = foldWorkItem(workOpen, [
      ...ownedLog,
      wiEvent(6, 'reassigned', ptoWindow.fromAt, {
        actorRef: SUPERVISOR,
        fromOwnerRef: GUIDE,
        toOwnerRef: entry.toOwnerRef,
        reason: entry.reason,
        contextPackage: entry.contextPackage,
      }),
    ]);
    return all({
      covererOwns: item.ownerRef === COVER,
      ownerKeptInTheLoop: item.watchers.includes(GUIDE),
    });
  },

  // ---- REQ-COMM-030 win-back respects per-channel consent ---------------
  'marketing-revoked-only-transactional-arrives': async () => {
    const winback = await drive({
      intent: intentFor({ purpose: 'marketing', idempotencyKey: 'intent:synthetic-winback' }),
      facts: () => ({
        consentState: consentRow({ purpose: 'marketing', currentState: 'opted_out' }),
      }),
    });
    const care = await drive();
    return all({
      winbackNotSent:
        winback.out.denial === 'consent-denied' &&
        winback.requests.length === 0 &&
        winback.work.length === 0,
      transactionalArrives: care.out.outcome === 'primary',
    });
  },

  'absent-or-carrier-stopped-consent-fails-closed': async () => {
    const absent = await drive({ facts: () => ({ consentState: null }) });
    const carrier = await drive({ facts: () => ({ carrierStopSet: true }) });
    const otherScope = await drive({
      facts: () => ({ consentState: consentRow({ purpose: 'operations' }) }),
    });
    return all({
      noRowNoSend: absent.out.denial === 'consent-denied' && absent.requests.length === 0,
      carrierStopNoSend: carrier.out.denial === 'consent-denied' && carrier.requests.length === 0,
      anotherScopeIsNoConsent:
        otherScope.out.denial === 'consent-denied' && otherScope.requests.length === 0,
    });
  },

  'winback-stop-suppresses-marketing-only': async () => {
    const directives = [stop({ purpose: 'marketing' })];
    const winback = await drive({
      intent: intentFor({ purpose: 'marketing', idempotencyKey: 'intent:synthetic-winback' }),
      facts: () => ({ directives, consentState: consentRow({ purpose: 'marketing' }) }),
    });
    const care = await drive({ facts: () => ({ directives }) });
    const operations = await drive({
      intent: intentFor({ purpose: 'operations', idempotencyKey: 'intent:synthetic-ops' }),
      facts: () => ({ directives, consentState: consentRow({ purpose: 'operations' }) }),
    });
    return all({
      marketingSuppressed: winback.out.denial === 'suppressed' && winback.requests.length === 0,
      treatmentContinues: care.out.outcome === 'primary',
      operationsContinues: operations.out.outcome === 'primary',
    });
  },

  'expired-or-imported-consent-is-no-send': async () => {
    const expired = await drive({
      facts: () => ({ consentState: consentRow({ expiresAt: '2026-09-12T13:00:00Z' }) }),
    });
    const [decision] = expired.decisions;
    return all({
      expiredConsentNoSend:
        expired.out.denial === 'consent-denied' &&
        expired.requests.length === 0 &&
        decision?.decision.consent?.reason === 'consent-expired',
      importedConsentRefused: throws(() =>
        assertLiveEvidence(
          { origin: 'imported-history', ref: 'import:synthetic-optin' },
          'consent',
        ),
      ),
    });
  },

  // ---- REQ-COMM-033 concierge acknowledgements and lapsed SLA -----------
  'after-hours-ack-sets-expectation-with-911': async () => {
    const decision = routeInboundV2(inbound());
    const template = ackTemplate(decision.autoAck?.templateRef);
    if (template === undefined || decision.autoAck === null) return false;
    return all({
      afterHoursOccasion: decision.autoAck.occasion === 'after-hours',
      saysWhenAHumanReplies: /business hours|office opens|morning/i.test(template.content),
      emergencyGuidance: containsEmergencyLine(template.content),
      noReassurance: !reassuranceOrDiagnosisIn(template.content),
    });
  },

  'lapsed-sla-escalates-internally': async () => {
    const fired = planEscalation(conciergeV1, slaTimer(), T9);
    const item = foldWorkItem(workOpen, escalatedLog(T9));
    return all({
      ownerAndSupervisorNotified: same(
        fired.map((step) => step.step.action),
        ['notify_owner', 'notify_supervisor'],
      ),
      escalatedInternally: item.escalated && item.ownerRef === GUIDE,
    });
  },

  'escalation-waits-for-the-target-minute': async () => {
    return all({
      nothingOneSecondEarly:
        planEscalation(conciergeV1, slaTimer(), minusSeconds(T9, 1)).length === 0,
      firesAtTheTarget: planEscalation(conciergeV1, slaTimer(), T9).length === 2,
    });
  },

  'urgent-ack-redirects-to-emergency-at-any-hour': async () => {
    const urgency = {
      level: 'urgent' as const,
      rulesetVersion: 'urgency-ruleset-synthetic-v1',
      source: 'keyword-screen',
    };
    const afterHours = routeInboundV2(inbound({ urgency }));
    const businessUrgent = routeInboundV2(
      inbound({ urgency, afterHours: false, providerEventKey: 'evt:synthetic-bh-urgent' }),
    );
    const businessRoutine = routeInboundV2(
      inbound({ afterHours: false, providerEventKey: 'evt:synthetic-bh-routine' }),
    );
    const afterTemplate = ackTemplate(afterHours.autoAck?.templateRef);
    return all({
      afterHoursUrgentEscalatingWith911:
        afterHours.autoAck?.emergencyRedirect === true &&
        afterTemplate !== undefined &&
        containsEmergencyLine(afterTemplate.content) &&
        !reassuranceOrDiagnosisIn(afterTemplate.content),
      businessHoursEmergencyRedirect:
        businessUrgent.autoAck?.templateRef === EMERGENCY_REDIRECT_ACK.templateRef &&
        businessUrgent.autoAck.emergencyRedirect &&
        containsEmergencyLine(EMERGENCY_REDIRECT_ACK.content),
      businessHoursDisclosedSla:
        businessRoutine.autoAck?.templateRef === BUSINESS_HOURS_ROUTINE_ACK.templateRef &&
        businessRoutine.autoAck.occasion === 'business-hours' &&
        BUSINESS_HOURS_ROUTINE_ACK.content.includes(DISCLOSED_BUSINESS_HOURS_SLA_TEXT),
    });
  },

  // ---- REQ-COMM-038 consented broadcast: quiet hours and 10DLC ----------
  'consented-broadcast-sends-inside-window': async () => {
    const recipient1 = recipientPair(1, 'marketing');
    const trace = await drive({
      thread: recipient1.thread,
      intent: recipient1.intent,
      facts: () => ({ consentState: recipient1.consentState }),
    });
    const [decision] = trace.decisions;
    return all({
      sent: trace.out.outcome === 'primary',
      insideRecipientWindow:
        decision !== undefined &&
        decision.decision.window?.state === 'open' &&
        decision.decision.window.localHour === 10,
    });
  },

  'unregistered-10dlc-purpose-blocks-broadcast': async () => {
    const recipient1 = recipientPair(1, 'marketing');
    const trace = await drive({
      thread: recipient1.thread,
      intent: recipient1.intent,
      facts: () => ({
        consentState: recipient1.consentState,
        rails: [
          railElig('RAIL-003', { campaign: careOnlyCampaign('registered') }),
          railElig('RAIL-004', { campaign: careOnlyCampaign('registered') }),
        ],
      }),
    });
    return all({
      blocked: trace.out.denial === 'campaign-unregistered' && trace.requests.length === 0,
      ownedHardFailure: trace.work.some((entry) => entry.kind === 'hard-failure'),
    });
  },

  'broadcast-0759-held-0800-sends': async () => {
    const recipient1 = recipientPair(1, 'marketing');
    const at = (instant: string) =>
      drive({
        thread: recipient1.thread,
        intent: recipient1.intent,
        clock: [instant],
        facts: () => ({ consentState: recipient1.consentState }),
      });
    const held = await at('2026-09-12T11:59:00Z');
    const sent = await at('2026-09-12T12:00:00Z');
    return all({
      heldAt0759:
        held.out.outcome === 'deferred' &&
        held.out.nextOpenAt === '2026-09-12T12:00:00Z' &&
        held.requests.length === 0,
      sentAt0800: sent.out.outcome === 'primary',
    });
  },

  'pending-registration-blocks-then-registered-sends': async () => {
    const pendingRails = await drive({
      facts: () => ({
        rails: [
          railElig('RAIL-003', { campaign: careOnlyCampaign('pending') }),
          railElig('RAIL-004', { campaign: careOnlyCampaign('pending') }),
        ],
      }),
    });
    const registered = await drive({
      facts: () => ({
        rails: [railElig('RAIL-003', { campaign: careOnlyCampaign('registered') })],
      }),
    });
    return all({
      pendingBlocks:
        pendingRails.out.denial === 'campaign-unregistered' && pendingRails.requests.length === 0,
      registeredSends: registered.out.outcome === 'primary',
    });
  },

  // ---- REQ-COMM-042 recall outreach consent and deceased suppression ----
  'recall-only-on-currently-consented-channel': async () => {
    const sms = await drive({
      intent: intentFor({ purpose: 'operations', idempotencyKey: 'intent:synthetic-recall' }),
      facts: () => ({ consentState: consentRow({ purpose: 'operations' }) }),
    });
    const email = await drive({
      thread: emailThread,
      intent: { ...emailIntent, purpose: 'operations' },
      primaryRail: 'RAIL-009',
      secondaryRail: null,
      facts: () => ({ template: EMAIL_NOTICE, consentState: null }),
    });
    return all({
      consentedChannelSends: sms.out.outcome === 'primary',
      unconsentedChannelSilent: email.out.denial === 'consent-denied' && !sentOn(email, 'RAIL-009'),
    });
  },

  'deceased-suppression-blocks-every-path': async () => {
    const directives = [deceased()];
    const routine = await drive({ facts: () => ({ directives }) });
    const urgent = await drive({
      intent: intentFor({ urgency: 'urgent', idempotencyKey: 'intent:synthetic-urgent-recall' }),
      facts: () => ({ directives }),
    });
    const email = await drive({
      thread: emailThread,
      intent: emailIntent,
      primaryRail: 'RAIL-009',
      secondaryRail: null,
      facts: () => ({
        directives,
        template: EMAIL_NOTICE,
        consentState: consentRow({ channel: 'email' }),
      }),
    });
    return all({
      everyPathSuppressed: [routine, urgent, email].every(
        (trace) => trace.out.denial === 'suppressed' && trace.requests.length === 0,
      ),
      reportedAsDeceased: [routine, urgent, email].every((trace) =>
        trace.decisions.every((entry) =>
          entry.decision.suppression?.kinds.includes('deceased-suppression'),
        ),
      ),
    });
  },

  'recall-consent-expiry-checked-at-attempt-instant': async () => {
    const at = (instant: string) =>
      drive({
        intent: intentFor({ purpose: 'operations', idempotencyKey: 'intent:synthetic-recall' }),
        clock: [instant],
        facts: () => ({
          consentState: consentRow({ purpose: 'operations', expiresAt: '2026-09-12T14:00:30Z' }),
        }),
      });
    const live = await at(DAY);
    const lapsed = await at('2026-09-12T14:00:30Z');
    return all({
      sendsWhileLive: live.out.outcome === 'primary',
      refusedAtExpiryInstant:
        lapsed.out.denial === 'consent-denied' && lapsed.requests.length === 0,
    });
  },

  'deceased-queue-cancelled-and-grace-refused': async () => {
    const plan = planSuppressionPropagation(deceased(), [
      pending('r-sms', { purpose: 'operations' }),
      pending('r-email', {
        purpose: 'operations',
        rail: 'RAIL-009',
        channel: 'email_notification',
        endpointRef: EMAIL,
      }),
      pending('r-local', { purpose: 'operations', rail: 'local-queue' }),
    ]);
    return all({
      everyQueueCancelled: same(
        plan.cancelled.map((entry) => entry.intentKey),
        ['r-sms', 'r-email', 'r-local'],
      ),
      vendorSidePropagation: plan.vendorSidePropagationRequired,
      gracePeriodRefused: throws(() =>
        planSuppressionPropagation(deceased({ gracePeriodSends: 1 as unknown as 0 }), []),
      ),
    });
  },
};

const allProbes: Readonly<Record<string, Probe>> = { ...probes, ...newProbes };

async function execute(name: string): Promise<boolean> {
  const probe = allProbes[name] as Probe | undefined;
  if (probe === undefined) throw new Error(`unknown fixture probe ${name}`);
  return probe();
}

describe('WP-044 requirement fixture matrix (v2)', () => {
  it.each(fixtureFiles)('%s executes four classed probes against the real path', async (file) => {
    const requirement = requirementOf(file);
    const fixture = load(file);
    expect(fixture.requirement).toBe(requirement);
    expect(fixture.synthetic).toBe(true);
    expect(fixture.cases.map((entry) => entry.class)).toEqual(classes);
    expect(new Set(fixture.cases.map((entry) => entry.probe)).size).toBe(4);
    for (const fixtureCase of fixture.cases) {
      expect(fixtureCase.clauses.length, `${fixtureCase.probe} names no clause`).toBeGreaterThan(0);
      for (const clause of fixtureCase.clauses) {
        if (canonical !== null)
          expect(clauseExists(canonical, requirement, clause), `${requirement} ${clause}`).toBe(
            true,
          );
        // A fixture may claim only a clause the contract disposes as encoded.
        if (dispositions !== null)
          expect(dispositions.get(`${requirement} ${clause}`), `${requirement} ${clause}`).toBe(
            'encoded',
          );
      }
      expect(await execute(fixtureCase.probe), `${requirement} ${fixtureCase.class}`).toBe(true);
    }
  });

  it('every registered probe is claimed by exactly one fixture case', () => {
    const claimed = fixtureFiles.flatMap((file) => load(file).cases.map((entry) => entry.probe));
    expect(new Set(claimed).size).toBe(claimed.length);
    expect([...claimed].sort()).toEqual(Object.keys(allProbes).sort());
  });

  it.skipIf(dispositions === null)(
    'the contract disposition tables parse for every fixture requirement (needs the private contract document)',
    () => {
      if (dispositions === null) return;
      for (const file of fixtureFiles) {
        const requirement = requirementOf(file);
        expect(
          [...dispositions.keys()].some((key) => key.startsWith(`${requirement} `)),
          requirement,
        ).toBe(true);
      }
    },
  );

  it.skipIf(canonical !== null)(
    'clause existence is not checked in this run: the private canonical requirements are absent',
    () => {
      expect(canonical).toBeNull();
    },
  );
});
