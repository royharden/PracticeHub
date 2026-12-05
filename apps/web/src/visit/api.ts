import type { VisitOverview, VisitView } from '../../../server/src/visit-service.js';

export type { VisitOverview, VisitView };
export type VisitNote = VisitView['notes'][number];
export interface NoteText {
  readonly subjective: string;
  readonly objective: string;
  readonly assessment: string;
  readonly plan: string;
}

/** Talks to the visit routes with the staff session cookie and CSRF token the server issued. */
export class VisitApi {
  private csrf = '';

  /** Opens the server-selected staff session, then reads what this person may see. */
  public async connect(): Promise<VisitOverview> {
    const session = await this.send<{ csrf?: unknown }>('/session', 'POST');
    if (typeof session.csrf !== 'string') throw new Error('The operation could not be confirmed.');
    this.csrf = session.csrf;
    return this.overview();
  }
  public overview(): Promise<VisitOverview> {
    return this.send('/visit', 'GET');
  }
  public open(personId: string): Promise<VisitView> {
    return this.send('/visit/open', 'POST', { personId });
  }
  public view(visitId: string): Promise<VisitView> {
    return this.send('/visit/view', 'POST', { visitId });
  }
  public save(visitId: string, text: NoteText): Promise<VisitView> {
    return this.send('/visit/save', 'POST', { visitId, ...text });
  }
  public sign(visitId: string): Promise<VisitView> {
    return this.send('/visit/sign', 'POST', { visitId });
  }
  public addendum(visitId: string, reason: string, text: NoteText): Promise<VisitView> {
    return this.send('/visit/addendum', 'POST', { visitId, reason, ...text });
  }

  private async send<T>(path: string, method: 'GET' | 'POST', body?: unknown): Promise<T> {
    const response = await fetch(`/api${path}`, {
      method,
      credentials: 'same-origin',
      redirect: 'error',
      cache: 'no-store',
      headers:
        body === undefined ? {} : { 'content-type': 'application/json', 'x-staff-csrf': this.csrf },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const value = (await response.json()) as T & { error?: { message?: unknown } };
    if (!response.ok)
      throw new Error(
        typeof value.error?.message === 'string'
          ? value.error.message
          : 'The operation could not be confirmed.',
      );
    return value;
  }
}
