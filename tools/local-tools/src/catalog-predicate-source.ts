import { Buffer } from 'node:buffer';
import { createHash } from 'node:crypto';

/** Source construction only. No result of this module is an invocation capability. */
export type CatalogPredicate = 'schema-usage' | 'column-update' | 'labs0073';
export type CatalogPredicateDataVersion = 'ph-predicate-data/0.1.0' | 'ph-predicate-data/0.2.0';
export interface CatalogPredicateSource {
  readonly kind: 'fixed-source-only';
  readonly envelopeVersion: CatalogPredicateDataVersion;
  readonly template: CatalogPredicate;
  readonly templateSha256: string;
  readonly sql: string;
  readonly runtimeAuthority: false;
  readonly seedEligible: false;
  readonly requiresSeparateValidatedProfiles: true;
  readonly requiresSameInvocationAdmission: true;
}

export class CatalogPredicateInputError extends Error {
  constructor() {
    super('Catalog predicate source input refused.');
    this.name = 'CatalogPredicateInputError';
  }
}

function refuse(): never {
  throw new CatalogPredicateInputError();
}
type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
type RecordValue = { [key: string]: Json };
const MAX_BYTES = 2 * 1024 * 1024;
const MAX_DEPTH = 32;
const MAX_NODES = 30000;

function usableString(value: string): void {
  if (value.length > MAX_BYTES || value.includes('\0')) refuse();
  for (let i = 0; i < value.length; i++) {
    const n = value.charCodeAt(i);
    if (n >= 0xd800 && n <= 0xdbff) {
      const next = value.charCodeAt(++i);
      if (!(next >= 0xdc00 && next <= 0xdfff)) refuse();
    } else if (n >= 0xdc00 && n <= 0xdfff) refuse();
  }
}

/** Read own data descriptors once; never invoke getters or toJSON on caller objects. */
function snapshot(input: unknown): Json {
  const seen = new Set<object>();
  let nodes = 0;
  let bytes = 0;
  function visit(value: unknown, depth: number): Json {
    if (++nodes > MAX_NODES || depth > MAX_DEPTH) refuse();
    if (typeof value === 'string') {
      usableString(value);
      bytes += Buffer.byteLength(value, 'utf8');
      if (bytes > MAX_BYTES) refuse();
      return value;
    }
    if (value === null || typeof value === 'boolean') return value;
    if (typeof value === 'number' && Number.isFinite(value)) return value;
    if (typeof value !== 'object' || seen.has(value)) refuse();
    seen.add(value);
    const array = Array.isArray(value);
    const proto: unknown = Object.getPrototypeOf(value);
    if (proto !== (array ? Array.prototype : Object.prototype) && proto !== null) refuse();
    const descriptors = Object.getOwnPropertyDescriptors(value);
    const keys = Reflect.ownKeys(descriptors);
    if (keys.length > MAX_NODES) refuse();
    for (const key of keys) {
      if (typeof key !== 'string') refuse();
      usableString(key);
      bytes += Buffer.byteLength(key, 'utf8') + 4;
      const d = descriptors[key];
      if (!d || !Object.hasOwn(d, 'value') || (!d.enumerable && !(array && key === 'length')))
        refuse();
    }
    if (bytes > MAX_BYTES) refuse();
    if (array) {
      const length: unknown = descriptors.length?.value;
      if (typeof length !== 'number' || length > 2048 || keys.length !== length + 1) refuse();
      const result: Json[] = [];
      for (let i = 0; i < length; i++) {
        const d = descriptors[String(i)];
        if (!d) refuse();
        result.push(visit(d.value, depth + 1));
      }
      return result;
    }
    const result = Object.create(null) as RecordValue;
    for (const key of Object.keys(descriptors))
      result[key] = visit(descriptors[key]?.value, depth + 1);
    return result;
  }
  return visit(input, 0);
}

/** JSON.parse alone loses duplicate names. Scan structure before parsing it. */
function parseJson(text: string): unknown {
  usableString(text);
  if (Buffer.byteLength(text, 'utf8') > MAX_BYTES) refuse();
  let pos = 0;
  let nodes = 0;
  const whitespace = () => {
    while (/[\t\n\r ]/.test(text[pos] ?? 'x')) pos++;
  };
  function stringToken(): string {
    const start = pos++;
    while (pos < text.length) {
      const c = text[pos++];
      if (c === '"') return JSON.parse(text.slice(start, pos)) as string;
      if (c === '\\') pos++;
    }
    return refuse();
  }
  function value(depth: number): void {
    if (++nodes > MAX_NODES || depth > MAX_DEPTH) refuse();
    whitespace();
    const c = text[pos];
    if (c === '"') {
      stringToken();
      return;
    }
    if (c === '{' || c === '[') {
      pos++;
      whitespace();
      const end = c === '{' ? '}' : ']';
      if (text[pos] === end) {
        pos++;
        return;
      }
      const names = new Set<string>();
      while (pos < text.length) {
        if (c === '{') {
          whitespace();
          if (text[pos] !== '"') refuse();
          const key = stringToken();
          if (names.has(key)) refuse();
          names.add(key);
          whitespace();
          if (text[pos++] !== ':') refuse();
        }
        value(depth + 1);
        whitespace();
        if (text[pos] === end) {
          pos++;
          return;
        }
        if (text[pos++] !== ',') refuse();
      }
      refuse();
    }
    const start = pos;
    while (pos < text.length && !/[\s,}\]]/.test(text[pos] ?? '')) pos++;
    if (start === pos) refuse();
  }
  value(0);
  whitespace();
  if (pos !== text.length) refuse();
  return JSON.parse(text) as unknown;
}

function object(v: Json | undefined, keys: readonly string[]): RecordValue {
  if (!v || typeof v !== 'object' || Array.isArray(v)) refuse();
  const actual = Object.keys(v);
  if (actual.length !== keys.length || actual.some((k) => !keys.includes(k))) refuse();
  return v;
}
function list(v: Json | undefined, length?: number): Json[] {
  if (!Array.isArray(v) || v.length > 2048 || (length !== undefined && v.length !== length))
    refuse();
  return v;
}
function text(v: Json | undefined): string {
  if (typeof v !== 'string' || v.length === 0 || v.length > 16384) refuse();
  return v;
}
function identifier(v: Json | undefined): string {
  const s = text(v);
  if (!/^[a-z_][a-z0-9_]{0,62}$/.test(s)) refuse();
  return s;
}
function integer(v: Json | undefined, min = 0): number {
  if (typeof v !== 'number' || !Number.isSafeInteger(v) || v < min || v > 4294967295) refuse();
  return v;
}
function exact(v: Json | undefined, expected: Json): void {
  if (v !== expected) refuse();
}
function hash(v: Json | undefined): void {
  if (!/^[a-f0-9]{64}$/.test(text(v))) refuse();
}
function strings(v: Json | undefined, nonempty = true): string[] {
  const a = list(v).map(text);
  if ((nonempty && !a.length) || new Set(a).size !== a.length) refuse();
  return a;
}
function unique(values: string[]): void {
  if (new Set(values).size !== values.length) refuse();
}
const TABLES = [
  'lab_order',
  'lab_result',
  'critical_closure',
  'expected_result_age',
  'device_calibration',
  'device_recall',
] as const;
function setEquals(actual: string[], expected: readonly string[]): void {
  if (actual.length !== expected.length || actual.some((s) => !expected.includes(s))) refuse();
  unique(actual);
}

const USAGE_KEYS: Readonly<Record<string, { module: string; schema: string; role: string }>> = {
  'schema-usage:platform_core:module_platform_core': {
    module: 'platform-core',
    schema: 'platform_core',
    role: 'module_platform_core',
  },
  'schema-usage:identity:module_identity': {
    module: 'identity',
    schema: 'identity',
    role: 'module_identity',
  },
  'schema-usage:audit_evidence:module_audit_evidence': {
    module: 'audit-evidence',
    schema: 'audit_evidence',
    role: 'module_audit_evidence',
  },
  'schema-usage:consent:module_consent': {
    module: 'consent',
    schema: 'consent',
    role: 'module_consent',
  },
  'schema-usage:events:module_events': {
    module: 'events',
    schema: 'events',
    role: 'module_events',
  },
  'schema-usage:documents:module_documents': {
    module: 'documents',
    schema: 'documents',
    role: 'module_documents',
  },
  'schema-usage:platform_integration:module_platform_integration': {
    module: 'platform-integration',
    schema: 'platform_integration',
    role: 'module_platform_integration',
  },
  'schema-usage:comms:module_comms': {
    module: 'comms',
    schema: 'comms',
    role: 'module_comms',
  },
  'schema-usage:membership_entitlements:module_membership_entitlements': {
    module: 'membership-entitlements',
    schema: 'membership_entitlements',
    role: 'module_membership_entitlements',
  },
  'schema-usage:catalog_cash:module_catalog_cash': {
    module: 'catalog-cash',
    schema: 'catalog_cash',
    role: 'module_catalog_cash',
  },
  'schema-usage:ai_gateway:module_ai_gateway': {
    module: 'ai-gateway',
    schema: 'ai_gateway',
    role: 'module_ai_gateway',
  },
  'schema-usage:portal_intake:module_portal_intake': {
    module: 'portal-intake',
    schema: 'portal_intake',
    role: 'module_portal_intake',
  },
  'schema-usage:analytics:module_analytics': {
    module: 'analytics',
    schema: 'analytics',
    role: 'module_analytics',
  },
  'schema-usage:migration:module_migration': {
    module: 'migration',
    schema: 'migration',
    role: 'module_migration',
  },
  'schema-usage:breach_case:module_breach_case': {
    module: 'breach-case',
    schema: 'breach_case',
    role: 'module_breach_case',
  },
  'schema-usage:catalog:module_catalog': {
    module: 'catalog',
    schema: 'catalog',
    role: 'module_catalog',
  },
  'schema-usage:membership:module_membership': {
    module: 'membership',
    schema: 'membership',
    role: 'module_membership',
  },
  'schema-usage:vintage_import:module_vintage_import': {
    module: 'vintage-import',
    schema: 'vintage_import',
    role: 'module_vintage_import',
  },
  'schema-usage:acquisition_rehearsal:module_acquisition_rehearsal': {
    module: 'acquisition-rehearsal',
    schema: 'acquisition_rehearsal',
    role: 'module_acquisition_rehearsal',
  },
  'schema-usage:tenant_white_label:module_tenant_white_label': {
    module: 'tenant-white-label',
    schema: 'tenant_white_label',
    role: 'module_tenant_white_label',
  },
  'schema-usage:reviews:module_reviews': {
    module: 'reviews',
    schema: 'reviews',
    role: 'module_reviews',
  },
};
const COLUMN_KEYS: Readonly<
  Record<
    string,
    { module: string; schema: string; table: string; role: string; allowedColumns: string[] }
  >
> = {
  'column-update:identity.role_template': {
    module: 'identity',
    schema: 'identity',
    table: 'role_template',
    role: 'module_identity',
    allowedColumns: ['status'],
  },
  'column-update:comms.thread_message': {
    module: 'comms',
    schema: 'comms',
    table: 'thread_message',
    role: 'module_comms',
    allowedColumns: ['delivery_state'],
  },
  'column-update:portal_intake.intake_submission': {
    module: 'portal-intake',
    schema: 'portal_intake',
    table: 'intake_submission',
    role: 'module_portal_intake',
    allowedColumns: [
      'governed_person_ref',
      'status',
      'work_item_ref',
      'response_due_at',
      'last_event_id',
    ],
  },
  'column-update:breach_case.breach_case': {
    module: 'breach-case',
    schema: 'breach_case',
    table: 'breach_case',
    role: 'module_breach_case',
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
  },
  'column-update:breach_case.jurisdiction_duty': {
    module: 'breach-case',
    schema: 'breach_case',
    table: 'jurisdiction_duty',
    role: 'module_breach_case',
    allowedColumns: ['event_seq', 'event_type', 'status', 'completion_evidence_ref'],
  },
};

// Version 0.2 fixes these public source bindings; matching data does not authenticate source or admission.
const CORE_USAGE_KEYS: Readonly<Record<string, { module: string; schema: string; role: string }>> =
  {
    'schema-usage:payments_ledger:module_payments_ledger': {
      module: 'payments-ledger',
      schema: 'payments_ledger',
      role: 'module_payments_ledger',
    },
    'schema-usage:inventory:module_inventory': {
      module: 'inventory',
      schema: 'inventory',
      role: 'module_inventory',
    },
    'schema-usage:voice:module_voice': {
      module: 'voice',
      schema: 'voice',
      role: 'module_voice',
    },
  };
const USAGE_V2_PROVENANCE: Readonly<Record<string, readonly string[]>> = {
  'schema-usage:platform_core:module_platform_core': ['P001'],
  'schema-usage:identity:module_identity': ['P003'],
  'schema-usage:audit_evidence:module_audit_evidence': ['P004'],
  'schema-usage:consent:module_consent': ['P005'],
  'schema-usage:events:module_events': ['P006'],
  'schema-usage:documents:module_documents': ['P007', 'P008'],
  'schema-usage:platform_integration:module_platform_integration': ['P009'],
  'schema-usage:comms:module_comms': ['P011'],
  'schema-usage:membership_entitlements:module_membership_entitlements': ['P012'],
  'schema-usage:catalog_cash:module_catalog_cash': ['P013'],
  'schema-usage:ai_gateway:module_ai_gateway': ['P014'],
  'schema-usage:portal_intake:module_portal_intake': ['P016'],
  'schema-usage:analytics:module_analytics': ['P017'],
  'schema-usage:migration:module_migration': ['P018'],
  'schema-usage:breach_case:module_breach_case': ['P021'],
  'schema-usage:catalog:module_catalog': ['P022'],
  'schema-usage:membership:module_membership': ['P023'],
  'schema-usage:vintage_import:module_vintage_import': ['P024'],
  'schema-usage:acquisition_rehearsal:module_acquisition_rehearsal': ['P025'],
  'schema-usage:tenant_white_label:module_tenant_white_label': ['P026'],
  'schema-usage:reviews:module_reviews': ['P027'],
  'schema-usage:payments_ledger:module_payments_ledger': ['D0615'],
  'schema-usage:inventory:module_inventory': ['D1173'],
  'schema-usage:voice:module_voice': ['D0985'],
};
const CORE_SOURCE_PINS: Readonly<
  Record<string, { sourcePath: string; sourceSha256: string; sourceBytes: number }>
> = {
  D0615: {
    sourcePath: 'modules/payments-ledger/migrations/0019-cash-ledger.sql',
    sourceSha256: '87035a5d9b27fdc545f6b0e1052ff48ea20da34576346bb909634da13587a49a',
    sourceBytes: 9943,
  },
  D1173: {
    sourcePath: 'modules/inventory/migrations/0066-wp075-inventory.sql',
    sourceSha256: '7bf23488a15f877bc9489a0e1733747cb28921d8c355fa0b3c09879d99c24ad1',
    sourceBytes: 6433,
  },
  D0985: {
    sourcePath: 'modules/voice/migrations/0035-voice.sql',
    sourceSha256: 'fad0acf665a8367ee86a2725b6e05365704ae7a77bb83b7b4394ea6c054e8c37',
    sourceBytes: 4096,
  },
};

function normalizedShape(v: Json | undefined): void {
  const s = object(v, [
    'columns',
    'constraints',
    'indexes',
    'internalTriggerCount',
    'accessMethod',
  ]);
  const columns = list(s.columns);
  if (!columns.length) refuse();
  unique(
    columns.map((v) => {
      const c = object(v, [
        'attname',
        'atttypid',
        'atttypmod',
        'attnotnull',
        'attidentity',
        'attgenerated',
        'attcollation',
        'def',
      ]);
      const name = identifier(c.attname);
      integer(c.atttypid, 1);
      integer(c.atttypmod, -1);
      integer(c.attcollation);
      if (typeof c.attnotnull !== 'boolean') refuse();
      if (
        typeof c.attidentity !== 'string' ||
        typeof c.attgenerated !== 'string' ||
        !['', 'a', 'd'].includes(c.attidentity) ||
        !['', 's', 'v'].includes(c.attgenerated)
      )
        refuse();
      if (c.def !== null) text(c.def);
      return name;
    }),
  );
  unique(
    list(s.constraints).map((v) => {
      const c = object(v, [
        'conname',
        'contype',
        'convalidated',
        'condeferrable',
        'condeferred',
        'connoinherit',
        'conislocal',
        'coninhcount',
        'keys',
        'referenced_keys',
        'delete_set_keys',
        'confupdtype',
        'confdeltype',
        'confmatchtype',
        'conpfeqop',
        'conppeqop',
        'conffeqop',
        'referenced_table',
        'local_reference',
        'def',
      ]);
      const name = identifier(c.conname);
      text(c.contype);
      integer(c.coninhcount);
      for (const k of [
        'convalidated',
        'condeferrable',
        'condeferred',
        'connoinherit',
        'conislocal',
      ])
        if (typeof c[k] !== 'boolean') refuse();
      for (const k of ['keys', 'referenced_keys', 'delete_set_keys'])
        strings(c[k], false).forEach(identifier);
      for (const k of ['confupdtype', 'confdeltype', 'confmatchtype'])
        if (typeof c[k] !== 'string' || c[k].length > 1) refuse();
      for (const k of ['conpfeqop', 'conppeqop', 'conffeqop'])
        if (c[k] !== null) list(c[k]).forEach((n) => integer(n));
      if (c.referenced_table !== null) identifier(c.referenced_table);
      if (c.local_reference !== null && typeof c.local_reference !== 'boolean') refuse();
      if (c.def !== null) text(c.def);
      return name;
    }),
  );
  // Index signatures form a multiset in the reviewed SQL; do not deduplicate them.
  for (const v of list(s.indexes)) {
    const i = object(v, [
      'indnatts',
      'indnkeyatts',
      'indisunique',
      'indnullsnotdistinct',
      'indisprimary',
      'indisexclusion',
      'indimmediate',
      'indisvalid',
      'indisready',
      'indislive',
      'indkey',
      'indcollation',
      'indclass',
      'indoption',
      'indexprs',
      'indpred',
      'relam',
    ]);
    integer(i.indnatts, 1);
    integer(i.indnkeyatts, 1);
    integer(i.relam, 1);
    for (const k of [
      'indisunique',
      'indnullsnotdistinct',
      'indisprimary',
      'indisexclusion',
      'indimmediate',
      'indisvalid',
      'indisready',
      'indislive',
    ])
      if (typeof i[k] !== 'boolean') refuse();
    for (const k of ['indkey', 'indcollation', 'indclass', 'indoption'])
      if (!/^[0-9 -]+$/.test(text(i[k]))) refuse();
    for (const k of ['indexprs', 'indpred']) if (i[k] !== null) text(i[k]);
  }
  integer(s.internalTriggerCount);
  integer(s.accessMethod, 1);
}

function validate(root: Json): {
  version: CatalogPredicateDataVersion;
  template: CatalogPredicate;
  profile: RecordValue;
  runtime: RecordValue;
} {
  if (!root || typeof root !== 'object' || Array.isArray(root)) refuse();
  const version = root.version;
  if (version !== 'ph-predicate-data/0.1.0' && version !== 'ph-predicate-data/0.2.0') refuse();
  const v2 = version === 'ph-predicate-data/0.2.0';
  const e = object(root, [
    'version',
    'purpose',
    'template',
    'profile',
    'runtime',
    'provenanceIds',
    ...(v2 ? ['coreSourcePins'] : []),
  ]);
  exact(e.purpose, 'syntax-only-data');
  if (e.template !== 'schema-usage' && e.template !== 'column-update' && e.template !== 'labs0073')
    refuse();
  const template = e.template;
  if (v2 && template !== 'schema-usage') refuse();
  if (v2) {
    const declarations = list(e.coreSourcePins, 3).map((v) => {
      const pin = object(v, ['declarationId', 'sourcePath', 'sourceSha256', 'sourceBytes']);
      const id = text(pin.declarationId);
      if (!Object.hasOwn(CORE_SOURCE_PINS, id)) refuse();
      const expected = CORE_SOURCE_PINS[id];
      if (!expected) refuse();
      exact(pin.sourcePath, expected.sourcePath);
      exact(pin.sourceSha256, expected.sourceSha256);
      exact(pin.sourceBytes, expected.sourceBytes);
      return id;
    });
    unique(declarations);
  }
  const branch =
    template === 'schema-usage'
      ? 'schemaUsage'
      : template === 'column-update'
        ? 'columnUpdate'
        : 'labs0073';
  const p = object(e.profile, ['profileVersion', 'kind', branch]);
  exact(p.profileVersion, v2 ? 'ph-catalog-comparators/0.2.0' : 'ph-catalog-comparators/0.1.0');
  exact(p.kind, 'inactive-source-derived-comparator-profiles');
  const refs = strings(e.provenanceIds);
  if (refs.some((s) => !/^[A-Za-z][A-Za-z0-9_-]{0,63}$/.test(s))) refuse();
  const used = new Set<string>();
  function provenance(v: Json | undefined): void {
    for (const s of strings(v)) {
      if (!refs.includes(s)) refuse();
      used.add(s);
    }
  }
  const r = object(e.runtime, [
    'buildProfileId',
    'semanticsProfileSha256',
    'serverVersionNum',
    'serverVersionString',
    ...(template === 'column-update'
      ? ['columnDenialProfileSha256']
      : template === 'labs0073'
        ? ['ownerRole', 'normalizedShapeProfileSha256', 'normalizedShapes']
        : []),
  ]);
  text(r.buildProfileId);
  hash(r.semanticsProfileSha256);
  text(r.serverVersionString);
  if (!/^[1-9][0-9]{4,7}$/.test(text(r.serverVersionNum))) refuse();
  if (template === 'schema-usage') {
    const rows = list(p.schemaUsage, v2 ? 24 : 21);
    unique(
      rows.map((v) => {
        const row = object(v, [
          'id',
          'module',
          'schema',
          'role',
          'action',
          'directGrantRequired',
          'directGrantOption',
          'effectivePrivilegeRequired',
          'fullSchemaAcl',
          'provenanceRefs',
        ]);
        text(row.module);
        const schema = identifier(row.schema);
        const role = identifier(row.role);
        exact(row.id, `schema-usage:${schema}:${role}`);
        const id = text(row.id);
        const expected = USAGE_KEYS[id] ?? (v2 ? CORE_USAGE_KEYS[id] : undefined);
        if (!expected) refuse();
        exact(row.module, expected.module);
        if (v2) {
          const expectedRefs = USAGE_V2_PROVENANCE[id];
          if (!expectedRefs) refuse();
          setEquals(strings(row.provenanceRefs), expectedRefs);
        }
        exact(row.action, 'USAGE');
        exact(row.directGrantRequired, true);
        exact(row.directGrantOption, false);
        exact(row.effectivePrivilegeRequired, true);
        exact(row.fullSchemaAcl, 'provided-data-only');
        provenance(row.provenanceRefs);
        return text(row.id);
      }),
    );
  } else if (template === 'column-update') {
    hash(r.columnDenialProfileSha256);
    const rows = list(p.columnUpdate, 5);
    unique(
      rows.map((v) => {
        const row = object(v, [
          'id',
          'module',
          'schema',
          'table',
          'role',
          'action',
          'allowedColumns',
          'directPerColumnGrantRequired',
          'directGrantOption',
          'effectiveTableUpdateForbidden',
          'effectiveUpdateOnOtherColumnsForbidden',
          'effectiveGrantOptionForbidden',
          'fullEffectiveAcl',
          'provenanceRefs',
        ]);
        text(row.module);
        identifier(row.role);
        const schema = identifier(row.schema);
        const table = identifier(row.table);
        exact(row.id, `column-update:${schema}.${table}`);
        const expected = COLUMN_KEYS[text(row.id)];
        if (!expected) refuse();
        exact(row.module, expected.module);
        exact(row.role, expected.role);
        setEquals(strings(row.allowedColumns), expected.allowedColumns);
        exact(row.action, 'UPDATE');
        strings(row.allowedColumns).forEach(identifier);
        for (const key of [
          'directPerColumnGrantRequired',
          'effectiveTableUpdateForbidden',
          'effectiveUpdateOnOtherColumnsForbidden',
          'effectiveGrantOptionForbidden',
        ])
          exact(row[key], true);
        exact(row.directGrantOption, false);
        exact(row.fullEffectiveAcl, 'provided-data-only');
        provenance(row.provenanceRefs);
        return text(row.id);
      }),
    );
  } else {
    identifier(r.ownerRole);
    hash(r.normalizedShapeProfileSha256);
    const shapes = object(r.normalizedShapes, TABLES);
    TABLES.forEach((table) => normalizedShape(shapes[table]));
    const labs = object(p.labs0073, ['tables']);
    setEquals(
      list(labs.tables, 6).map((v) => {
        const row = object(v, [
          'table',
          'columnsSourceLayout',
          'canonicalReferenceDefinitionLines',
          'hardenedConstraintOverrides',
          'moduleActions',
          'moduleDirectAclEntryCount',
          'provenanceRefs',
        ]);
        const name = identifier(row.table);
        const columns = list(row.columnsSourceLayout);
        if (!columns.length) refuse();
        unique(
          columns.map((v) => {
            const c = object(v, ['name', 'typeSchema', 'typeName', 'notNull', 'sourceLine']);
            identifier(c.typeSchema);
            identifier(c.typeName);
            integer(c.sourceLine, 1);
            if (typeof c.notNull !== 'boolean') refuse();
            return identifier(c.name);
          }),
        );
        const lines = list(row.canonicalReferenceDefinitionLines, 2).map((n) => integer(n, 1));
        if ((lines[0] ?? 0) > (lines[1] ?? 0)) refuse();
        unique(
          list(row.hardenedConstraintOverrides).map((v) => {
            const c = object(v, ['constraint', 'sourceLines', 'meaning']);
            const range = list(c.sourceLines, 2).map((n) => integer(n, 1));
            if ((range[0] ?? 0) > (range[1] ?? 0)) refuse();
            text(c.meaning);
            return identifier(c.constraint);
          }),
        );
        const actions = name.startsWith('device_')
          ? ['SELECT', 'INSERT']
          : ['SELECT', 'INSERT', 'UPDATE'];
        setEquals(strings(row.moduleActions), actions);
        exact(row.moduleDirectAclEntryCount, actions.length);
        provenance(row.provenanceRefs);
        return name;
      }),
      TABLES,
    );
  }
  if (used.size !== refs.length) refuse();
  return { version, template, profile: p, runtime: r };
}

interface Template {
  readonly sql: string;
  readonly sha256: string;
  readonly slots: readonly [number, number];
}
// Exact reviewed source texts. Slots are frozen code-unit offsets in these ASCII texts.
// Bare $1/$2 in the introductory comments are preserved as comments.
const TEMPLATES: Readonly<Record<CatalogPredicate, Template>> = Object.freeze({
  'schema-usage': Object.freeze({
    sql: "-- PRIVATE READ-ONLY PREDICATE SOURCE; NOT EXECUTED OR BUILD-VERIFIED.\r\n-- $1 = exact externally pinned profiles.json (schemaUsage branch).\r\n-- $2 = data from the agreed PRIVATE admitted invocation/build-profile guard.\r\n-- JSON cannot prove capability membership. Caller must gate dispatch first.\r\n-- Run inside existing retained-lock final repeatable-read snapshot only.\r\nWITH profile AS (SELECT $1::jsonb AS p, $2::jsonb AS runtime),\r\nexpected AS (\r\n SELECT e.*, n.oid AS schema_oid, n.nspowner, n.nspacl, r.oid AS role_oid\r\n FROM profile, jsonb_to_recordset(p->'schemaUsage') AS e(\r\n   id text, module text, schema text, role text, action text,\r\n   \"directGrantRequired\" boolean, \"directGrantOption\" boolean,\r\n   \"effectivePrivilegeRequired\" boolean, \"fullSchemaAcl\" text,\r\n   \"provenanceRefs\" jsonb)\r\n LEFT JOIN pg_namespace n ON n.nspname=e.schema\r\n LEFT JOIN pg_roles r ON r.rolname=e.role\r\n), failures AS (\r\n SELECT 'INPUT_HOLD'::text AS code, 'schemaUsage'::text AS object,\r\n        'approved build/role/ACL/private-capability prerequisites missing'::text AS detail\r\n FROM profile WHERE p->>'profileVersion' IS DISTINCT FROM 'ph-catalog-comparators/0.1.0'\r\n  OR p->>'kind' IS DISTINCT FROM 'inactive-source-derived-comparator-profiles'\r\n  OR coalesce(runtime->>'semanticsProfileSha256','')=''\r\n  OR coalesce(runtime->>'buildProfileId','')=''\r\n  OR coalesce(runtime->>'serverVersionNum','')<>current_setting('server_version_num')\r\n  OR coalesce(runtime->>'serverVersionString','')<>version()\r\n  OR jsonb_typeof(p->'schemaUsage') IS DISTINCT FROM 'array'\r\n  OR jsonb_array_length(p->'schemaUsage')<>21\r\n UNION ALL\r\n SELECT 'SCHEMA_MISSING',id,schema FROM expected WHERE schema_oid IS NULL\r\n UNION ALL\r\n SELECT 'ROLE_MISSING',id,role FROM expected WHERE role_oid IS NULL\r\n UNION ALL\r\n SELECT 'SCHEMA_USAGE_EFFECTIVE_MISSING',id,schema||':'||role\r\n FROM expected WHERE schema_oid IS NOT NULL AND role_oid IS NOT NULL\r\n AND has_schema_privilege(role_oid,schema_oid,'USAGE') IS DISTINCT FROM true\r\n UNION ALL\r\n SELECT 'SCHEMA_USAGE_DIRECT_MISSING',id,schema||':'||role\r\n FROM expected e WHERE schema_oid IS NOT NULL AND role_oid IS NOT NULL\r\n AND NOT EXISTS(SELECT 1 FROM aclexplode(coalesce(e.nspacl,acldefault('n',e.nspowner))) a\r\n                WHERE a.grantee=e.role_oid AND a.privilege_type='USAGE')\r\n UNION ALL\r\n SELECT 'SCHEMA_USAGE_DIRECT_GRANT_OPTION',id,schema||':'||role\r\n FROM expected e WHERE schema_oid IS NOT NULL AND role_oid IS NOT NULL\r\n AND EXISTS(SELECT 1 FROM aclexplode(coalesce(e.nspacl,acldefault('n',e.nspowner))) a\r\n            WHERE a.grantee=e.role_oid AND a.privilege_type='USAGE'\r\n              AND a.is_grantable IS DISTINCT FROM e.\"directGrantOption\")\r\n)\r\nSELECT jsonb_build_object(\r\n 'profile','schema-usage-v1','findings',\r\n coalesce((SELECT jsonb_agg(to_jsonb(f) ORDER BY code,object,detail) FROM failures f),'[]'::jsonb),\r\n 'scope','required direct/effective schema USAGE, not complete schema/effective ACL',\r\n 'runtimeAuthority',false,'seedEligible',false);\r\n",
    sha256: '389f5c4b88bb84c57d317b1932c99152ff0ea68ee0fb0438a8e43ea978c9f4a1',
    slots: [397, 413] as const,
  }),
  'column-update': Object.freeze({
    sql: "-- PRIVATE READ-ONLY PREDICATE SOURCE; NOT EXECUTED OR BUILD-VERIFIED.\r\n-- $1 exact source profile; $2 externally approved build data from private capability.\r\n-- Per-column UPDATE is never converted into table UPDATE.\r\nWITH profile AS (SELECT $1::jsonb AS p, $2::jsonb AS runtime),\r\nexpected AS (\r\n SELECT e.*, n.oid AS schema_oid, c.oid AS relation_oid, c.relkind,\r\n        r.oid AS role_oid\r\n FROM profile, jsonb_to_recordset(p->'columnUpdate') AS e(\r\n  id text,module text,schema text,\"table\" text,role text,action text,\r\n  \"allowedColumns\" jsonb,\"directPerColumnGrantRequired\" boolean,\r\n  \"directGrantOption\" boolean,\"effectiveTableUpdateForbidden\" boolean,\r\n  \"effectiveUpdateOnOtherColumnsForbidden\" boolean,\r\n  \"effectiveGrantOptionForbidden\" boolean,\"fullEffectiveAcl\" text,\r\n  \"provenanceRefs\" jsonb)\r\n LEFT JOIN pg_namespace n ON n.nspname=e.schema\r\n LEFT JOIN pg_class c ON c.relnamespace=n.oid AND c.relname=e.\"table\"\r\n LEFT JOIN pg_roles r ON r.rolname=e.role\r\n), allowed AS (\r\n SELECT e.id,e.relation_oid,e.role_oid,e.\"directGrantOption\",v.col,\r\n        a.attnum,a.attacl\r\n FROM expected e CROSS JOIN LATERAL jsonb_array_elements_text(e.\"allowedColumns\") v(col)\r\n LEFT JOIN pg_attribute a ON a.attrelid=e.relation_oid AND a.attname=v.col\r\n                           AND a.attnum>0 AND NOT a.attisdropped\r\n), failures AS (\r\n SELECT 'INPUT_HOLD'::text AS code,'columnUpdate'::text AS object,\r\n        'supported build and complete role/ACL/private invocation prerequisites required'::text AS detail\r\n FROM profile WHERE p->>'profileVersion' IS DISTINCT FROM 'ph-catalog-comparators/0.1.0'\r\n  OR p->>'kind' IS DISTINCT FROM 'inactive-source-derived-comparator-profiles'\r\n  OR coalesce(runtime->>'columnDenialProfileSha256','')=''\r\n  OR coalesce(runtime->>'semanticsProfileSha256','')=''\r\n  OR coalesce(runtime->>'buildProfileId','')=''\r\n  OR coalesce(runtime->>'serverVersionNum','')<>current_setting('server_version_num')\r\n  OR coalesce(runtime->>'serverVersionString','')<>version()\r\n  OR jsonb_typeof(p->'columnUpdate') IS DISTINCT FROM 'array'\r\n  OR jsonb_array_length(p->'columnUpdate')<>5\r\n UNION ALL\r\n SELECT 'COLUMN_TABLE_OR_ROLE_MISSING',id,schema||'.'||\"table\"||':'||role\r\n FROM expected WHERE relation_oid IS NULL OR role_oid IS NULL OR relkind IS DISTINCT FROM 'r'\r\n UNION ALL\r\n SELECT 'COLUMN_REQUIRED_MISSING',id,col FROM allowed WHERE attnum IS NULL\r\n UNION ALL\r\n SELECT 'COLUMN_UPDATE_REQUIRED_MISSING',id,col FROM allowed\r\n WHERE relation_oid IS NOT NULL AND role_oid IS NOT NULL AND attnum IS NOT NULL\r\n AND has_column_privilege(role_oid,relation_oid,attnum,'UPDATE') IS DISTINCT FROM true\r\n UNION ALL\r\n SELECT 'COLUMN_UPDATE_DIRECT_MISSING',id,col FROM allowed e\r\n WHERE relation_oid IS NOT NULL AND role_oid IS NOT NULL AND attnum IS NOT NULL\r\n AND NOT EXISTS(SELECT 1 FROM aclexplode(e.attacl) a\r\n                WHERE a.grantee=e.role_oid AND a.privilege_type='UPDATE')\r\n UNION ALL\r\n SELECT 'COLUMN_UPDATE_GRANT_OPTION',id,col FROM allowed e\r\n WHERE relation_oid IS NOT NULL AND role_oid IS NOT NULL AND attnum IS NOT NULL\r\n AND (has_column_privilege(role_oid,relation_oid,attnum,'UPDATE WITH GRANT OPTION')\r\n      OR EXISTS(SELECT 1 FROM aclexplode(e.attacl) a\r\n                WHERE a.grantee=e.role_oid AND a.privilege_type='UPDATE'\r\n                AND a.is_grantable IS DISTINCT FROM e.\"directGrantOption\"))\r\n UNION ALL\r\n SELECT 'COLUMN_WIDENED_TO_TABLE',id,schema||'.'||\"table\" FROM expected\r\n WHERE relation_oid IS NOT NULL AND role_oid IS NOT NULL\r\n AND has_table_privilege(role_oid,relation_oid,'UPDATE')\r\n UNION ALL\r\n SELECT 'COLUMN_EXTRA_EFFECTIVE_UPDATE',e.id,a.attname FROM expected e\r\n JOIN pg_attribute a ON a.attrelid=e.relation_oid AND a.attnum>0 AND NOT a.attisdropped\r\n WHERE e.role_oid IS NOT NULL\r\n AND NOT(e.\"allowedColumns\" ? a.attname)\r\n AND has_column_privilege(e.role_oid,e.relation_oid,a.attnum,'UPDATE')\r\n)\r\nSELECT jsonb_build_object('profile','column-update-v1','findings',\r\n coalesce((SELECT jsonb_agg(to_jsonb(f) ORDER BY code,object,detail) FROM failures f),'[]'::jsonb),\r\n 'scope','five exact column-grant constraints, not complete effective ACL/role graph',\r\n 'runtimeAuthority',false,'seedEligible',false);\r\n",
    sha256: 'a14923068766fed2b40a02699d392fc7fa085be3c07f35310f57176c1a3522b7',
    slots: [244, 260] as const,
  }),
  labs0073: Object.freeze({
    sql: "-- PRIVATE READ-ONLY SQL SOURCE. NO SQL/DB/COMPILER EXECUTION PERFORMED.\r\n-- $1: exact inactive profiles.json. $2: approved versioned normalized shape/build\r\n-- data delivered only after the same-invocation PRIVATE capability guard.\r\n-- JSON fields do not establish authority. No temp table/DDL/repair is emitted.\r\n-- Canonical0073 catalog fields require supported-build proof before dispatch.\r\nWITH inputs AS (SELECT $1::jsonb AS p,$2::jsonb AS runtime),\r\nids AS (\r\n SELECT i.*, owner.oid AS owner_oid,owner.rolsuper AS owner_super,\r\n  m.oid AS module_oid,m.rolcanlogin,m.rolsuper,m.rolbypassrls,m.rolcreatedb,\r\n  m.rolcreaterole,m.rolreplication,m.rolinherit,m.rolconnlimit,m.rolvaliduntil,m.rolconfig,\r\n  app.oid AS app_oid,app.rolsuper AS app_super,app.rolbypassrls AS app_bypass,\r\n  app.rolcreatedb AS app_createdb,app.rolcreaterole AS app_createrole,\r\n  app.rolreplication AS app_replication,app.rolinherit AS app_inherit,\r\n  n.oid AS namespace_oid,n.nspowner,n.nspacl,db.oid AS database_oid\r\n FROM inputs i\r\n LEFT JOIN pg_roles owner ON owner.rolname=i.runtime->>'ownerRole'\r\n LEFT JOIN pg_roles m ON m.rolname='module_labs'\r\n LEFT JOIN pg_roles app ON app.rolname='practicehub_app'\r\n LEFT JOIN pg_namespace n ON n.nspname='labs'\r\n LEFT JOIN pg_database db ON db.datname=current_database()\r\n), tables AS (\r\n SELECT ids.*, e.\"table\" AS table_name,e.\"moduleActions\" AS module_actions,\r\n  e.\"moduleDirectAclEntryCount\" AS expected_acl_count,c.oid AS relation_oid,\r\n  c.relkind,c.relpersistence,c.relrowsecurity,c.relforcerowsecurity,c.relowner,\r\n  c.relam,c.relreplident,c.reloptions,c.relispartition,c.relacl,\r\n  runtime->'normalizedShapes'->e.\"table\" AS expected_shape\r\n FROM ids CROSS JOIN LATERAL jsonb_to_recordset(p->'labs0073'->'tables')\r\n  AS e(\"table\" text,\"columnsSourceLayout\" jsonb,\"canonicalReferenceDefinitionLines\" jsonb,\r\n       \"hardenedConstraintOverrides\" jsonb,\"moduleActions\" jsonb,\r\n       \"moduleDirectAclEntryCount\" integer,\"provenanceRefs\" jsonb)\r\n LEFT JOIN pg_class c ON c.relnamespace=namespace_oid AND c.relname=e.\"table\"\r\n), actual_shapes AS (\r\n SELECT t.table_name,t.relation_oid,\r\n  jsonb_build_object(\r\n   'columns',coalesce((SELECT jsonb_agg(to_jsonb(a) ORDER BY a.attname) FROM (\r\n    SELECT x.attname,x.atttypid,x.atttypmod,x.attnotnull,x.attidentity,x.attgenerated,\r\n      x.attcollation,pg_get_expr(d.adbin,d.adrelid,false) AS def\r\n    FROM pg_attribute x LEFT JOIN pg_attrdef d ON d.adrelid=x.attrelid AND d.adnum=x.attnum\r\n    WHERE x.attrelid=t.relation_oid AND x.attnum>0 AND NOT x.attisdropped\r\n   ) a),'[]'::jsonb),\r\n   'constraints',coalesce((SELECT jsonb_agg(to_jsonb(a) ORDER BY a.conname,a.contype) FROM (\r\n    SELECT c.conname,c.contype,c.convalidated,c.condeferrable,c.condeferred,\r\n      c.connoinherit,c.conislocal,c.coninhcount,\r\n      ARRAY(SELECT attname FROM unnest(c.conkey) WITH ORDINALITY k(num,pos)\r\n        JOIN pg_attribute a ON a.attrelid=c.conrelid AND a.attnum=k.num ORDER BY k.pos) AS keys,\r\n      ARRAY(SELECT attname FROM unnest(c.confkey) WITH ORDINALITY k(num,pos)\r\n        JOIN pg_attribute a ON a.attrelid=c.confrelid AND a.attnum=k.num ORDER BY k.pos) AS referenced_keys,\r\n      ARRAY(SELECT attname FROM unnest(c.confdelsetcols) WITH ORDINALITY k(num,pos)\r\n        JOIN pg_attribute a ON a.attrelid=c.conrelid AND a.attnum=k.num ORDER BY k.pos) AS delete_set_keys,\r\n      c.confupdtype,c.confdeltype,c.confmatchtype,c.conpfeqop,c.conppeqop,c.conffeqop,\r\n      r.relname AS referenced_table,r.relnamespace=t.namespace_oid AS local_reference,\r\n      CASE WHEN c.contype<>'f' THEN pg_get_constraintdef(c.oid,false) END AS def\r\n    FROM pg_constraint c LEFT JOIN pg_class r ON r.oid=c.confrelid\r\n    WHERE c.conrelid=t.relation_oid\r\n   ) a),'[]'::jsonb),\r\n   'indexes',coalesce((SELECT jsonb_agg(to_jsonb(a) ORDER BY to_jsonb(a)::text) FROM (\r\n    SELECT i.indnatts,i.indnkeyatts,i.indisunique,i.indnullsnotdistinct,i.indisprimary,\r\n     i.indisexclusion,i.indimmediate,i.indisvalid,i.indisready,i.indislive,\r\n     i.indkey::text AS indkey,i.indcollation::text AS indcollation,\r\n     i.indclass::text AS indclass,i.indoption::text AS indoption,\r\n     i.indexprs::text AS indexprs,i.indpred::text AS indpred,c.relam\r\n    FROM pg_index i JOIN pg_class c ON c.oid=i.indexrelid WHERE i.indrelid=t.relation_oid\r\n   ) a),'[]'::jsonb),\r\n   'internalTriggerCount',(SELECT count(*) FROM pg_trigger WHERE tgrelid=t.relation_oid),\r\n   'accessMethod',t.relam\r\n  ) AS signature\r\n FROM tables t\r\n), failures AS (\r\n SELECT 'PROFILE_HOLD'::text AS code,'labs0073'::text AS object,\r\n 'approved build/normalization/owner and six source-derived normalized signatures required'::text AS detail\r\n FROM ids WHERE p->>'profileVersion' IS DISTINCT FROM 'ph-catalog-comparators/0.1.0'\r\n  OR p->>'kind' IS DISTINCT FROM 'inactive-source-derived-comparator-profiles'\r\n  OR (SELECT count(*) FROM tables)<>6\r\n  OR (SELECT count(DISTINCT table_name) FROM tables)<>6\r\n  OR coalesce(runtime->>'semanticsProfileSha256','')=''\r\n  OR coalesce(runtime->>'buildProfileId','')=''\r\n  OR coalesce(runtime->>'serverVersionNum','')<>current_setting('server_version_num')\r\n  OR coalesce(runtime->>'serverVersionString','')<>version()\r\n  OR coalesce(runtime->>'normalizedShapeProfileSha256','')=''\r\n  OR jsonb_typeof(runtime->'normalizedShapes') IS DISTINCT FROM 'object'\r\n  OR coalesce(runtime->>'ownerRole','')=''\r\n UNION ALL\r\n SELECT 'OWNER_IDENTITY','labs0073','current_user must be the separately admitted superuser owner'\r\n FROM ids WHERE owner_oid IS NULL OR current_user IS DISTINCT FROM runtime->>'ownerRole'\r\n   OR owner_super IS DISTINCT FROM true\r\n UNION ALL\r\n SELECT 'APP_ROLE','practicehub_app','unsafe/missing canonical application role'\r\n FROM ids WHERE app_oid IS NULL OR app_super OR app_bypass OR app_createdb OR app_createrole\r\n   OR app_replication OR app_inherit IS DISTINCT FROM true\r\n UNION ALL\r\n SELECT 'NAMESPACE_SHAPE','labs','missing/wrong owner, extra relation kind/count or schema default ACL'\r\n FROM ids WHERE namespace_oid IS NULL OR nspowner IS DISTINCT FROM owner_oid\r\n  OR (SELECT count(*) FROM pg_class WHERE relnamespace=namespace_oid\r\n      AND relkind IN ('r','p','v','m','f','S'))<>6\r\n  OR EXISTS(SELECT 1 FROM pg_default_acl WHERE defaclnamespace=namespace_oid)\r\n UNION ALL\r\n SELECT 'ROLE_ORIGIN_ATTRIBUTES','module_labs','not exact successful0073 origin or flags'\r\n FROM ids WHERE module_oid IS NULL\r\n  OR shobj_description(module_oid,'pg_authid') IS DISTINCT FROM\r\n    ('PracticeHub:0073-labs-hardening:v1:db='||database_oid::text||':owner='||owner_oid::text)\r\n  OR rolcanlogin OR rolsuper OR rolbypassrls OR rolcreatedb OR rolcreaterole OR rolreplication\r\n  OR rolinherit IS DISTINCT FROM true OR rolconnlimit IS DISTINCT FROM -1\r\n  OR rolvaliduntil IS NOT NULL OR rolconfig IS NOT NULL\r\n UNION ALL\r\n SELECT 'ROLE_MEMBERSHIP_SETTINGS_DEPENDENCIES','module_labs','unexpected edge/options/settings/dependency'\r\n FROM ids WHERE module_oid IS NOT NULL AND (\r\n  (SELECT count(*) FROM pg_auth_members WHERE roleid=module_oid OR member=module_oid)<>1\r\n  OR NOT EXISTS(SELECT 1 FROM pg_auth_members m\r\n    WHERE m.roleid=module_oid AND m.member=app_oid AND NOT m.admin_option\r\n      AND m.grantor=(SELECT oid FROM pg_roles WHERE oid=10 AND rolsuper)\r\n      AND coalesce((to_jsonb(m)->>'inherit_option')::boolean,true)\r\n      AND coalesce((to_jsonb(m)->>'set_option')::boolean,true))\r\n  OR EXISTS(SELECT 1 FROM pg_db_role_setting WHERE setrole=module_oid)\r\n  OR EXISTS(SELECT 1 FROM pg_shdepend WHERE refclassid='pg_authid'::regclass AND refobjid=module_oid\r\n    AND NOT(dbid=database_oid AND deptype='a'\r\n      AND ((classid='pg_namespace'::regclass AND objid=namespace_oid)\r\n        OR(classid='pg_class'::regclass AND objid IN\r\n          (SELECT oid FROM pg_class WHERE relnamespace=namespace_oid AND relkind='r'))))))\r\n UNION ALL\r\n SELECT 'SCHEMA_ACL','labs','unexpected nonowner grantee/privilege/grantor/option or missing effective USAGE'\r\n FROM ids WHERE namespace_oid IS NOT NULL AND module_oid IS NOT NULL AND (\r\n  EXISTS(SELECT 1 FROM aclexplode(coalesce(nspacl,acldefault('n',nspowner))) a\r\n    WHERE a.grantee<>nspowner AND(a.grantee<>module_oid OR a.is_grantable\r\n     OR a.privilege_type<>'USAGE' OR a.grantor<>nspowner))\r\n  OR has_schema_privilege(module_oid,namespace_oid,'USAGE') IS DISTINCT FROM true)\r\n UNION ALL\r\n SELECT 'TABLE_RLS_OWNER_KIND',table_name,'missing/wrong kind, owner, RLS, options, replica identity or partition'\r\n FROM tables WHERE relation_oid IS NULL OR relkind IS DISTINCT FROM 'r'\r\n  OR relpersistence IS DISTINCT FROM 'p' OR relowner IS DISTINCT FROM owner_oid\r\n  OR relrowsecurity IS DISTINCT FROM true OR relforcerowsecurity IS DISTINCT FROM true\r\n  OR relreplident IS DISTINCT FROM 'd' OR reloptions IS NOT NULL OR relispartition\r\n UNION ALL\r\n SELECT 'SHAPE_PROFILE_HOLD',table_name,'full approved normalized columns/constraints/index/trigger/method signature absent'\r\n FROM tables WHERE expected_shape IS NULL OR jsonb_typeof(expected_shape) IS DISTINCT FROM 'object'\r\n UNION ALL\r\n SELECT 'TABLE_SHAPE_DRIFT',t.table_name,'exact source-derived normalized signature mismatch'\r\n FROM tables t JOIN actual_shapes a USING(table_name,relation_oid)\r\n WHERE t.expected_shape IS NOT NULL AND a.signature IS DISTINCT FROM t.expected_shape\r\n UNION ALL\r\n SELECT 'TABLE_DEPENDENCY_TRIGGER_RULE',table_name,'external FK, noninternal/disabled trigger, inheritance or rule'\r\n FROM tables t WHERE relation_oid IS NOT NULL AND (\r\n  EXISTS(SELECT 1 FROM pg_constraint c JOIN pg_class r ON r.oid=c.confrelid\r\n    WHERE c.conrelid=t.relation_oid AND r.relnamespace<>t.namespace_oid)\r\n  OR EXISTS(SELECT 1 FROM pg_trigger WHERE tgrelid=t.relation_oid AND(NOT tgisinternal OR tgenabled<>'O'))\r\n  OR EXISTS(SELECT 1 FROM pg_inherits WHERE inhrelid=t.relation_oid OR inhparent=t.relation_oid)\r\n  OR EXISTS(SELECT 1 FROM pg_rewrite WHERE ev_class=t.relation_oid))\r\n UNION ALL\r\n SELECT 'TABLE_POLICY',table_name,'not exact single ALL/PUBLIC/permissive canonical tenant policy'\r\n FROM tables t WHERE relation_oid IS NOT NULL AND (\r\n  (SELECT count(*) FROM pg_policy WHERE polrelid=t.relation_oid)<>1\r\n  OR NOT EXISTS(SELECT 1 FROM pg_policy WHERE polrelid=t.relation_oid\r\n   AND polname='tenant_isolation' AND polcmd='*' AND polpermissive AND polroles=ARRAY[0::oid]\r\n   AND pg_get_expr(polqual,polrelid,false)='(tenant_id = current_setting(''practicehub.tenant_id''::text, true))'\r\n   AND pg_get_expr(polwithcheck,polrelid,false)='(tenant_id = current_setting(''practicehub.tenant_id''::text, true))'))\r\n UNION ALL\r\n SELECT 'TABLE_COLUMN_ACL',table_name,'0073 final state forbids nonnull column ACL'\r\n FROM tables t WHERE EXISTS(SELECT 1 FROM pg_attribute WHERE attrelid=t.relation_oid AND attacl IS NOT NULL)\r\n UNION ALL\r\n SELECT 'TABLE_ACL',table_name,'unexpected nonowner role/action/grantor/option or missing exact module grants'\r\n FROM tables t WHERE relation_oid IS NOT NULL AND module_oid IS NOT NULL AND (\r\n  EXISTS(SELECT 1 FROM aclexplode(coalesce(relacl,acldefault('r',relowner))) a\r\n    WHERE a.grantee<>relowner AND(a.grantee<>module_oid OR a.is_grantable OR a.grantor<>relowner\r\n      OR NOT(module_actions ? a.privilege_type)))\r\n  OR (SELECT count(*) FROM aclexplode(relacl) a WHERE a.grantee=module_oid)<>expected_acl_count\r\n  OR EXISTS(SELECT 1 FROM jsonb_array_elements_text(module_actions) x(action)\r\n            WHERE has_table_privilege(module_oid,relation_oid,x.action) IS DISTINCT FROM true))\r\n)\r\nSELECT jsonb_build_object('profile','labs0073-successful-hardened-v1',\r\n 'findings',coalesce((SELECT jsonb_agg(to_jsonb(f) ORDER BY code,object,detail) FROM failures f),'[]'::jsonb),\r\n 'scope','canonical successful0073 catalog postconditions only; domain journeys and joined authority separate',\r\n 'runtimeAuthority',false,'seedEligible',false);\r\n",
    sha256: '5548d743350a7fdd4457e5c37f3fa9310e82151c9e8fe8bd11d02b567c2cb607',
    slots: [418, 433] as const,
  }),
});

// Only explicit profile-version, row-count and result-version changes from schema-usage v1.
const SCHEMA_USAGE_V2: Template = Object.freeze({
  sql: "-- PRIVATE READ-ONLY PREDICATE SOURCE; NOT EXECUTED OR BUILD-VERIFIED.\r\n-- $1 = exact externally pinned profiles.json (schemaUsage branch).\r\n-- $2 = data from the agreed PRIVATE admitted invocation/build-profile guard.\r\n-- JSON cannot prove capability membership. Caller must gate dispatch first.\r\n-- Run inside existing retained-lock final repeatable-read snapshot only.\r\nWITH profile AS (SELECT $1::jsonb AS p, $2::jsonb AS runtime),\r\nexpected AS (\r\n SELECT e.*, n.oid AS schema_oid, n.nspowner, n.nspacl, r.oid AS role_oid\r\n FROM profile, jsonb_to_recordset(p->'schemaUsage') AS e(\r\n   id text, module text, schema text, role text, action text,\r\n   \"directGrantRequired\" boolean, \"directGrantOption\" boolean,\r\n   \"effectivePrivilegeRequired\" boolean, \"fullSchemaAcl\" text,\r\n   \"provenanceRefs\" jsonb)\r\n LEFT JOIN pg_namespace n ON n.nspname=e.schema\r\n LEFT JOIN pg_roles r ON r.rolname=e.role\r\n), failures AS (\r\n SELECT 'INPUT_HOLD'::text AS code, 'schemaUsage'::text AS object,\r\n        'approved build/role/ACL/private-capability prerequisites missing'::text AS detail\r\n FROM profile WHERE p->>'profileVersion' IS DISTINCT FROM 'ph-catalog-comparators/0.2.0'\r\n  OR p->>'kind' IS DISTINCT FROM 'inactive-source-derived-comparator-profiles'\r\n  OR coalesce(runtime->>'semanticsProfileSha256','')=''\r\n  OR coalesce(runtime->>'buildProfileId','')=''\r\n  OR coalesce(runtime->>'serverVersionNum','')<>current_setting('server_version_num')\r\n  OR coalesce(runtime->>'serverVersionString','')<>version()\r\n  OR jsonb_typeof(p->'schemaUsage') IS DISTINCT FROM 'array'\r\n  OR jsonb_array_length(p->'schemaUsage')<>24\r\n UNION ALL\r\n SELECT 'SCHEMA_MISSING',id,schema FROM expected WHERE schema_oid IS NULL\r\n UNION ALL\r\n SELECT 'ROLE_MISSING',id,role FROM expected WHERE role_oid IS NULL\r\n UNION ALL\r\n SELECT 'SCHEMA_USAGE_EFFECTIVE_MISSING',id,schema||':'||role\r\n FROM expected WHERE schema_oid IS NOT NULL AND role_oid IS NOT NULL\r\n AND has_schema_privilege(role_oid,schema_oid,'USAGE') IS DISTINCT FROM true\r\n UNION ALL\r\n SELECT 'SCHEMA_USAGE_DIRECT_MISSING',id,schema||':'||role\r\n FROM expected e WHERE schema_oid IS NOT NULL AND role_oid IS NOT NULL\r\n AND NOT EXISTS(SELECT 1 FROM aclexplode(coalesce(e.nspacl,acldefault('n',e.nspowner))) a\r\n                WHERE a.grantee=e.role_oid AND a.privilege_type='USAGE')\r\n UNION ALL\r\n SELECT 'SCHEMA_USAGE_DIRECT_GRANT_OPTION',id,schema||':'||role\r\n FROM expected e WHERE schema_oid IS NOT NULL AND role_oid IS NOT NULL\r\n AND EXISTS(SELECT 1 FROM aclexplode(coalesce(e.nspacl,acldefault('n',e.nspowner))) a\r\n            WHERE a.grantee=e.role_oid AND a.privilege_type='USAGE'\r\n              AND a.is_grantable IS DISTINCT FROM e.\"directGrantOption\")\r\n)\r\nSELECT jsonb_build_object(\r\n 'profile','schema-usage-v2','findings',\r\n coalesce((SELECT jsonb_agg(to_jsonb(f) ORDER BY code,object,detail) FROM failures f),'[]'::jsonb),\r\n 'scope','required direct/effective schema USAGE, not complete schema/effective ACL',\r\n 'runtimeAuthority',false,'seedEligible',false);\r\n",
  sha256: 'd4a98024dddd5b1607142e8abbf36d1c9700f5b8c2535b0caa63c04f34c5c56d',
  slots: [397, 413] as const,
});

function assemble(
  version: CatalogPredicateDataVersion,
  template: CatalogPredicate,
  profile: Json,
  runtime: Json,
): CatalogPredicateSource {
  const fixed = version === 'ph-predicate-data/0.2.0' ? SCHEMA_USAGE_V2 : TEMPLATES[template];
  if (createHash('sha256').update(fixed.sql).digest('hex') !== fixed.sha256) refuse();
  const tokens = ['$1::jsonb', '$2::jsonb'] as const;
  const remaining = fixed.sql
    .split('\n')
    .filter((line) => !line.startsWith('--'))
    .join('\n');
  if ((remaining.match(/\$[0-9]+/g) ?? []).join(',') !== '$1,$2') refuse();
  for (let i = 0; i < 2; i++) {
    const token = tokens[i];
    const offset = fixed.slots[i];
    if (
      token === undefined ||
      offset === undefined ||
      fixed.sql.indexOf(token) !== offset ||
      fixed.sql.lastIndexOf(token) !== offset
    )
      refuse();
  }
  if (Buffer.byteLength(JSON.stringify([profile, runtime]), 'utf8') > MAX_BYTES) refuse();
  const encode = (data: Json) =>
    `convert_from(decode('${Buffer.from(JSON.stringify(data), 'utf8').toString('hex')}','hex'),'UTF8')::jsonb`;
  const [first, second] = fixed.slots;
  const sql =
    fixed.sql.slice(0, first) +
    encode(profile) +
    fixed.sql.slice(first + tokens[0].length, second) +
    encode(runtime) +
    fixed.sql.slice(second + tokens[1].length);
  return Object.freeze({
    kind: 'fixed-source-only',
    envelopeVersion: version,
    template,
    templateSha256: fixed.sha256,
    sql,
    runtimeAuthority: false,
    seedEligible: false,
    requiresSeparateValidatedProfiles: true,
    requiresSameInvocationAdmission: true,
  });
}

/** Accept an inert plain-data envelope or JSON text. All failures have one redacted error. */
export function assembleCatalogPredicateSource(input: unknown): CatalogPredicateSource {
  try {
    const clean = snapshot(typeof input === 'string' ? parseJson(input) : input);
    const { version, template, profile, runtime } = validate(clean);
    return assemble(version, template, profile, runtime);
  } catch {
    // Do not expose parser/proxy exceptions, input, SQL, or causes.
    throw new CatalogPredicateInputError();
  }
}
