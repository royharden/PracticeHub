/** Checkout wire shapes, shared with the web page. Type-only: this file imports nothing. */

/** The two synthetic cards the simulated rail knows. Neither is, or looks like, a card number. */
export const checkoutCards = ['sim-card-approve', 'sim-card-decline'] as const;
export type CheckoutCard = (typeof checkoutCards)[number];

/** v1 takes payment in one currency, so a balance is one number. */
export const checkoutCurrency = 'USD';

export interface PriceListItem {
  readonly offerRef: string;
  readonly name: string;
  readonly amountMinor: number;
  readonly currency: string;
}

/** An active patient of the connected practice, as the page's patient list shows it. */
export interface CheckoutPatient {
  readonly patientRef: string;
  readonly name: string;
}

export interface CheckoutVisit {
  readonly visitId: string;
  readonly patientRef: string;
  readonly signed: boolean;
}

export interface CheckoutReceipt {
  readonly checkoutId: string;
  readonly patientRef: string;
  readonly status: 'paid' | 'refunded';
  readonly paidAt: string;
  readonly lines: readonly PriceListItem[];
  readonly totalMinor: number;
  readonly currency: string;
}

/** Net card money held for one patient: payments add, refunds subtract. */
export interface CheckoutBalance {
  readonly amountMinor: number;
  readonly currency: string;
}

export interface CheckoutResult {
  readonly receipt: CheckoutReceipt;
  readonly balance: CheckoutBalance;
}

export interface CheckoutAccount {
  readonly patientRef: string;
  readonly receipts: readonly CheckoutReceipt[];
  readonly balance: CheckoutBalance;
}

export interface CheckoutPayRequest {
  /** Chosen by the page once per payment attempt; a repeat with the same value pays once. */
  readonly requestId: string;
  readonly patientRef: string;
  readonly offerRefs: readonly string[];
  readonly card: CheckoutCard;
  /** The signed visit this payment is for, when it was opened from one; one checkout per visit. */
  readonly visitId?: string;
}

export interface CheckoutRefundRequest {
  readonly checkoutId: string;
}
