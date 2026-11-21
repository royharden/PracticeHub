/**
 * Observes the morning-handoff artifact the real helper returns.
 * A grammar or risk failure is refused before that call.
 * A duplicate item becomes a refusal with no artifact and no exception text.
 * This does not reassign the items.
 * FWD: the claim that would pick an item up.
 */

import { OnCallError } from './oncall.js';
import { workItemRisks, type WorkItemRisk } from './workitem.js';
import * as coverage from './coverage.js';

const idPattern = /^[a-z0-9][a-z0-9:._-]{0,127}$/;
const refPattern = /^[a-z0-9][a-z0-9:._/-]{0,199}$/;
const isoUtcInstant = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;

export type MorningHandoffObservation =
  | { readonly status: 'observed'; readonly handoff: coverage.CoverageHandoff }
  | { readonly status: 'refused'; readonly code: 'invalid-handoff' };

const refused: { readonly status: 'refused'; readonly code: 'invalid-handoff' } = Object.freeze({
  status: 'refused',
  code: 'invalid-handoff',
});

interface MorningHandoffInput {
  readonly handoffId: string;
  readonly fromOwnerRef: string | null;
  readonly toOwnerRef: string;
  readonly overnightItems: readonly coverage.OvernightItem[];
  readonly generatedAt: string;
}

function isId(value: unknown): value is string {
  return typeof value === 'string' && idPattern.test(value);
}

function isRef(value: unknown): value is string {
  return typeof value === 'string' && refPattern.test(value);
}

function isIsoUtc(value: unknown): value is string {
  return typeof value === 'string' && isoUtcInstant.test(value) && !Number.isNaN(Date.parse(value));
}

function isRisk(value: unknown): value is WorkItemRisk {
  return typeof value === 'string' && (workItemRisks as readonly string[]).includes(value);
}

function isItem(value: unknown): value is coverage.OvernightItem {
  if (typeof value !== 'object' || value === null) return false;
  const item = value as Record<string, unknown>;
  return (
    typeof item['workItemId'] === 'string' &&
    isRisk(item['risk']) &&
    typeof item['contextPackageRef'] === 'string'
  );
}

function isInput(value: unknown): value is MorningHandoffInput {
  if (typeof value !== 'object' || value === null) return false;
  const input = value as Record<string, unknown>;
  return (
    isId(input['handoffId']) &&
    (input['fromOwnerRef'] === null || isRef(input['fromOwnerRef'])) &&
    isRef(input['toOwnerRef']) &&
    isIsoUtc(input['generatedAt']) &&
    Array.isArray(input['overnightItems']) &&
    input['overnightItems'].every(isItem)
  );
}

export function observeMorningHandoff(input: unknown): MorningHandoffObservation {
  if (!isInput(input)) return refused;
  try {
    return Object.freeze({
      status: 'observed',
      handoff: coverage.buildMorningHandoff(input),
    });
  } catch (error) {
    if (error instanceof OnCallError) return refused;
    throw error;
  }
}
