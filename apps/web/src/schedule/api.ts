import type {
  ScheduleAppointment,
  ScheduleDay,
  ScheduleOptions,
  ScheduleOutcome,
} from '../../../server/src/schedule-service.js';

export type { ScheduleAppointment, ScheduleDay, ScheduleOptions };
export type ScheduleChange = Extract<ScheduleOutcome, { appointment: ScheduleAppointment }>;

/** The shell's caller: a body makes a JSON POST with the connection's CSRF header, none a GET. */
export type ShellCall = (path: string, body?: unknown) => Promise<Response>;

/** The server stated a refusal and its reason; nothing was changed. */
export class ScheduleRefusal extends Error {
  public constructor(
    message: string,
    public readonly code: string | undefined,
  ) {
    super(message);
    this.name = 'ScheduleRefusal';
  }
}

export class ScheduleApi {
  public constructor(private readonly call: ShellCall) {}

  private async send<T>(path: string, body?: unknown): Promise<T> {
    const response = await this.call(`/api/schedule/${path}`, body);
    const value = (await response.json()) as T & { error?: { code?: unknown; message?: unknown } };
    if (!response.ok)
      throw new ScheduleRefusal(
        typeof value.error?.message === 'string'
          ? value.error.message
          : 'The operation could not be confirmed.',
        typeof value.error?.code === 'string' ? value.error.code : undefined,
      );
    return value;
  }

  public options(): Promise<ScheduleOptions> {
    return this.send('options');
  }
  public day(providerId: string, date: string): Promise<ScheduleDay> {
    return this.send(`day/${providerId}/${date}`);
  }
  public book(request: {
    requestId: string;
    providerId: string;
    patientId: string;
    date: string;
    time: string;
  }): Promise<ScheduleChange> {
    return this.send('book', request);
  }
  public move(appointment: ScheduleAppointment, time: string): Promise<ScheduleChange> {
    return this.send('move', {
      appointmentId: appointment.appointmentId,
      expectedVersion: appointment.version,
      date: appointment.date,
      time,
    });
  }
  public cancel(appointment: ScheduleAppointment): Promise<ScheduleChange> {
    return this.send('cancel', {
      appointmentId: appointment.appointmentId,
      expectedVersion: appointment.version,
    });
  }
}
