import type { VisitOverview, VisitView } from '../../../server/src/visit-service.js';
import type { PageShell } from '../home/page-contract.js';

export type { VisitOverview, VisitView };
export type VisitNote = VisitView['notes'][number];
export interface NoteText {
  readonly subjective: string;
  readonly objective: string;
  readonly assessment: string;
  readonly plan: string;
}

/** The visit routes, called through the shell so its connection and CSRF header apply. */
export class VisitApi {
  public constructor(private readonly shell: Pick<PageShell, 'api'>) {}

  public overview(): Promise<VisitOverview> {
    return this.send('');
  }
  public open(personId: string): Promise<VisitView> {
    return this.send('/open', { personId });
  }
  public openFromAppointment(appointmentId: string): Promise<VisitView> {
    return this.send('/open', { appointmentId });
  }
  public view(visitId: string): Promise<VisitView> {
    return this.send('/view', { visitId });
  }
  public save(visitId: string, text: NoteText): Promise<VisitView> {
    return this.send('/save', { visitId, ...text });
  }
  public sign(visitId: string): Promise<VisitView> {
    return this.send('/sign', { visitId });
  }
  public addendum(visitId: string, reason: string, text: NoteText): Promise<VisitView> {
    return this.send('/addendum', { visitId, reason, ...text });
  }

  /** A refusal's reason comes from the server and is shown to the person as it is. */
  private async send<T>(path: string, body?: unknown): Promise<T> {
    const response = await this.shell.api(`/api/visit${path}`, body);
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
