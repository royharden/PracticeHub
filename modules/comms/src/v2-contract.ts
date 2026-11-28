/**
 * Thread API v2 shared contract (WP-044, provisional, synthetic-only).
 * Contract: docs/contracts/thread-api-v2.md.
 *
 * Every v2 unit builds against these frozen shapes and signatures so that the
 * send orchestrator, preflight composition, inbound routing, suppression and
 * provider edges can be built independently and joined without reinterpreting
 * each other's vocabulary. The application owns intent, attempt, receipt,
 * identity-posture and history truth; rails are delivery-only.
 *
 * Structural mirrors (no runtime edge, no new workspace dependency):
 * `DeceasedSuppressionDirective` (modules/identity/src/chart-lock.ts) and
 * `EndpointDisputeDirective` (modules/identity/src/endpoints.ts) are consumed as
 * data (FWD-PDP-044-SUPPRESSION, FWD-ID-044-DISPUTE).
 */

import type { ConsentDecision, ConsentPurpose, ConsentStateRow } from '@practicehub/consent';
import type { WorkItemRisk } from '@practicehub/events';

// ---------------------------------------------------------------------------
// Closed vocabularies
// ---------------------------------------------------------------------------

export const threadChannels = ['sms', 'secure_portal', 'email_notification', 'webchat'] as const;
export type ThreadChannel = (typeof threadChannels)[number];

export const identityPostures = [
  'matched',
  'unmatched',
  'disputed',
  'reverification-required',
] as const;
export type IdentityPosture = (typeof identityPostures)[number];

export const historyCompletenessValues = ['complete', 'partial', 'unknown'] as const;
export type HistoryCompleteness = (typeof historyCompletenessValues)[number];

export type SendPurpose = ConsentPurpose;
export type Urgency = 'routine' | 'urgent';

// ---------------------------------------------------------------------------
// Rails and the provider-neutral result vocabulary
// ---------------------------------------------------------------------------

export const railIds = ['RAIL-003', 'RAIL-004', 'RAIL-009'] as const;
export type RailId = (typeof railIds)[number];

export type ProviderClass = 'twilio-class' | 'telnyx-class' | 'esp-class';

/** Pinned synthetic provider contracts. RAIL-004 is a placeholder label only:
 * it is never evidence of a real Telnyx certification or API version. */
export const railContracts: Readonly<
  Record<
    RailId,
    {
      readonly providerClass: ProviderClass;
      readonly contractVersion: string;
      readonly name: string;
    }
  >
> = Object.freeze({
  'RAIL-003': {
    providerClass: 'twilio-class',
    contractVersion: 'cpaas-api-v1',
    name: 'twilio-sim',
  },
  'RAIL-004': {
    providerClass: 'telnyx-class',
    contractVersion: 'telnyx-class-sim-contract-v1',
    name: 'cpaas-b-sim',
  },
  'RAIL-009': {
    providerClass: 'esp-class',
    contractVersion: 'esp-sim-contract-v1',
    name: 'esp-sim',
  },
});

export const effectStates = ['unknown', 'partial', 'landed', 'not-landed'] as const;
export type EffectState = (typeof effectStates)[number];

/** The common closed provider status vocabulary. Provider-specific strings are
 * mapped at the adapter edge; the orchestrator only ever sees these. */
export const providerStatuses = [
  'accepted',
  'deduplicated',
  'throttled',
  'rejected',
  'uncertain',
  'unauthorized',
  'conflict',
  'unavailable',
  'malformed',
] as const;
export type ProviderStatus = (typeof providerStatuses)[number];

export interface ProviderResult {
  readonly providerClass: ProviderClass;
  readonly providerContractVersion: string;
  readonly railId: RailId;
  readonly attemptId: string;
  readonly effectKey: string;
  readonly receiptRef: string | null;
  readonly status: ProviderStatus;
  readonly effectState: EffectState;
  readonly requiresReconciliation: boolean;
  readonly retryAfterSeconds: number | null;
  readonly synthetic: true;
}

export const receiptOutcomes = [
  'delivered',
  'failed',
  'undeliverable',
  'bounced',
  'complained',
  'stop',
] as const;
export type ReceiptOutcome = (typeof receiptOutcomes)[number];

/** A provider receipt/callback, correlated to exactly one attempt effect. */
export interface ProviderReceipt {
  readonly tenantId: string;
  readonly railId: RailId;
  readonly receiptEventKey: string;
  readonly attemptId: string;
  readonly effectKey: string;
  readonly outcome: ReceiptOutcome;
  readonly observedAt: string;
  /** Provider-side ordering hint when present; never trusted over observedAt. */
  readonly providerSeq: number | null;
  readonly synthetic: true;
}

// ---------------------------------------------------------------------------
// Send intent and attempts
// ---------------------------------------------------------------------------

/** Persisted before any external effect; immutable once persisted. */
export interface SendIntent {
  readonly tenantId: string;
  readonly threadId: string;
  readonly messageId: string;
  /** Original intent order, stable across outage queues and recovery flushes. */
  readonly intentSeq: number;
  readonly idempotencyKey: string;
  readonly personRef: string | null;
  readonly endpointRef: string;
  readonly channel: ThreadChannel;
  readonly purpose: SendPurpose;
  readonly urgency: Urgency;
  readonly payloadRef: string;
  readonly templateRef: string;
  readonly templateVersion: string;
  readonly owningAddressRef: string;
  readonly authorityEpoch: number;
  readonly requestedAt: string;
  readonly expiresAt: string | null;
}

export const intentStates = [
  'prepared',
  'deferred',
  'blocked',
  'attempting',
  'reconciling',
  'landed',
  'failed',
  'cancelled',
] as const;
export type IntentState = (typeof intentStates)[number];

/** Deterministic attempt identity: one key per (intent, rail, ordinal). */
export function attemptIdFor(intent: SendIntent, railId: RailId, ordinal: number): string {
  if (!Number.isSafeInteger(ordinal) || ordinal < 1) {
    throw new Error('attempt ordinal must be a positive integer');
  }
  return JSON.stringify([intent.tenantId, intent.idempotencyKey, railId, ordinal]);
}

// ---------------------------------------------------------------------------
// Suppression directives (consumed as data; never copied into a provider)
// ---------------------------------------------------------------------------

export type SuppressionDirective =
  | {
      readonly kind: 'stop';
      readonly directiveId: string;
      readonly tenantId: string;
      readonly personRef: string | null;
      readonly endpointRef: string | null;
      readonly channel: ThreadChannel | 'all';
      /** An ambiguous "stop texting me" is `all-non-essential` (REQ-COMM-022 EX1). */
      readonly purpose: SendPurpose | 'all-non-essential' | 'all';
      readonly effectiveAt: string;
      readonly evidenceRef: string;
      readonly policyVersion: string;
    }
  | {
      /** Mirror of identity DeceasedSuppressionDirective. */
      readonly kind: 'deceased-suppression';
      readonly directiveId: string;
      readonly tenantId: string;
      readonly personRef: string;
      readonly effectiveAt: string;
      readonly evidenceRef: string;
      readonly vendorSidePropagationRequired: true;
      readonly gracePeriodSends: 0;
    }
  | {
      /** Mirror of identity EndpointDisputeDirective. */
      readonly kind: 'endpoint-dispute';
      readonly directiveId: string;
      readonly tenantId: string;
      readonly endpointRef: string;
      readonly suppressPersonRefs: readonly string[];
      readonly effectiveAt: string;
      readonly evidenceRef: string;
      readonly resumeRequires: 'human-endpoint-ownership-resolution';
    }
  | {
      readonly kind: 'wrong-person-freeze';
      readonly directiveId: string;
      readonly tenantId: string;
      readonly endpointRef: string;
      readonly personRef: string;
      readonly effectiveAt: string;
      readonly evidenceRef: string;
    }
  | {
      readonly kind: 'recycled-endpoint';
      readonly directiveId: string;
      readonly tenantId: string;
      readonly endpointRef: string;
      readonly priorPersonRef: string;
      readonly effectiveAt: string;
      readonly evidenceRef: string;
    }
  | {
      readonly kind: 'unsafe-contact';
      readonly directiveId: string;
      readonly tenantId: string;
      readonly personRef: string;
      readonly endpointRef: string | null;
      readonly channel: ThreadChannel | 'all';
      readonly purpose: SendPurpose | 'all';
      readonly effectiveAt: string;
      readonly evidenceRef: string;
    };

export type SuppressionDirectiveKind = SuppressionDirective['kind'];

export interface SuppressionCheckInput {
  readonly tenantId: string;
  readonly personRef: string | null;
  readonly endpointRef: string;
  readonly channel: ThreadChannel;
  readonly purpose: SendPurpose;
  readonly urgency: Urgency;
  readonly attemptAt: string;
}

export interface SuppressionDecision {
  readonly suppressed: boolean;
  readonly directiveIds: readonly string[];
  readonly kinds: readonly SuppressionDirectiveKind[];
}

/** Signature exported by suppression.ts as `evaluateSuppression`. */
export type EvaluateSuppression = (
  input: SuppressionCheckInput,
  directives: readonly SuppressionDirective[],
) => SuppressionDecision;

// ---------------------------------------------------------------------------
// Visible, owned work (never a silent drop or generic error)
// ---------------------------------------------------------------------------

export const visibleWorkKinds = [
  'unmatched-intake',
  'identity-reverification',
  'quiet-hours-expiry',
  'template-blocked',
  'consent-gap-outreach',
  'no-reachable-channel',
  'reconciliation',
  'failover-blocked',
  'hard-failure',
  'degraded-rail',
  'coverage-gap',
  'page-failure',
  'page-chain-exhausted',
  'privacy-evaluation',
  'suppression-leak-incident',
  'contact-recovery',
  'care-continuation',
] as const;
export type VisibleWorkKind = (typeof visibleWorkKinds)[number];

export interface VisibleWorkRequest {
  readonly tenantId: string;
  readonly kind: VisibleWorkKind;
  /** Deterministic; re-raising the same condition is idempotent. */
  readonly idempotencyKey: string;
  readonly threadId: string | null;
  readonly subjectRef: string | null;
  readonly reason: string;
  readonly evidenceRefs: readonly string[];
  readonly risk: WorkItemRisk;
  readonly openedAt: string;
  readonly ownerHint: string | null;
}

// ---------------------------------------------------------------------------
// Templates
// ---------------------------------------------------------------------------

export type MergeFieldClass = 'neutral' | 'identifying' | 'clinical';

export interface ApprovedTemplate {
  readonly templateRef: string;
  readonly version: string;
  readonly state: 'approved' | 'superseded' | 'frozen';
  readonly channels: readonly ThreadChannel[];
  readonly purposes: readonly SendPurpose[];
  readonly content: string;
  /** SHA-256 of `content`; a mismatch at send time is an altered template. */
  readonly contentSha256: string;
  readonly mergeFields: readonly { readonly name: string; readonly class: MergeFieldClass }[];
  readonly approvedBy: readonly string[];
  readonly approvedAt: string;
  readonly synthetic: true;
}

// ---------------------------------------------------------------------------
// Quiet hours (recipient-local [08:00, 21:00), inclusive/exclusive)
// ---------------------------------------------------------------------------

export const QUIET_HOURS_POLICY_VERSION = 'quiet-hours-v1:[08:00,21:00)';

export interface QuietHoursOverride {
  readonly justificationRef: string;
  readonly approverRef: string;
  readonly approverRole: 'practice-manager' | 'compliance-privacy-officer';
  readonly approvedAt: string;
}

export interface SendWindowInput {
  readonly instant: string;
  /** IANA zone from ConsentStateRow.quietHoursTz; unknown fails closed. */
  readonly timeZone: string;
  readonly purpose: SendPurpose;
  readonly urgency: Urgency;
  readonly expiresAt: string | null;
  readonly override: QuietHoursOverride | null;
}

export interface SendWindowDecision {
  readonly state: 'open' | 'deferred' | 'expired-before-open' | 'invalid-timezone' | 'expired';
  readonly localHour: number | null;
  readonly localMinute: number | null;
  /** The earliest allowed instant when deferred; null otherwise. */
  readonly nextOpenAt: string | null;
  readonly policyVersion: typeof QUIET_HOURS_POLICY_VERSION;
}

/** Signature exported by quiet-hours.ts as `evaluateSendWindow`. */
export type EvaluateSendWindow = (input: SendWindowInput) => SendWindowDecision;

// ---------------------------------------------------------------------------
// Attempt-time preflight
// ---------------------------------------------------------------------------

export interface RailEligibility {
  readonly railId: RailId;
  readonly baaCovered: boolean;
  /** 10DLC-class registration for SMS rails; null for non-SMS rails. The
   * synthetic registry double is versioned and is never real approval. */
  readonly campaign: {
    readonly state: 'registered' | 'pending' | 'rejected' | 'missing';
    readonly registryVersion: string;
    readonly campaignRef: string | null;
    readonly purposes: readonly SendPurpose[];
  } | null;
  readonly sendAuthoritativeAddressRefs: readonly string[];
  readonly health: 'healthy' | 'degraded' | 'down';
  /** Rails sharing an upstream are not independent recovery for each other. */
  readonly upstreamRef: string;
}

export const preflightDenials = [
  'consent-denied',
  'quiet-hours-deferred',
  'expired-before-open',
  'intent-expired',
  'invalid-timezone',
  'suppressed',
  'endpoint-not-verified',
  'baa-ineligible',
  'campaign-unregistered',
  'address-not-authoritative',
  'template-unapproved',
  'rail-down',
  'thread-authority-mismatch',
] as const;
export type PreflightDenial = (typeof preflightDenials)[number];

export interface PreflightDecision {
  readonly allow: boolean;
  readonly denial: PreflightDenial | null;
  readonly consent: ConsentDecision | null;
  readonly window: SendWindowDecision | null;
  readonly suppression: SuppressionDecision | null;
  readonly evaluatedAt: string;
}

export interface PreflightFacts {
  readonly consentState: ConsentStateRow | null;
  readonly carrierStopSet: boolean;
  readonly directives: readonly SuppressionDirective[];
  readonly rails: readonly RailEligibility[];
  readonly template: ApprovedTemplate | null;
  readonly quietHoursOverride: QuietHoursOverride | null;
}
