import type { AuthSession } from '../../../modules/identity/src/authn.js';
import type { ElevationBasis } from '../../../modules/identity/src/elevation.js';
import type { CapabilityGrant } from '../../../modules/platform-core/src/capability.js';
import type { SyntheticMinioOptions } from '../../../adapters/minio/src/blob-store.js';
import {
  createTenantTransactionRunner,
  type TenantPool,
} from '../../../packages/platform/src/tenant-transaction.js';
import {
  isActivationAdminEnrollment,
  type ActivationAdminEnrollment,
} from './activation-admin-enrollment.js';
import { createFeatureRouter, featureMounts, isFeaturePage } from './feature-mounts.js';
import { startBoundLocalStaffApplication } from './local.js';
import { createShell, type ShellConnection } from './shell-http.js';
import { isMemberEnrollment, type MemberEnrollment } from './portal-intake-member-enrollment.js';
import type { NativeStaffJourneyOptions } from './staff-journey.js';

/** Supplied by tools/scripts/local-staff.mjs over stdin; never read from the browser or a file. */
export interface StaffMainConfig {
  readonly port: number;
  readonly sessionId: string;
  readonly tenantId: string;
  readonly subjectPersonId: string;
  readonly subjectEndpointId: string;
  readonly webRoot: string;
  readonly database: {
    readonly host: '127.0.0.1';
    readonly port: number;
    readonly database: string;
    readonly user: 'practicehub_app';
    readonly password: string;
  };
  readonly objectStore: SyntheticMinioOptions;
  /** Optional member portal. Absent: every /member path answers 404 and no member code loads. */
  readonly member?: MemberEnrollment;
  /** Optional activation administrator. Absent: the admin paths answer 404 and none of its code loads. */
  readonly activationAdmin?: ActivationAdminEnrollment;
  /**
   * More staff the home page can connect as, each with a session row the launcher wrote. The
   * clinician works in this practice; the second practice's front desk works in another tenant.
   */
  readonly connections?: readonly StaffConnectionConfig[];
}

export interface StaffConnectionConfig {
  readonly key: 'clinician' | 'second-practice';
  readonly tenantId: string;
  readonly sessionId: string;
}

const idPattern = /^[a-z0-9][a-z0-9-]{0,63}$/;

/** A clinician belongs to this practice and a second practice is another one; no session twice. */
function validConnections(value: unknown, tenantId: unknown, taken: readonly unknown[]): boolean {
  if (value === undefined) return true;
  if (!Array.isArray(value)) return false;
  const sessions = [
    ...taken,
    ...value.map((entry: unknown) => record(entry) && entry['sessionId']),
  ];
  return (
    new Set(sessions).size === sessions.length &&
    new Set(value.map((entry: unknown) => record(entry) && entry['key'])).size === value.length &&
    value.every(
      (entry: unknown) =>
        record(entry) &&
        typeof entry['tenantId'] === 'string' &&
        idPattern.test(entry['tenantId']) &&
        typeof entry['sessionId'] === 'string' &&
        idPattern.test(entry['sessionId']) &&
        ((entry['key'] === 'clinician' && entry['tenantId'] === tenantId) ||
          (entry['key'] === 'second-practice' && entry['tenantId'] !== tenantId)),
    )
  );
}

const journeyCapabilities = ['portal.intake', 'documents.intake', 'documents.records'];
const challengeLifetimeSeconds = 300;

type Challenge = NonNullable<ElevationBasis['consumedChallenge']>;

function nonEmpty(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function parseStaffMainConfig(raw: string): StaffMainConfig {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    // The parser's own message can quote its input, and this input holds the synthetic secrets.
    throw new Error('Invalid staff journey configuration.');
  }
  if (
    !record(value) ||
    !Number.isInteger(value['port']) ||
    !nonEmpty(value['sessionId']) ||
    !nonEmpty(value['tenantId']) ||
    !nonEmpty(value['subjectPersonId']) ||
    !nonEmpty(value['subjectEndpointId']) ||
    !nonEmpty(value['webRoot']) ||
    !record(value['database']) ||
    !record(value['objectStore'])
  ) {
    throw new Error('Invalid staff journey configuration.');
  }
  const database = value['database'];
  if (
    database['host'] !== '127.0.0.1' ||
    !Number.isInteger(database['port']) ||
    !nonEmpty(database['database']) ||
    database['user'] !== 'practicehub_app' ||
    !nonEmpty(database['password'])
  ) {
    throw new Error('The staff journey requires the restricted loopback database role.');
  }
  if (value['objectStore']['synthetic'] !== true) {
    throw new Error('The staff journey requires synthetic object-store configuration.');
  }
  const member = value['member'];
  // The member cookie must never be, or select, the staff session.
  if (
    member !== undefined &&
    (!isMemberEnrollment(member) ||
      member.sessionId === value['sessionId'] ||
      member.binding === value['sessionId'])
  ) {
    throw new Error('Invalid member enrollment in the staff journey configuration.');
  }
  const activationAdmin = value['activationAdmin'];
  if (
    activationAdmin !== undefined &&
    !isActivationAdminEnrollment(activationAdmin, value['sessionId'])
  ) {
    throw new Error(
      'Invalid activation administrator enrollment in the staff journey configuration.',
    );
  }
  if (
    !validConnections(value['connections'], value['tenantId'], [
      value['sessionId'],
      record(member) ? member['sessionId'] : null,
      record(activationAdmin) && record(activationAdmin['admin'])
        ? activationAdmin['admin']['sessionId']
        : undefined,
    ])
  ) {
    throw new Error('Invalid connections in the staff journey configuration.');
  }
  return value as unknown as StaffMainConfig;
}

/** Whole-second UTC, the format the service compares session and challenge times in. */
export function wholeSecondNow(): string {
  return new Date(Math.floor(Date.now() / 1000) * 1000).toISOString().replace('.000Z', 'Z');
}

function grantFromRow(row: Record<string, unknown>): CapabilityGrant {
  return {
    capabilityId: row['capability_id'] as CapabilityGrant['capabilityId'],
    tenantId: row['tenant_id'] as string,
    scope: row['scope'] as CapabilityGrant['scope'],
    state: row['state'] as CapabilityGrant['state'],
    sinceEventId: row['since_event_id'] as string | null,
    evidenceRefs: row['evidence_refs'] as readonly string[],
    rollbackRef: row['rollback_ref'] as string,
    synthetic: row['synthetic'] as true,
  };
}

/**
 * Grants come from platform_core under the tenant transaction, so the database decides what is
 * allowed. The simulated verification is rebuilt on each call but always names the same person:
 * the service refuses signing when the verified person differs from the filed subject.
 */
export function createStaffScenario(
  config: Pick<StaffMainConfig, 'subjectPersonId' | 'subjectEndpointId'>,
  pool: TenantPool,
  now: () => string,
): NativeStaffJourneyOptions['scenarioForSession'] {
  const runner = createTenantTransactionRunner(pool);
  return async (session: AuthSession) => {
    const grants = await runner.transaction(session.tenantId, (exec) =>
      exec.query(
        `SELECT tenant_id, capability_id, scope, state, since_event_id, evidence_refs,
                rollback_ref, synthetic
           FROM platform_core.capability_grant
          WHERE tenant_id = $1 AND scope_key = '(root)' AND capability_id = ANY($2::text[])`,
        [session.tenantId, journeyCapabilities],
      ),
    );
    const at = now();
    const expiresAt = new Date(Date.parse(at) + challengeLifetimeSeconds * 1000)
      .toISOString()
      .replace('.000Z', 'Z');
    return {
      grants: grants.rows.map(grantFromRow),
      preAuth: {
        preAuthRef: 'preauth-staff-journey',
        tenantId: session.tenantId,
        caseRef: 'case-staff-journey',
        approvedPublicTopics: [],
        consentedLeadFields: {},
        synthetic: true,
      },
      elevation: {
        presentedSignals: [],
        consumedChallenge: {
          challengeId: 'challenge-staff-journey',
          tenantId: session.tenantId,
          personId: config.subjectPersonId as Challenge['personId'],
          endpointId: config.subjectEndpointId as Challenge['endpointId'],
          purpose: 'elevation',
          method: 'otp',
          issuedAt: at,
          consumedAt: at,
          expiresAt,
          attemptCount: 1,
          maxAttempts: 3,
          synthetic: true,
        },
      },
    };
  };
}

/** Everyone the home page can connect as in this launch, with the pages they already had. */
export function shellConnections(config: StaffMainConfig): ShellConnection[] {
  const strict = 'HttpOnly; SameSite=Strict';
  const frontDesk = [{ label: 'Intake and documents', href: '/front-desk' }];
  const extra = (key: StaffConnectionConfig['key']) =>
    (config.connections ?? []).filter((entry) => entry.key === key);
  return [
    {
      key: 'front-desk',
      label: 'Front desk',
      role: 'front-desk',
      tenantId: config.tenantId,
      sessionId: config.sessionId,
      pages: frontDesk,
    },
    ...extra('clinician').map((entry) => ({
      ...entry,
      label: 'Clinician',
      role: 'clinician' as const,
      pages: [],
    })),
    ...(config.member
      ? [
          {
            key: 'member',
            label: 'Member',
            role: 'member' as const,
            tenantId: config.tenantId,
            sessionId: config.member.sessionId,
            pages: [{ label: 'Member portal', href: '/member' }],
            cookies: [`ph_member=${config.member.binding}; ${strict}; Path=/member`],
          },
        ]
      : []),
    ...(config.activationAdmin
      ? [
          {
            key: 'administrator',
            label: 'Administrator',
            role: 'administrator' as const,
            tenantId: config.tenantId,
            sessionId: config.activationAdmin.admin.sessionId,
            personId: config.activationAdmin.admin.personId,
            pages: [{ label: 'Module activation', href: '/api/activation-admin/console' }],
            cookies: [
              `ph_activation_admin=${config.activationAdmin.cookie}; ${strict}; Path=/api/activation-admin`,
            ],
          },
        ]
      : []),
    ...extra('second-practice').map((entry) => ({
      ...entry,
      label: 'Second practice front desk',
      role: 'front-desk' as const,
      pages: frontDesk,
    })),
  ];
}

/** Builds the real bindings and opens the listener. The pool factory carries the driver. */
export async function startStaffJourney(
  config: StaffMainConfig,
  createPool: (database: StaffMainConfig['database']) => TenantPool,
) {
  // Storage is otherwise built per request, so a bad setting would surface only at the first
  // document. This applies the adapter's own rule and does no object I/O.
  const { createMinioBlobStorage } = await import('../../../adapters/minio/src/blob-store.js');
  createMinioBlobStorage(config.objectStore, config.tenantId);
  const pool = createPool(config.database);
  const memberIntake = config.member
    ? (await import('./portal-intake-member-host.js')).createMemberIntakeHandler({
        origin: `http://127.0.0.1:${config.port}`,
        tenantId: config.tenantId,
        member: config.member,
        pool,
        now: wholeSecondNow,
        frontDeskSessionId: config.sessionId,
      })
    : undefined;
  const activationAdmin = config.activationAdmin
    ? (await import('./activation-admin-host.js')).createActivationAdminHandler({
        origin: `http://127.0.0.1:${config.port}`,
        staffSessionId: config.sessionId,
        enrollment: config.activationAdmin,
        pool,
        webRoot: config.webRoot,
      })
    : undefined;
  const origin = `http://127.0.0.1:${config.port}`;
  const connections = shellConnections(config);
  const shell = createShell({
    origin,
    pool,
    now: wholeSecondNow,
    connections,
    mounts: featureMounts,
  });
  const features = createFeatureRouter({
    mounts: featureMounts,
    context: { origin, pool, now: wholeSecondNow },
    connect: (request) => shell.connect(request),
  });
  const frontDeskSessions = new Map(
    connections
      .filter((connection) => connection.role === 'front-desk')
      .map((connection) => [connection.sessionId, connection.tenantId]),
  );
  return startBoundLocalStaffApplication(
    {
      pool,
      tenantForSession: (sessionId) => frontDeskSessions.get(sessionId) ?? null,
      scenarioForSession: createStaffScenario(config, pool, wholeSecondNow),
      now: wholeSecondNow,
      objectStore: config.objectStore,
    },
    {
      port: config.port,
      sessionId: config.sessionId,
      webRoot: config.webRoot,
      ...(memberIntake ? { memberIntake } : {}),
      ...(activationAdmin ? { activationAdmin } : {}),
      shell: {
        handle: (request) => shell.handle(request),
        features,
        isPage: (pathname) => pathname === '/front-desk' || isFeaturePage(featureMounts, pathname),
        staffSession: (request) => {
          const chosen = shell.selected(request);
          // A cookie from an earlier launch names nobody: refuse instead of serving the default.
          if (chosen === undefined) return undefined;
          return chosen?.role === 'front-desk' ? chosen.sessionId : null;
        },
      },
    },
  );
}

import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
  let config: StaffMainConfig;
  try {
    config = parseStaffMainConfig(Buffer.concat(chunks).toString('utf8'));
  } catch {
    console.error('Invalid staff journey configuration.');
    process.exit(1);
  }
  const pool = (database: StaffMainConfig['database']) => {
    const created = new pg.Pool(database);
    created.on('error', (error) => console.error('Database connection lost:', error.message));
    return created;
  };
  await startStaffJourney(config, pool);
  console.log(
    `Staff workspace: http://127.0.0.1:${config.port}/  (synthetic data, Ctrl+C to stop)`,
  );
}
