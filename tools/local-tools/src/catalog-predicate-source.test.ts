import { Buffer } from 'node:buffer';
import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  assembleCatalogPredicateSource,
  CatalogPredicateInputError,
} from './catalog-predicate-source.js';

// Public source-shaped fixtures, with deliberately synthetic, unapproved runtime data.
const FIXTURES = {
  'schema-usage': {
    version: 'ph-predicate-data/0.1.0',
    purpose: 'syntax-only-data',
    template: 'schema-usage',
    profile: {
      profileVersion: 'ph-catalog-comparators/0.1.0',
      kind: 'inactive-source-derived-comparator-profiles',
      schemaUsage: [
        {
          id: 'schema-usage:platform_core:module_platform_core',
          module: 'platform-core',
          schema: 'platform_core',
          role: 'module_platform_core',
          action: 'USAGE',
          directGrantRequired: true,
          directGrantOption: false,
          effectivePrivilegeRequired: true,
          fullSchemaAcl: 'provided-data-only',
          provenanceRefs: ['P001'],
        },
        {
          id: 'schema-usage:identity:module_identity',
          module: 'identity',
          schema: 'identity',
          role: 'module_identity',
          action: 'USAGE',
          directGrantRequired: true,
          directGrantOption: false,
          effectivePrivilegeRequired: true,
          fullSchemaAcl: 'provided-data-only',
          provenanceRefs: ['P003'],
        },
        {
          id: 'schema-usage:audit_evidence:module_audit_evidence',
          module: 'audit-evidence',
          schema: 'audit_evidence',
          role: 'module_audit_evidence',
          action: 'USAGE',
          directGrantRequired: true,
          directGrantOption: false,
          effectivePrivilegeRequired: true,
          fullSchemaAcl: 'provided-data-only',
          provenanceRefs: ['P004'],
        },
        {
          id: 'schema-usage:consent:module_consent',
          module: 'consent',
          schema: 'consent',
          role: 'module_consent',
          action: 'USAGE',
          directGrantRequired: true,
          directGrantOption: false,
          effectivePrivilegeRequired: true,
          fullSchemaAcl: 'provided-data-only',
          provenanceRefs: ['P005'],
        },
        {
          id: 'schema-usage:events:module_events',
          module: 'events',
          schema: 'events',
          role: 'module_events',
          action: 'USAGE',
          directGrantRequired: true,
          directGrantOption: false,
          effectivePrivilegeRequired: true,
          fullSchemaAcl: 'provided-data-only',
          provenanceRefs: ['P006'],
        },
        {
          id: 'schema-usage:documents:module_documents',
          module: 'documents',
          schema: 'documents',
          role: 'module_documents',
          action: 'USAGE',
          directGrantRequired: true,
          directGrantOption: false,
          effectivePrivilegeRequired: true,
          fullSchemaAcl: 'provided-data-only',
          provenanceRefs: ['P007', 'P008'],
        },
        {
          id: 'schema-usage:platform_integration:module_platform_integration',
          module: 'platform-integration',
          schema: 'platform_integration',
          role: 'module_platform_integration',
          action: 'USAGE',
          directGrantRequired: true,
          directGrantOption: false,
          effectivePrivilegeRequired: true,
          fullSchemaAcl: 'provided-data-only',
          provenanceRefs: ['P009'],
        },
        {
          id: 'schema-usage:comms:module_comms',
          module: 'comms',
          schema: 'comms',
          role: 'module_comms',
          action: 'USAGE',
          directGrantRequired: true,
          directGrantOption: false,
          effectivePrivilegeRequired: true,
          fullSchemaAcl: 'provided-data-only',
          provenanceRefs: ['P011'],
        },
        {
          id: 'schema-usage:membership_entitlements:module_membership_entitlements',
          module: 'membership-entitlements',
          schema: 'membership_entitlements',
          role: 'module_membership_entitlements',
          action: 'USAGE',
          directGrantRequired: true,
          directGrantOption: false,
          effectivePrivilegeRequired: true,
          fullSchemaAcl: 'provided-data-only',
          provenanceRefs: ['P012'],
        },
        {
          id: 'schema-usage:catalog_cash:module_catalog_cash',
          module: 'catalog-cash',
          schema: 'catalog_cash',
          role: 'module_catalog_cash',
          action: 'USAGE',
          directGrantRequired: true,
          directGrantOption: false,
          effectivePrivilegeRequired: true,
          fullSchemaAcl: 'provided-data-only',
          provenanceRefs: ['P013'],
        },
        {
          id: 'schema-usage:ai_gateway:module_ai_gateway',
          module: 'ai-gateway',
          schema: 'ai_gateway',
          role: 'module_ai_gateway',
          action: 'USAGE',
          directGrantRequired: true,
          directGrantOption: false,
          effectivePrivilegeRequired: true,
          fullSchemaAcl: 'provided-data-only',
          provenanceRefs: ['P014'],
        },
        {
          id: 'schema-usage:portal_intake:module_portal_intake',
          module: 'portal-intake',
          schema: 'portal_intake',
          role: 'module_portal_intake',
          action: 'USAGE',
          directGrantRequired: true,
          directGrantOption: false,
          effectivePrivilegeRequired: true,
          fullSchemaAcl: 'provided-data-only',
          provenanceRefs: ['P016'],
        },
        {
          id: 'schema-usage:analytics:module_analytics',
          module: 'analytics',
          schema: 'analytics',
          role: 'module_analytics',
          action: 'USAGE',
          directGrantRequired: true,
          directGrantOption: false,
          effectivePrivilegeRequired: true,
          fullSchemaAcl: 'provided-data-only',
          provenanceRefs: ['P017'],
        },
        {
          id: 'schema-usage:migration:module_migration',
          module: 'migration',
          schema: 'migration',
          role: 'module_migration',
          action: 'USAGE',
          directGrantRequired: true,
          directGrantOption: false,
          effectivePrivilegeRequired: true,
          fullSchemaAcl: 'provided-data-only',
          provenanceRefs: ['P018'],
        },
        {
          id: 'schema-usage:breach_case:module_breach_case',
          module: 'breach-case',
          schema: 'breach_case',
          role: 'module_breach_case',
          action: 'USAGE',
          directGrantRequired: true,
          directGrantOption: false,
          effectivePrivilegeRequired: true,
          fullSchemaAcl: 'provided-data-only',
          provenanceRefs: ['P021'],
        },
        {
          id: 'schema-usage:catalog:module_catalog',
          module: 'catalog',
          schema: 'catalog',
          role: 'module_catalog',
          action: 'USAGE',
          directGrantRequired: true,
          directGrantOption: false,
          effectivePrivilegeRequired: true,
          fullSchemaAcl: 'provided-data-only',
          provenanceRefs: ['P022'],
        },
        {
          id: 'schema-usage:membership:module_membership',
          module: 'membership',
          schema: 'membership',
          role: 'module_membership',
          action: 'USAGE',
          directGrantRequired: true,
          directGrantOption: false,
          effectivePrivilegeRequired: true,
          fullSchemaAcl: 'provided-data-only',
          provenanceRefs: ['P023'],
        },
        {
          id: 'schema-usage:vintage_import:module_vintage_import',
          module: 'vintage-import',
          schema: 'vintage_import',
          role: 'module_vintage_import',
          action: 'USAGE',
          directGrantRequired: true,
          directGrantOption: false,
          effectivePrivilegeRequired: true,
          fullSchemaAcl: 'provided-data-only',
          provenanceRefs: ['P024'],
        },
        {
          id: 'schema-usage:acquisition_rehearsal:module_acquisition_rehearsal',
          module: 'acquisition-rehearsal',
          schema: 'acquisition_rehearsal',
          role: 'module_acquisition_rehearsal',
          action: 'USAGE',
          directGrantRequired: true,
          directGrantOption: false,
          effectivePrivilegeRequired: true,
          fullSchemaAcl: 'provided-data-only',
          provenanceRefs: ['P025'],
        },
        {
          id: 'schema-usage:tenant_white_label:module_tenant_white_label',
          module: 'tenant-white-label',
          schema: 'tenant_white_label',
          role: 'module_tenant_white_label',
          action: 'USAGE',
          directGrantRequired: true,
          directGrantOption: false,
          effectivePrivilegeRequired: true,
          fullSchemaAcl: 'provided-data-only',
          provenanceRefs: ['P026'],
        },
        {
          id: 'schema-usage:reviews:module_reviews',
          module: 'reviews',
          schema: 'reviews',
          role: 'module_reviews',
          action: 'USAGE',
          directGrantRequired: true,
          directGrantOption: false,
          effectivePrivilegeRequired: true,
          fullSchemaAcl: 'provided-data-only',
          provenanceRefs: ['P027'],
        },
      ],
    },
    runtime: {
      buildProfileId: 'synthetic-not-approved',
      semanticsProfileSha256: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      serverVersionNum: '170000',
      serverVersionString: 'synthetic-not-server-evidence',
    },
    provenanceIds: [
      'P001',
      'P003',
      'P004',
      'P005',
      'P006',
      'P007',
      'P008',
      'P009',
      'P011',
      'P012',
      'P013',
      'P014',
      'P016',
      'P017',
      'P018',
      'P021',
      'P022',
      'P023',
      'P024',
      'P025',
      'P026',
      'P027',
    ],
  },
  'column-update': {
    version: 'ph-predicate-data/0.1.0',
    purpose: 'syntax-only-data',
    template: 'column-update',
    profile: {
      profileVersion: 'ph-catalog-comparators/0.1.0',
      kind: 'inactive-source-derived-comparator-profiles',
      columnUpdate: [
        {
          id: 'column-update:identity.role_template',
          module: 'identity',
          schema: 'identity',
          table: 'role_template',
          role: 'module_identity',
          action: 'UPDATE',
          allowedColumns: ['status'],
          directPerColumnGrantRequired: true,
          directGrantOption: false,
          effectiveTableUpdateForbidden: true,
          effectiveUpdateOnOtherColumnsForbidden: true,
          effectiveGrantOptionForbidden: true,
          fullEffectiveAcl: 'provided-data-only',
          provenanceRefs: ['P002'],
        },
        {
          id: 'column-update:comms.thread_message',
          module: 'comms',
          schema: 'comms',
          table: 'thread_message',
          role: 'module_comms',
          action: 'UPDATE',
          allowedColumns: ['delivery_state'],
          directPerColumnGrantRequired: true,
          directGrantOption: false,
          effectiveTableUpdateForbidden: true,
          effectiveUpdateOnOtherColumnsForbidden: true,
          effectiveGrantOptionForbidden: true,
          fullEffectiveAcl: 'provided-data-only',
          provenanceRefs: ['P010'],
        },
        {
          id: 'column-update:portal_intake.intake_submission',
          module: 'portal-intake',
          schema: 'portal_intake',
          table: 'intake_submission',
          role: 'module_portal_intake',
          action: 'UPDATE',
          allowedColumns: [
            'governed_person_ref',
            'status',
            'work_item_ref',
            'response_due_at',
            'last_event_id',
          ],
          directPerColumnGrantRequired: true,
          directGrantOption: false,
          effectiveTableUpdateForbidden: true,
          effectiveUpdateOnOtherColumnsForbidden: true,
          effectiveGrantOptionForbidden: true,
          fullEffectiveAcl: 'provided-data-only',
          provenanceRefs: ['P015'],
        },
        {
          id: 'column-update:breach_case.breach_case',
          module: 'breach-case',
          schema: 'breach_case',
          table: 'breach_case',
          role: 'module_breach_case',
          action: 'UPDATE',
          allowedColumns: [
            'status',
            'current_assessment_version',
            'current_scope_version',
            'determination',
            'strictest_due_at',
            'retention_evidence_ref',
            'closure_evidence_ref',
            'last_event_seq',
          ],
          directPerColumnGrantRequired: true,
          directGrantOption: false,
          effectiveTableUpdateForbidden: true,
          effectiveUpdateOnOtherColumnsForbidden: true,
          effectiveGrantOptionForbidden: true,
          fullEffectiveAcl: 'provided-data-only',
          provenanceRefs: ['P019'],
        },
        {
          id: 'column-update:breach_case.jurisdiction_duty',
          module: 'breach-case',
          schema: 'breach_case',
          table: 'jurisdiction_duty',
          role: 'module_breach_case',
          action: 'UPDATE',
          allowedColumns: ['event_seq', 'event_type', 'status', 'completion_evidence_ref'],
          directPerColumnGrantRequired: true,
          directGrantOption: false,
          effectiveTableUpdateForbidden: true,
          effectiveUpdateOnOtherColumnsForbidden: true,
          effectiveGrantOptionForbidden: true,
          fullEffectiveAcl: 'provided-data-only',
          provenanceRefs: ['P020'],
        },
      ],
    },
    runtime: {
      buildProfileId: 'synthetic-not-approved',
      semanticsProfileSha256: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      serverVersionNum: '170000',
      serverVersionString: 'synthetic-not-server-evidence',
      columnDenialProfileSha256: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
    },
    provenanceIds: ['P002', 'P010', 'P015', 'P019', 'P020'],
  },
  labs0073: {
    version: 'ph-predicate-data/0.1.0',
    purpose: 'syntax-only-data',
    template: 'labs0073',
    profile: {
      profileVersion: 'ph-catalog-comparators/0.1.0',
      kind: 'inactive-source-derived-comparator-profiles',
      labs0073: {
        tables: [
          {
            table: 'lab_order',
            columnsSourceLayout: [
              {
                name: 'tenant_id',
                typeSchema: 'pg_catalog',
                typeName: 'text',
                notNull: true,
                sourceLine: 31,
              },
              {
                name: 'order_id',
                typeSchema: 'pg_catalog',
                typeName: 'text',
                notNull: true,
                sourceLine: 32,
              },
              {
                name: 'subject_ref',
                typeSchema: 'pg_catalog',
                typeName: 'text',
                notNull: true,
                sourceLine: 33,
              },
              {
                name: 'loinc_code',
                typeSchema: 'pg_catalog',
                typeName: 'text',
                notNull: true,
                sourceLine: 34,
              },
              {
                name: 'loinc_display',
                typeSchema: 'pg_catalog',
                typeName: 'text',
                notNull: true,
                sourceLine: 35,
              },
              {
                name: 'ordered_at',
                typeSchema: 'pg_catalog',
                typeName: 'timestamptz',
                notNull: true,
                sourceLine: 36,
              },
              {
                name: 'expected_result_by',
                typeSchema: 'pg_catalog',
                typeName: 'timestamptz',
                notNull: true,
                sourceLine: 37,
              },
              {
                name: 'status',
                typeSchema: 'pg_catalog',
                typeName: 'text',
                notNull: true,
                sourceLine: 38,
              },
              {
                name: 'service_request_id',
                typeSchema: 'pg_catalog',
                typeName: 'text',
                notNull: true,
                sourceLine: 39,
              },
              {
                name: 'current_result_id',
                typeSchema: 'pg_catalog',
                typeName: 'text',
                notNull: false,
                sourceLine: 40,
              },
              {
                name: 'synthetic',
                typeSchema: 'pg_catalog',
                typeName: 'boolean',
                notNull: true,
                sourceLine: 43,
              },
            ],
            canonicalReferenceDefinitionLines: [31, 45],
            hardenedConstraintOverrides: [],
            moduleActions: ['SELECT', 'INSERT', 'UPDATE'],
            moduleDirectAclEntryCount: 3,
            provenanceRefs: ['P036', 'P032', 'P034'],
          },
          {
            table: 'lab_result',
            columnsSourceLayout: [
              {
                name: 'tenant_id',
                typeSchema: 'pg_catalog',
                typeName: 'text',
                notNull: true,
                sourceLine: 49,
              },
              {
                name: 'result_id',
                typeSchema: 'pg_catalog',
                typeName: 'text',
                notNull: true,
                sourceLine: 50,
              },
              {
                name: 'order_id',
                typeSchema: 'pg_catalog',
                typeName: 'text',
                notNull: true,
                sourceLine: 51,
              },
              {
                name: 'supersedes_result_id',
                typeSchema: 'pg_catalog',
                typeName: 'text',
                notNull: false,
                sourceLine: 52,
              },
              {
                name: 'value_text',
                typeSchema: 'pg_catalog',
                typeName: 'text',
                notNull: true,
                sourceLine: 55,
              },
              {
                name: 'critical',
                typeSchema: 'pg_catalog',
                typeName: 'boolean',
                notNull: true,
                sourceLine: 56,
              },
              {
                name: 'recorded_at',
                typeSchema: 'pg_catalog',
                typeName: 'timestamptz',
                notNull: true,
                sourceLine: 57,
              },
              {
                name: 'source',
                typeSchema: 'pg_catalog',
                typeName: 'text',
                notNull: true,
                sourceLine: 58,
              },
              {
                name: 'provisional',
                typeSchema: 'pg_catalog',
                typeName: 'boolean',
                notNull: true,
                sourceLine: 59,
              },
              {
                name: 'reconciliation',
                typeSchema: 'pg_catalog',
                typeName: 'text',
                notNull: true,
                sourceLine: 60,
              },
              {
                name: 'read_back_by',
                typeSchema: 'pg_catalog',
                typeName: 'text',
                notNull: false,
                sourceLine: 70,
              },
              {
                name: 'read_back_at',
                typeSchema: 'pg_catalog',
                typeName: 'timestamptz',
                notNull: false,
                sourceLine: 73,
              },
              {
                name: 'read_back_value',
                typeSchema: 'pg_catalog',
                typeName: 'text',
                notNull: false,
                sourceLine: 74,
              },
              {
                name: 'observation_id',
                typeSchema: 'pg_catalog',
                typeName: 'text',
                notNull: true,
                sourceLine: 77,
              },
              {
                name: 'report_id',
                typeSchema: 'pg_catalog',
                typeName: 'text',
                notNull: true,
                sourceLine: 78,
              },
              {
                name: 'synthetic',
                typeSchema: 'pg_catalog',
                typeName: 'boolean',
                notNull: true,
                sourceLine: 79,
              },
            ],
            canonicalReferenceDefinitionLines: [49, 98],
            hardenedConstraintOverrides: [
              {
                constraint: 'lab_result_manual_read_back',
                sourceLines: [374, 377],
                meaning:
                  'manual requires nonnull read-back actor/time/value and equality; provisional no longer required by this CHECK',
              },
              {
                constraint: 'lab_result_provisional_shape',
                sourceLines: [378, 380],
                meaning:
                  'manual provisional iff reconciliation <> adjudicated-manual; electronic/device provisional iff conflict or adjudicated-manual',
              },
            ],
            moduleActions: ['SELECT', 'INSERT', 'UPDATE'],
            moduleDirectAclEntryCount: 3,
            provenanceRefs: ['P037', 'P032', 'P034'],
          },
          {
            table: 'critical_closure',
            columnsSourceLayout: [
              {
                name: 'tenant_id',
                typeSchema: 'pg_catalog',
                typeName: 'text',
                notNull: true,
                sourceLine: 102,
              },
              {
                name: 'closure_id',
                typeSchema: 'pg_catalog',
                typeName: 'text',
                notNull: true,
                sourceLine: 103,
              },
              {
                name: 'order_id',
                typeSchema: 'pg_catalog',
                typeName: 'text',
                notNull: true,
                sourceLine: 104,
              },
              {
                name: 'result_id',
                typeSchema: 'pg_catalog',
                typeName: 'text',
                notNull: true,
                sourceLine: 105,
              },
              {
                name: 'phase',
                typeSchema: 'pg_catalog',
                typeName: 'text',
                notNull: true,
                sourceLine: 106,
              },
              {
                name: 'paged_at',
                typeSchema: 'pg_catalog',
                typeName: 'timestamptz',
                notNull: true,
                sourceLine: 107,
              },
              {
                name: 'acknowledged_at',
                typeSchema: 'pg_catalog',
                typeName: 'timestamptz',
                notNull: false,
                sourceLine: 108,
              },
              {
                name: 'acknowledged_by',
                typeSchema: 'pg_catalog',
                typeName: 'text',
                notNull: false,
                sourceLine: 109,
              },
              {
                name: 'contacted_at',
                typeSchema: 'pg_catalog',
                typeName: 'timestamptz',
                notNull: false,
                sourceLine: 112,
              },
              {
                name: 'contact_evidence',
                typeSchema: 'pg_catalog',
                typeName: 'text',
                notNull: false,
                sourceLine: 113,
              },
              {
                name: 'closed_at',
                typeSchema: 'pg_catalog',
                typeName: 'timestamptz',
                notNull: false,
                sourceLine: 116,
              },
              {
                name: 'closed_by',
                typeSchema: 'pg_catalog',
                typeName: 'text',
                notNull: false,
                sourceLine: 117,
              },
              {
                name: 'work_item_id',
                typeSchema: 'pg_catalog',
                typeName: 'text',
                notNull: true,
                sourceLine: 118,
              },
              {
                name: 'synthetic',
                typeSchema: 'pg_catalog',
                typeName: 'boolean',
                notNull: true,
                sourceLine: 119,
              },
              {
                name: 'superseded_at',
                typeSchema: 'pg_catalog',
                typeName: 'timestamptz',
                notNull: false,
                sourceLine: 382,
              },
              {
                name: 'superseded_by',
                typeSchema: 'pg_catalog',
                typeName: 'text',
                notNull: false,
                sourceLine: 383,
              },
              {
                name: 'superseded_reason',
                typeSchema: 'pg_catalog',
                typeName: 'text',
                notNull: false,
                sourceLine: 385,
              },
            ],
            canonicalReferenceDefinitionLines: [102, 153],
            hardenedConstraintOverrides: [
              {
                constraint: 'critical_closure_phase_check',
                sourceLines: [387, 390],
                meaning: 'adds superseded phase',
              },
              {
                constraint: 'critical_closure_steps',
                sourceLines: [389, 395],
                meaning: 'existing phases plus superseded evidence shape',
              },
              {
                constraint: 'critical_closure_superseded_only_when_superseded',
                sourceLines: [396, 397],
                meaning: 'superseded fields null outside superseded phase',
              },
            ],
            moduleActions: ['SELECT', 'INSERT', 'UPDATE'],
            moduleDirectAclEntryCount: 3,
            provenanceRefs: ['P038', 'P032', 'P034'],
          },
          {
            table: 'expected_result_age',
            columnsSourceLayout: [
              {
                name: 'tenant_id',
                typeSchema: 'pg_catalog',
                typeName: 'text',
                notNull: true,
                sourceLine: 157,
              },
              {
                name: 'order_id',
                typeSchema: 'pg_catalog',
                typeName: 'text',
                notNull: true,
                sourceLine: 158,
              },
              {
                name: 'aged_at',
                typeSchema: 'pg_catalog',
                typeName: 'timestamptz',
                notNull: true,
                sourceLine: 159,
              },
              {
                name: 'expected_result_by',
                typeSchema: 'pg_catalog',
                typeName: 'timestamptz',
                notNull: true,
                sourceLine: 160,
              },
              {
                name: 'work_item_id',
                typeSchema: 'pg_catalog',
                typeName: 'text',
                notNull: true,
                sourceLine: 161,
              },
              {
                name: 'synthetic',
                typeSchema: 'pg_catalog',
                typeName: 'boolean',
                notNull: true,
                sourceLine: 162,
              },
            ],
            canonicalReferenceDefinitionLines: [157, 164],
            hardenedConstraintOverrides: [],
            moduleActions: ['SELECT', 'INSERT', 'UPDATE'],
            moduleDirectAclEntryCount: 3,
            provenanceRefs: ['P039', 'P032', 'P034'],
          },
          {
            table: 'device_calibration',
            columnsSourceLayout: [
              {
                name: 'tenant_id',
                typeSchema: 'pg_catalog',
                typeName: 'text',
                notNull: true,
                sourceLine: 168,
              },
              {
                name: 'result_id',
                typeSchema: 'pg_catalog',
                typeName: 'text',
                notNull: true,
                sourceLine: 169,
              },
              {
                name: 'device_id',
                typeSchema: 'pg_catalog',
                typeName: 'text',
                notNull: true,
                sourceLine: 170,
              },
              {
                name: 'lot_id',
                typeSchema: 'pg_catalog',
                typeName: 'text',
                notNull: true,
                sourceLine: 171,
              },
              {
                name: 'calibrated_at',
                typeSchema: 'pg_catalog',
                typeName: 'timestamptz',
                notNull: true,
                sourceLine: 172,
              },
              {
                name: 'calibration_method',
                typeSchema: 'pg_catalog',
                typeName: 'text',
                notNull: true,
                sourceLine: 173,
              },
              {
                name: 'synthetic',
                typeSchema: 'pg_catalog',
                typeName: 'boolean',
                notNull: true,
                sourceLine: 174,
              },
            ],
            canonicalReferenceDefinitionLines: [168, 176],
            hardenedConstraintOverrides: [],
            moduleActions: ['SELECT', 'INSERT'],
            moduleDirectAclEntryCount: 2,
            provenanceRefs: ['P040', 'P032', 'P034'],
          },
          {
            table: 'device_recall',
            columnsSourceLayout: [
              {
                name: 'tenant_id',
                typeSchema: 'pg_catalog',
                typeName: 'text',
                notNull: true,
                sourceLine: 180,
              },
              {
                name: 'recall_id',
                typeSchema: 'pg_catalog',
                typeName: 'text',
                notNull: true,
                sourceLine: 181,
              },
              {
                name: 'device_id',
                typeSchema: 'pg_catalog',
                typeName: 'text',
                notNull: true,
                sourceLine: 182,
              },
              {
                name: 'lot_id',
                typeSchema: 'pg_catalog',
                typeName: 'text',
                notNull: true,
                sourceLine: 183,
              },
              {
                name: 'result_id',
                typeSchema: 'pg_catalog',
                typeName: 'text',
                notNull: true,
                sourceLine: 184,
              },
              {
                name: 'recalled_at',
                typeSchema: 'pg_catalog',
                typeName: 'timestamptz',
                notNull: true,
                sourceLine: 185,
              },
              {
                name: 'synthetic',
                typeSchema: 'pg_catalog',
                typeName: 'boolean',
                notNull: true,
                sourceLine: 186,
              },
            ],
            canonicalReferenceDefinitionLines: [180, 188],
            hardenedConstraintOverrides: [],
            moduleActions: ['SELECT', 'INSERT'],
            moduleDirectAclEntryCount: 2,
            provenanceRefs: ['P041', 'P032', 'P034'],
          },
        ],
      },
    },
    runtime: {
      buildProfileId: 'synthetic-not-approved',
      semanticsProfileSha256: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      serverVersionNum: '170000',
      serverVersionString: 'synthetic-not-server-evidence',
      ownerRole: 'synthetic_owner',
      normalizedShapeProfileSha256:
        'cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc',
      normalizedShapes: {
        lab_order: {
          columns: [
            {
              attname: 'synthetic_column',
              atttypid: 25,
              atttypmod: -1,
              attnotnull: true,
              attidentity: '',
              attgenerated: '',
              attcollation: 100,
              def: null,
            },
          ],
          constraints: [],
          indexes: [],
          internalTriggerCount: 0,
          accessMethod: 2,
        },
        lab_result: {
          columns: [
            {
              attname: 'synthetic_column',
              atttypid: 25,
              atttypmod: -1,
              attnotnull: true,
              attidentity: '',
              attgenerated: '',
              attcollation: 100,
              def: null,
            },
          ],
          constraints: [],
          indexes: [],
          internalTriggerCount: 0,
          accessMethod: 2,
        },
        critical_closure: {
          columns: [
            {
              attname: 'synthetic_column',
              atttypid: 25,
              atttypmod: -1,
              attnotnull: true,
              attidentity: '',
              attgenerated: '',
              attcollation: 100,
              def: null,
            },
          ],
          constraints: [],
          indexes: [],
          internalTriggerCount: 0,
          accessMethod: 2,
        },
        expected_result_age: {
          columns: [
            {
              attname: 'synthetic_column',
              atttypid: 25,
              atttypmod: -1,
              attnotnull: true,
              attidentity: '',
              attgenerated: '',
              attcollation: 100,
              def: null,
            },
          ],
          constraints: [],
          indexes: [],
          internalTriggerCount: 0,
          accessMethod: 2,
        },
        device_calibration: {
          columns: [
            {
              attname: 'synthetic_column',
              atttypid: 25,
              atttypmod: -1,
              attnotnull: true,
              attidentity: '',
              attgenerated: '',
              attcollation: 100,
              def: null,
            },
          ],
          constraints: [],
          indexes: [],
          internalTriggerCount: 0,
          accessMethod: 2,
        },
        device_recall: {
          columns: [
            {
              attname: 'synthetic_column',
              atttypid: 25,
              atttypmod: -1,
              attnotnull: true,
              attidentity: '',
              attgenerated: '',
              attcollation: 100,
              def: null,
            },
          ],
          constraints: [],
          indexes: [],
          internalTriggerCount: 0,
          accessMethod: 2,
        },
      },
    },
    provenanceIds: ['P032', 'P034', 'P036', 'P037', 'P038', 'P039', 'P040', 'P041'],
  },
};

type Fixture = {
  version: string;
  purpose: string;
  template: string;
  profile: Record<string, unknown>;
  runtime: Record<string, unknown>;
  provenanceIds: string[];
};
type Name = keyof typeof FIXTURES;
function fixture(name: Name = 'schema-usage'): Fixture {
  return structuredClone(FIXTURES[name]);
}
function rows(f: Fixture, key: string): Record<string, unknown>[] {
  return f.profile[key] as Record<string, unknown>[];
}
function refused(value: unknown): void {
  let caught: unknown;
  try {
    assembleCatalogPredicateSource(value);
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(CatalogPredicateInputError);
  expect(caught).toMatchObject({
    name: 'CatalogPredicateInputError',
    message: 'Catalog predicate source input refused.',
  });
  expect(Object.hasOwn(caught as object, 'cause')).toBe(false);
}
const HASHES = {
  'schema-usage': '389f5c4b88bb84c57d317b1932c99152ff0ea68ee0fb0438a8e43ea978c9f4a1',
  'column-update': 'a14923068766fed2b40a02699d392fc7fa085be3c07f35310f57176c1a3522b7',
  labs0073: '5548d743350a7fdd4457e5c37f3fa9310e82151c9e8fe8bd11d02b567c2cb607',
};
function roundtrip(name: Name, input: Fixture): void {
  const result = assembleCatalogPredicateSource(input);
  const literals = [
    ...result.sql.matchAll(/convert_from\(decode\('([a-f0-9]+)','hex'\),'UTF8'\)::jsonb/g),
  ];
  expect(literals).toHaveLength(2);
  expect(
    literals.map((m) => JSON.parse(Buffer.from(m[1] ?? '', 'hex').toString('utf8')) as unknown),
  ).toEqual([input.profile, input.runtime]);
  let slot = 0;
  const reconstructed = result.sql.replace(
    /convert_from\(decode\('[a-f0-9]+','hex'\),'UTF8'\)::jsonb/g,
    () => `$${++slot}::jsonb`,
  );
  expect(createHash('sha256').update(reconstructed).digest('hex')).toBe(HASHES[name]);
  expect(result.templateSha256).toBe(HASHES[name]);
  expect(result).toMatchObject({
    kind: 'fixed-source-only',
    runtimeAuthority: false,
    seedEligible: false,
    requiresSeparateValidatedProfiles: true,
    requiresSameInvocationAdmission: true,
  });
  expect(Object.isFrozen(result)).toBe(true);
}
describe('fixed catalog source construction (no PostgreSQL execution)', () => {
  it('validates closed nested constraint and index signatures without claiming their semantics', () => {
    const f = fixture('labs0073');
    const shape = (f.runtime.normalizedShapes as Record<string, Record<string, unknown>>).lab_order;
    if (!shape) throw Error('fixture');
    const constraint = {
      conname: 'synthetic_check',
      contype: 'c',
      convalidated: true,
      condeferrable: false,
      condeferred: false,
      connoinherit: false,
      conislocal: true,
      coninhcount: 0,
      keys: ['synthetic_column'],
      referenced_keys: [],
      delete_set_keys: [],
      confupdtype: ' ',
      confdeltype: ' ',
      confmatchtype: ' ',
      conpfeqop: null,
      conppeqop: null,
      conffeqop: null,
      referenced_table: null,
      local_reference: null,
      def: "CHECK (synthetic_column <> '$1::jsonb; --')",
    };
    const index = {
      indnatts: 1,
      indnkeyatts: 1,
      indisunique: false,
      indnullsnotdistinct: false,
      indisprimary: false,
      indisexclusion: false,
      indimmediate: true,
      indisvalid: true,
      indisready: true,
      indislive: true,
      indkey: '1',
      indcollation: '100',
      indclass: '1',
      indoption: '0',
      indexprs: null,
      indpred: null,
      relam: 403,
    };
    shape.constraints = [constraint];
    shape.indexes = [index];
    roundtrip('labs0073', f);
    shape.constraints = [constraint, constraint];
    refused(f);
    shape.constraints = [constraint];
    shape.indexes = [{ ...index, extra: true }];
    refused(f);
  });
  it('refuses an array masquerading as a normalized string field', () => {
    const f = fixture('labs0073');
    const shape = (
      f.runtime.normalizedShapes as Record<string, { columns: Record<string, unknown>[] }>
    ).lab_order;
    const column = shape?.columns[0];
    if (!column) throw Error('fixture');
    column.attidentity = [];
    refused(f);
  });
  it('refuses unknown semantic bindings and altered allowed-column sets', () => {
    const f = fixture();
    const row = rows(f, 'schemaUsage')[0];
    if (!row) throw Error('fixture');
    row.schema = 'unknown_schema';
    row.id = `schema-usage:unknown_schema:${String(row.role)}`;
    refused(f);
    const g = fixture('column-update');
    const column = rows(g, 'columnUpdate')[0];
    if (!column) throw Error('fixture');
    column.allowedColumns = ['unknown_column'];
    refused(g);
  });
  for (const name of ['schema-usage', 'column-update', 'labs0073'] as const) {
    it(`roundtrips ${name} data while preserving every other reviewed template byte`, () =>
      roundtrip(name, fixture(name)));
    it(`accepts equivalent inert JSON text for ${name}`, () => {
      const f = fixture(name);
      expect(assembleCatalogPredicateSource(JSON.stringify(f))).toEqual(
        assembleCatalogPredicateSource(f),
      );
    });
  }
  it('keeps quotes, slash escapes, Unicode, dollar placeholders, comments and semicolons inside hex data', () => {
    const f = fixture();
    f.runtime.serverVersionString = 'x\'\\"; -- $1::jsonb $2::jsonb $99 /* */ $$ \\n Ω 😀';
    roundtrip('schema-usage', f);
    const result = assembleCatalogPredicateSource(f);
    expect(result.sql).not.toContain(f.runtime.serverVersionString);
  });
  it('does not retain caller objects after producing source', () => {
    const f = fixture();
    const result = assembleCatalogPredicateSource(f);
    const sql = result.sql;
    f.runtime.serverVersionString = 'changed';
    rows(f, 'schemaUsage').splice(0);
    expect(result.sql).toBe(sql);
  });
  it('refuses invocation-capability and other unknown envelope properties', () =>
    refused({ ...fixture(), invocationCapability: true }));
  it('refuses missing runtime fields', () => {
    const f = fixture();
    delete f.runtime.buildProfileId;
    refused(f);
  });
  it('refuses unknown runtime fields', () => {
    const f = fixture();
    f.runtime.authorized = true;
    refused(f);
  });
  it('refuses arbitrary caller SQL and template names', () => {
    const f = fixture();
    f.template = 'SELECT 1';
    refused(f);
    refused({ ...fixture(), sql: 'SELECT 1' });
  });
  it('refuses wrong envelope/profile versions and purpose', () => {
    for (const key of ['version', 'purpose'] as const) {
      const f = fixture();
      f[key] = 'approved';
      refused(f);
    }
    const f = fixture();
    f.profile.profileVersion = 'ph-catalog-comparators/0.2.0';
    refused(f);
  });
  it('refuses unresolved source ACL markers', () => {
    for (const [name, branch, key] of [
      ['schema-usage', 'schemaUsage', 'fullSchemaAcl'],
      ['column-update', 'columnUpdate', 'fullEffectiveAcl'],
    ] as const) {
      const f = fixture(name);
      const row = rows(f, branch)[0];
      if (!row) throw Error('fixture');
      row[key] = 'unresolved-separate-profile';
      refused(f);
    }
  });
  it('refuses duplicate semantic schema IDs and mismatched IDs', () => {
    const f = fixture();
    const a = rows(f, 'schemaUsage');
    a[1] = structuredClone(a[0] as Record<string, unknown>);
    refused(f);
    const g = fixture();
    const b = rows(g, 'schemaUsage')[0];
    if (!b) throw Error('fixture');
    b.id = 'other';
    refused(g);
  });
  it('refuses the proposed 24-row core extension under the frozen 21-row template', () => {
    const f = fixture();
    const a = rows(f, 'schemaUsage');
    a.push(...structuredClone(a.slice(0, 3)));
    refused(f);
  });
  it('refuses duplicate columns and missing column profile rows', () => {
    const f = fixture('column-update');
    const a = rows(f, 'columnUpdate');
    const row = a[0];
    if (!row) throw Error('fixture');
    row.allowedColumns = ['status', 'status'];
    refused(f);
    const g = fixture('column-update');
    rows(g, 'columnUpdate').pop();
    refused(g);
  });
  it('refuses dangling and unused provenance IDs', () => {
    const f = fixture();
    f.provenanceIds.pop();
    refused(f);
    const g = fixture();
    g.provenanceIds.push('unused');
    refused(g);
  });
  it('refuses malformed or absent build/denial fingerprints', () => {
    const f = fixture();
    f.runtime.semanticsProfileSha256 = 'HOLD';
    refused(f);
    const g = fixture('column-update');
    delete g.runtime.columnDenialProfileSha256;
    refused(g);
  });
  it('refuses missing labs shapes, extra tables and nested unknown shape keys', () => {
    const f = fixture('labs0073');
    const s = f.runtime.normalizedShapes as Record<string, unknown>;
    delete s.lab_order;
    refused(f);
    const g = fixture('labs0073');
    (g.runtime.normalizedShapes as Record<string, unknown>).extra = {};
    refused(g);
    const h = fixture('labs0073');
    const shape = (h.runtime.normalizedShapes as Record<string, Record<string, unknown>>).lab_order;
    if (!shape) throw Error('fixture');
    shape.unknown = true;
    refused(h);
  });
  it('refuses duplicate labs table IDs and widened module actions', () => {
    const f = fixture('labs0073');
    const labs = f.profile.labs0073 as { tables: Record<string, unknown>[] };
    labs.tables[1] = structuredClone(labs.tables[0] as Record<string, unknown>);
    refused(f);
    const g = fixture('labs0073');
    const table = (g.profile.labs0073 as { tables: Record<string, unknown>[] }).tables[0];
    if (!table) throw Error('fixture');
    table.moduleActions = ['SELECT', 'INSERT', 'UPDATE', 'DELETE'];
    refused(g);
  });
  it('refuses duplicate JSON names including escaped aliases and nested names', () => {
    refused('{"version":1,"version":2}');
    refused('{"version":1,"\\u0076ersion":2}');
    refused(
      JSON.stringify(fixture()).replace(
        '"buildProfileId":',
        '"buildProfileId":"first","buildProfileId":',
      ),
    );
  });
  it('refuses malformed JSON rather than exposing parser details', () => {
    for (const s of [
      '{',
      '{"secret":"private",}',
      '[] trailing',
      '{"a":NaN}',
      '{"a":01}',
      '{"a":"\\q"}',
    ])
      refused(s);
  });
  it('refuses NUL and unusable Unicode in objects and escaped JSON', () => {
    for (const s of ['\0', '\ud800', '\udc00']) {
      const f = fixture();
      f.runtime.serverVersionString = s;
      refused(f);
      refused(JSON.stringify(f));
    }
  });
  it('refuses oversized, too deep, cyclic and non-data values', () => {
    const f = fixture();
    f.runtime.serverVersionString = 'x'.repeat(2 * 1024 * 1024 + 1);
    refused(f);
    let deep: unknown = null;
    for (let i = 0; i < 34; i++) deep = { deep };
    refused(deep);
    refused(JSON.stringify(deep));
    const cycle: Record<string, unknown> = {};
    cycle.self = cycle;
    refused(cycle);
    for (const v of [undefined, NaN, Infinity, 1n, () => 1, new Date()]) refused(v);
  });
  it('refuses mutating accessors without invoking them, toJSON, symbols and sparse arrays', () => {
    let calls = 0;
    const f = fixture();
    Object.defineProperty(f.runtime, 'buildProfileId', {
      enumerable: true,
      get() {
        calls++;
        f.runtime.serverVersionString = 'mutated';
        return 'x';
      },
    });
    refused(f);
    expect(calls).toBe(0);
    refused({
      ...fixture(),
      toJSON: () => {
        calls++;
        return {};
      },
    });
    expect(calls).toBe(0);
    refused({ ...fixture(), [Symbol('hidden')]: 'private' });
    const g = fixture();
    const a = rows(g, 'schemaUsage');
    delete a[0];
    refused(g);
  });
  it('redacts hostile descriptor exceptions and never retains their causes', () => {
    const f = new Proxy(
      {},
      {
        ownKeys() {
          throw new Error('private protocol environment source');
        },
      },
    );
    refused(f);
  });
});

// Explicit 0.2 source-shaped data; runtime values remain deliberately synthetic.
const CORE_ROWS = [
  {
    id: 'schema-usage:payments_ledger:module_payments_ledger',
    module: 'payments-ledger',
    schema: 'payments_ledger',
    role: 'module_payments_ledger',
    action: 'USAGE',
    directGrantRequired: true,
    directGrantOption: false,
    effectivePrivilegeRequired: true,
    fullSchemaAcl: 'provided-data-only',
    provenanceRefs: ['D0615'],
  },
  {
    id: 'schema-usage:inventory:module_inventory',
    module: 'inventory',
    schema: 'inventory',
    role: 'module_inventory',
    action: 'USAGE',
    directGrantRequired: true,
    directGrantOption: false,
    effectivePrivilegeRequired: true,
    fullSchemaAcl: 'provided-data-only',
    provenanceRefs: ['D1173'],
  },
  {
    id: 'schema-usage:voice:module_voice',
    module: 'voice',
    schema: 'voice',
    role: 'module_voice',
    action: 'USAGE',
    directGrantRequired: true,
    directGrantOption: false,
    effectivePrivilegeRequired: true,
    fullSchemaAcl: 'provided-data-only',
    provenanceRefs: ['D0985'],
  },
];
const CORE_PINS = [
  {
    declarationId: 'D0615',
    sourcePath: 'modules/payments-ledger/migrations/0019-cash-ledger.sql',
    sourceSha256: '87035a5d9b27fdc545f6b0e1052ff48ea20da34576346bb909634da13587a49a',
    sourceBytes: 9943,
  },
  {
    declarationId: 'D1173',
    sourcePath: 'modules/inventory/migrations/0066-wp075-inventory.sql',
    sourceSha256: '7bf23488a15f877bc9489a0e1733747cb28921d8c355fa0b3c09879d99c24ad1',
    sourceBytes: 6433,
  },
  {
    declarationId: 'D0985',
    sourcePath: 'modules/voice/migrations/0035-voice.sql',
    sourceSha256: 'fad0acf665a8367ee86a2725b6e05365704ae7a77bb83b7b4394ea6c054e8c37',
    sourceBytes: 4096,
  },
];
const USAGE_V2_HASH = 'd4a98024dddd5b1607142e8abbf36d1c9700f5b8c2535b0caa63c04f34c5c56d';

type Version2Fixture = Fixture & { coreSourcePins: typeof CORE_PINS };
function version2Fixture(): Version2Fixture {
  const f = fixture();
  f.profile.profileVersion = 'ph-catalog-comparators/0.2.0';
  const all = [...rows(f, 'schemaUsage'), ...structuredClone(CORE_ROWS)];
  return {
    ...f,
    version: 'ph-predicate-data/0.2.0',
    profile: { ...f.profile, schemaUsage: all },
    provenanceIds: [...new Set(all.flatMap((r) => r.provenanceRefs as string[]))],
    coreSourcePins: structuredClone(CORE_PINS),
  };
}
function refreshVersion2Refs(f: Version2Fixture): void {
  f.provenanceIds = [
    ...new Set(rows(f, 'schemaUsage').flatMap((r) => r.provenanceRefs as string[])),
  ];
}
function roundtripVersion2(f: Version2Fixture): void {
  const result = assembleCatalogPredicateSource(f);
  const parts = [
    ...result.sql.matchAll(/convert_from\(decode\('([a-f0-9]+)','hex'\),'UTF8'\)::jsonb/g),
  ];
  expect(parts).toHaveLength(2);
  expect(
    parts.map((m) => JSON.parse(Buffer.from(m[1] ?? '', 'hex').toString('utf8')) as unknown),
  ).toEqual([f.profile, f.runtime]);
  let slot = 0;
  const template = result.sql.replace(
    /convert_from\(decode\('[a-f0-9]+','hex'\),'UTF8'\)::jsonb/g,
    () => `$${++slot}::jsonb`,
  );
  expect(createHash('sha256').update(template).digest('hex')).toBe(USAGE_V2_HASH);
  expect(result.templateSha256).toBe(USAGE_V2_HASH);
  expect(template).toContain("jsonb_array_length(p->'schemaUsage')<>24");
  expect(template).toContain("'profile','schema-usage-v2'");
  const old = template
    .replace('ph-catalog-comparators/0.2.0', 'ph-catalog-comparators/0.1.0')
    .replace("jsonb_array_length(p->'schemaUsage')<>24", "jsonb_array_length(p->'schemaUsage')<>21")
    .replace("'profile','schema-usage-v2'", "'profile','schema-usage-v1'");
  expect(createHash('sha256').update(old).digest('hex')).toBe(HASHES['schema-usage']);
  expect(result).toMatchObject({
    kind: 'fixed-source-only',
    envelopeVersion: 'ph-predicate-data/0.2.0',
    runtimeAuthority: false,
    seedEligible: false,
    requiresSeparateValidatedProfiles: true,
    requiresSameInvocationAdmission: true,
  });
  expect(Object.isFrozen(result)).toBe(true);
}

describe('explicit schema-USAGE version 0.2 (source only)', () => {
  it('roundtrips exact24 and recovers exact old template after only three declared version/scope changes', () =>
    roundtripVersion2(version2Fixture()));
  it('accepts inert JSON and reordered exact bindings/provenance/pins without changing their meaning', () => {
    const f = version2Fixture();
    rows(f, 'schemaUsage').reverse();
    f.provenanceIds.reverse();
    f.coreSourcePins.reverse();
    roundtripVersion2(f);
    expect(assembleCatalogPredicateSource(JSON.stringify(f))).toEqual(
      assembleCatalogPredicateSource(f),
    );
  });
  it('retains exact old21 output and refuses24 in0.1 without new metadata', () => {
    roundtrip('schema-usage', fixture());
    const f = version2Fixture();
    refused({
      ...fixture(),
      profile: { ...f.profile, profileVersion: 'ph-catalog-comparators/0.1.0' },
      provenanceIds: f.provenanceIds,
    });
  });
  it('refuses0.2 with only21 valid source rows', () => {
    const f = version2Fixture();
    rows(f, 'schemaUsage').splice(21);
    refreshVersion2Refs(f);
    refused(f);
  });
  it('refuses both directions of mixed versions and unknown versions', () => {
    const f = version2Fixture();
    f.profile.profileVersion = 'ph-catalog-comparators/0.1.0';
    refused(f);
    const g = fixture();
    g.profile.profileVersion = 'ph-catalog-comparators/0.2.0';
    refused(g);
    const h = version2Fixture();
    h.version = 'ph-predicate-data/0.3.0';
    refused(h);
  });
  it('refuses0.2 for column and labs while all original assertions remain active', () => {
    for (const name of ['column-update', 'labs0073'] as const) {
      const f = fixture(name);
      f.profile.profileVersion = 'ph-catalog-comparators/0.2.0';
      refused({
        ...f,
        version: 'ph-predicate-data/0.2.0',
        coreSourcePins: structuredClone(CORE_PINS),
      });
    }
  });
  it('refuses missing and unknown0.2 envelope metadata and0.2 metadata on0.1', () => {
    const f: Partial<Version2Fixture> = version2Fixture();
    delete f.coreSourcePins;
    refused(f);
    refused({ ...version2Fixture(), approved: true });
    refused({ ...fixture(), coreSourcePins: structuredClone(CORE_PINS) });
  });
  it('refuses each wrong core role and schema even with self-consistent row IDs', () => {
    for (let i = 21; i < 24; i++) {
      for (const key of ['schema', 'role'] as const) {
        const f = version2Fixture();
        const row = rows(f, 'schemaUsage')[i];
        if (!row) throw Error('fixture');
        row[key] = 'wrong_binding';
        row.id = `schema-usage:${String(row.schema)}:${String(row.role)}`;
        refused(f);
      }
    }
  });
  it('refuses duplicate, missing, extra and labs schema-USAGE bindings', () => {
    const f = version2Fixture();
    const all = rows(f, 'schemaUsage');
    all[23] = structuredClone(all[21] as Record<string, unknown>);
    refreshVersion2Refs(f);
    refused(f);
    const g = version2Fixture();
    rows(g, 'schemaUsage').pop();
    refreshVersion2Refs(g);
    refused(g);
    const h = version2Fixture();
    rows(h, 'schemaUsage').push(structuredClone(CORE_ROWS[0] as Record<string, unknown>));
    refused(h);
    const j = version2Fixture();
    const row = rows(j, 'schemaUsage')[23];
    if (!row) throw Error('fixture');
    row.schema = 'labs';
    row.role = 'module_labs';
    row.id = 'schema-usage:labs:module_labs';
    refused(j);
  });
  it('refuses changed modules, widened flags and unresolved core ACL markers', () => {
    for (const [key, value] of [
      ['module', 'wrong'],
      ['directGrantRequired', false],
      ['directGrantOption', true],
      ['fullSchemaAcl', 'unresolved-separate-approved-profile'],
    ] as const) {
      const f = version2Fixture();
      const row = rows(f, 'schemaUsage')[21];
      if (!row) throw Error('fixture');
      row[key] = value;
      refused(f);
    }
  });
  it('refuses self-consistent but wrong core and original-row provenance under0.2', () => {
    for (const i of [0, 21, 22, 23]) {
      const f = version2Fixture();
      const row = rows(f, 'schemaUsage')[i];
      if (!row) throw Error('fixture');
      row.provenanceRefs = ['wrong_ref'];
      refreshVersion2Refs(f);
      refused(f);
    }
  });
  it('refuses duplicate and dangling provenance even for otherwise exact24', () => {
    const f = version2Fixture();
    f.provenanceIds.push(f.provenanceIds[0] ?? 'invalid');
    refused(f);
    const g = version2Fixture();
    g.provenanceIds.pop();
    refused(g);
    const h = version2Fixture();
    const row = rows(h, 'schemaUsage')[21];
    if (!row) throw Error('fixture');
    row.provenanceRefs = ['D0615', 'D0615'];
    refused(h);
  });
  it('refuses wrong source bytes/hash/path/declaration and duplicate or missing source pins', () => {
    for (const [key, value] of [
      ['sourceBytes', 1],
      ['sourceSha256', 'f'.repeat(64)],
      ['sourcePath', 'modules/unknown/migrations/unknown.sql'],
      ['declarationId', 'D0000'],
    ] as const) {
      const f = version2Fixture();
      const pin = f.coreSourcePins[0];
      if (!pin) throw Error('fixture');
      Object.assign(pin, { [key]: value });
      refused(f);
    }
    const g = version2Fixture();
    g.coreSourcePins[1] = structuredClone(g.coreSourcePins[0] as (typeof CORE_PINS)[number]);
    refused(g);
    const h = version2Fixture();
    h.coreSourcePins.pop();
    refused(h);
    const j = version2Fixture();
    const pin = j.coreSourcePins[0];
    if (!pin) throw Error('fixture');
    Object.assign(pin, { extra: true });
    refused(j);
  });
  it('keeps hostile SQL-looking data inert in the versioned template', () => {
    const f = version2Fixture();
    f.runtime.serverVersionString = "'\\; -- /* $1::jsonb $2::jsonb $$ */ 😀";
    roundtripVersion2(f);
    expect(assembleCatalogPredicateSource(f).sql).not.toContain(f.runtime.serverVersionString);
  });
  it('preserves duplicate-JSON, Unicode and fixed redacted failure behavior for0.2', () => {
    const f = version2Fixture();
    const encoded = JSON.stringify(f);
    refused(encoded.replace('"sourceBytes":9943', '"sourceBytes":9943,"sourceBytes":9943'));
    for (const s of ['\0', '\ud800', '\udc00']) {
      const g = version2Fixture();
      g.runtime.serverVersionString = s;
      refused(g);
      refused(JSON.stringify(g));
    }
  });
  it('does not invoke new metadata getters or retain caller mutations', () => {
    const f = version2Fixture();
    const result = assembleCatalogPredicateSource(f);
    const sql = result.sql;
    const first = f.coreSourcePins[0];
    if (!first) throw Error('fixture');
    first.sourceBytes = 0;
    rows(f, 'schemaUsage').splice(0);
    expect(result.sql).toBe(sql);
    const g = version2Fixture();
    let calls = 0;
    Object.defineProperty(g, 'coreSourcePins', {
      enumerable: true,
      get() {
        calls++;
        return [];
      },
    });
    refused(g);
    expect(calls).toBe(0);
  });
});
