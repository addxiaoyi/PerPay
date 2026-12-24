import { createHmac } from 'node:crypto';

const ID = /^[A-Za-z0-9_-]{1,80}$/;
const REQUEST_ID = /^[A-Za-z0-9_-]{16,80}$/;
const TRADE_NO = /^[A-Za-z0-9_-]{1,64}$/;
const INVOICE_ID = /^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i;
const PURCHASE_CONFIRMATION = 'BUY_100_CNY_365_DAYS';

export class StarPayInvoiceError extends Error {
  constructor(message, status = 0, code = 'invoice_client_error', options) {
    super(message, options);
    this.name = 'StarPayInvoiceError';
    this.status = status;
    this.code = code;
  }
}

function requireFields(input, allowed) {
  if (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).some(key => !allowed.includes(key))) {
    throw new StarPayInvoiceError('Invoice command contains unsupported fields.');
  }
}

function validVersion(version) {
  return Number.isSafeInteger(version) && version >= 0;
}

export class StarPayInvoiceClient {
  #invoiceUrl;
  #merchantId;
  #apiId;
  #apiSecret;
  #send;
  #clock;

  constructor({ invoiceUrl, merchantId, apiId, apiSecret, send = fetch, clock = Date.now }) {
    const url = new URL(invoiceUrl);
    if (url.protocol !== 'https:' || url.username || url['password'] || url.search || url.hash || !url.pathname.endsWith('/epay/tax-invoices/')) {
      throw new StarPayInvoiceError('Use the complete HTTPS invoice API prefix ending in /epay/tax-invoices/.');
    }
    if (typeof merchantId !== 'string' || !ID.test(merchantId) || typeof apiId !== 'string' || !ID.test(apiId)
        || typeof apiSecret !== 'string' || !apiSecret || apiSecret.length > 4096) {
      throw new StarPayInvoiceError('Configure the real main merchant ID and server-side API credentials.');
    }
    this.#invoiceUrl = url;
    this.#merchantId = merchantId;
    this.#apiId = apiId;
    this.#apiSecret = apiSecret;
    this.#send = send;
    this.#clock = clock;
  }

  async #request(endpoint, operation, fields = {}) {
    const now = this.#clock();
    if (!validVersion(now)) throw new StarPayInvoiceError('Invoice client clock must return Unix milliseconds.');
    const body = JSON.stringify({ operation, merchantId: this.#merchantId, ...fields });
    const timestamp = String(Math.floor(now / 1000));
    const signature = createHmac('sha256', this.#apiSecret).update(`${timestamp}\n${body}`).digest('hex');
    let response;
    try {
      response = await this.#send(new URL(endpoint, this.#invoiceUrl), {
        method: 'POST', redirect: 'error', signal: AbortSignal.timeout(30_000),
        headers: { 'content-type': 'application/json', 'x-merchant-id': this.#merchantId,
          'x-lightpay-api-id': this.#apiId, 'x-lightpay-timestamp': timestamp, 'x-lightpay-signature': `sha256=${signature}` },
        body,
      });
    } catch (cause) {
      throw new StarPayInvoiceError('Invoice outcome is unconfirmed. Keep the saved request ID and query the original request.', 0, 'invoice_transport_unconfirmed', { cause });
    }
    if (!/^application\/json(?:;|$)/i.test(response.headers.get('content-type') ?? '')) {
      throw new StarPayInvoiceError('Invoice API returned a non-JSON response. Keep the original request.', response.status, 'invoice_invalid_response');
    }
    let reply;
    try { reply = await response.json(); }
    catch (cause) { throw new StarPayInvoiceError('Invoice API returned invalid JSON. Keep the original request.', response.status, 'invoice_invalid_response', { cause }); }
    if (!response.ok || reply?.ok !== true) {
      const code = typeof reply?.code === 'string' ? reply.code : 'invoice_request_failed';
      throw new StarPayInvoiceError(`Invoice request failed: ${code}`, response.status, code);
    }
    if (reply.data?.merchantId !== this.#merchantId) {
      throw new StarPayInvoiceError('Invoice response differs from the configured merchant.', response.status, 'invoice_merchant_mismatch');
    }
    return reply.data;
  }

  readiness() { return this.#request('readiness', 'starpay.invoice.readiness.v1'); }
  subscription() { return this.#request('subscription', 'starpay.invoice.subscription.query.v1'); }

  purchaseSubscription(input) {
    requireFields(input, ['confirmation', 'subscription']);
    const { confirmation, subscription } = input;
    requireFields(subscription, ['requestId', 'expectedBalanceVersion', 'expectedValidUntil', 'acknowledgePendingIssuance']);
    if (confirmation !== PURCHASE_CONFIRMATION || typeof subscription.requestId !== 'string' || !REQUEST_ID.test(subscription.requestId)
        || !validVersion(subscription.expectedBalanceVersion) || !validVersion(subscription.expectedValidUntil)
        || (subscription.acknowledgePendingIssuance !== undefined && typeof subscription.acknowledgePendingIssuance !== 'boolean')) {
      throw new StarPayInvoiceError('Annual purchase requires explicit 100 CNY / 365 days confirmation and the saved balance/subscription versions.');
    }
    return this.#request('subscription/purchase', 'starpay.invoice.subscription.purchase.v1', { confirmation, subscription });
  }

  create(application) {
    requireFields(application, ['requestId', 'tradeNo', 'buyerType', 'title', 'taxId', 'email']);
    if (typeof application.requestId !== 'string' || !REQUEST_ID.test(application.requestId)
        || typeof application.tradeNo !== 'string' || !TRADE_NO.test(application.tradeNo)
        || !['INDIVIDUAL', 'ORGANIZATION'].includes(application.buyerType)
        || typeof application.title !== 'string' || !application.title.trim()
        || typeof application.taxId !== 'string' || (application.buyerType === 'ORGANIZATION' ? !/^[A-Z0-9]{15,20}$/.test(application.taxId) : application.taxId !== '')
        || typeof application.email !== 'string' || !application.email.trim()) {
      throw new StarPayInvoiceError('Provide the saved order request ID and verified buyer details.');
    }
    return this.#request('applications', 'starpay.invoice.create.v1', { application });
  }

  #invoiceCommand(endpoint, operation, invoiceId) {
    if (typeof invoiceId !== 'string' || !INVOICE_ID.test(invoiceId)) throw new StarPayInvoiceError('Use the invoice ID saved from the original application.');
    return this.#request(endpoint, operation, { invoiceId });
  }

  query(invoiceId) { return this.#invoiceCommand('query', 'starpay.invoice.query.v1', invoiceId); }
  refresh(invoiceId) { return this.#invoiceCommand('refresh', 'starpay.invoice.refresh.v1', invoiceId); }
  files(invoiceId) { return this.#invoiceCommand('files', 'starpay.invoice.files.v1', invoiceId); }
}
