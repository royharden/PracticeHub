import { describe, expect, it } from 'vitest';

import {
  AFTER_HOURS_ESCALATING_ACK,
  AFTER_HOURS_ROUTINE_ACK,
  AFTER_HOURS_UNMATCHED_ACK,
  BUSINESS_HOURS_ROUTINE_ACK,
  BUSINESS_HOURS_UNMATCHED_ACK,
  DISCLOSED_BUSINESS_HOURS_SLA_TEXT,
  EMERGENCY_REDIRECT_ACK,
  NO_HUMAN_REACHED_GUIDANCE,
  SAFE_ACK_TEMPLATES,
  SAFE_AFTER_HOURS_TEMPLATES,
  TemplatePolicyError,
  containsEmergencyLine,
  detectMergeFieldLeaks,
  freezeTemplateOnLeak,
  pickAfterHoursAutoAck,
  pickInboundAutoAck,
  placeholdersIn,
  publishEmergencyTemplateCorrection,
  publishTemplateVersion,
  type TemplateApproval,
  reassuranceOrDiagnosisIn,
  resolveApprovedTemplate,
  sha256Hex,
  submitTemplateEdit,
  templateBlockedWork,
  type TemplateEditSubmission,
  type TemplateRequest,
} from './template-policy.js';
import type { ApprovedTemplate } from './v2-contract.js';

const EMERGENCY = 'If this is an emergency, call 911 or go to the nearest emergency room.';

function make(overrides: Partial<ApprovedTemplate> = {}): ApprovedTemplate {
  const content =
    overrides.content ??
    'You have a new portal notification. Sign in to view it. Ref {{notificationRef}}.';
  return {
    templateRef: 'template:synthetic-portal-notice',
    version: 'v3',
    state: 'approved',
    channels: ['sms', 'secure_portal', 'email_notification'],
    purposes: ['operations'],
    content,
    contentSha256: sha256Hex(content),
    mergeFields: [{ name: 'notificationRef', class: 'neutral' }],
    approvedBy: ['synthetic:compliance-privacy-officer'],
    approvedAt: '2026-08-01T00:00:00Z',
    synthetic: true,
    ...overrides,
  };
}

const request: TemplateRequest = {
  templateRef: 'template:synthetic-portal-notice',
  version: 'v3',
  channel: 'sms',
  purpose: 'operations',
  autoAck: false,
};

const reasonOf = (registry: readonly ApprovedTemplate[], req: Partial<TemplateRequest> = {}) => {
  const result = resolveApprovedTemplate(registry, { ...request, ...req });
  return result.ok ? 'ok' : result.reason;
};

describe('approved-template gate', () => {
  it('REQ-COMM-044 EX1: only an exact approved ref+version resolves; anything else is template-missing', () => {
    const template = make();
    const result = resolveApprovedTemplate([template], request);
    expect(result).toEqual({ ok: true, template });
    expect(reasonOf([template], { version: 'v2' })).toBe('template-missing');
    expect(reasonOf([template], { templateRef: 'template:ad-hoc' })).toBe('template-missing');
    expect(reasonOf([])).toBe('template-missing');
  });

  it('REQ-COMM-044 AC2: superseded and frozen versions are refused as not approved', () => {
    expect(reasonOf([make({ state: 'superseded' })])).toBe('template-not-approved');
    expect(reasonOf([make({ state: 'frozen' })])).toBe('template-not-approved');
  });

  it('REQ-COMM-044 EX1: altered content (SHA-256 mismatch) is refused', () => {
    expect(reasonOf([make({ contentSha256: sha256Hex('something else') })])).toBe(
      'template-content-altered',
    );
    const approved = make();
    expect(reasonOf([{ ...approved, content: `${approved.content} Extra.` }])).toBe(
      'template-content-altered',
    );
  });

  it('REQ-COMM-044 EX1: two different records under one ref+version are a conflict, not a pick', () => {
    const a = make();
    const b = make({ content: 'Different {{notificationRef}}' });
    expect(reasonOf([a, b])).toBe('template-version-conflict');
  });

  it('REQ-COMM-044 AC3: channel and purpose outside the approved scope are refused', () => {
    expect(reasonOf([make()], { channel: 'webchat' })).toBe('channel-out-of-scope');
    expect(reasonOf([make()], { purpose: 'marketing' })).toBe('purpose-out-of-scope');
  });

  it('REQ-COMM-044 AC3: an undeclared placeholder is refused so every dynamic field is reviewable', () => {
    expect(placeholdersIn('Hi {{ a }} and {{b}} {{a}}')).toEqual(['a', 'b']);
    expect(reasonOf([make({ content: 'Hi {{diagnosisCode}}', mergeFields: [] })])).toBe(
      'undeclared-merge-field',
    );
  });

  it('REQ-COMM-044 AC3: a clinical merge field is refused on sms and email_notification but allowed on secure_portal', () => {
    const clinical = make({
      content: 'Your result {{labResult}} is ready.',
      mergeFields: [{ name: 'labResult', class: 'clinical' }],
    });
    expect(reasonOf([clinical], { channel: 'sms' })).toBe('clinical-merge-field-on-channel');
    expect(reasonOf([clinical], { channel: 'email_notification' })).toBe(
      'clinical-merge-field-on-channel',
    );
    expect(reasonOf([clinical], { channel: 'secure_portal' })).toBe('ok');
  });

  it('REQ-COMM-007 AC2 / EX1: a template token cannot put identifying data into ordinary email', () => {
    const identifying = make({
      content: 'Hello {{firstName}}, sign in to the portal.',
      mergeFields: [{ name: 'firstName', class: 'identifying' }],
    });
    expect(reasonOf([identifying], { channel: 'email_notification' })).toBe(
      'non-neutral-merge-field-on-email',
    );
    expect(reasonOf([identifying], { channel: 'sms' })).toBe('ok');
  });

  it('REQ-COMM-001 AC4 / EX1: an auto-ack without the 911/emergency-services line is refused', () => {
    const noLine = make({
      content: 'We received your message. A care team member will follow up.',
      mergeFields: [],
      purposes: ['treatment'],
    });
    expect(reasonOf([noLine], { purpose: 'treatment', autoAck: true })).toBe(
      'auto-ack-missing-emergency-line',
    );
    expect(reasonOf([noLine], { purpose: 'treatment', autoAck: false })).toBe('ok');
    expect(containsEmergencyLine('Call 911.')).toBe(false);
    expect(containsEmergencyLine(EMERGENCY)).toBe(true);
  });

  it('REQ-COMM-001 EX6 / AC11: an auto-ack may never reassure or diagnose', () => {
    for (const phrase of [
      "Don't worry, a Guide will follow up.",
      'It sounds like a minor infection.',
      'You will be fine until morning.',
      'This is not an emergency.',
      'Rest assured we will call.',
      'Your diagnosis will be reviewed.',
    ]) {
      const unsafe = make({ content: `${phrase} ${EMERGENCY}`, mergeFields: [] });
      expect(reasonOf([unsafe], { autoAck: true })).toBe('auto-ack-reassurance-or-diagnosis');
    }
    for (const template of SAFE_AFTER_HOURS_TEMPLATES) {
      expect(reassuranceOrDiagnosisIn(template.content)).toBe(false);
    }
  });

  it('thread-api-v2 §2 / REQ-COMM-001 AC8: an auto-ack cannot carry patient-specific merge fields', () => {
    const personal = make({
      content: `Hi {{firstName}}, we received your message. ${EMERGENCY}`,
      mergeFields: [{ name: 'firstName', class: 'identifying' }],
    });
    expect(reasonOf([personal], { autoAck: true })).toBe('auto-ack-patient-specific-content');
  });

  it('REQ-COMM-001 AC4 / AC8: every shipped safe after-hours template is approved, hash-exact, PHI-free and carries 911', () => {
    expect(SAFE_ACK_TEMPLATES).toHaveLength(7);
    expect(SAFE_AFTER_HOURS_TEMPLATES).toBe(SAFE_ACK_TEMPLATES);
    for (const template of SAFE_AFTER_HOURS_TEMPLATES) {
      expect(reassuranceOrDiagnosisIn(template.content)).toBe(false);
      for (const channel of ['sms', 'secure_portal', 'webchat'] as const) {
        const result = resolveApprovedTemplate(SAFE_AFTER_HOURS_TEMPLATES, {
          templateRef: template.templateRef,
          version: template.version,
          channel,
          purpose: 'treatment',
          autoAck: true,
        });
        expect(result.ok).toBe(true);
      }
      expect(template.contentSha256).toBe(sha256Hex(template.content));
      expect(containsEmergencyLine(template.content)).toBe(true);
      expect(template.mergeFields).toHaveLength(0);
      expect(placeholdersIn(template.content)).toHaveLength(0);
      expect(template.synthetic).toBe(true);
      expect(Object.isFrozen(template)).toBe(true);
    }
  });

  it('REQ-COMM-001 AC3 / AC11 / EX2: the auto-ack is picked by disposition; urgent says it is escalated', () => {
    expect(pickAfterHoursAutoAck({ effectiveUrgency: 'urgent', identityPosture: 'matched' })).toBe(
      AFTER_HOURS_ESCALATING_ACK,
    );
    expect(
      pickAfterHoursAutoAck({ effectiveUrgency: 'urgent', identityPosture: 'unmatched' }),
    ).toBe(AFTER_HOURS_ESCALATING_ACK);
    expect(pickAfterHoursAutoAck({ effectiveUrgency: 'routine', identityPosture: 'matched' })).toBe(
      AFTER_HOURS_ROUTINE_ACK,
    );
    for (const identityPosture of ['unmatched', 'disputed', 'reverification-required'] as const) {
      expect(pickAfterHoursAutoAck({ effectiveUrgency: 'routine', identityPosture })).toBe(
        AFTER_HOURS_UNMATCHED_ACK,
      );
    }
    expect(AFTER_HOURS_ESCALATING_ACK.content).toMatch(/being escalated/);
    expect(AFTER_HOURS_UNMATCHED_ACK.content).not.toMatch(/\byour care team\b/);
    expect(NO_HUMAN_REACHED_GUIDANCE.content).toContain('911');
  });

  it('REQ-COMM-001 AC8: the unmatched after-hours ack sets a response expectation and stays PHI-free with the 911 line', () => {
    expect(AFTER_HOURS_UNMATCHED_ACK.content).toMatch(/will respond when the office opens/);
    expect(AFTER_HOURS_UNMATCHED_ACK.content).not.toMatch(/\byour\b/i);
    expect(AFTER_HOURS_UNMATCHED_ACK.mergeFields).toHaveLength(0);
    expect(containsEmergencyLine(AFTER_HOURS_UNMATCHED_ACK.content)).toBe(true);
    expect(reassuranceOrDiagnosisIn(AFTER_HOURS_UNMATCHED_ACK.content)).toBe(false);
    expect(
      resolveApprovedTemplate(SAFE_ACK_TEMPLATES, {
        templateRef: AFTER_HOURS_UNMATCHED_ACK.templateRef,
        version: 'v1',
        channel: 'sms',
        purpose: 'treatment',
        autoAck: true,
      }).ok,
    ).toBe(true);
  });

  it('REQ-COMM-033 AC1 / EX1: business hours pick the disclosed-SLA ack, urgent content the emergency redirect; after hours unchanged', () => {
    const pick = (
      effectiveUrgency: 'urgent' | 'routine',
      identityPosture: 'matched' | 'unmatched',
      afterHours: boolean,
    ) => pickInboundAutoAck({ effectiveUrgency, identityPosture, afterHours });
    expect(pick('urgent', 'matched', false)).toBe(EMERGENCY_REDIRECT_ACK);
    expect(pick('urgent', 'unmatched', false)).toBe(EMERGENCY_REDIRECT_ACK);
    expect(pick('routine', 'matched', false)).toBe(BUSINESS_HOURS_ROUTINE_ACK);
    expect(pick('routine', 'unmatched', false)).toBe(BUSINESS_HOURS_UNMATCHED_ACK);
    expect(pick('urgent', 'matched', true)).toBe(AFTER_HOURS_ESCALATING_ACK);
    expect(pick('routine', 'matched', true)).toBe(AFTER_HOURS_ROUTINE_ACK);
    expect(pick('routine', 'unmatched', true)).toBe(AFTER_HOURS_UNMATCHED_ACK);
    for (const template of [BUSINESS_HOURS_ROUTINE_ACK, BUSINESS_HOURS_UNMATCHED_ACK]) {
      expect(template.content).toContain(DISCLOSED_BUSINESS_HOURS_SLA_TEXT);
    }
    expect(BUSINESS_HOURS_UNMATCHED_ACK.content).not.toMatch(/\byour\b/i);
    expect(EMERGENCY_REDIRECT_ACK.content).toMatch(/immediate review by a clinician/);
    expect(containsEmergencyLine(EMERGENCY_REDIRECT_ACK.content)).toBe(true);
  });

  it('REQ-COMM-007 AC2 / REQ-COMM-044 EX1: a refusal becomes idempotent template-blocked visible work', () => {
    const refusal = resolveApprovedTemplate([], request);
    if (refusal.ok) throw new Error('expected refusal');
    const input = {
      tenantId: 'northwind-synthetic',
      refusal,
      intentKey: 'intent:synthetic-002',
      threadId: 'thread-synthetic-002',
      subjectRef: null,
      openedAt: '2026-01-16T02:00:00Z',
      ownerHint: 'pool:synthetic-front-desk',
    };
    const work = templateBlockedWork(input);
    expect(work).toMatchObject({
      kind: 'template-blocked',
      reason: 'template-missing',
      evidenceRefs: ['template:template:synthetic-portal-notice@v3'],
      ownerHint: 'pool:synthetic-front-desk',
    });
    expect(templateBlockedWork(input).idempotencyKey).toBe(work.idempotencyKey);
    expect(() => templateBlockedWork({ ...input, intentKey: '' })).toThrow(TemplatePolicyError);
  });

  it('REQ-COMM-044 EX2: a detected merge-field leak freezes that template version pending re-review', () => {
    const template = make();
    expect(
      detectMergeFieldLeaks(template, [{ name: 'notificationRef', observedClass: 'neutral' }]),
    ).toEqual([]);
    const leaks = detectMergeFieldLeaks(template, [
      { name: 'notificationRef', observedClass: 'clinical' },
      { name: 'noteField', observedClass: 'neutral' },
    ]);
    expect(leaks).toEqual([
      { name: 'notificationRef', declaredClass: 'neutral', observedClass: 'clinical' },
      { name: 'noteField', declaredClass: null, observedClass: 'neutral' },
    ]);
    const freeze = freezeTemplateOnLeak(template, {
      leaks,
      detectedAt: '2026-01-16T02:00:00Z',
      evidenceRef: 'evidence:synthetic-leak-1',
    });
    expect(freeze.template).toMatchObject({
      state: 'frozen',
      content: template.content,
      contentSha256: template.contentSha256,
    });
    expect(template.state).toBe('approved');
    expect(reasonOf([freeze.template])).toBe('template-not-approved');
    expect(() =>
      freezeTemplateOnLeak(template, {
        leaks: [],
        detectedAt: '2026-01-16T02:00:00Z',
        evidenceRef: 'e',
      }),
    ).toThrow(TemplatePolicyError);
  });

  const CPO = 'staff:synthetic-privacy-officer-1';
  const PM = 'staff:synthetic-practice-manager-1';
  const approvals: readonly TemplateApproval[] = [
    { approverRef: CPO, role: 'compliance-privacy-officer', approvedAt: '2026-07-31T00:00:00Z' },
    { approverRef: PM, role: 'practice-manager', approvedAt: '2026-07-31T12:00:00Z' },
  ];
  const signed = (overrides: Partial<ApprovedTemplate> = {}) =>
    make({ approvedBy: [CPO, PM], ...overrides });
  const nextVersion = () =>
    signed({ version: 'v4', content: 'Updated notice. Ref {{notificationRef}}.' });

  it('REQ-COMM-044 AC2: publishing supersedes the prior version without deleting it; versions are immutable', () => {
    const v3 = signed();
    const v4 = nextVersion();
    const registry = publishTemplateVersion([v3], v4, approvals);
    expect(registry).toHaveLength(2);
    expect(registry.find((t) => t.version === 'v3')?.state).toBe('superseded');
    expect(registry.find((t) => t.version === 'v4')?.state).toBe('approved');
    expect(reasonOf(registry)).toBe('template-not-approved');
    expect(reasonOf(registry, { version: 'v4' })).toBe('ok');
    expect(() => publishTemplateVersion([v3], signed(), approvals)).toThrow(/immutable/);
    expect(() => publishTemplateVersion([signed({ state: 'frozen' })], v4, approvals)).toThrow(
      /re-review/,
    );
    expect(() =>
      publishTemplateVersion([v3], { ...v4, contentSha256: sha256Hex('x') }, approvals),
    ).toThrow(/SHA-256/);
    expect(() => publishTemplateVersion([v3], { ...v4, approvedBy: [] }, approvals)).toThrow(
      /sign-off/,
    );
  });

  it('REQ-COMM-044 AC1: publication requires role-typed sign-off from both compliance-privacy-officer and practice-manager', () => {
    const v4 = nextVersion();
    const [compliance, manager] = approvals;
    if (compliance === undefined || manager === undefined) throw new Error('fixture');
    expect(() => publishTemplateVersion([signed()], v4)).toThrow(/role-typed sign-off/);
    expect(() => publishTemplateVersion([signed()], v4, [])).toThrow(/role-typed sign-off/);
    expect(() => publishTemplateVersion([signed()], v4, [compliance])).toThrow(
      /practice-manager sign-off/,
    );
    expect(() => publishTemplateVersion([signed()], v4, [manager])).toThrow(
      /compliance-privacy-officer sign-off/,
    );
    expect(() =>
      publishTemplateVersion([signed()], v4, [compliance, { ...manager, approverRef: CPO }]),
    ).toThrow(/distinct approvers/);
    expect(() =>
      publishTemplateVersion([signed()], { ...v4, approvedBy: [CPO] }, approvals),
    ).toThrow(/recorded in approvedBy/);
    expect(() =>
      publishTemplateVersion([signed()], v4, [
        compliance,
        { ...manager, approvedAt: '2026-08-02T00:00:00Z' },
      ]),
    ).toThrow(/at or before publication/);
    expect(() =>
      publishTemplateVersion([signed()], v4, [
        compliance,
        { ...manager, role: 'guide' as TemplateApproval['role'] },
      ]),
    ).toThrow(/unknown template approver role/);
    expect(publishTemplateVersion([signed()], v4, approvals)).toHaveLength(2);
  });

  it('REQ-COMM-044 AC4: an emergency correction still needs both sign-offs plus a justification, never a bypass', () => {
    const v3 = signed();
    const fix = signed({ version: 'v4', content: 'Corrected notice. Ref {{notificationRef}}.' });
    const correction = {
      justificationRef: 'justification:synthetic-factual-error-1',
      correctsVersion: 'v3',
    };
    expect(
      publishEmergencyTemplateCorrection([v3], fix, approvals, correction).map((t) => [
        t.version,
        t.state,
      ]),
    ).toEqual([
      ['v3', 'superseded'],
      ['v4', 'approved'],
    ]);
    expect(() => publishEmergencyTemplateCorrection([v3], fix, [], correction)).toThrow(
      /role-typed sign-off/,
    );
    expect(() =>
      publishEmergencyTemplateCorrection([v3], fix, approvals.slice(0, 1), correction),
    ).toThrow(/practice-manager sign-off/);
    expect(() =>
      publishEmergencyTemplateCorrection([v3], fix, approvals, {
        ...correction,
        justificationRef: ' ',
      }),
    ).toThrow(/justification/);
    expect(() =>
      publishEmergencyTemplateCorrection([v3], fix, approvals, {
        ...correction,
        correctsVersion: 'v2',
      }),
    ).toThrow(/current approved version/);
  });

  it('REQ-COMM-044 EX3: a second pending edit for the same template is refused, never merged', () => {
    const first: TemplateEditSubmission = {
      submissionId: 'sub-1',
      templateRef: 'template:synthetic-portal-notice',
      baseVersion: 'v3',
      submittedBy: 'staff:synthetic-editor-1',
      submittedAt: '2026-01-16T02:00:00Z',
      status: 'pending',
    };
    const accepted = submitTemplateEdit([], first, 'v3');
    expect(accepted).toEqual({ accepted: true, pending: [first] });
    if (!accepted.accepted) throw new Error('expected acceptance');
    const second = { ...first, submissionId: 'sub-2', submittedBy: 'staff:synthetic-editor-2' };
    expect(submitTemplateEdit(accepted.pending, second, 'v3')).toEqual({
      accepted: false,
      reason: 'edit-already-pending',
      blockingSubmissionId: 'sub-1',
    });
    expect(submitTemplateEdit(accepted.pending, first, 'v3')).toEqual({
      accepted: true,
      pending: accepted.pending,
    });
    expect(() =>
      submitTemplateEdit(accepted.pending, { ...first, baseVersion: 'v2' }, 'v3'),
    ).toThrow(TemplatePolicyError);
    const other = { ...second, templateRef: 'template:synthetic-other' };
    expect(submitTemplateEdit(accepted.pending, other, 'v3').accepted).toBe(true);
    expect(submitTemplateEdit([], { ...first, baseVersion: 'v2' }, 'v3')).toEqual({
      accepted: false,
      reason: 'stale-base-version',
      blockingSubmissionId: null,
    });
  });
});
