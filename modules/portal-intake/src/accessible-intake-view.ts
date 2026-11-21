import { collectionConsentEvidenceHash } from './intake.js';
import { IntakeError } from './intake-types.js';
import {
  validateAccessibilityPreferences,
  validateSectionAuthorityOverlay,
} from './accessibility-preferences.js';
import {
  assertTrustedPortalAuthorizationAdapter,
  type TrustedPortalAuthorizationAdapter,
} from './proxy-intake-view.js';
import type {
  AccessibleFieldState,
  AccessibleIntakeSemanticStateV1,
  PortalViewRequestV1,
} from './accessibility-types.js';

function assertConsent(request: PortalViewRequestV1): void {
  const consent = request.collectionConsent;
  if (
    consent.tenantId !== request.authorization.tenantId ||
    consent.intakeRef !== request.intakeRef ||
    consent.prospectRef !== request.prospectRef ||
    consent.quizVersion !== request.definition.version ||
    consent.decision !== 'granted' ||
    consent.evidenceHash !== collectionConsentEvidenceHash(consent)
  ) {
    throw new IntakeError('view requires exact granted WP-042 collection consent');
  }
}

function direction(locale: string): 'ltr' | 'rtl' {
  return /^(ar|fa|he|ur)(-|$)/.test(locale) ? 'rtl' : 'ltr';
}

export async function renderAccessibleIntakeView(
  trusted: TrustedPortalAuthorizationAdapter,
  request: PortalViewRequestV1,
): Promise<AccessibleIntakeSemanticStateV1> {
  assertTrustedPortalAuthorizationAdapter(trusted);
  validateAccessibilityPreferences(request.preferences);
  const overlay = validateSectionAuthorityOverlay(
    request.definition,
    request.overlay,
    request.overlayPin,
  );
  assertConsent(request);
  if (request.synthetic !== true) throw new IntakeError('WP-043 construction is synthetic only');
  const action = request.operation === 'render' ? 'view' : 'edit';
  const fields: AccessibleFieldState[] = [];
  for (const [ordinal, row] of overlay.rows.entries()) {
    const definitionField =
      row.namespace === 'base'
        ? request.definition.fields.find((field) => field.key === row.fieldKey)
        : request.definition.healthFields.find((field) => field.key === row.fieldKey);
    if (definitionField === undefined) throw new IntakeError('overlay field disappeared');
    if (
      request.operation === 'submit' &&
      row.namespace === 'base' &&
      'respondentRole' in definitionField &&
      definitionField.respondentRole !== request.actorRole
    ) {
      throw new IntakeError(`respondent role cannot edit ${row.fieldKey}`);
    }
    const authorized = await trusted.authorize(request.authorization, row, action, ordinal + 1);
    fields.push({
      namespace: row.namespace,
      fieldKey: row.fieldKey,
      labelId: `label-${row.namespace}-${row.fieldKey}`,
      descriptionId: `description-${row.namespace}-${row.fieldKey}`,
      errorId: `error-${row.namespace}-${row.fieldKey}`,
      required:
        row.namespace === 'base' && 'required' in definitionField
          ? definitionField.required
          : false,
      visible: authorized.decision === 'allow',
      denialCodes: authorized.denialCodes,
    });
  }
  const blockedLanguage = ['interpreter-required', 'human-review-required'].includes(
    request.language.outcome,
  );
  const locale = request.language.locale;
  return {
    contractId: 'wp035-portal-accessibility-page/v1',
    definitionId: request.definition.definitionId,
    definitionVersion: request.definition.version,
    definitionBindingHash: overlay.definitionBindingHash,
    overlayContentHash: overlay.overlayContentHash,
    documentLanguage: locale,
    direction: direction(locale),
    heading: 'Accessible intake',
    landmarks: ['banner', 'main', 'contentinfo'],
    skipTarget: 'main-content',
    focusOwner: blockedLanguage ? 'language-alternative' : 'intake-heading',
    liveRegion: blockedLanguage
      ? 'presentation blocked; human assistance required'
      : 'intake ready',
    errorSummary: blockedLanguage ? 'language support is required before continuing' : null,
    largePrint:
      request.preferences.communicationFormat === 'large-print' ||
      request.preferences.accommodations.includes('large-print'),
    fields,
    language: request.language,
    alternativePath:
      request.language.outcome === 'interpreter-required'
        ? 'reschedule'
        : request.language.outcome === 'human-review-required' ||
            request.language.outcome === 'fallback-notice'
          ? 'staff-assisted'
          : 'none',
    simulatedEffectCount: 0,
    synthetic: true,
  };
}
