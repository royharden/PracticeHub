/**
 * Pure early-return latch for activation refresh, submit, change, and input.
 * Ignored means the caller returns without a new message.
 * Open is not permission to send, refresh, or check evidence.
 */

export interface ActivationBusyIgnoredV1 {
  readonly status: 'ignored';
  readonly busy: boolean;
  readonly destroyed: boolean;
}

export interface ActivationBusyOpenV1 {
  readonly status: 'open';
  readonly busy: false;
  readonly destroyed: false;
}

export interface ActivationBusyRefusedV1 {
  readonly status: 'refused';
  readonly code: 'invalid-guard';
}

export type ActivationBusyGuardV1 =
  | ActivationBusyIgnoredV1
  | ActivationBusyOpenV1
  | ActivationBusyRefusedV1;

function refused(): ActivationBusyRefusedV1 {
  return Object.freeze({ status: 'refused', code: 'invalid-guard' });
}

function isAction(value: unknown): value is 'refresh' | 'submit' | 'change' | 'input' {
  return value === 'refresh' || value === 'submit' || value === 'change' || value === 'input';
}

export function projectActivationConsoleBusyGuardV1(
  action: unknown,
  busy: unknown,
  destroyed: unknown,
): ActivationBusyGuardV1 {
  try {
    if (!isAction(action) || typeof busy !== 'boolean' || typeof destroyed !== 'boolean') {
      return refused();
    }
    if (busy || destroyed) {
      return Object.freeze({ status: 'ignored', busy, destroyed });
    }
    return Object.freeze({ status: 'open', busy: false, destroyed: false });
  } catch {
    return refused();
  }
}
