import type {
  ConsentDecisionPort,
  ReminderDispatchPortV1,
  SchedulingRecoveryPortV1,
} from './ports.js';
import { captureRawEvidence, computeReminderMaterialFingerprint } from './identity.js';
import { evaluateReminderConsent } from './reminder-eligibility.js';
import {
  SchedulingRecoveryContractError,
  assertNonEmpty,
  assertSafeVersion,
  type ReminderDescriptor,
  type ReminderDispatchRequest,
  type ReminderDispatchResult,
  type ReminderHandoffLookup,
  type ReminderRequest,
  type ReminderWorkDescriptor,
} from './types.js';

const dispatchStates = new Set([
  'accepted-for-processing',
  'suppressed',
  'expired',
  'known-not-landed',
  'unknown',
  'landed',
  'reconciliation-required',
]);

function validDispatchResult(result: unknown, expectedEffectKey: string): boolean {
  if (typeof result !== 'object' || result === null || Array.isArray(result)) return false;
  const value = result as Record<string, unknown>;
  const keys = Object.keys(value);
  const allowedKeys = new Set([
    'state',
    'providerContractVersion',
    'effectKey',
    'receiptRef',
    'synthetic',
  ]);
  return (
    keys.every((key) => allowedKeys.has(key)) &&
    keys.includes('state') &&
    keys.includes('providerContractVersion') &&
    keys.includes('effectKey') &&
    keys.includes('synthetic') &&
    typeof value.state === 'string' &&
    dispatchStates.has(value.state) &&
    value.synthetic === true &&
    value.effectKey === expectedEffectKey &&
    typeof value.providerContractVersion === 'string' &&
    value.providerContractVersion.trim().length > 0 &&
    (value.receiptRef === undefined ||
      (typeof value.receiptRef === 'string' && value.receiptRef.trim().length > 0))
  );
}

function workDescriptor(
  request: ReminderRequest,
  reason: string,
  retryRequired: boolean,
): ReminderWorkDescriptor {
  return {
    owner: 'WP-022',
    workKey: `reminder-recovery:${request.tenantId}:${request.cycleId}:${request.attemptId}`,
    tenantId: request.tenantId,
    personRef: request.personRef,
    cycleId: request.cycleId,
    attemptId: request.attemptId,
    effectKey: request.effectKey,
    reason,
    safeNextStep: retryRequired
      ? 'Recheck current scheduling and consent state before any new attempt.'
      : 'Keep the reminder suppressed unless a new authoritative state creates a new eligible cycle.',
    retryRequired,
  };
}

function dispatchEvidence(work: ReminderWorkDescriptor, value: unknown): ReminderWorkDescriptor {
  const evidence = captureRawEvidence(`dispatch-output:${work.tenantId}:${work.attemptId}`, value);
  return {
    ...work,
    rawEvidenceRef: evidence.ref,
    rawEvidenceHash: evidence.sha256,
    rawEnvelope: evidence.envelope,
  };
}

function lookupFor(request: ReminderRequest): ReminderHandoffLookup {
  return {
    tenantId: request.tenantId,
    personRef: request.personRef,
    cycleId: request.cycleId,
    attemptId: request.attemptId,
    effectKey: request.effectKey,
  };
}

function describeHandoff(
  dispatch: ReminderDispatchPortV1,
  lookup: ReminderHandoffLookup,
  result: unknown,
): ReminderDescriptor {
  const typed =
    result !== null && validDispatchResult(result, lookup.effectKey)
      ? (result as ReminderDispatchResult)
      : null;
  const drifted =
    typed !== null && typed.providerContractVersion !== dispatch.providerContractVersion;
  if (
    typed === null ||
    drifted ||
    typed.state === 'unknown' ||
    typed.state === 'known-not-landed' ||
    typed.state === 'reconciliation-required'
  ) {
    return {
      outcome: 'reconciliation-required',
      reason: typed?.state ?? 'unknown',
      attemptId: lookup.attemptId,
      effectKey: lookup.effectKey,
      auditOwner: 'audit-evidence',
      workOwner: 'WP-022',
      work: dispatchEvidence(
        {
          owner: 'WP-022',
          workKey: `reminder-recovery:${lookup.tenantId}:${lookup.cycleId}:${lookup.attemptId}`,
          ...lookup,
          reason:
            result === null
              ? 'unknown'
              : typed === null
                ? 'invalid-dispatch-result'
                : drifted
                  ? 'dispatch-provider-version-drift'
                  : typed.state,
          safeNextStep: 'Recheck current scheduling and consent state before any new attempt.',
          retryRequired: true,
        },
        result,
      ),
      ...(typed === null ? {} : { dispatch: typed }),
    };
  }
  return {
    outcome:
      typed.state === 'expired'
        ? 'expired'
        : typed.state === 'suppressed'
          ? 'suppressed'
          : 'handed-off',
    reason: typed.state,
    attemptId: lookup.attemptId,
    effectKey: lookup.effectKey,
    auditOwner: 'audit-evidence',
    dispatch: typed,
  };
}

/**
 * A replayed attempt may already be held by WP-044 (crash after accepted-for-processing). Its truth
 * wins over any later pre-dispatch suppression; only a definite absence permits a terminal
 * suppression descriptor.
 */
async function priorHandoff(
  dispatch: ReminderDispatchPortV1,
  request: ReminderRequest,
): Promise<ReminderDescriptor | null> {
  const lookup = lookupFor(request);
  let result: unknown;
  try {
    result = await dispatch.lookup({
      tenantId: lookup.tenantId,
      attemptId: lookup.attemptId,
      effectKey: lookup.effectKey,
    });
  } catch {
    return {
      outcome: 'reconciliation-required',
      reason: 'reconciliation-required',
      attemptId: request.attemptId,
      effectKey: request.effectKey,
      auditOwner: 'audit-evidence',
      workOwner: 'WP-022',
      work: workDescriptor(request, 'prior-handoff-lookup-failed', true),
    };
  }
  if (result === null || result === undefined) return null;
  return describeHandoff(dispatch, lookup, result);
}

export async function processReminder(
  scheduling: SchedulingRecoveryPortV1,
  consent: ConsentDecisionPort | null,
  dispatch: ReminderDispatchPortV1,
  request: ReminderRequest,
): Promise<ReminderDescriptor> {
  request = structuredClone(request);
  if (
    scheduling.contractVersion !== 'wp040-scheduling-recovery-port/v1' ||
    dispatch.contractVersion !== 'wp044-reminder-dispatch-port/v1' ||
    (consent !== null &&
      consent.contractVersion !== 'wp018-cansend-port/v1' &&
      consent.contractVersion !== 'wp018-cansend-port/v2')
  ) {
    throw new SchedulingRecoveryContractError('unsupported dependency contract version');
  }
  for (const [field, value] of Object.entries({
    tenantId: request.tenantId,
    personRef: request.personRef,
    appointmentRef: request.appointmentRef,
    cycleId: request.cycleId,
    suppressionToken: request.suppressionToken,
    attemptId: request.attemptId,
    effectKey: request.effectKey,
    idempotencyKey: request.idempotencyKey,
    immutablePayloadFingerprint: request.immutablePayloadFingerprint,
    templateRef: request.templateRef,
    templateVersion: request.templateVersion,
  })) {
    assertNonEmpty(value, field);
  }
  if (
    request.consent.tenantId !== request.tenantId ||
    request.consent.personRef !== request.personRef
  ) {
    throw new SchedulingRecoveryContractError('consent identity must match reminder identity');
  }
  if (request.consent.channel !== request.channel || request.consent.purpose !== request.purpose) {
    throw new SchedulingRecoveryContractError(
      'consent channel and purpose must match reminder scope',
    );
  }
  assertSafeVersion(request.cycleVersion, 'cycleVersion');
  assertSafeVersion(request.schedulingSourceVersion, 'schedulingSourceVersion');
  if (request.immutablePayloadFingerprint !== computeReminderMaterialFingerprint(request)) {
    throw new SchedulingRecoveryContractError('immutable payload fingerprint mismatch');
  }
  if (Date.parse(request.expiresAt) <= Date.parse(request.time.asOf)) {
    return (
      (await priorHandoff(dispatch, request)) ?? {
        outcome: 'expired',
        reason: 'expired',
        attemptId: request.attemptId,
        effectKey: request.effectKey,
        auditOwner: 'audit-evidence',
        workOwner: 'WP-022',
        work: workDescriptor(request, 'reminder-expired', false),
      }
    );
  }
  let eligibility: Awaited<ReturnType<SchedulingRecoveryPortV1['checkReminderEligibility']>>;
  try {
    eligibility = await scheduling.checkReminderEligibility({
      tenantId: request.tenantId,
      cycleId: request.cycleId,
      cycleVersion: request.cycleVersion,
      suppressionToken: request.suppressionToken,
      schedulingSourceVersion: request.schedulingSourceVersion,
      asOf: request.time.asOf,
    });
  } catch {
    eligibility = 'stale';
  }
  if (eligibility !== 'eligible') {
    return (
      (await priorHandoff(dispatch, request)) ?? {
        outcome: eligibility === 'expired' ? 'expired' : 'suppressed',
        reason: eligibility === 'expired' ? 'expired' : 'suppressed',
        attemptId: request.attemptId,
        effectKey: request.effectKey,
        auditOwner: 'audit-evidence',
        workOwner: 'WP-022',
        work: workDescriptor(request, `scheduling-${eligibility}`, eligibility === 'stale'),
      }
    );
  }
  let consentResult: Awaited<ReturnType<typeof evaluateReminderConsent>>;
  try {
    consentResult = await evaluateReminderConsent(consent, request);
  } catch {
    consentResult = { kind: 'refused', reason: 'consent-service-unavailable' };
  }
  if (consentResult.kind !== 'allowed') {
    const reason =
      consentResult.kind === 'denied' ? consentResult.decision.reason : consentResult.reason;
    return (
      (await priorHandoff(dispatch, request)) ?? {
        outcome: 'suppressed',
        reason,
        attemptId: request.attemptId,
        effectKey: request.effectKey,
        auditOwner: 'audit-evidence',
        workOwner: 'WP-022',
        work: workDescriptor(
          request,
          reason,
          (consentResult.kind === 'refused' &&
            (consentResult.reason === 'consent-service-unavailable' ||
              consentResult.reason === 'untrusted-time-context')) ||
            (consentResult.kind === 'denied' &&
              (consentResult.decision.reason === 'quiet-hours-deferred' ||
                consentResult.decision.reason === 'consent-pending')),
        ),
        ...(consentResult.kind === 'denied' ? { decision: consentResult.decision } : {}),
        ...(consentResult.kind === 'denied' && consentResult.consentRow !== undefined
          ? { consentRow: consentResult.consentRow }
          : {}),
      }
    );
  }

  const handoff: ReminderDispatchRequest = {
    contractVersion: 'wp044-reminder-dispatch-port/v1',
    tenantId: request.tenantId,
    personRef: request.personRef,
    appointmentRef: request.appointmentRef,
    cycleId: request.cycleId,
    cycleVersion: request.cycleVersion,
    suppressionToken: request.suppressionToken,
    reminderId: request.reminderId,
    attemptId: request.attemptId,
    effectKey: request.effectKey,
    idempotencyKey: request.idempotencyKey,
    immutablePayloadFingerprint: request.immutablePayloadFingerprint,
    templateRef: request.templateRef,
    templateVersion: request.templateVersion,
    channel: request.channel,
    purpose: request.purpose,
    requestedAt: request.requestedAt,
    expiresAt: request.expiresAt,
    schedulingSourceVersion: request.schedulingSourceVersion,
    consentDecision: consentResult.decision,
  };
  let result: Awaited<ReturnType<ReminderDispatchPortV1['dispatch']>>;
  try {
    result = await dispatch.dispatch(handoff);
  } catch {
    return {
      outcome: 'reconciliation-required',
      reason: 'reconciliation-required',
      attemptId: request.attemptId,
      effectKey: request.effectKey,
      auditOwner: 'audit-evidence',
      workOwner: 'WP-022',
      work: workDescriptor(request, 'dispatch-threw-before-known-outcome', true),
      decision: consentResult.decision,
    };
  }
  if (!validDispatchResult(result, request.effectKey)) {
    return {
      outcome: 'reconciliation-required',
      reason: 'reconciliation-required',
      attemptId: request.attemptId,
      effectKey: request.effectKey,
      auditOwner: 'audit-evidence',
      workOwner: 'WP-022',
      work: dispatchEvidence(workDescriptor(request, 'invalid-dispatch-result', true), result),
      decision: consentResult.decision,
    };
  }
  if (result.providerContractVersion !== dispatch.providerContractVersion) {
    return {
      outcome: 'reconciliation-required',
      reason: 'reconciliation-required',
      attemptId: request.attemptId,
      effectKey: request.effectKey,
      auditOwner: 'audit-evidence',
      workOwner: 'WP-022',
      work: dispatchEvidence(
        workDescriptor(request, 'dispatch-provider-version-drift', true),
        result,
      ),
      decision: consentResult.decision,
    };
  }
  const outcome =
    result.state === 'unknown' ||
    result.state === 'known-not-landed' ||
    result.state === 'reconciliation-required'
      ? 'reconciliation-required'
      : result.state === 'expired'
        ? 'expired'
        : result.state === 'suppressed'
          ? 'suppressed'
          : 'handed-off';
  return {
    outcome,
    reason: result.state,
    attemptId: request.attemptId,
    effectKey: request.effectKey,
    auditOwner: 'audit-evidence',
    ...(outcome === 'reconciliation-required'
      ? {
          workOwner: 'WP-022' as const,
          work: dispatchEvidence(workDescriptor(request, `dispatch-${result.state}`, true), result),
        }
      : {}),
    decision: consentResult.decision,
    ...(consentResult.consentRow === undefined ? {} : { consentRow: consentResult.consentRow }),
    dispatch: result,
  };
}

export async function reconcileReminderHandoff(
  dispatch: ReminderDispatchPortV1,
  lookup: ReminderHandoffLookup,
): Promise<ReminderDescriptor> {
  let result: unknown;
  try {
    result = await dispatch.lookup({
      tenantId: lookup.tenantId,
      attemptId: lookup.attemptId,
      effectKey: lookup.effectKey,
    });
  } catch {
    result = null;
  }
  return describeHandoff(dispatch, lookup, result ?? null);
}
