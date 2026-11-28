import { createHash } from 'node:crypto';

import type { RawEvidence, ReminderRequest } from './types.js';

export function computeReminderMaterialFingerprint(request: ReminderRequest): string {
  const material = JSON.stringify([
    request.tenantId,
    request.personRef,
    request.appointmentRef,
    request.cycleId,
    request.cycleVersion,
    request.suppressionToken,
    request.reminderId,
    request.attemptId,
    request.effectKey,
    request.idempotencyKey,
    request.templateRef,
    request.templateVersion,
    request.channel,
    request.purpose,
    request.requestedAt,
    request.expiresAt,
    request.schedulingSourceVersion,
  ]);
  return `sha256:${createHash('sha256').update(material).digest('hex')}`;
}

function canonical(value: unknown, ancestors: Set<object>): unknown {
  if (typeof value === 'bigint') return `${value.toString()}n`;
  if (typeof value === 'number' && !Number.isFinite(value)) return String(value);
  if (typeof value === 'function' || typeof value === 'symbol') return undefined;
  if (value === null || typeof value !== 'object') return value;
  if (ancestors.has(value)) return '[circular]';
  ancestors.add(value);
  try {
    if (Array.isArray(value)) return value.map((item) => canonical(item, ancestors) ?? null);
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value).sort()) {
      out[key] = canonical((value as Record<string, unknown>)[key], ancestors);
    }
    return out;
  } finally {
    ancestors.delete(value);
  }
}

/** Stable serialization of an untrusted envelope: sorted keys, non-JSON values made explicit. */
export function canonicalSerialize(value: unknown): string {
  try {
    return JSON.stringify(canonical(value, new Set())) ?? 'undefined';
  } catch {
    return Object.prototype.toString.call(value);
  }
}

export function evidenceHash(serialized: string): string {
  return `sha256:${createHash('sha256').update(serialized).digest('hex')}`;
}

/** WP-041 computes the hash itself; a provider-asserted hash is never trusted as the evidence hash. */
export function captureRawEvidence(ref: string, value: unknown): RawEvidence {
  const envelope = canonicalSerialize(value);
  return { ref, sha256: evidenceHash(envelope), envelope };
}
