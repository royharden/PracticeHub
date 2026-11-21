import type {
  StaffAuditView,
  StaffDocumentResult,
  StaffIntakeRequest,
  StaffIntakeResult,
  StaffJourneyService,
  StaffJourneyStatus,
} from '../../../server/src/staff-journey.js';

export type { StaffDocumentResult, StaffIntakeRequest, StaffIntakeResult, StaffJourneyStatus };
export type Queue = Awaited<ReturnType<StaffJourneyService['queue']>>;
export type Audit = readonly StaffAuditView[];

/** A refusal the server stated, so callers can tell it apart from an unconfirmed outcome. */
export class StaffApiError extends Error {
  public constructor(
    message: string,
    public readonly status: number,
    public readonly code: string | undefined,
  ) {
    super(message);
    this.name = 'StaffApiError';
  }
}

export class StaffApi {
  private csrf = '';

  public async begin(): Promise<StaffJourneyStatus> {
    const result = await this.send<unknown>('/session', undefined, true);
    // A malformed success establishes neither session status nor a replacement CSRF token.
    if (
      typeof result !== 'object' ||
      result === null ||
      Array.isArray(result) ||
      !('csrf' in result) ||
      typeof result.csrf !== 'string' ||
      !('status' in result)
    )
      throw new Error('The operation could not be confirmed.');
    const status = result.status;
    if (
      typeof status !== 'object' ||
      status === null ||
      Array.isArray(status) ||
      !('mode' in status) ||
      status.mode !== 'synthetic-simulated' ||
      !('tenantId' in status) ||
      typeof status.tenantId !== 'string' ||
      !('actorRef' in status) ||
      typeof status.actorRef !== 'string' ||
      !('identity' in status) ||
      (status.identity !== 'verified' && status.identity !== 'withheld') ||
      !('persistence' in status) ||
      typeof status.persistence !== 'object' ||
      status.persistence === null ||
      Array.isArray(status.persistence) ||
      !('database' in status.persistence) ||
      status.persistence.database !== 'postgres' ||
      !('blobs' in status.persistence) ||
      (status.persistence.blobs !== 'durable' && status.persistence.blobs !== 'volatile')
    )
      throw new Error('The operation could not be confirmed.');
    this.csrf = result.csrf;
    return status as StaffJourneyStatus;
  }

  private async send<T>(path: string, body?: unknown, session = false): Promise<T> {
    const response = await fetch(`/api${path}`, {
      method: session || body !== undefined ? 'POST' : 'GET',
      credentials: 'same-origin',
      redirect: 'error',
      cache: 'no-store',
      headers: session
        ? {}
        : body === undefined
          ? {}
          : {
              'content-type': 'application/json',
              'x-staff-csrf': this.csrf,
            },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const value = (await response.json()) as T & {
      error?: { code?: unknown; message: string };
    };
    if (!response.ok)
      throw new StaffApiError(
        value.error?.message ?? 'The operation could not be confirmed.',
        response.status,
        typeof value.error?.code === 'string' ? value.error.code : undefined,
      );
    return value;
  }

  /** A malformed or mismatched success cannot confirm the document or prove no write occurred. */
  private async sendDocument<TBody extends { documentId: string }>(
    path: string,
    body: TBody,
  ): Promise<StaffDocumentResult> {
    const value = await this.send<unknown>(path, body);
    if (
      typeof value !== 'object' ||
      value === null ||
      Array.isArray(value) ||
      !('documentId' in value) ||
      typeof value.documentId !== 'string' ||
      value.documentId !== body.documentId ||
      !('status' in value) ||
      (value.status !== 'quarantined' && value.status !== 'filed' && value.status !== 'signed') ||
      !('version' in value) ||
      typeof value.version !== 'number' ||
      !Number.isFinite(value.version) ||
      !('collectionConsent' in value) ||
      (value.collectionConsent !== 'granted' && value.collectionConsent !== 'declined') ||
      !('signatureMode' in value) ||
      value.signatureMode !== 'synthetic-simulator'
    )
      throw new Error('The operation could not be confirmed.');
    return value as StaffDocumentResult;
  }

  public submit(request: StaffIntakeRequest): Promise<StaffIntakeResult> {
    return this.send('/intake', request);
  }
  public document(documentId: string): Promise<StaffDocumentResult> {
    return this.sendDocument('/document', { documentId });
  }
  public async file(documentId: string): Promise<StaffDocumentResult> {
    const result = await this.sendDocument('/file', { documentId });
    if (result.status !== 'filed') throw new Error('The operation could not be confirmed.');
    return result;
  }
  public async consent(documentId: string, granted: boolean): Promise<StaffDocumentResult> {
    const result = await this.sendDocument('/consent', { documentId, granted });
    if (result.collectionConsent !== (granted ? 'granted' : 'declined'))
      throw new Error('The operation could not be confirmed.');
    return result;
  }
  public async sign(documentId: string, expectedVersion: number): Promise<StaffDocumentResult> {
    const result = await this.sendDocument('/sign', { documentId, expectedVersion });
    if (result.status !== 'signed') throw new Error('The operation could not be confirmed.');
    return result;
  }
  /** Validate only the displayed projection; other work-item and timer metadata passes through. */
  public async queue(): Promise<Queue> {
    const value = await this.send<unknown>('/queue');
    if (
      !Array.isArray(value) ||
      !value.every(
        (row: unknown) =>
          typeof row === 'object' &&
          row !== null &&
          !Array.isArray(row) &&
          'item' in row &&
          typeof row.item === 'object' &&
          row.item !== null &&
          !Array.isArray(row.item) &&
          'workItemId' in row.item &&
          typeof row.item.workItemId === 'string' &&
          'status' in row.item &&
          typeof row.item.status === 'string' &&
          ['unmatched', 'open', 'pending', 'snoozed', 'resolved', 'reopened'].includes(
            row.item.status,
          ) &&
          'slaState' in row &&
          typeof row.slaState === 'string' &&
          ['breached', 'escalated', 'approaching', 'none'].includes(row.slaState),
      )
    )
      throw new Error('The operation could not be confirmed.');
    return value as Queue;
  }
  public async audit(): Promise<Audit> {
    const value = await this.send<unknown>('/audit');
    if (
      !Array.isArray(value) ||
      !value.every(
        (row: unknown) =>
          typeof row === 'object' &&
          row !== null &&
          !Array.isArray(row) &&
          'auditId' in row &&
          typeof row.auditId === 'string' &&
          'action' in row &&
          typeof row.action === 'string' &&
          'entryHash' in row &&
          typeof row.entryHash === 'string' &&
          'decision' in row &&
          (row.decision === null || typeof row.decision === 'string') &&
          'subjectRef' in row &&
          (row.subjectRef === null || typeof row.subjectRef === 'string'),
      )
    )
      throw new Error('The operation could not be confirmed.');
    return value as Audit;
  }
}
