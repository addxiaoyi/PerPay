export type InvoiceStatus = 'UNKNOWN' | 'PROCESSING' | 'ISSUED' | 'FAILED' | 'REVERSING' | 'REVERSED';

export interface InvoiceClientOptions {
  invoiceUrl: string;
  merchantId: string;
  apiId: string;
  apiSecret: string;
  send?: typeof fetch;
  clock?: () => number;
}

export interface InvoiceApplication {
  requestId: string;
  tradeNo: string;
  buyerType: 'INDIVIDUAL' | 'ORGANIZATION';
  title: string;
  taxId: string;
  email: string;
}

export interface InvoiceSubscriptionCommand {
  requestId: string;
  expectedBalanceVersion: number;
  expectedValidUntil: number;
  acknowledgePendingIssuance?: boolean;
}

export interface InvoiceSubscriptionState {
  active: boolean;
  validUntil: number;
  version: number;
  priceCents: number;
  durationDays: number;
}

export interface InvoiceBalance {
  merchantId: number;
  availableCents: number;
  frozenCents: number;
  version: number;
  openedAt: number;
  scope: 'live_ledger';
  migrationBaselineVerified: true;
}

export interface PublicInvoice {
  kind?: 'platform-fee';
  id: string;
  requestNo: string;
  applicationNo: string;
  attempt: number;
  requestId: string;
  tradeNo: string;
  amountCents: number;
  title: string;
  status: InvoiceStatus;
  invoiceNo: string | null;
  errorCode: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface InvoiceReadiness {
  merchantId: string;
  enabled: boolean;
  sellerConfigured: boolean;
  sellerEnabled: boolean;
  authorized: boolean;
  permanentInvoiceAccess: boolean;
  subscriptionRequired: boolean;
  subscription: InvoiceSubscriptionState;
  canRequest: boolean;
  seller: { name: string; itemName: string; taxCode: string; taxRateBps: number } | null;
}

export interface InvoiceSubscriptionSession {
  merchantId: string;
  permanentInvoiceAccess: boolean;
  subscriptionRequired: boolean;
  subscription: InvoiceSubscriptionState;
  balance: InvoiceBalance;
}

export interface InvoicePurchaseReceipt extends Omit<InvoiceSubscriptionSession, 'permanentInvoiceAccess' | 'subscriptionRequired'> {
  receiptId: string;
  duplicate: boolean;
}

export class StarPayInvoiceError extends Error {
  constructor(message: string, status?: number, code?: string, options?: ErrorOptions);
  status: number;
  code: string;
}

export class StarPayInvoiceClient {
  constructor(options: InvoiceClientOptions);
  readiness(): Promise<InvoiceReadiness>;
  subscription(): Promise<InvoiceSubscriptionSession>;
  purchaseSubscription(input: {
    confirmation: 'BUY_100_CNY_365_DAYS';
    subscription: InvoiceSubscriptionCommand;
  }): Promise<InvoicePurchaseReceipt>;
  create(application: InvoiceApplication): Promise<{ merchantId: string; invoice: PublicInvoice }>;
  query(invoiceId: string): Promise<{ merchantId: string; invoice: PublicInvoice }>;
  refresh(invoiceId: string): Promise<{ merchantId: string; invoice: PublicInvoice }>;
  files(invoiceId: string): Promise<{ merchantId: string; url: string }>;
}
