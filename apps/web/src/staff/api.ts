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
    const result = await this.send<{
      status: StaffJourneyStatus;
      csrf: string;
    }>('/session', undefined, true);
    this.csrf = result.csrf;
    return result.status;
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

  public submit(request: StaffIntakeRequest): Promise<StaffIntakeResult> {
    return this.send('/intake', request);
  }
  public document(documentId: string): Promise<StaffDocumentResult> {
    return this.send('/document', { documentId });
  }
  public file(documentId: string): Promise<StaffDocumentResult> {
    return this.send('/file', { documentId });
  }
  public consent(documentId: string, granted: boolean): Promise<StaffDocumentResult> {
    return this.send('/consent', { documentId, granted });
  }
  public sign(documentId: string, expectedVersion: number): Promise<StaffDocumentResult> {
    return this.send('/sign', { documentId, expectedVersion });
  }
  public queue(): Promise<Queue> {
    return this.send('/queue');
  }
  public audit(): Promise<Audit> {
    return this.send('/audit');
  }
}
