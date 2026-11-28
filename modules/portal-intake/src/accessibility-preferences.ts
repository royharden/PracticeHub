import { createHash } from 'node:crypto';

import { dataSegments, pdpActions } from '@practicehub/identity';

import { IntakeError, type IntakeDefinition } from './intake-types.js';
import type {
  AccessibilityPreferenceSetV1,
  LanguagePresentation,
  ReviewedSectionAuthorityOverlayPinV1,
  SectionAuthorityOverlayRowV1,
  SectionAuthorityOverlayV1,
  TranslationCatalogEntryV1,
  TranslationKind,
} from './accessibility-types.js';

const localePattern = /^[a-z]{2,3}(?:-[A-Z][a-z]{3})?(?:-(?:[A-Z]{2}|[0-9]{3}))?$/;
const hashPattern = /^[0-9a-f]{64}$/;

function sha256(value: unknown): string {
  return createHash('sha256').update(canonicalJson(value), 'utf8').digest('hex');
}

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item)).join(',')}]`;
  const record = value as Readonly<Record<string, unknown>>;
  return `{${Object.keys(record)
    .filter((key) => record[key] !== undefined)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`)
    .join(',')}}`;
}

function exactInstant(value: string, label: string): void {
  const parsed = new Date(value);
  if (Number.isNaN(parsed.valueOf()) || parsed.toISOString() !== value) {
    throw new IntakeError(`${label} must be an exact UTC instant`);
  }
}

export function assertLocale(locale: string): void {
  if (!localePattern.test(locale)) throw new IntakeError(`unsupported locale shape ${locale}`);
}

export function validateAccessibilityPreferences(
  preferences: AccessibilityPreferenceSetV1,
): AccessibilityPreferenceSetV1 {
  if (preferences.contractId !== 'portal-accessibility-preferences/v1') {
    throw new IntakeError('unknown accessibility preference contract');
  }
  if (!/^[a-z0-9][a-z0-9:._-]{0,127}$/.test(preferences.preferenceRef)) {
    throw new IntakeError('invalid preference reference');
  }
  if (!Number.isInteger(preferences.version) || preferences.version < 1) {
    throw new IntakeError('preference version must be positive');
  }
  assertLocale(preferences.spokenLanguage);
  assertLocale(preferences.writtenLanguage);
  exactInstant(preferences.effectiveAt, 'preference effectiveAt');
  if (!preferences.recordedBy.trim()) throw new IntakeError('preference recorder is required');
  if (new Set(preferences.accommodations).size !== preferences.accommodations.length) {
    throw new IntakeError('duplicate accommodation');
  }
  if (
    preferences.version > 1 &&
    (!preferences.supersedesPreferenceRef ||
      preferences.supersedesPreferenceRef === preferences.preferenceRef)
  ) {
    throw new IntakeError('a corrected preference must name a distinct prior version');
  }
  return Object.freeze({
    ...preferences,
    accommodations: Object.freeze([...preferences.accommodations]),
  });
}

export function correctAccessibilityPreferences(
  prior: AccessibilityPreferenceSetV1,
  next: Omit<AccessibilityPreferenceSetV1, 'version' | 'supersedesPreferenceRef'>,
): AccessibilityPreferenceSetV1 {
  validateAccessibilityPreferences(prior);
  if (next.effectiveAt <= prior.effectiveAt) {
    throw new IntakeError('preference correction must be later than the prior version');
  }
  return validateAccessibilityPreferences({
    ...next,
    version: prior.version + 1,
    supersedesPreferenceRef: prior.preferenceRef,
  });
}

export function resolveLanguagePresentation(input: {
  readonly preferences: AccessibilityPreferenceSetV1;
  readonly contentRef: string;
  readonly kind: TranslationKind;
  readonly catalog: readonly TranslationCatalogEntryV1[];
  readonly fallbackLocale: string;
}): LanguagePresentation {
  const preferences = validateAccessibilityPreferences(input.preferences);
  assertLocale(input.fallbackLocale);
  const requested = preferences.writtenLanguage;
  const entries = input.catalog.filter(
    (entry) =>
      entry.contentRef === input.contentRef &&
      entry.locale === requested &&
      entry.kind === input.kind,
  );
  if (entries.length > 1) throw new IntakeError('translation catalog is ambiguous');
  const entry = entries[0];
  if (entry?.status === 'vetted') {
    return { outcome: 'vetted-translation', locale: requested, translationVersion: entry.version };
  }
  if (entry?.status === 'machine' && input.kind !== 'general') {
    return {
      outcome: 'human-review-required',
      locale: requested,
      alternative: 'qualified-human-review',
    };
  }
  if (input.kind === 'legal-consent') {
    return {
      outcome: 'interpreter-required',
      locale: requested,
      alternative: 'certified-translation-or-qualified-interpreter',
    };
  }
  return {
    outcome: 'fallback-notice',
    locale: requested,
    fallbackLocale: input.fallbackLocale,
    notice: 'translation-unavailable',
    alternative: 'staff-assisted',
  };
}

function definitionMaterial(definition: IntakeDefinition, overlayVersion: string): unknown {
  return {
    definitionId: definition.definitionId,
    definitionVersion: definition.version,
    privacyNoticeRef: definition.privacyNoticeRef,
    fields: definition.fields,
    healthFields: definition.healthFields,
    overlayVersion,
  };
}

function sortedRows(
  rows: readonly SectionAuthorityOverlayRowV1[],
): readonly SectionAuthorityOverlayRowV1[] {
  return [...rows].sort((left, right) =>
    `${left.namespace}:${left.fieldKey}`.localeCompare(`${right.namespace}:${right.fieldKey}`),
  );
}

export function definitionBindingHash(
  definition: IntakeDefinition,
  overlayVersion: string,
): string {
  return sha256(definitionMaterial(definition, overlayVersion));
}

export function overlayContentHash(rows: readonly SectionAuthorityOverlayRowV1[]): string {
  return sha256(sortedRows(rows));
}

const baseMapping = new Map<string, { visibility: 'intake' | 'clinical'; segment: string }>([
  ['contact-email', { visibility: 'intake', segment: 'demographics' }],
  ['contact-phone', { visibility: 'intake', segment: 'demographics' }],
  ['routing-preference', { visibility: 'intake', segment: 'scheduling' }],
  ['location', { visibility: 'intake', segment: 'scheduling' }],
  ['service-interest', { visibility: 'intake', segment: 'scheduling' }],
  ['urgency-screen', { visibility: 'clinical', segment: 'clinical-notes' }],
  ['accommodation', { visibility: 'clinical', segment: 'clinical-notes' }],
]);

export function validateSectionAuthorityOverlay(
  definition: IntakeDefinition,
  overlay: SectionAuthorityOverlayV1,
  reviewedPin: ReviewedSectionAuthorityOverlayPinV1,
): SectionAuthorityOverlayV1 {
  if (overlay.contractId !== 'portal-section-authority-overlay/v1') {
    throw new IntakeError('unknown authority overlay contract');
  }
  if (!overlay.overlayVersion.trim()) throw new IntakeError('overlay version is required');
  if (
    reviewedPin.contractId !== 'portal-section-authority-overlay-pin/v1' ||
    !reviewedPin.evidenceRef.trim() ||
    reviewedPin.overlayVersion !== overlay.overlayVersion ||
    reviewedPin.definitionBindingHash !== overlay.definitionBindingHash ||
    reviewedPin.overlayContentHash !== overlay.overlayContentHash
  ) {
    throw new IntakeError('authority overlay differs from the reviewed pin');
  }
  if (
    !hashPattern.test(overlay.definitionBindingHash) ||
    !hashPattern.test(overlay.overlayContentHash)
  ) {
    throw new IntakeError('overlay hashes must be SHA-256');
  }
  if (overlay.definitionBindingHash !== definitionBindingHash(definition, overlay.overlayVersion)) {
    throw new IntakeError('authority overlay definition binding is stale');
  }
  if (overlay.overlayContentHash !== overlayContentHash(overlay.rows)) {
    throw new IntakeError('authority overlay content hash mismatch');
  }
  const expected = new Set([
    ...definition.fields.map((field) => `base:${field.key}`),
    ...definition.healthFields.map((field) => `health:${field.key}`),
  ]);
  const seen = new Set<string>();
  for (const row of overlay.rows) {
    const namespaced = `${row.namespace}:${row.fieldKey}`;
    if (!expected.has(namespaced)) throw new IntakeError(`unknown overlay field ${namespaced}`);
    if (seen.has(namespaced)) throw new IntakeError(`duplicate overlay field ${namespaced}`);
    seen.add(namespaced);
    if (!(dataSegments as readonly string[]).includes(row.segment)) {
      throw new IntakeError(`unknown PDP segment ${row.segment}`);
    }
    if (
      row.actions.length === 0 ||
      row.actions.some((action) => !(pdpActions as readonly string[]).includes(action))
    ) {
      throw new IntakeError(`overlay ${namespaced} has invalid PDP actions`);
    }
    if (new Set(row.actions).size !== row.actions.length) {
      throw new IntakeError(`overlay ${namespaced} repeats a PDP action`);
    }
    if (row.namespace === 'base') {
      const mapped = baseMapping.get(row.fieldKey);
      const field = definition.fields.find((candidate) => candidate.key === row.fieldKey);
      if (
        !mapped ||
        !field ||
        field.visibilitySegment !== mapped.visibility ||
        row.segment !== mapped.segment
      ) {
        throw new IntakeError(`base overlay mapping differs for ${row.fieldKey}`);
      }
    } else if (
      !['clinical-notes', 'medications', 'genetic', 'confidential-adolescent'].includes(row.segment)
    ) {
      throw new IntakeError(`health overlay ${row.fieldKey} uses a non-clinical segment`);
    }
  }
  if (seen.size !== expected.size) throw new IntakeError('authority overlay is partial');
  return Object.freeze({ ...overlay, rows: Object.freeze(sortedRows(overlay.rows)) });
}

export function buildSectionAuthorityOverlay(input: {
  readonly definition: IntakeDefinition;
  readonly overlayVersion: string;
  readonly rows: readonly SectionAuthorityOverlayRowV1[];
  readonly reviewedPin: ReviewedSectionAuthorityOverlayPinV1;
}): SectionAuthorityOverlayV1 {
  const overlay: SectionAuthorityOverlayV1 = {
    contractId: 'portal-section-authority-overlay/v1',
    overlayVersion: input.overlayVersion,
    definitionBindingHash: definitionBindingHash(input.definition, input.overlayVersion),
    overlayContentHash: overlayContentHash(input.rows),
    rows: input.rows,
    synthetic: true,
  };
  return validateSectionAuthorityOverlay(input.definition, overlay, input.reviewedPin);
}
