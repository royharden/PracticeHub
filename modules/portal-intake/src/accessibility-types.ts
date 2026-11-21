import type {
  AccessPartitionTag,
  DataSegment,
  PdpActor,
  PdpDecision,
  PdpPolicy,
  PdpRequest,
  PurposeOfUse,
} from '@practicehub/identity';

import type { CollectionConsentEvent, IntakeDefinition } from './intake-types.js';

export const portalFixtureClasses = ['HAPPY', 'BOUNDARY', 'FAILURE', 'RECOVERY'] as const;
export type PortalFixtureClass = (typeof portalFixtureClasses)[number];

export const supportedAxeTags = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'] as const;

export type InterpreterPreference = 'required' | 'preferred' | 'declined';
export type CommunicationFormat = 'standard' | 'large-print' | 'screen-reader' | 'plain-language';
export type AccommodationCode =
  'interpreter' | 'large-print' | 'screen-reader' | 'keyboard-only' | 'staff-assisted';

export interface AccessibilityPreferenceSetV1 {
  readonly contractId: 'portal-accessibility-preferences/v1';
  readonly preferenceRef: string;
  readonly version: number;
  readonly spokenLanguage: string;
  readonly writtenLanguage: string;
  readonly interpreter: InterpreterPreference;
  readonly communicationFormat: CommunicationFormat;
  readonly accommodations: readonly AccommodationCode[];
  readonly source: 'patient' | 'proxy' | 'staff-assisted';
  readonly effectiveAt: string;
  readonly recordedBy: string;
  readonly supersedesPreferenceRef?: string;
  readonly synthetic: true;
}

export type TranslationKind = 'general' | 'clinical' | 'legal-consent';
export interface TranslationCatalogEntryV1 {
  readonly contentRef: string;
  readonly locale: string;
  readonly version: string;
  readonly kind: TranslationKind;
  readonly status: 'vetted' | 'machine' | 'unavailable';
}

export type LanguagePresentation =
  | {
      readonly outcome: 'vetted-translation';
      readonly locale: string;
      readonly translationVersion: string;
    }
  | {
      readonly outcome: 'fallback-notice';
      readonly locale: string;
      readonly fallbackLocale: string;
      readonly notice: 'translation-unavailable';
      readonly alternative: 'staff-assisted';
    }
  | {
      readonly outcome: 'interpreter-required';
      readonly locale: string;
      readonly alternative: 'certified-translation-or-qualified-interpreter';
    }
  | {
      readonly outcome: 'human-review-required';
      readonly locale: string;
      readonly alternative: 'qualified-human-review';
    };

export interface SectionAuthorityOverlayRowV1 {
  readonly namespace: 'base' | 'health';
  readonly fieldKey: string;
  readonly segment: DataSegment;
  readonly actions: readonly ('view' | 'edit')[];
  readonly restriction?: 'patient-only';
}

export interface SectionAuthorityOverlayV1 {
  readonly contractId: 'portal-section-authority-overlay/v1';
  readonly overlayVersion: string;
  readonly definitionBindingHash: string;
  readonly overlayContentHash: string;
  readonly rows: readonly SectionAuthorityOverlayRowV1[];
  readonly synthetic: true;
}

export interface ReviewedSectionAuthorityOverlayPinV1 {
  readonly contractId: 'portal-section-authority-overlay-pin/v1';
  readonly overlayVersion: string;
  readonly definitionBindingHash: string;
  readonly overlayContentHash: string;
  readonly evidenceRef: string;
}

export interface PortalAuthorizationContext {
  readonly policy: PdpPolicy;
  readonly tenantId: string;
  readonly actor: PdpActor;
  readonly subjectPersonId: NonNullable<PdpRequest['subjectPersonId']>;
  readonly subjectPatientRecordId?: PdpRequest['subjectPatientRecordId'];
  readonly purpose: PurposeOfUse;
  readonly partitionTags?: readonly AccessPartitionTag[];
  readonly providerState?: string | null;
  readonly patientState?: string | null;
  readonly stepUpSatisfied?: boolean;
  readonly fulfilledObligations?: readonly string[];
  readonly occurredAt: string;
  readonly auditIdPrefix: string;
}

export interface PortalAuditReceipt {
  readonly auditId: string;
  readonly tenantId: string;
  readonly entryHash: string;
  readonly inputHash: string;
  readonly immutable: true;
  readonly synthetic: true;
}

export interface PortalAccessAuditPort {
  append(input: PdpDecision['auditInput']): Promise<PortalAuditReceipt>;
}

export interface AuthorizedFieldDecision {
  readonly namespace: 'base' | 'health';
  readonly fieldKey: string;
  readonly segment: DataSegment;
  readonly action: 'view' | 'edit';
  readonly decision: 'allow' | 'deny';
  readonly denialCodes: readonly string[];
  readonly auditReceipt: PortalAuditReceipt;
}

export interface AccessibleFieldState {
  readonly namespace: 'base' | 'health';
  readonly fieldKey: string;
  readonly labelId: string;
  readonly descriptionId: string;
  readonly errorId: string;
  readonly required: boolean;
  readonly visible: boolean;
  readonly denialCodes: readonly string[];
}

export interface AccessibleIntakeSemanticStateV1 {
  readonly contractId: 'wp035-portal-accessibility-page/v1';
  readonly definitionId: string;
  readonly definitionVersion: string;
  readonly definitionBindingHash: string;
  readonly overlayContentHash: string;
  readonly documentLanguage: string;
  readonly direction: 'ltr' | 'rtl';
  readonly heading: string;
  readonly landmarks: readonly ['banner', 'main', 'contentinfo'];
  readonly skipTarget: 'main-content';
  readonly focusOwner: string;
  readonly liveRegion: string;
  readonly errorSummary: string | null;
  readonly largePrint: boolean;
  readonly fields: readonly AccessibleFieldState[];
  readonly language: LanguagePresentation;
  readonly alternativePath: 'none' | 'staff-assisted' | 'phone' | 'reschedule';
  readonly simulatedEffectCount: number;
  readonly synthetic: true;
}

export interface PortalViewRequestV1 {
  readonly intakeRef: string;
  readonly prospectRef: string;
  readonly definition: IntakeDefinition;
  readonly overlay: SectionAuthorityOverlayV1;
  readonly overlayPin: ReviewedSectionAuthorityOverlayPinV1;
  readonly collectionConsent: CollectionConsentEvent;
  readonly preferences: AccessibilityPreferenceSetV1;
  readonly language: LanguagePresentation;
  readonly authorization: PortalAuthorizationContext;
  readonly actorRole: 'prospect' | 'patient' | 'proxy';
  readonly operation: 'render' | 'submit';
  readonly synthetic: true;
}

export interface ClauseDispositionV1 {
  readonly key: `PORT-${string} ${'AC' | 'EX'}${number}`;
  readonly state: 'encoded-partial' | 'forwarded';
  readonly forwards: readonly string[];
}
