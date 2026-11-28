// Runtime-import free (types only), so the staff entry can validate its configuration without
// loading the activation console's module graph.
import type {
  ActivationProofCatalogEntryV1,
  ActivationProofRequestV1,
} from '../../../modules/platform-core/src/activation-console-proof-selection.js';

/**
 * One synthetic activation administrator, enrolled by the launcher next to the ordinary staff
 * session and never accepted as HTTP input. The administrator is a different person, account and
 * session from ordinary staff, with its own cookie and CSRF value.
 */
export interface ActivationAdminEnrollment {
  /** The administrator's `identity.auth_session` row (principal `staff`, aal2) and its owner. */
  readonly admin: {
    readonly sessionId: string;
    readonly personId: string;
    readonly accountId: string;
  };
  /** The person and account behind the ordinary staff session of this launch. */
  readonly ordinaryStaff: { readonly personId: string; readonly accountId: string };
  /** `ph_activation_admin` cookie value: 64 lowercase hex characters. */
  readonly cookie: string;
  /** `x-activation-admin-csrf` header value: 64 lowercase hex characters, not the cookie. */
  readonly csrf: string;
  /** Approvals and evidence the administrator may select. Fixed for the launch; no table. */
  readonly catalog: readonly ActivationProofCatalogEntryV1[];
  readonly suggested: ActivationProofRequestV1;
  readonly rollbackRef: string;
}

const idPattern = /^[a-z0-9][a-z0-9-]{0,63}$/;
const secretPattern = /^[0-9a-f]{64}$/;

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function ids(value: unknown, keys: readonly string[]): value is Record<string, string> {
  return (
    record(value) &&
    Object.keys(value).length === keys.length &&
    keys.every((key) => typeof value[key] === 'string' && idPattern.test(value[key]))
  );
}

function idList(value: unknown): value is string[] {
  return (
    Array.isArray(value) &&
    value.every((id) => typeof id === 'string' && id.trim().length > 0) &&
    new Set(value).size === value.length
  );
}

function catalogEntry(value: unknown): boolean {
  if (!record(value) || !record(value['payload']) || !record(value['scope'])) return false;
  const payload = value['payload'];
  return (
    typeof value['id'] === 'string' &&
    value['id'].trim().length > 0 &&
    typeof value['tenantId'] === 'string' &&
    typeof value['capabilityId'] === 'string' &&
    typeof value['targetState'] === 'string' &&
    (value['validity'] === 'valid' || value['validity'] === 'revoked') &&
    ((payload['kind'] === 'approval' && record(payload['approval'])) ||
      (payload['kind'] === 'evidence' && typeof payload['evidenceRef'] === 'string'))
  );
}

/**
 * Shape and separation only: the administrator must differ from ordinary staff in session,
 * person and account, and the two secrets must differ from each other. Whether the proofs are
 * sufficient is decided per request by the activation console, not here.
 */
export function isActivationAdminEnrollment(
  value: unknown,
  staffSessionId: string,
): value is ActivationAdminEnrollment {
  if (!record(value)) return false;
  const admin = value['admin'];
  const staff = value['ordinaryStaff'];
  const cookie = value['cookie'];
  const csrf = value['csrf'];
  const catalog = value['catalog'];
  const suggested = value['suggested'];
  return (
    ids(admin, ['sessionId', 'personId', 'accountId']) &&
    ids(staff, ['personId', 'accountId']) &&
    admin['sessionId'] !== staffSessionId &&
    admin['personId'] !== staff['personId'] &&
    admin['accountId'] !== staff['accountId'] &&
    typeof cookie === 'string' &&
    secretPattern.test(cookie) &&
    typeof csrf === 'string' &&
    secretPattern.test(csrf) &&
    cookie !== csrf &&
    Array.isArray(catalog) &&
    catalog.length > 0 &&
    catalog.every(catalogEntry) &&
    new Set(catalog.map((entry: { id: string }) => entry.id)).size === catalog.length &&
    record(suggested) &&
    idList(suggested['approvalIds']) &&
    idList(suggested['evidenceIds']) &&
    typeof value['rollbackRef'] === 'string' &&
    value['rollbackRef'].trim().length > 0
  );
}
