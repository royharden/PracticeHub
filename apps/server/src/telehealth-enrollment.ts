// Optional telehealth block of the staff configuration. Import-free on purpose: staff-main loads
// it statically, and nothing of the telehealth module loads unless the block is present.

/** Synthetic telehealth for one local staff run (TELEHEALTH-SERVE). Absent: /api/telehealth is 404. */
export interface TelehealthEnrollment {
  /** The only binding today: the module's synthetic ports. Never a default. */
  readonly synthetic: true;
  /** Names the seeded synthetic world the synthetic ports bind to (seed 032). */
  readonly tenantSeed: string;
}

const reference = /^[a-z0-9][a-z0-9-]{0,63}$/;

export function isTelehealthEnrollment(value: unknown): value is TelehealthEnrollment {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const block = value as Record<string, unknown>;
  const tenantSeed = block['tenantSeed'];
  return (
    Object.keys(block).sort().join('|') === 'synthetic|tenantSeed' &&
    block['synthetic'] === true &&
    typeof tenantSeed === 'string' &&
    reference.test(tenantSeed)
  );
}
