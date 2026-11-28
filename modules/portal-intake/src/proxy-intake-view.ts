import {
  evaluateAccess,
  type DataSegment,
  type PdpAccessAuditInput,
  type PdpAction,
  type PdpRequest,
} from '@practicehub/identity';
import { createHash } from 'node:crypto';

import { IntakeError } from './intake-types.js';
import type {
  AuthorizedFieldDecision,
  PortalAccessAuditPort,
  PortalAuditReceipt,
  PortalAuthorizationContext,
  SectionAuthorityOverlayRowV1,
} from './accessibility-types.js';

const entryHash = /^[0-9a-f]{64}$/;
const trustedAdapterBrand = Symbol('TrustedPortalAuthorizationAdapter');

function sameStrings(
  left: readonly string[] | undefined,
  right: readonly string[] | undefined,
): boolean {
  return JSON.stringify([...(left ?? [])].sort()) === JSON.stringify([...(right ?? [])].sort());
}

function assertAuditBound(request: PdpRequest, decision: ReturnType<typeof evaluateAccess>): void {
  const audit = decision.auditInput;
  const subjectRef = request.subjectPersonId;
  const expectedPartitionTags = [
    ...(request.partitionTags ?? []),
    ...(request.segment === 'genetic' ? (['gipa-genetic'] as const) : []),
  ];
  if (
    subjectRef === undefined ||
    audit.auditId !== request.auditId ||
    audit.tenantId !== request.tenantId ||
    audit.stream !== 'access' ||
    audit.action !== `pdp-${request.action}-${request.segment}` ||
    audit.actorRef !== request.actor.actorRef ||
    audit.occurredAt !== request.occurredAt ||
    audit.subjectRef !== subjectRef ||
    audit.decision !== (decision.allowed ? 'allow' : 'deny') ||
    audit.reason !== request.purpose ||
    audit.detail['policy_version'] !== decision.policyVersion ||
    !sameStrings(audit.partitionTags, expectedPartitionTags)
  ) {
    throw new IntakeError('PDP audit projection is not bound to the current request tuple');
  }
}

function assertReceipt(input: PdpAccessAuditInput, receipt: PortalAuditReceipt): void {
  const inputHash = createHash('sha256').update(JSON.stringify(input), 'utf8').digest('hex');
  if (
    receipt.auditId !== input.auditId ||
    receipt.tenantId !== input.tenantId ||
    receipt.immutable !== true ||
    receipt.synthetic !== true ||
    receipt.inputHash !== inputHash ||
    !entryHash.test(receipt.entryHash)
  ) {
    throw new IntakeError('immutable access-audit receipt is missing or mismatched');
  }
}

export class TrustedPortalAuthorizationAdapter {
  readonly [trustedAdapterBrand] = true;

  public constructor(private readonly audit: PortalAccessAuditPort) {
    Object.freeze(this);
  }

  public async authorize(
    context: PortalAuthorizationContext,
    row: SectionAuthorityOverlayRowV1,
    action: PdpAction,
    ordinal: number,
  ): Promise<AuthorizedFieldDecision> {
    if (action === 'export') throw new IntakeError('portal intake export is outside WP-043');
    if (!row.actions.includes(action)) throw new IntakeError(`overlay refuses ${action}`);
    const request: PdpRequest = {
      tenantId: context.tenantId,
      actor: context.actor,
      subjectPersonId: context.subjectPersonId,
      ...(context.subjectPatientRecordId === undefined
        ? {}
        : { subjectPatientRecordId: context.subjectPatientRecordId }),
      segment: row.segment,
      action,
      purpose: context.purpose,
      ...(context.partitionTags === undefined ? {} : { partitionTags: context.partitionTags }),
      ...(context.providerState === undefined ? {} : { providerState: context.providerState }),
      ...(context.patientState === undefined ? {} : { patientState: context.patientState }),
      ...(context.stepUpSatisfied === undefined
        ? {}
        : { stepUpSatisfied: context.stepUpSatisfied }),
      occurredAt: context.occurredAt,
      auditId: `${context.auditIdPrefix}-${ordinal}`,
    };
    const pdp = evaluateAccess(context.policy, request);
    assertAuditBound(request, pdp);
    const missingObligation = pdp.obligations.find(
      (obligation) => !context.fulfilledObligations?.includes(obligation),
    );
    const patientOnlyDenied = row.restriction === 'patient-only' && context.actor.kind === 'proxy';
    const effectiveAllowed = pdp.allowed && missingObligation === undefined && !patientOnlyDenied;
    const effectiveAudit: PdpAccessAuditInput =
      effectiveAllowed === pdp.allowed
        ? pdp.auditInput
        : {
            ...pdp.auditInput,
            action: `portal-${action}-${row.segment}`,
            decision: 'deny',
            detail: {
              ...pdp.auditInput.detail,
              denial_code: patientOnlyDenied
                ? 'patient-only-projection'
                : `unfulfilled-obligation:${missingObligation ?? 'unknown'}`,
            },
          };
    const receipt = await this.audit.append(effectiveAudit);
    assertReceipt(effectiveAudit, receipt);
    return {
      namespace: row.namespace,
      fieldKey: row.fieldKey,
      segment: row.segment,
      action,
      decision: effectiveAllowed ? 'allow' : 'deny',
      denialCodes: effectiveAllowed
        ? []
        : [
            ...(pdp.denialCodes as readonly string[]),
            ...(patientOnlyDenied ? ['patient-only-projection'] : []),
            ...(missingObligation === undefined
              ? []
              : [`unfulfilled-obligation:${missingObligation}`]),
          ],
      auditReceipt: receipt,
    };
  }
}

export function assertTrustedPortalAuthorizationAdapter(
  value: unknown,
): asserts value is TrustedPortalAuthorizationAdapter {
  if (
    !(value instanceof TrustedPortalAuthorizationAdapter) ||
    value[trustedAdapterBrand] !== true
  ) {
    throw new IntakeError('a trusted current-tuple authorization adapter is required');
  }
}

export interface ProxyContributionProjectionV1 {
  readonly outcome: 'accepted-projection' | 'denied' | 'quarantine-required';
  readonly actorRef: string;
  readonly fieldKey: string;
  readonly namespace: 'base' | 'health';
  readonly segment: DataSegment;
  readonly sourceRefs: readonly string[];
  readonly denialCodes: readonly string[];
  readonly chartMutation: false;
  readonly synthetic: true;
}

export function projectProxyContribution(input: {
  readonly decision: AuthorizedFieldDecision;
  readonly actorRef: string;
  readonly patientOnly: boolean;
  readonly patientSourceRef?: string;
  readonly proxySourceRef: string;
}): ProxyContributionProjectionV1 {
  if (!input.actorRef.trim() || !input.proxySourceRef.trim()) {
    throw new IntakeError('proxy projection requires actor and source references');
  }
  if (input.decision.action !== 'edit') throw new IntakeError('proxy contribution requires edit');
  const quarantined =
    input.patientOnly || input.decision.denialCodes.includes('patient-only-projection');
  return {
    outcome: quarantined
      ? 'quarantine-required'
      : input.decision.decision === 'deny'
        ? 'denied'
        : 'accepted-projection',
    actorRef: input.actorRef,
    fieldKey: input.decision.fieldKey,
    namespace: input.decision.namespace,
    segment: input.decision.segment,
    sourceRefs: [input.proxySourceRef, ...(input.patientSourceRef ? [input.patientSourceRef] : [])],
    denialCodes: input.decision.denialCodes,
    chartMutation: false,
    synthetic: true,
  };
}
