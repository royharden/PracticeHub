import { createIncidentBoundOnCallRoster } from './incident-bound-oncall-roster.js';
import type { IncidentBoundOnCallRosterInput } from './incident-bound-oncall-roster.js';

/**
 * Immutable synthetic acknowledgement of one incident-bound roster primary.
 * This is not page delivery, audit, or authority to page a human.
 */
export const acknowledgementRefusalCodes = [
  'invalid_input',
  'blank_incident_id',
  'decision_id_not_string',
  'reason_too_long',
  'roster_refused',
  'no_primary',
  'member_mismatch',
] as const;

export type AcknowledgementRefusalCode = (typeof acknowledgementRefusalCodes)[number];

const reasonLimit = 200;

export interface IncidentPageAcknowledgement {
  readonly tenantId: string;
  readonly incidentId: string;
  readonly serviceScope: string;
  readonly rosterInstant: string;
  readonly primaryMember: string;
  readonly decisionId: string;
  readonly reason: string;
}

export interface IncidentPageAcknowledgementInput {
  readonly tenantId: string;
  readonly incidentId: string;
  readonly decisionId: unknown;
  readonly reason: string;
  /** When supplied, must equal the roster primary. Omitted means accept that primary. */
  readonly claimedMember?: unknown;
  readonly roster: IncidentBoundOnCallRosterInput;
}

export interface IncidentPageAcknowledgementRecorded {
  readonly outcome: 'recorded';
  readonly record: IncidentPageAcknowledgement;
}

export interface IncidentPageAcknowledgementRefused {
  readonly outcome: 'refused';
  readonly code: AcknowledgementRefusalCode;
}

export type IncidentPageAcknowledgementResult =
  IncidentPageAcknowledgementRecorded | IncidentPageAcknowledgementRefused;

export interface IncidentPageAcknowledgementStore {
  acknowledge(input: IncidentPageAcknowledgementInput): IncidentPageAcknowledgementResult;
}

function refused(code: AcknowledgementRefusalCode): IncidentPageAcknowledgementRefused {
  return Object.freeze({ outcome: 'refused', code });
}

function recorded(record: IncidentPageAcknowledgement): IncidentPageAcknowledgementRecorded {
  return Object.freeze({ outcome: 'recorded', record });
}

/**
 * Retain one frozen record per decision id. A repeated id returns that record.
 * A new id does not replace an earlier one. Roster selection stays in the real adapter.
 */
export function createIncidentPageAcknowledgements(): IncidentPageAcknowledgementStore {
  const records = new Map<string, IncidentPageAcknowledgement>();
  return Object.freeze({
    acknowledge(input: IncidentPageAcknowledgementInput): IncidentPageAcknowledgementResult {
      let decisionId: unknown;
      try {
        decisionId = input.decisionId;
      } catch {
        return refused('invalid_input');
      }
      if (typeof decisionId !== 'string') return refused('decision_id_not_string');
      const existing = records.get(decisionId);
      if (existing !== undefined) return recorded(existing);

      let incidentId: unknown;
      let reason: unknown;
      let tenantId: unknown;
      let claimedPresent: boolean;
      let claimedMember: unknown;
      try {
        incidentId = input.incidentId;
        reason = input.reason;
        tenantId = input.tenantId;
        claimedPresent = Object.hasOwn(input, 'claimedMember');
        claimedMember = claimedPresent ? input.claimedMember : undefined;
      } catch {
        return refused('invalid_input');
      }
      if (typeof incidentId !== 'string' || incidentId.trim() === '')
        return refused('blank_incident_id');
      if (typeof reason !== 'string') return refused('invalid_input');
      if (reason.length > reasonLimit) return refused('reason_too_long');
      if (typeof tenantId !== 'string' || tenantId.trim() === '') return refused('invalid_input');

      let serviceScope: unknown;
      let rosterInstant: unknown;
      let primary: string | null;
      try {
        const roster = input.roster;
        serviceScope = roster.requiredServiceScope;
        rosterInstant = roster.atIso;
        primary = createIncidentBoundOnCallRoster(roster).primary(tenantId);
      } catch {
        return refused('roster_refused');
      }
      if (primary === null) return refused('no_primary');
      if (claimedPresent && claimedMember !== primary) return refused('member_mismatch');
      if (typeof serviceScope !== 'string' || typeof rosterInstant !== 'string')
        return refused('roster_refused');

      const record = Object.freeze({
        tenantId,
        incidentId,
        serviceScope,
        rosterInstant,
        primaryMember: primary,
        decisionId,
        reason,
      });
      records.set(decisionId, record);
      return recorded(record);
    },
  });
}
