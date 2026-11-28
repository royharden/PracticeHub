export class DeterministicClock {
  public constructor(private value: string) {}

  public now(): string {
    return this.value;
  }

  public advanceTo(value: string): void {
    if (!Number.isFinite(Date.parse(value)) || Date.parse(value) < Date.parse(this.value)) {
      throw new Error('deterministic clock may only advance to a valid instant');
    }
    this.value = value;
  }
}
