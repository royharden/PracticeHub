/**
 * Immutable approved-template gate (WP-044). Contract:
 * docs/contracts/thread-api-v2.md (templates) over the frozen `ApprovedTemplate`.
 *
 * Every send references an exact template ref + version. A missing, superseded,
 * frozen, altered (SHA-256 mismatch), out-of-scope, or unsafe template is refused
 * with a closed reason so the caller opens `template-blocked` visible work instead
 * of sending. After-hours auto-acks must carry the 911/emergency-services line and
 * may never reassure or diagnose. Approval sign-off roles and the review UI are
 * forwarded to the template-governance workflow owner; this module only enforces.
 */

import { createHash } from 'node:crypto';

import type { WorkItemRisk } from '@practicehub/events';

import type {
  ApprovedTemplate,
  IdentityPosture,
  MergeFieldClass,
  SendPurpose,
  ThreadChannel,
  VisibleWorkRequest,
} from './v2-contract.js';

export class TemplatePolicyError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = 'TemplatePolicyError';
  }
}

export const templateRefusalReasons = [
  'template-missing',
  'template-version-conflict',
  'template-not-approved',
  'template-content-altered',
  'channel-out-of-scope',
  'purpose-out-of-scope',
  'undeclared-merge-field',
  'clinical-merge-field-on-channel',
  'non-neutral-merge-field-on-email',
  'auto-ack-patient-specific-content',
  'auto-ack-missing-emergency-line',
  'auto-ack-reassurance-or-diagnosis',
] as const;
export type TemplateRefusalReason = (typeof templateRefusalReasons)[number];

export interface TemplateRequest {
  readonly templateRef: string;
  readonly version: string;
  readonly channel: ThreadChannel;
  readonly purpose: SendPurpose;
  /** True for any automated acknowledgement (after-hours or otherwise). */
  readonly autoAck: boolean;
}

export type TemplateGateResult =
  | { readonly ok: true; readonly template: ApprovedTemplate }
  | {
      readonly ok: false;
      readonly reason: TemplateRefusalReason;
      readonly templateRef: string;
      readonly version: string;
    };

export function sha256Hex(content: string): string {
  return createHash('sha256').update(content, 'utf8').digest('hex');
}

/** Channels whose transport may never carry a clinical merge field. */
const clinicalForbiddenChannels: readonly ThreadChannel[] = ['sms', 'email_notification'];

const placeholderPattern = /\{\{\s*([A-Za-z0-9_.-]+)\s*\}\}/g;

/** Merge-field names referenced by `{{name}}` placeholders in content. */
export function placeholdersIn(content: string): readonly string[] {
  return [...new Set([...content.matchAll(placeholderPattern)].map((match) => match[1] ?? ''))];
}

/** The 911 + emergency-services line every after-hours auto-ack must carry. */
export function containsEmergencyLine(content: string): boolean {
  return /\b911\b/.test(content) && /\bemergenc(?:y|ies)\b/i.test(content);
}

/**
 * Small explicit denylist: an automated acknowledgement may not reassure, triage
 * or diagnose (REQ-COMM-001 EX6 / AC11). Matching is case-insensitive.
 */
export const autoAckDeniedPhrases: readonly RegExp[] = [
  /\bdon'?t worry\b/i,
  /\bdo not worry\b/i,
  /\bnothing to worry\b/i,
  /\bno need to worry\b/i,
  /\brest assured\b/i,
  /\byou(?:'re| are| will be|'ll be) (?:fine|okay|ok|safe)\b/i,
  /\bnot (?:serious|an emergency|urgent)\b/i,
  /\bnothing serious\b/i,
  /\bsounds like\b/i,
  /\b(?:probably|likely) (?:just|nothing|fine)\b/i,
  /\bdiagnos(?:is|ed|e)\b/i,
  /\bit(?:'s| is) safe to wait\b/i,
];

export function reassuranceOrDiagnosisIn(content: string): boolean {
  return autoAckDeniedPhrases.some((phrase) => phrase.test(content));
}

/**
 * Resolve and gate a template by exact ref + version. First failing check decides
 * the closed refusal reason; only a clean pass returns the template.
 */
export function resolveApprovedTemplate(
  registry: readonly ApprovedTemplate[],
  request: TemplateRequest,
): TemplateGateResult {
  const refuse = (reason: TemplateRefusalReason): TemplateGateResult => ({
    ok: false,
    reason,
    templateRef: request.templateRef,
    version: request.version,
  });
  const candidates = registry.filter(
    (template) =>
      template.templateRef === request.templateRef && template.version === request.version,
  );
  const template = candidates[0];
  if (template === undefined) return refuse('template-missing');
  if (candidates.some((other) => other.contentSha256 !== template.contentSha256)) {
    return refuse('template-version-conflict');
  }
  if (template.state !== 'approved') return refuse('template-not-approved');
  if (sha256Hex(template.content) !== template.contentSha256.toLowerCase()) {
    return refuse('template-content-altered');
  }
  if (!template.channels.includes(request.channel)) return refuse('channel-out-of-scope');
  if (!template.purposes.includes(request.purpose)) return refuse('purpose-out-of-scope');
  const declared = new Set(template.mergeFields.map((field) => field.name));
  if (placeholdersIn(template.content).some((name) => !declared.has(name))) {
    return refuse('undeclared-merge-field');
  }
  if (
    clinicalForbiddenChannels.includes(request.channel) &&
    template.mergeFields.some((field) => field.class === 'clinical')
  ) {
    return refuse('clinical-merge-field-on-channel');
  }
  if (
    request.channel === 'email_notification' &&
    template.mergeFields.some((field) => field.class !== 'neutral')
  ) {
    return refuse('non-neutral-merge-field-on-email');
  }
  if (request.autoAck) {
    if (template.mergeFields.some((field) => field.class !== 'neutral')) {
      return refuse('auto-ack-patient-specific-content');
    }
    if (!containsEmergencyLine(template.content)) return refuse('auto-ack-missing-emergency-line');
    if (reassuranceOrDiagnosisIn(template.content)) {
      return refuse('auto-ack-reassurance-or-diagnosis');
    }
  }
  return { ok: true, template };
}

/** Visible `template-blocked` work for a refusal (never a silent drop). */
export function templateBlockedWork(input: {
  readonly tenantId: string;
  readonly refusal: Extract<TemplateGateResult, { ok: false }>;
  readonly intentKey: string;
  readonly threadId: string | null;
  readonly subjectRef: string | null;
  readonly openedAt: string;
  readonly ownerHint: string | null;
  readonly risk?: WorkItemRisk;
}): VisibleWorkRequest {
  if (input.intentKey.trim() === '') throw new TemplatePolicyError('intentKey is required');
  return {
    tenantId: input.tenantId,
    kind: 'template-blocked',
    idempotencyKey: JSON.stringify([input.tenantId, 'template-blocked', input.intentKey]),
    threadId: input.threadId,
    subjectRef: input.subjectRef,
    reason: input.refusal.reason,
    evidenceRefs: [`template:${input.refusal.templateRef}@${input.refusal.version}`],
    risk: input.risk ?? 'elevated',
    openedAt: input.openedAt,
    ownerHint: input.ownerHint,
  };
}

// ---------------------------------------------------------------------------
// Versioned safe after-hours acknowledgements (synthetic approved records)
// ---------------------------------------------------------------------------

const SAFE_APPROVERS = [
  'synthetic:compliance-privacy-officer',
  'synthetic:practice-manager',
] as const;
const SAFE_APPROVED_AT = '2026-09-01T00:00:00Z';

function safeTemplate(templateRef: string, content: string): ApprovedTemplate {
  return Object.freeze({
    templateRef,
    version: 'v1',
    state: 'approved',
    channels: Object.freeze(['sms', 'secure_portal', 'webchat'] as const),
    purposes: Object.freeze(['treatment', 'operations'] as const),
    content,
    contentSha256: sha256Hex(content),
    mergeFields: Object.freeze([]),
    approvedBy: Object.freeze([...SAFE_APPROVERS]),
    approvedAt: SAFE_APPROVED_AT,
    synthetic: true,
  });
}

const EMERGENCY_LINE = 'If this is an emergency, call 911 or go to the nearest emergency room.';

export const AFTER_HOURS_ROUTINE_ACK = safeTemplate(
  'template:after-hours-ack:routine',
  `We received your message after hours. A member of your care team will reply during business hours. ${EMERGENCY_LINE}`,
);
export const AFTER_HOURS_ESCALATING_ACK = safeTemplate(
  'template:after-hours-ack:escalating',
  `We received your message and it is being escalated to the on-call clinician now. ${EMERGENCY_LINE}`,
);
export const AFTER_HOURS_UNMATCHED_ACK = safeTemplate(
  'template:after-hours-ack:unmatched',
  `We received a message from this number. A care team member will respond when the office opens. ${EMERGENCY_LINE}`,
);
export const NO_HUMAN_REACHED_GUIDANCE = safeTemplate(
  'template:after-hours-guidance:no-clinician-reached',
  `We have not yet reached a clinician about your message. ${EMERGENCY_LINE}`,
);

/** Disclosed business-hours response SLA: approved template text, never computed. */
export const DISCLOSED_BUSINESS_HOURS_SLA_TEXT = 'within 4 business hours';

export const BUSINESS_HOURS_ROUTINE_ACK = safeTemplate(
  'template:business-hours-ack:routine',
  `We received your message. A member of your care team will respond ${DISCLOSED_BUSINESS_HOURS_SLA_TEXT}. ${EMERGENCY_LINE}`,
);
export const BUSINESS_HOURS_UNMATCHED_ACK = safeTemplate(
  'template:business-hours-ack:unmatched',
  `We received a message from this number. A care team member will respond ${DISCLOSED_BUSINESS_HOURS_SLA_TEXT}. ${EMERGENCY_LINE}`,
);
/** Urgent content during business hours: an immediate emergency redirect (REQ-COMM-033 EX1). */
export const EMERGENCY_REDIRECT_ACK = safeTemplate(
  'template:emergency-redirect-ack',
  `We received your message and it has been flagged for immediate review by a clinician. ${EMERGENCY_LINE}`,
);

/** Every versioned safe acknowledgement and guidance template. */
export const SAFE_ACK_TEMPLATES: readonly ApprovedTemplate[] = Object.freeze([
  AFTER_HOURS_ROUTINE_ACK,
  AFTER_HOURS_ESCALATING_ACK,
  AFTER_HOURS_UNMATCHED_ACK,
  NO_HUMAN_REACHED_GUIDANCE,
  BUSINESS_HOURS_ROUTINE_ACK,
  BUSINESS_HOURS_UNMATCHED_ACK,
  EMERGENCY_REDIRECT_ACK,
]);

/**
 * Retained name for existing callers: the same registry as `SAFE_ACK_TEMPLATES`,
 * so business-hours and emergency-redirect acks resolve wherever it is passed.
 */
export const SAFE_AFTER_HOURS_TEMPLATES: readonly ApprovedTemplate[] = SAFE_ACK_TEMPLATES;

/**
 * The safe after-hours acknowledgement for an inbound disposition. Urgent
 * (including fail-safe uncertain) content is told it is being escalated; routine
 * matched senders get the routine ack; any non-matched sender gets the PHI-free
 * unmatched ack. Every choice carries the 911 line.
 */
export function pickAfterHoursAutoAck(input: {
  readonly effectiveUrgency: 'urgent' | 'routine';
  readonly identityPosture: IdentityPosture;
}): ApprovedTemplate {
  if (input.effectiveUrgency === 'urgent') return AFTER_HOURS_ESCALATING_ACK;
  return input.identityPosture === 'matched' ? AFTER_HOURS_ROUTINE_ACK : AFTER_HOURS_UNMATCHED_ACK;
}

/**
 * The safe acknowledgement for any inbound (REQ-COMM-033). Urgent or fail-safe
 * content always gets an emergency redirect, at any hour; a routine
 * business-hours inbound gets the disclosed-SLA acknowledgement; after-hours
 * behaviour is `pickAfterHoursAutoAck` unchanged.
 */
export function pickInboundAutoAck(input: {
  readonly effectiveUrgency: 'urgent' | 'routine';
  readonly identityPosture: IdentityPosture;
  readonly afterHours: boolean;
}): ApprovedTemplate {
  if (input.afterHours) return pickAfterHoursAutoAck(input);
  if (input.effectiveUrgency === 'urgent') return EMERGENCY_REDIRECT_ACK;
  return input.identityPosture === 'matched'
    ? BUSINESS_HOURS_ROUTINE_ACK
    : BUSINESS_HOURS_UNMATCHED_ACK;
}

// ---------------------------------------------------------------------------
// Governance transitions (pure)
// ---------------------------------------------------------------------------

const classRank: Readonly<Record<MergeFieldClass, number>> = {
  neutral: 0,
  identifying: 1,
  clinical: 2,
};

export interface MergeFieldBinding {
  readonly name: string;
  /** Classification of the value actually bound at send time. */
  readonly observedClass: MergeFieldClass;
}

export interface MergeFieldLeak {
  readonly name: string;
  readonly declaredClass: MergeFieldClass | null;
  readonly observedClass: MergeFieldClass;
}

/** Bindings that would leak more than the template version declares (REQ-COMM-044 EX2). */
export function detectMergeFieldLeaks(
  template: ApprovedTemplate,
  bindings: readonly MergeFieldBinding[],
): readonly MergeFieldLeak[] {
  const declared = new Map(template.mergeFields.map((field) => [field.name, field.class]));
  return bindings.flatMap((binding): MergeFieldLeak[] => {
    const declaredClass = declared.get(binding.name) ?? null;
    if (declaredClass !== null && classRank[binding.observedClass] <= classRank[declaredClass]) {
      return [];
    }
    return [{ name: binding.name, declaredClass, observedClass: binding.observedClass }];
  });
}

export interface TemplateFreeze {
  readonly template: ApprovedTemplate;
  readonly frozenAt: string;
  readonly evidenceRef: string;
  readonly leaks: readonly MergeFieldLeak[];
}

/** A detected leak freezes that exact version pending re-review; content is preserved. */
export function freezeTemplateOnLeak(
  template: ApprovedTemplate,
  input: {
    readonly leaks: readonly MergeFieldLeak[];
    readonly detectedAt: string;
    readonly evidenceRef: string;
  },
): TemplateFreeze {
  if (input.leaks.length === 0) throw new TemplatePolicyError('freeze requires a detected leak');
  if (input.evidenceRef.trim() === '' || !Number.isFinite(Date.parse(input.detectedAt))) {
    throw new TemplatePolicyError('freeze requires evidence and a valid detection time');
  }
  return {
    template: Object.freeze({ ...template, state: 'frozen' as const }),
    frozenAt: input.detectedAt,
    evidenceRef: input.evidenceRef,
    leaks: input.leaks,
  };
}

/** Roles whose sign-off every published version needs (REQ-COMM-044 AC1). */
export const templateApproverRoles = ['compliance-privacy-officer', 'practice-manager'] as const;
export type TemplateApproverRole = (typeof templateApproverRoles)[number];

/** A role-typed approval; its approverRef must also appear in `approvedBy`. */
export interface TemplateApproval {
  readonly approverRef: string;
  readonly role: TemplateApproverRole;
  readonly approvedAt: string;
}

function assertRoleSignOff(
  next: ApprovedTemplate,
  approvals: readonly TemplateApproval[] | undefined,
): void {
  if (approvals === undefined || approvals.length === 0) {
    throw new TemplatePolicyError(
      'publication requires role-typed sign-off from compliance-privacy-officer and practice-manager',
    );
  }
  const publishedAt = Date.parse(next.approvedAt);
  for (const approval of approvals) {
    if (!templateApproverRoles.includes(approval.role)) {
      throw new TemplatePolicyError('unknown template approver role');
    }
    if (approval.approverRef.trim() === '' || !next.approvedBy.includes(approval.approverRef)) {
      throw new TemplatePolicyError('each role approval must be recorded in approvedBy');
    }
    const at = Date.parse(approval.approvedAt);
    if (!Number.isFinite(at) || !Number.isFinite(publishedAt) || at > publishedAt) {
      throw new TemplatePolicyError('a role approval must be dated at or before publication');
    }
  }
  const refsFor = (role: TemplateApproverRole): readonly string[] =>
    approvals.filter((approval) => approval.role === role).map((approval) => approval.approverRef);
  const compliance = refsFor('compliance-privacy-officer');
  const manager = refsFor('practice-manager');
  if (compliance.length === 0) {
    throw new TemplatePolicyError('publication requires compliance-privacy-officer sign-off');
  }
  if (manager.length === 0) {
    throw new TemplatePolicyError('publication requires practice-manager sign-off');
  }
  if (!compliance.some((ref) => manager.some((other) => other !== ref))) {
    throw new TemplatePolicyError('the two sign-off roles need two distinct approvers');
  }
}

/**
 * Publish a new approved version: role-typed sign-off from both a
 * compliance-privacy-officer and a practice-manager is required; the prior
 * approved version of the same ref is marked superseded (never deleted); an
 * existing ref+version is immutable. Omitting `approvals` refuses.
 */
export function publishTemplateVersion(
  registry: readonly ApprovedTemplate[],
  next: ApprovedTemplate,
  approvals?: readonly TemplateApproval[],
): readonly ApprovedTemplate[] {
  if (next.state !== 'approved')
    throw new TemplatePolicyError('only an approved version publishes');
  if (next.approvedBy.length === 0) throw new TemplatePolicyError('approval requires sign-off');
  assertRoleSignOff(next, approvals);
  if (sha256Hex(next.content) !== next.contentSha256.toLowerCase()) {
    throw new TemplatePolicyError('published content does not match its SHA-256');
  }
  if (registry.some((t) => t.templateRef === next.templateRef && t.version === next.version)) {
    throw new TemplatePolicyError('an existing template version is immutable');
  }
  if (registry.some((t) => t.templateRef === next.templateRef && t.state === 'frozen')) {
    throw new TemplatePolicyError('a frozen template requires re-review before a new version');
  }
  return [
    ...registry.map((t) =>
      t.templateRef === next.templateRef && t.state === 'approved'
        ? Object.freeze({ ...t, state: 'superseded' as const })
        : t,
    ),
    next,
  ];
}

/**
 * Expedited emergency correction (REQ-COMM-044 AC4): a faster path, not a bypass.
 * It needs the same role-typed sign-off as any publication plus a justification,
 * and must correct the currently approved version of the template.
 */
export function publishEmergencyTemplateCorrection(
  registry: readonly ApprovedTemplate[],
  next: ApprovedTemplate,
  approvals: readonly TemplateApproval[],
  correction: { readonly justificationRef: string; readonly correctsVersion: string },
): readonly ApprovedTemplate[] {
  if (correction.justificationRef.trim() === '') {
    throw new TemplatePolicyError('an emergency correction requires a justification');
  }
  const current = registry.find(
    (template) => template.templateRef === next.templateRef && template.state === 'approved',
  );
  if (current === undefined || current.version !== correction.correctsVersion) {
    throw new TemplatePolicyError(
      'an emergency correction must correct the current approved version',
    );
  }
  return publishTemplateVersion(registry, next, approvals);
}

export interface TemplateEditSubmission {
  readonly submissionId: string;
  readonly templateRef: string;
  readonly baseVersion: string;
  readonly submittedBy: string;
  readonly submittedAt: string;
  readonly status: 'pending' | 'approved' | 'rejected' | 'withdrawn';
}

export type EditSubmissionResult =
  | { readonly accepted: true; readonly pending: readonly TemplateEditSubmission[] }
  | {
      readonly accepted: false;
      readonly reason: 'edit-already-pending' | 'stale-base-version';
      readonly blockingSubmissionId: string | null;
    };

/**
 * Serialized review (REQ-COMM-044 EX3): one pending submission per template at a
 * time; a concurrent second submission is refused, never merged or overwritten.
 * Re-submitting the same pending submission id is idempotent.
 */
export function submitTemplateEdit(
  submissions: readonly TemplateEditSubmission[],
  submission: TemplateEditSubmission,
  currentApprovedVersion: string,
): EditSubmissionResult {
  if (submission.status !== 'pending') throw new TemplatePolicyError('a new edit must be pending');
  const same = submissions.find((s) => s.submissionId === submission.submissionId);
  if (same !== undefined) {
    if (JSON.stringify(same) !== JSON.stringify(submission)) {
      throw new TemplatePolicyError('submission id reused with changed content');
    }
    return { accepted: true, pending: submissions };
  }
  const blocking = submissions.find(
    (s) => s.templateRef === submission.templateRef && s.status === 'pending',
  );
  if (blocking !== undefined) {
    return {
      accepted: false,
      reason: 'edit-already-pending',
      blockingSubmissionId: blocking.submissionId,
    };
  }
  if (submission.baseVersion !== currentApprovedVersion) {
    return { accepted: false, reason: 'stale-base-version', blockingSubmissionId: null };
  }
  return { accepted: true, pending: [...submissions, submission] };
}
