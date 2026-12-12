/**
 * What the messages API answers with. The page imports these, so this file imports nothing: the
 * web project then never compiles the service, the comms module or the SMS simulator.
 */
export interface ConsentView {
  /** The consent module's folded state, or `none` when no consent is on record. */
  readonly state: string;
  readonly timeZone: string | null;
}
export interface ThreadSummary {
  readonly threadId: string;
  readonly personRef: string | null;
  readonly purpose: 'treatment' | 'payment' | 'operations' | 'marketing';
  readonly status: 'open' | 'resolved';
}
export interface MessageView {
  readonly messageId: string;
  readonly direction: 'inbound' | 'outbound';
  readonly text: string;
  readonly occurredAt: string;
  readonly deliveryState: 'unknown' | 'accepted' | 'delivered' | 'failed';
}
export interface RefusalView {
  readonly occurredAt: string;
  readonly reason: string;
}
export interface ThreadView extends ThreadSummary {
  readonly consent: ConsentView;
  readonly messages: readonly MessageView[];
  /** Sends the safeguards refused for this patient, newest first, from the audit chain. */
  readonly refusals: readonly RefusalView[];
}
export interface SendResult {
  /** `refused`: nothing reached the rail. `failed`: the rail did not accept the message. */
  readonly outcome: 'sent' | 'refused' | 'failed';
  readonly reason: string | null;
  readonly thread: ThreadView;
}
