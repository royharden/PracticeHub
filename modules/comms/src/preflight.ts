/**
 * Attempt-time preflight (WP-044, thread API v2). Every attempt — first send,
 * retry, failover, auto-ack, fallback or resumed queue item — is decided here at
 * the actual attempt instant from freshly loaded facts. The first failing gate
 * decides; only a clean pass allows. Consent is never copied into a rail.
 */

import { canSend, canonicalConsentScopeKey, type ConsentChannel } from '@practicehub/consent';

import { resolveApprovedTemplate } from './template-policy.js';
import type { ThreadV2 } from './thread-v2.js';
import type {
  EvaluateSendWindow,
  EvaluateSuppression,
  PreflightDecision,
  PreflightDenial,
  PreflightFacts,
  RailId,
  SendIntent,
  SendWindowDecision,
  ThreadChannel,
} from './v2-contract.js';

export const consentChannelFor: Readonly<Record<ThreadChannel, ConsentChannel>> = Object.freeze({
  sms: 'sms',
  secure_portal: 'portal',
  email_notification: 'email',
  webchat: 'portal',
});

/** Channels whose attempts are gated by recipient-local quiet hours. */
const quietHoursChannels: ReadonlySet<ThreadChannel> = new Set(['sms']);

const cpaasRails: ReadonlySet<RailId> = new Set(['RAIL-003', 'RAIL-004']);

/** An auto-ack may answer a patient-initiated inbound outside the send window
 * only this soon after it arrived, and only with a PHI-free template. */
export const AUTO_ACK_REPLY_WINDOW_SECONDS = 900;

export interface PreflightDeps {
  readonly evaluateSendWindow: EvaluateSendWindow;
  readonly evaluateSuppression: EvaluateSuppression;
}

export interface PreflightInput {
  readonly intent: SendIntent;
  readonly thread: ThreadV2;
  readonly railId: RailId;
  readonly facts: PreflightFacts;
  readonly attemptAt: string;
  readonly actorRef: string;
  readonly autoAckReply: { readonly inboundReceivedAt: string } | null;
}

function ms(value: string, label: string): number {
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed)) throw new Error(`${label} is not a valid instant`);
  return parsed;
}

/** The single attempt-time gate. Pure over its inputs and injected evaluators. */
export function preflightAttempt(deps: PreflightDeps, input: PreflightInput): PreflightDecision {
  const { intent, thread, facts, railId } = input;
  const attemptAt = input.attemptAt;
  const deny = (
    denial: PreflightDenial,
    extra: Partial<Pick<PreflightDecision, 'consent' | 'window' | 'suppression'>> = {},
  ): PreflightDecision => ({
    allow: false,
    denial,
    consent: extra.consent ?? null,
    window: extra.window ?? null,
    suppression: extra.suppression ?? null,
    evaluatedAt: attemptAt,
  });

  // 1. The intent must still be bound to the thread's current authority.
  if (
    intent.tenantId !== thread.tenantId ||
    intent.threadId !== thread.threadId ||
    intent.owningAddressRef !== thread.owningAddressRef ||
    intent.authorityEpoch !== thread.authorityEpoch ||
    intent.channel !== thread.channel
  ) {
    return deny('thread-authority-mismatch');
  }
  // 2. Stale content is never sent as if still valid (REQ-COMM-014 EX1).
  if (
    intent.expiresAt !== null &&
    ms(intent.expiresAt, 'expiresAt') <= ms(attemptAt, 'attemptAt')
  ) {
    return deny('intent-expired');
  }
  // 3. Only an approved, current, in-scope, hash-exact template version whose
  // merge fields fit the channel — the full template policy (REQ-COMM-044 EX1).
  const template = facts.template;
  const templateRequest = {
    templateRef: intent.templateRef,
    version: intent.templateVersion,
    channel: intent.channel,
    purpose: intent.purpose,
  };
  if (
    template === null ||
    template.synthetic !== true ||
    !resolveApprovedTemplate([template], { ...templateRequest, autoAck: false }).ok
  ) {
    return deny('template-unapproved');
  }
  // 4. Suppression directives across every path (STOP, deceased, dispute,
  // wrong person, recycled number, unsafe contact).
  const suppression = deps.evaluateSuppression(
    {
      tenantId: intent.tenantId,
      personRef: intent.personRef,
      endpointRef: intent.endpointRef,
      channel: intent.channel,
      purpose: intent.purpose,
      urgency: intent.urgency,
      attemptAt,
    },
    facts.directives,
  );
  if (suppression.suppressed) return deny('suppressed', { suppression });
  // 5. Patient-specific content needs a currently verified endpoint match.
  if (intent.personRef !== null) {
    if (
      thread.identityPosture !== 'matched' ||
      thread.personRef !== intent.personRef ||
      thread.endpointRef !== intent.endpointRef
    ) {
      return deny('endpoint-not-verified', { suppression });
    }
  } else if (template.mergeFields.length > 0 || intent.purpose === 'marketing') {
    // A person-less send (unmatched intake) may carry only a PHI-free template.
    return deny('endpoint-not-verified', { suppression });
  }
  // 6. Rail eligibility at this attempt: health, BAA, 10DLC-class campaign
  // registration and send-authoritative owning address.
  const rail = facts.rails.find((candidate) => candidate.railId === railId);
  if (rail === undefined || rail.health === 'down') return deny('rail-down', { suppression });
  if (cpaasRails.has(railId) && !rail.baaCovered) return deny('baa-ineligible', { suppression });
  if (
    cpaasRails.has(railId) &&
    (rail.campaign === null ||
      rail.campaign.state !== 'registered' ||
      !rail.campaign.purposes.includes(intent.purpose))
  ) {
    return deny('campaign-unregistered', { suppression });
  }
  if (!rail.sendAuthoritativeAddressRefs.includes(intent.owningAddressRef)) {
    return deny('address-not-authoritative', { suppression });
  }

  // A consent row counts only when it is exactly this send's communication
  // scope; any other row is treated as absent and fails closed.
  const consentChannel = consentChannelFor[intent.channel];
  const offered = facts.consentState;
  const consentState =
    offered !== null &&
    intent.personRef !== null &&
    offered.tenantId === intent.tenantId &&
    offered.personRef === intent.personRef &&
    offered.scopeType === 'communication' &&
    offered.channel === consentChannel &&
    offered.purpose === intent.purpose &&
    offered.scopeKey ===
      canonicalConsentScopeKey({
        channel: consentChannel,
        purpose: intent.purpose,
        type: 'communication',
      })
      ? offered
      : null;

  // 7. Recipient-local send window, evaluated at minute precision.
  // The reply-to-inbound bypass exists only for the safe acknowledgement: never
  // marketing or payment, only a template that passes the auto-ack policy (911/ER
  // line, no reassurance, hash-exact), no merge fields, within the reply window.
  const autoAck =
    input.autoAckReply !== null &&
    (intent.purpose === 'treatment' || intent.purpose === 'operations') &&
    template.mergeFields.length === 0 &&
    resolveApprovedTemplate([template], { ...templateRequest, autoAck: true }).ok &&
    ms(attemptAt, 'attemptAt') - ms(input.autoAckReply.inboundReceivedAt, 'inboundReceivedAt') >=
      0 &&
    ms(attemptAt, 'attemptAt') - ms(input.autoAckReply.inboundReceivedAt, 'inboundReceivedAt') <=
      AUTO_ACK_REPLY_WINDOW_SECONDS * 1000;
  let window: SendWindowDecision | null = null;
  // A patient-specific send with no matching consent row has no recipient zone;
  // it is decided (and audited) by the consent gate below, not by the window.
  const consentMissing = intent.personRef !== null && consentState === null;
  if (quietHoursChannels.has(intent.channel) && !autoAck && !consentMissing) {
    window = deps.evaluateSendWindow({
      instant: attemptAt,
      timeZone: consentState?.quietHoursTz ?? '',
      purpose: intent.purpose,
      urgency: intent.urgency,
      expiresAt: intent.expiresAt,
      override: facts.quietHoursOverride,
    });
    if (window.state === 'invalid-timezone')
      return deny('invalid-timezone', { suppression, window });
    if (window.state === 'expired') return deny('intent-expired', { suppression, window });
  }

  // 8. Consent at the attempt instant (WP-018 canSend; fail-closed on absence).
  // A person-less PHI-free acknowledgement has no consent row to consult; its
  // endpoint-level STOP is enforced by the suppression gate above.
  let consent: PreflightDecision['consent'] = null;
  if (intent.personRef !== null) {
    consent = canSend({
      tenantId: intent.tenantId,
      personRef: intent.personRef,
      channel: consentChannel,
      purpose: intent.purpose,
      state: consentState,
      urgency: intent.urgency,
      asOf: attemptAt,
      // The minute-precise window is authoritative: an override- or
      // urgency-opened window must not be re-gated by canSend's hour check.
      ...(window !== null && window.state === 'deferred' && window.localHour !== null
        ? { localHour: window.localHour }
        : {}),
      carrierStopSet: facts.carrierStopSet,
      actorRef: input.actorRef,
      occurredAt: attemptAt,
    });
    if (!consent.allow && consent.reason !== 'quiet-hours-deferred') {
      return deny('consent-denied', { consent, suppression, window });
    }
  }
  if (window !== null && window.state === 'expired-before-open') {
    return deny('expired-before-open', { consent, suppression, window });
  }
  if (
    (window !== null && window.state === 'deferred') ||
    consent?.reason === 'quiet-hours-deferred'
  ) {
    return deny('quiet-hours-deferred', { consent, suppression, window });
  }
  return {
    allow: true,
    denial: null,
    consent,
    window,
    suppression,
    evaluatedAt: attemptAt,
  };
}
