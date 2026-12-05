import type { Queryable } from '../../../modules/events/src/store.js';

import type { ScheduleNotifier } from './schedule-service.js';

/**
 * V1-09 JOIN-FRONT. The schedule tells the patient by SMS through the messages feature's own
 * send, so consent, quiet hours, the simulator rail and the send audit all stay there. This file
 * only finds the patient's thread and names the template.
 */

/** The part of the messages service (V1-06) the schedule calls. */
export interface MessageSender {
  send(
    caller: { readonly tenantId: string; readonly actorRef: string },
    request: {
      readonly threadId: string;
      readonly requestId: string;
      readonly templateId: 'appointment-reminder' | 'appointment-cancelled';
    },
  ): Promise<{ readonly outcome: 'sent' | 'refused' | 'failed'; readonly reason: string | null }>;
}

export interface MessageNotifierDependencies {
  /** Restricted app role, SET LOCAL tenant, one real transaction. */
  transaction<T>(tenantId: string, operation: (exec: Queryable) => Promise<T>): Promise<T>;
  readonly messages: MessageSender;
}

const templates = {
  reminder: 'appointment-reminder',
  cancelled: 'appointment-cancelled',
} as const;

export function createMessageNotifier(deps: MessageNotifierDependencies): ScheduleNotifier {
  return {
    async notify(actor, notification) {
      // Appointment messages go out under treatment consent, on the patient's own open thread.
      const threadId = await deps.transaction(actor.tenantId, async (exec) => {
        const found = await exec.query(
          `SELECT thread_id FROM comms.thread
            WHERE tenant_id = $1 AND person_ref = $2 AND channel = 'sms'
              AND purpose = 'treatment' AND status = 'open'
            ORDER BY thread_id LIMIT 1`,
          [actor.tenantId, notification.patientId],
        );
        const row = found.rows[0];
        return row === undefined ? null : String(row['thread_id']);
      });
      if (threadId === null) return { sent: false, reason: 'no-sms-thread' };
      const result = await deps.messages.send(actor, {
        threadId,
        requestId: notification.requestId,
        templateId: templates[notification.kind],
      });
      return result.outcome === 'sent'
        ? { sent: true, reason: null }
        : { sent: false, reason: result.reason ?? result.outcome };
    },
  };
}
