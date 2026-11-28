import { OnCallError, resolveOnCall } from './oncall.js';
import type { OnCallSlot } from './oncall.js';

export interface IncidentBoundOnCallRosterInput {
  readonly tenantId: string;
  readonly atIso: string;
  readonly requiredServiceScope: string;
  /** Trusted caller binds these slots to tenantId; slots carry no tenant identity. */
  readonly slots: readonly OnCallSlot[];
}

export interface IncidentBoundOnCallRoster {
  primary(requestTenantId: string): string | null;
}

const invalid = (): never => {
  throw new OnCallError('Invalid incident-bound on-call roster input.');
};

function nonempty(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.trim() === value;
}

function validWindow(start: unknown, end: unknown): boolean {
  const instant = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;
  return (
    typeof start === 'string' &&
    typeof end === 'string' &&
    instant.test(start) &&
    instant.test(end) &&
    Number.isFinite(Date.parse(start)) &&
    Number.isFinite(Date.parse(end)) &&
    Date.parse(end) > Date.parse(start)
  );
}

/**
 * Capture one qualified owner using the real resolver, with no mutable roster or clock.
 * Construct a new adapter for each incident/schedule view. This is neither tenant
 * authentication nor proof that the caller's slot catalog was provisioned.
 */
export function createIncidentBoundOnCallRoster(
  input: IncidentBoundOnCallRosterInput,
): IncidentBoundOnCallRoster {
  try {
    const { tenantId, atIso, requiredServiceScope, slots } = input;
    if (
      !nonempty(tenantId) ||
      !nonempty(requiredServiceScope) ||
      !nonempty(atIso) ||
      !Array.isArray(slots)
    )
      return invalid();
    // Copy data before resolution; malformed schedules fail even when a bad slot is vacated.
    const length = slots.length;
    if (!Number.isSafeInteger(length) || length < 0) return invalid();
    const captured: OnCallSlot[] = [];
    for (let index = 0; index < length; index += 1) {
      const slot: OnCallSlot | undefined = slots[index];
      if (slot === undefined || slot === null) return invalid();
      const { slotId, rotationId, kind, memberRef, serviceScopes, windowStart, windowEnd, status } =
        slot;
      if (
        !nonempty(slotId) ||
        !nonempty(rotationId) ||
        !nonempty(memberRef) ||
        (kind !== 'rotation' && kind !== 'override') ||
        (status !== 'scheduled' && status !== 'overridden' && status !== 'vacated') ||
        !Array.isArray(serviceScopes) ||
        !validWindow(windowStart, windowEnd)
      )
        return invalid();
      const scopes: string[] = [];
      const scopeCount = serviceScopes.length;
      if (!Number.isSafeInteger(scopeCount) || scopeCount < 0) return invalid();
      for (let scopeIndex = 0; scopeIndex < scopeCount; scopeIndex += 1) {
        const scope: unknown = serviceScopes[scopeIndex];
        if (!nonempty(scope)) return invalid();
        scopes.push(scope);
      }
      captured.push({
        slotId,
        rotationId,
        kind,
        memberRef,
        serviceScopes: scopes,
        windowStart,
        windowEnd,
        status,
      });
    }
    const owner = resolveOnCall(captured, { atIso, requiredServiceScope })?.ownerRef ?? null;
    return Object.freeze({
      primary: (requestTenantId: string): string | null =>
        requestTenantId === tenantId ? owner : null,
    });
  } catch {
    // Never expose thrown resolver/getter/provider-controlled text or an apparently valid fallback.
    return invalid();
  }
}
