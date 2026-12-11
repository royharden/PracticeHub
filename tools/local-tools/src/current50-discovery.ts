/** Additive offline proposal. No transport, environment binding, or DB fixture import. */
export interface MigrationPin {
  readonly path: string;
  readonly sha256: string;
  readonly bytes: number;
}

/** The name is historical. The approved snapshot holds 57 entries: 0075, scheduling 0076/0077, comms 0078, telehealth 0079, encounters 0080, scheduling 0081. */
const approvedCount = 57;

/** Compare the whole ordered snapshot. Never filter unexpected discovery or repin at runtime. */
export function assertCurrent50(
  discovered: readonly MigrationPin[],
  approvedSnapshot: readonly MigrationPin[],
): void {
  if (approvedSnapshot.length !== approvedCount || discovered.length !== approvedCount)
    throw new Error('current50 exact count mismatch');
  if (
    new Set(approvedSnapshot.map((pin) => pin.path)).size !== approvedCount ||
    new Set(discovered.map((pin) => pin.path)).size !== approvedCount
  )
    throw new Error('current50 duplicate path');
  for (let i = 0; i < approvedCount; i++) {
    const actual = discovered[i] as MigrationPin;
    const expected = approvedSnapshot[i] as MigrationPin;
    if (
      actual.path !== expected.path ||
      actual.sha256 !== expected.sha256 ||
      actual.bytes !== expected.bytes
    )
      throw new Error(`current50 ordered path/hash/bytes mismatch at position ${i + 1}`);
  }
  if (approvedSnapshot[29]?.path !== 'modules/voice/migrations/0035-voice.sql')
    throw new Error('current50 voice position mismatch');
}
