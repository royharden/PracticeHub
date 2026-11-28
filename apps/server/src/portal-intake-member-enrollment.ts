// Kept free of imports so the staff entry can validate its configuration without loading the
// member portal's module graph.

/** One synthetic member session, enrolled by the launcher next to the staff session. */
export interface MemberEnrollment {
  /** The `identity.auth_session` row (principal `portal`) the launcher inserted. */
  readonly sessionId: string;
  /** Opaque `ph_member` cookie value that stands for that session. Never a staff value. */
  readonly binding: string;
  /** Two-letter state the member is in, for the policy decision. */
  readonly patientState: string;
}

const bindingPattern = /^[A-Za-z0-9_-]{32,256}$/;

export function isMemberEnrollment(value: unknown): value is MemberEnrollment {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const member = value as Record<string, unknown>;
  return (
    typeof member['sessionId'] === 'string' &&
    /^[a-z0-9][a-z0-9-]{0,63}$/.test(member['sessionId']) &&
    typeof member['binding'] === 'string' &&
    bindingPattern.test(member['binding']) &&
    typeof member['patientState'] === 'string' &&
    /^[A-Z]{2}$/.test(member['patientState'])
  );
}
