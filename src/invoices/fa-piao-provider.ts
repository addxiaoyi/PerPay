import { createFaPiaoClient, FaPiaoError, faPiaoFields, providerError, type FaPiaoCredentials, type FaPiaoReply } from "./fa-piao-client.ts";
import { InvoiceError, type InvoiceIssue, type InvoiceObservation, type InvoiceProfile, type InvoiceProvider } from "./model.ts";
import { createTaxLogin } from "./tax-login.ts";
import { isShanghaiInvoicePdf } from "./files.ts";

export interface FaPiaoReceipts {
  load(requestNo: string): string | undefined;
  belongsToOtherOrder?(request: InvoiceIssue, invoiceNo: string, cents: number): boolean;
  save(requestNo: string, invoiceNo: string): void;
}
const invoiceNumber = (value: unknown): value is string => typeof value === "string" && /^\d{20}$/.test(value);

// The provider groups sales by the seller's calendar day in China.
const salesDay = (time: number) => new Date(time + 8 * 60 * 60_000).toISOString().slice(0, 10).replaceAll("-", "");

function matchesBuyer(request: InvoiceIssue, name: unknown, taxId: unknown): boolean {
  const buyer = request.buyer;
  if (String(taxId ?? "").trim() !== buyer.taxId) return false;
  return name === buyer.title || (buyer.type === "INDIVIDUAL" && name === buyer.title + "（个人）");
}

function emptySales(reply: FaPiaoReply) {
  if (reply.code === 999) return reply.fields.msg === "无指定时间段发票" && reply.fields.total === 0;
  return reply.code === 200 && faPiaoFields(reply.fields.data).count === 0 && (reply.fields.total ?? 0) === 0;
}

function missingApplication(code: number, fields: Record<string, unknown>): boolean {
  return code === 999 && typeof fields.msg === "string" && /^未查询到(?:该)?发票信息[！!。]?$/.test(fields.msg.trim())
    && (fields.total ?? 0) === 0 && (fields.data == null || fields.data === "");
}

export function invoiceAmounts(amountCents: number, taxRateBps: number) {
  if (!Number.isSafeInteger(amountCents) || amountCents < 1 || !Number.isInteger(taxRateBps) || taxRateBps < 0 || taxRateBps > 2500)
    throw new FaPiaoError("invalid_amount", "NOT_SUBMITTED");
  const gross = BigInt(amountCents), rate = BigInt(taxRateBps), divisor = 10_000n + rate;
  const tax = (gross * rate + divisor / 2n) / divisor;
  return { net: money(gross - tax), tax: money(tax), gross: money(gross), rate: String(taxRateBps / 10_000) };
}

// The seller stores the service name separately from the official queryTax short name.
function invoiceLineName(profile: InvoiceProfile): string {
  if (profile.taxCode === "3040205000000000000" && !profile.itemName.startsWith("*"))
    return `*生产生活服务*${profile.itemName}`;
  return profile.itemName;
}

// Only retain diagnostic terms. Provider messages can echo a full submitted invoice.
function issueDiagnostic(fields: FaPiaoReply["fields"], request: InvoiceIssue, credentials: FaPiaoCredentials) {
  const text = [fields.msg, fields.data, fields.message].filter(value => typeof value === "string").join(" ");
  const privateValues = [credentials.sellerName, credentials.sellerAddressPhone, credentials.sellerBankAccount,
    request.buyer.title, request.buyer.taxId, request.buyer.email];
  let reason = text;
  for (const value of privateValues) {
    if (value) reason = reason.replaceAll(value, " ");
  }
  const fieldNames = reason.match(/\b(?:fpqqlsh|fyxm|spmc|spbm|ghdwmc|ghdwsbh|gfzrrbs|xhdwsbh|xhdwmc|xhdwdzdh|xhdwyhzh|slsm|zsfs|hsbz|sl|se|je|hjse|hjje|jshj|dj|spsl|dw|kpr)\b/gi);
  const detail = reason.replace(/[^\u4e00-\u9fff，。：；、！*%]+/g, " ").trim().slice(0, 160);
  return [detail, ...new Set(fieldNames ?? [])].join(" ");
}

export function matchesFaPiaoSeller(profile: InvoiceProfile, credentials: FaPiaoCredentials): boolean {
  return profile.provider === "fa-piao" && profile.subMchId === credentials.accountId && profile.sellerTaxId === credentials.sellerTaxId
    && profile.sellerName === credentials.sellerName && profile.billingPersonId === credentials.username;
}

export function createFaPiaoInvoiceProvider(options: {
  credentials: FaPiaoCredentials; allowIssue: boolean; receipts: FaPiaoReceipts; transport?: typeof fetch; clock?: () => number;
  tokenFile?: string | undefined;
  taxLoginOptions?: Pick<Parameters<typeof createTaxLogin>[0], "store" | "eligible">;
}): InvoiceProvider {
  const credentials = { ...options.credentials }, client = createFaPiaoClient(options);
  const matches = (profile: InvoiceProfile) => matchesFaPiaoSeller(profile, credentials);
  function requireBinding(request: InvoiceIssue): void {
    if (!matches(request.profile) || !/^[a-f0-9]{32}$/.test(request.requestNo) || !/^[a-f0-9]{32}$/.test(request.applicationNo))
      throw new FaPiaoError("invoice_provider_mismatch", "NOT_SUBMITTED");
  }
  async function verify(request: InvoiceIssue, number: string, signal?: AbortSignal): Promise<InvoiceObservation> {
    const reply = await client.invoiceDetails(number, signal);
    if (reply.code !== 200) return { status: "UNKNOWN", errorCode: providerError(reply.code, reply.fields) };
    const invoice = faPiaoFields(reply.fields.data);
    const amount = invoiceAmounts(request.amountCents, request.profile.taxRateBps);
    const items = Array.isArray(invoice.mxzb) ? invoice.mxzb.map(faPiaoFields) : [];
    // retMsg can quote the amounts as a proposed reversal. Require all four
    // amounts to agree in sign and verify the positive sale independently.
    const reversal = String(invoice.hjje).startsWith("-");
    const net = decimalCents(amount.net), tax = decimalCents(amount.tax);
    const lineAmount = (value: unknown) => {
      const text = String(value);
      if (!reversal || text === "0" || text === "0.00") return decimalCents(value);
      if (!text.startsWith("-")) throw new FaPiaoError("invoice_identity_mismatch", "UNKNOWN");
      return decimalCents(text.slice(1));
    };
    if (invoice.fphm !== number || invoice.xhdwsbh !== request.profile.sellerTaxId || invoice.xhdwmc !== request.profile.sellerName
        || !matchesBuyer(request, invoice.ghdwmc, invoice.ghdwsbh)
        || lineAmount(invoice.hjje) !== net || lineAmount(invoice.hjse) !== tax
        || String(invoice.fplxdm) !== "82" || items.length !== 1 || items[0]!.spbm !== request.profile.taxCode
        || Number(items[0]!.sl) !== request.profile.taxRateBps / 10_000
        || lineAmount(items[0]!.je) !== net || lineAmount(items[0]!.se) !== tax)
      throw new FaPiaoError("invoice_identity_mismatch", "UNKNOWN");
    if (reversal) {
      const day = String(invoice.kprq).slice(0, 10).replaceAll("-", "");
      if (!/^\d{8}$/.test(day)) throw new FaPiaoError("invalid_invoice_date", "UNKNOWN");
      const sales = await client.blueReceipt(day, number, signal);
      if (sales.code !== 200) return { status: "UNKNOWN", errorCode: providerError(sales.code, sales.fields) };
      const group = faPiaoFields(faPiaoFields(sales.fields.data).kpxx).group;
      const matches = Array.isArray(group) ? group.map(faPiaoFields).filter(row => row.fphm === number) : [];
      const sale = matches[0];
      if (matches.length !== 1 || !sale || sale.fpzt !== "00" || sale.hczt !== "01" || String(sale.fplxdm) !== "82" ||
          sale.xfkpsh !== request.profile.sellerTaxId || sale.xfkpmc !== request.profile.sellerName ||
          !matchesBuyer(request, sale.gfkpmc, sale.gfkpsh) || decimalCents(sale.hjje) !== net ||
          decimalCents(sale.hjse) !== tax || decimalCents(sale.jshj) !== BigInt(request.amountCents))
        throw new FaPiaoError("invoice_identity_mismatch", "UNKNOWN");
    }
    return { status: "ISSUED", invoiceNo: number };
  }
  // Check every invoice against the seller's immutable receipts. A different
  // amount or buyer name alone cannot establish that a sale is unrelated.
  async function otherBlueSales(request: InvoiceIssue, day: string, through: string) {
    const numbers = new Set<string>();
    let net = 0n, tax = 0n, total: number | undefined;
    const conflict = () => new InvoiceError("invoice_retry_unconfirmed", 409, "unmatched seller invoice");
    for (let page = 1; ; page++) {
      const reply = await client.blueSales(day, through, page);
      if (page === 1 && emptySales(reply)) break;
      if (reply.code !== 200) throw conflict();
      const sales = faPiaoFields(reply.fields.data);
      const rows = faPiaoFields(sales.kpxx).group;
      const count = Number(reply.fields.total);
      if (!Number.isSafeInteger(count) || count < 1 || (total !== undefined && count !== total) ||
          !Array.isArray(rows) || rows.length === 0 || rows.length > 100) throw conflict();
      total = count;
      for (const value of rows) {
        const sale = faPiaoFields(value);
        const gross = decimalCents(sale.jshj), lineNet = decimalCents(sale.hjje), lineTax = decimalCents(sale.hjse);
        if (!invoiceNumber(sale.fphm) || numbers.has(sale.fphm) || sale.xfkpsh !== credentials.sellerTaxId ||
            String(sale.fplxdm) !== "82" || sale.fpzt !== "00" || sale.hczt !== "01" || lineNet + lineTax !== gross ||
            !options.receipts.belongsToOtherOrder?.(request, sale.fphm, Number(gross))) throw conflict();
        numbers.add(sale.fphm);
        net += lineNet;
        tax += lineTax;
      }
      if (numbers.size > count) throw conflict();
      if (numbers.size === count) break;
    }
    return { count: numbers.size, net, tax };
  }

  async function reviewSales(day: string, title: string, signal?: AbortSignal): Promise<InvoiceObservation> {
    const sales = await client.salesCount(day, day, title, signal);
    if (sales.code === 403) return { status: "UNKNOWN", errorCode: "fapiao_sales_denied" };
    if (emptySales(sales)) return { status: "UNKNOWN", errorCode: "fapiao_sales_empty" };
    if (sales.code !== 200) return { status: "UNKNOWN", errorCode: providerError(sales.code, sales.fields) };
    return { status: "UNKNOWN", errorCode: "fapiao_sales_manual" };
  }

  async function recoverReceipt(request: InvoiceIssue, signal?: AbortSignal): Promise<InvoiceObservation> {
    if (request.kind === "platform-fee" || !request.createdAt) {
      return { status: "UNKNOWN", errorCode: "fapiao_reconcile_required" };
    }
    const day = salesDay(request.createdAt);
    if (credentials.plan === "6") return reviewSales(day, request.buyer.title, signal);
    const reply = await client.salesInvoice(request.applicationNo, signal);
    if (reply.code === 403) return reviewSales(day, request.buyer.title, signal);
    if (missingApplication(reply.code, reply.fields)) return { status: "UNKNOWN", errorCode: "fapiao_no_match" };
    if (reply.code !== 200) return { status: "UNKNOWN", errorCode: providerError(reply.code, reply.fields) };
    const sales = faPiaoFields(reply.fields.data);
    const number = sales.fphm;
    if (!invoiceNumber(number) || sales.fpqqlsh !== request.applicationNo || sales.fpzt !== "00" ||
        sales.hczt || sales.yfphm || sales.zfrq || String(sales.fplxdm) !== "82" ||
        sales.xhdwdm !== request.profile.sellerTaxId || !matchesBuyer(request, sales.ghdwmc, sales.ghdwdm) ||
        decimalCents(sales.jshj) !== BigInt(request.amountCents)) {
      return { status: "UNKNOWN", errorCode: "fapiao_sales_manual" };
    }
    const verified = await verify(request, number, signal);
    if (verified.status === "ISSUED") options.receipts.save(request.requestNo, number);
    return verified;
  }
  return {
    kind: "fa-piao",
    ...(options.taxLoginOptions ? { taxLogin: createTaxLogin({ ...options.taxLoginOptions,
      client, credentials, matches, clock: options.clock ?? Date.now }) } : {}),
    issuanceEnabled: options.allowIssue,
    ...(credentials.platformFees ? { platformFees: { enabled: credentials.platformFees.enabled, validUntil: credentials.platformFees.validUntil,
      profile: { provider: "fa-piao" as const, subMchId: credentials.accountId, sellerName: credentials.sellerName, sellerTaxId: credentials.sellerTaxId,
        billingPersonId: credentials.username, itemName: credentials.platformFees.itemName, taxCode: credentials.platformFees.taxCode, taxRateBps: credentials.platformFees.taxRateBps } } } : {}),
    async verifyUnissued(request) {
      requireBinding(request);
      if (!request.createdAt || request.kind || request.invoiceNo || options.receipts.load(request.requestNo))
        throw new InvoiceError("invoice_retry_unconfirmed", 409, "invoice receipt or date conflict");
      const day = salesDay(request.createdAt);
      const basic = credentials.plan === "6";
      let accounted = { count: 0, net: 0n, tax: 0n };
      if (basic) {
        // The basic plan has no per-application lookup. Check the entire seller's
        // sales window, including any late issuance under a normalized buyer name.
        // Reuse the console's short-lived login check during review. The issue
        // service performs a fresh authorization before reserving the next attempt.
        const login = await client.loginStatus();
        if (login.code !== 200) throw new InvoiceError("invoice_not_authorized", 409, "seller session unavailable");
        const through = salesDay((options.clock ?? Date.now)());
        accounted = await otherBlueSales(request, day, through);
      } else {
        const seller = await client.sellerInfo();
        if (seller.code === 403) throw new InvoiceError("invoice_lookup_denied", 403, "taxpayer lookup unavailable");
        if (seller.code !== 200) throw new InvoiceError("invoice_provider_unavailable", 503, "taxpayer lookup failed");
        const profile = faPiaoFields(seller.fields.data);
        if (profile.nsrsbh !== credentials.sellerTaxId || profile.nsrmc !== credentials.sellerName || profile.qdbz !== "Y" ||
            (request.profile.taxRateBps === 100 && String(profile.nsrxz) !== "2"))
          throw new InvoiceError("invoice_taxpayer_unconfirmed", 409, "taxpayer eligibility unconfirmed");
        const original = await client.salesInvoice(request.applicationNo);
        if (original.code === 403) throw new InvoiceError("invoice_lookup_denied", 403, "application lookup unavailable");
        if (!missingApplication(original.code, original.fields))
          throw new InvoiceError("invoice_retry_unconfirmed", 409, "original application requires review");
      }
      const sales = await client.salesCount(day, day, request.buyer.title);
      if (!emptySales(sales)) throw new InvoiceError("invoice_retry_unconfirmed", 409, "sales lookup inconclusive");
      const credit = await client.creditLine();
      if (credit.code !== 200) throw new InvoiceError("invoice_provider_unavailable", 503, "credit lookup failed");
      const totals = faPiaoFields(credit.fields.data);
      if (String(totals.kjlpzs) !== String(accounted.count) || decimalCents(totals.fphjje) !== accounted.net ||
          decimalCents(totals.fpejse) !== accounted.tax ||
          decimalCents(totals.sysxed) < BigInt(request.amountCents))
        throw new InvoiceError("invoice_retry_unconfirmed", 409, "blue invoice totals require review");
      return basic ? "sales_and_credit" : "application_and_seller";
    },
    async reviewInvoice(request, number) {
      requireBinding(request);
      if (!invoiceNumber(number)) throw new FaPiaoError("invalid_invoice_number", "UNKNOWN");
      return verify(request, number);
    },
    async authorize(profile) {
      const identity = { subMchId: profile.subMchId, billingPersonIds: matches(profile) ? [credentials.username] : [] };
      if (!matches(profile)) return { ...identity, authorized: false, reason: "invoice_provider_mismatch" };
      const login = await client.checkLogin();
      return { ...identity, authorized: login.code === 200, ...(login.code === 200 ? {} : { reason: providerError(login.code, login.fields) }) };
    },
    async checkStatus(profile) {
      const identity = { subMchId: profile.subMchId, billingPersonIds: matches(profile) ? [credentials.username] : [] };
      if (!matches(profile)) return { ...identity, authorized: false, reason: "invoice_provider_mismatch" };
      const login = await client.loginStatus();
      return { ...identity, authorized: login.code === 200, ...(login.code === 200 ? {} : { reason: providerError(login.code, login.fields) }) };
    },
    async startFaceAuth() {
      const session = await client.faceAuthImage();
      return { rzid: session.rzid, source: session.source, qrData: session.qrData };
    },
    async checkFaceAuth(rzid) {
      const status = await client.faceAuthState(rzid);
      return { rzid: status.rzid, status: status.state };
    },
    async issue(request) {
      if (!options.allowIssue) throw new FaPiaoError("issuance_disabled", "NOT_SUBMITTED");
      try {
        requireBinding(request);
        if (request.kind === "platform-fee" && (!credentials.platformFees?.enabled || credentials.platformFees.validUntil <= (options.clock ?? Date.now)()
            || request.profile.itemName !== credentials.platformFees.itemName || request.profile.taxCode !== credentials.platformFees.taxCode
            || request.profile.taxRateBps !== credentials.platformFees.taxRateBps)) throw new FaPiaoError("fee_invoicing_disabled", "NOT_SUBMITTED");
        if (!credentials.sellerAddressPhone || !credentials.sellerBankAccount || request.profile.taxRateBps === 0 || !["wxpay", "alipay", "balance"].includes(request.paymentType))
          throw new FaPiaoError("incomplete_seller", "NOT_SUBMITTED");
      } catch { return { status: "FAILED", errorCode: "invoice_not_submitted" }; }
      const prior = options.receipts.load(request.requestNo);
      if (prior) return verify(request, prior);
      const amount = invoiceAmounts(request.amountCents, request.profile.taxRateBps);
      const reply = await client.issueBlue({
        fpqqlsh: request.applicationNo, fplxdm: "82", kplx: "0", xhdwsbh: credentials.sellerTaxId,
        xhdwmc: credentials.sellerName, xhdwdzdh: credentials.sellerAddressPhone, xhdwyhzh: credentials.sellerBankAccount,
        ghdwmc: request.buyer.title, ...(request.buyer.taxId ? { ghdwsbh: request.buyer.taxId } : {}),
        gfzrrbs: request.buyer.type === "INDIVIDUAL" ? "Y" : "N",
        zsfs: "0", hjje: amount.net, hjse: amount.tax, jshj: amount.gross,
        ...(request.kind === "platform-fee" && request.profile.taxRateBps === 300 ? { slsm: "2" } : {}),
        fyxm: [{ fphxz: "0", spmc: invoiceLineName(request.profile), spbm: request.profile.taxCode,
          dw: "项", spsl: "1", dj: amount.net, je: amount.net, se: amount.tax, sl: amount.rate, hsbz: "0" }],
      });
      if (reply.code !== 200) {
        console.warn("invoice_issue_result", reply.code, issueDiagnostic(reply.fields, request, credentials));
        return { status: "UNKNOWN", errorCode: providerError(reply.code, reply.fields) };
      }
      const receipt = faPiaoFields(reply.fields.data).Fphm;
      if (!invoiceNumber(receipt)) return { status: "UNKNOWN", errorCode: "fapiao_reconcile_required" };
      // Keep the number before checking its identity; a failed check can be recovered after a restart.
      options.receipts.save(request.requestNo, receipt);
      return verify(request, receipt);
    },
    async query(request, signal) {
      requireBinding(request);
      const number = options.receipts.load(request.requestNo) ?? request.invoiceNo;
      if (!number) return recoverReceipt(request, signal);
      if (!invoiceNumber(number)) throw new FaPiaoError("invalid_invoice_number", "UNKNOWN");
      return verify(request, number, signal);
    },
    async download(request) {
      requireBinding(request);
      const number = options.receipts.load(request.requestNo) ?? request.invoiceNo;
      if (!number || (await verify(request, number)).status !== "ISSUED") throw new FaPiaoError("invoice_unverified", "UNKNOWN");
      const reply = await client.invoiceFiles(number);
      if (reply.code !== 200) throw new FaPiaoError(providerError(reply.code, reply.fields), "NOT_SUBMITTED");
      const files = faPiaoFields(reply.fields.data);
      if (typeof files.pdfUrl !== "string") throw new FaPiaoError("invalid_download", "UNKNOWN");
      const url = new URL(files.pdfUrl);
      if (url.protocol !== "https:" || url.username || url.password || url.hash || (url.port && !isShanghaiInvoicePdf(url, number)) || url.hostname === "localhost"
          || /^\d+(?:\.\d+){3}$/.test(url.hostname) || url.hostname.includes(":")) throw new FaPiaoError("invalid_download", "UNKNOWN");
      return { downloadUrl: url.href };
    },
    async invite(profile) {
      if (!matches(profile)) throw new FaPiaoError("invoice_provider_mismatch", "NOT_SUBMITTED");
      return { url: "https://open.fa-piao.com/tax/merchant" };
    },
  };
}

function money(cents: bigint): string { return `${cents / 100n}.${String(cents % 100n).padStart(2, "0")}`; }
function decimalCents(value: unknown): bigint {
  const text = typeof value === "number" ? String(value) : value;
  if (typeof text !== "string" || !/^(0|[1-9]\d{0,14})(\.\d{1,2})?$/.test(text)) throw new FaPiaoError("invalid_invoice_amount", "UNKNOWN");
  const [whole, fraction = ""] = text.split(".");
  return BigInt(whole!) * 100n + BigInt(fraction.padEnd(2, "0"));
}
