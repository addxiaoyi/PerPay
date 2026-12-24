import { Hono } from "hono";
import { z, ZodError } from "zod";
import type { AppDatabase } from "../database/database.ts";
import { authenticateMainOrder, readBoundedBody } from "../epay-compat/main-order-auth.ts";
import { MerchantAccessError } from "../epay-compat/merchant-access.ts";
import { parseStrictJson } from "../http/strict-json.ts";
import { InvoiceError, invoiceRequestInput, verifiedAuthorization, type InvoiceAccess, type InvoiceProvider } from "./model.ts";
import { createInvoiceService } from "./service.ts";
import { BalanceConflict, InsufficientBalance, BalanceUnavailable } from "../epay-compat/live-balance.ts";
import { purchaseInvoiceSubscription, subscriptionSession, invoiceSubscriptionInput } from "./subscription.ts";
import { invoiceRow, latestInvoice, publicInvoice, requireInvoiceAccess, storedProfile } from "./store.ts";
import { createInvoiceFiles } from "./files.ts";
import { invoiceErrorView, invoiceView } from "./public-view.ts";

const MAX_BODY_BYTES = 8192;
const MAX_CLOCK_SKEW_SECONDS = 300;
const merchantId = z.string().regex(/^[A-Za-z0-9_-]{1,80}$/);
const createCommand = z.object({ operation: z.literal("starpay.invoice.create.v1"), merchantId, application: invoiceRequestInput }).strict();
const queryCommand = z.object({ operation: z.literal("starpay.invoice.query.v1"), merchantId, invoiceId: z.uuid() }).strict();
const filesCommand = z.object({ operation: z.literal("starpay.invoice.files.v1"), merchantId, invoiceId: z.uuid() }).strict();
const refreshCommand = z.object({ operation: z.literal("starpay.invoice.refresh.v1"), merchantId, invoiceId: z.uuid() }).strict();
const readinessCommand = z.object({ operation: z.literal("starpay.invoice.readiness.v1"), merchantId }).strict();
const subscriptionCommand = z.object({ operation: z.literal("starpay.invoice.subscription.query.v1"), merchantId }).strict();
const subscriptionPurchaseCommand = z.object({ operation: z.literal("starpay.invoice.subscription.purchase.v1"), merchantId,
  confirmation: z.literal("BUY_100_CNY_365_DAYS"), subscription: invoiceSubscriptionInput }).strict();

export type InvoiceAutomationOptions = {
  database: Pick<AppDatabase, "read" | "write" | "instanceId">;
  masterKey: Uint8Array;
  identityOrigin: string;
  publicOrigin: string;
  basePath?: string;
  bridgeSecret?: string | undefined;
  send?: typeof fetch;
  clock?: () => number;
  enabled: boolean | (() => boolean);
  globalIssuanceEnabled?: boolean;
  provider?: InvoiceProvider | undefined;
  onError?: (code: string) => void;
  allowedMainMerchantIds?: readonly string[] | undefined;
  permanentInvoiceMerchantIds?: readonly string[] | undefined;
};

const unconfigured = async (): Promise<never> => { throw new InvoiceError("invoice_unconfigured", 503, "invoice provider is not configured"); };
const unavailableProvider: InvoiceProvider = { authorize: unconfigured, issue: unconfigured, query: unconfigured, download: unconfigured, invite: unconfigured };
const automationErrorMessages: Readonly<Record<string, string>> = {
  invoice_profile_unavailable: "平台尚未完成统一销方档案处理，请由平台管理员处理；商户只需填写购方资料。",
  invoice_not_authorized: "平台开票授权尚未核实，请由平台管理员处理；商户无需配置销方或重复授权。",
  invoice_subscription_required: "请先由商户明确确认购买100元/365天开票服务；平台不会自动扣费。",
};

export function createInvoiceAutomationRoutes(options: InvoiceAutomationOptions) {
  const app = new Hono(), clock = options.clock ?? Date.now;
  const enabled = () => options.provider?.issuanceEnabled !== false
    && (typeof options.enabled === "function" ? options.enabled() : options.enabled);
  const canIssueFor = (access: InvoiceAccess) => enabled()
    && (options.globalIssuanceEnabled === true || options.permanentInvoiceMerchantIds?.includes(access.merchantId) === true);
  const service = createInvoiceService({ database: options.database, provider: options.provider ?? unavailableProvider, clock, canIssue: canIssueFor,
    ...(options.permanentInvoiceMerchantIds ? { permanentInvoiceMerchantIds: options.permanentInvoiceMerchantIds } : {}) });
  const files = createInvoiceFiles(options);
  const permanentSellerAccess = (access: InvoiceAccess) => options.permanentInvoiceMerchantIds?.includes(access.merchantId) === true;
  const sellerCanIssue = (access: InvoiceAccess) => options.database.read(sql => {
    const profile = storedProfile(sql, access.epayMerchantId);
    return Boolean(profile?.enabled && profile.authorized && (!options.provider?.kind || (profile.provider ?? "wechat") === options.provider.kind));
  });

  app.use("*", async (context, next) => {
    context.header("Cache-Control", "no-store");
    context.header("Referrer-Policy", "no-referrer");
    await next();
  });
  app.onError((error, context) => {
    if (error instanceof MerchantAccessError) return context.json({ ok: false, code: error.code, error: "请检查商户接口签名和商户权限。" },
      error.code === "unauthenticated" ? 401 : error.code === "unavailable" ? 503 : 403);
    if (error instanceof InsufficientBalance) return context.json({ ok: false, code: "insufficient_balance", error: "开票年费需要100元商户可用余额。" }, 409);
    if (error instanceof BalanceConflict) return context.json({ ok: false, code: "subscription_conflict", error: "余额或服务期限已变化，请刷新后确认。" }, 409);
    if (error instanceof BalanceUnavailable) return context.json({ ok: false, code: "balance_unavailable", error: "商户余额账务暂不可用，未扣费。" }, 503);
    if (error instanceof ZodError) return context.json({ ok: false, code: "invoice_invalid", error: "请检查开票操作、订单和购方资料。" }, 400);
    if (error instanceof InvoiceError) return context.json({ ok: false,
      ...invoiceErrorView(error.code, automationErrorMessages[error.code] ?? (error.code === "invoice_preopen_confirmation_required"
        ? "订单销方档案尚未启用或授权；如仍要预先购买，请显式确认预开通。" : "开票操作未完成，请核对配置和原申请状态。")) }, error.status);
    if (options.onError) options.onError("invoice_automation_failed");
    else console.error("invoice automation failed", { errorType: error.name });
    return context.json({ ok: false, code: "invoice_unavailable", error: "开票服务暂不可用，请查询原申请。" }, 503);
  });

  async function authenticate<T extends { merchantId: string }>(request: Request, schema: z.ZodType<T>): Promise<{ access: InvoiceAccess; command: T }> {
    if (!enabled()) throw new InvoiceError("invoice_disabled", 503, "invoice automation is disabled");
    if (!options.provider) throw new InvoiceError("invoice_unconfigured", 503, "invoice provider is not configured");
    if (!/^application\/json(?:;|$)/i.test(request.headers.get("content-type") ?? ""))
      throw new InvoiceError("invoice_invalid", 400, "expected JSON");
    let raw: string, input: unknown;
    try {
      const bytes = await readBoundedBody(request.body, MAX_BODY_BYTES);
      raw = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
      input = parseStrictJson(bytes);
    } catch { throw new InvoiceError("invoice_invalid", 400, "invalid invoice automation body"); }
    const command = schema.parse(input);
    const timestamp = request.headers.get("x-lightpay-timestamp") ?? "";
    const apiId = request.headers.get("x-lightpay-api-id") ?? "";
    const signature = request.headers.get("x-lightpay-signature") ?? "";
    const now = clock();
    if (!Number.isSafeInteger(now) || now < 0) throw new Error("invalid invoice automation clock");
    if (!/^[A-Za-z0-9_-]{1,80}$/.test(apiId) || !/^\d{10,11}$/.test(timestamp) || !/^sha256=[a-f0-9]{64}$/.test(signature)
        || Math.abs(Math.floor(now / 1000) - Number(timestamp)) > MAX_CLOCK_SKEW_SECONDS)
      throw new MerchantAccessError("unauthenticated");
    // A signed purpose and merchant prevent a valid payment signature from authorizing invoicing.
    const identity = await authenticateMainOrder(options, request, raw);
    if (identity.merchantId !== command.merchantId || !options.allowedMainMerchantIds?.includes(identity.merchantId)) throw new MerchantAccessError("forbidden");
    if (!enabled()) throw new InvoiceError("invoice_disabled", 503, "invoice automation was disabled during authentication");
    return { command, access: { merchantId: identity.merchantId, mainApiId: identity.apiId, epayMerchantId: identity.epayMerchantId,
      role: "owner", userId: `api:${identity.apiId}` } };
  }

  app.post("/subscription", async context => {
    const { access } = await authenticate(context.req.raw, subscriptionCommand);
    const session = subscriptionSession(options.database, access, clock());
    const permanentInvoiceAccess = options.permanentInvoiceMerchantIds?.includes(access.merchantId) === true;
    return context.json({ ok: true, data: { merchantId: access.merchantId, ...session, permanentInvoiceAccess, subscriptionRequired: !permanentInvoiceAccess } });
  });
  app.post("/subscription/purchase", async context => {
    const { access, command } = await authenticate(context.req.raw, subscriptionPurchaseCommand);
    if (permanentSellerAccess(access)) throw new InvoiceError("invoice_permanent_access", 409, "merchant has permanent invoice access");
    const prior = options.database.read(sql => sql.prepare("SELECT 1 FROM epay_invoice_subscription_receipts WHERE merchant_id=? AND request_id=?")
      .get(access.epayMerchantId, command.subscription.requestId));
    if (!prior) {
      if (!permanentSellerAccess(access) && !sellerCanIssue(access) && !command.subscription.acknowledgePendingIssuance)
        throw new InvoiceError("invoice_preopen_confirmation_required", 409, "order seller profile is not ready for issuance");
      const platformFees = options.provider?.platformFees;
      if (!platformFees || platformFees.enabled !== true || platformFees.validUntil <= clock() || !options.provider?.checkStatus)
        throw new InvoiceError("invoice_provider_unavailable", 503, "annual invoice service is unavailable; no fee was deducted");
      let status;
      try { status = await options.provider.checkStatus(platformFees.profile); }
      catch { throw new InvoiceError("invoice_provider_unavailable", 503, "annual invoice service authorization is unavailable; no fee was deducted"); }
      if (!verifiedAuthorization(platformFees.profile, status))
        throw new InvoiceError("invoice_not_authorized", 503, "annual invoice service is not authorized; no fee was deducted");
    }
    if (!enabled()) throw new InvoiceError("invoice_disabled", 503, "invoicing became unavailable before purchase");
    if (!prior && !permanentSellerAccess(access) && !sellerCanIssue(access) && !command.subscription.acknowledgePendingIssuance)
      throw new InvoiceError("invoice_preopen_confirmation_required", 409, "order seller profile is not ready for issuance");
    return context.json({ ok: true, data: { merchantId: access.merchantId,
      ...purchaseInvoiceSubscription(options.database, access, command.subscription, clock()) } });
  });

  // The signed client pins the initial UUID and request ID. A reviewed retry
  // has its own ledger row, but the original application still owns delivery.
  function resolveApplication(access: InvoiceAccess, id: string) {
    return options.database.read(sql => {
      requireInvoiceAccess(sql, access);
      const first = invoiceRow(sql, id, access.epayMerchantId);
      if (first.kind || first.status !== "FAILED" || first.error_code !== "invoice_unissued_confirmed")
        return { original: publicInvoice(first), current: publicInvoice(first) };
      const latest = latestInvoice(sql, first.merchant_id, first.trade_no);
      if (!latest || latest.application_no !== first.application_no || latest.attempt <= first.attempt ||
          latest.amount_cents !== first.amount_cents || latest.provider_trade_no !== first.provider_trade_no ||
          latest.buyer_type !== first.buyer_type || latest.title !== first.title || latest.tax_id !== first.tax_id ||
          latest.email !== first.email || latest.profile_json !== first.profile_json)
        throw new InvoiceError("invoice_request_conflict", 409, "reviewed application identity changed");
      return { original: publicInvoice(first), current: publicInvoice(latest) };
    });
  }

  async function applicationStatus(access: InvoiceAccess, id: string, refresh: boolean) {
    const { original, current } = resolveApplication(access, id);
    const awaitingReview = current.status === "UNKNOWN" && ["fapiao_sales_empty", "fapiao_sales_manual",
      "fapiao_sales_denied", "fapiao_no_match"].includes(current.errorCode ?? "");
    const observed = refresh && !awaitingReview ? await service.refresh(access, current.id) : current;
    return invoiceView({ ...observed, id: original.id, requestId: original.requestId });
  }

  app.post("/applications", async context => {
    const { access, command } = await authenticate(context.req.raw, createCommand);
    const created = await service.createAndIssue(access, command.application);
    const invoice = await applicationStatus(access, created.id, false);
    return context.json({ ok: true, data: { merchantId: access.merchantId, invoice } }, ["UNKNOWN", "PROCESSING"].includes(invoice.status) ? 202 : 200);
  });
  app.post("/query", async context => {
    const { access, command } = await authenticate(context.req.raw, queryCommand);
    return context.json({ ok: true, data: { merchantId: access.merchantId, invoice: await applicationStatus(access, command.invoiceId, false) } });
  });
  app.post("/refresh", async context => {
    const { access, command } = await authenticate(context.req.raw, refreshCommand);
    return context.json({ ok: true, data: { merchantId: access.merchantId, invoice: await applicationStatus(access, command.invoiceId, true) } });
  });
  app.post("/readiness", async context => {
    const { access } = await authenticate(context.req.raw, readinessCommand);
    const profile = service.getProfile(access);
    const subscription = subscriptionSession(options.database, access, clock()).subscription;
    const permanentInvoiceAccess = permanentSellerAccess(access);
    const subscriptionRequired = options.provider?.kind === "fa-piao" && !permanentInvoiceAccess;
    const hasAccess = canIssueFor(access) && (!subscriptionRequired || subscription.active);
    const current = await service.sellerReadiness(profile, hasAccess);
    if (current.reason === "invoice_provider_unavailable") {
      throw new InvoiceError(current.reason, 503, "invoice authorization could not be checked");
    }
    const authorized = current.profile?.authorized ?? false;
    return context.json({ ok: true, data: { merchantId: access.merchantId, enabled: enabled(),
      sellerConfigured: Boolean(profile), sellerEnabled: profile?.enabled ?? false, authorized,
      permanentInvoiceAccess, subscriptionRequired, subscription,
      canRequest: hasAccess && enabled() && Boolean(profile?.enabled && authorized),
      seller: profile ? { name: profile.sellerName, itemName: profile.itemName, taxCode: profile.taxCode, taxRateBps: profile.taxRateBps } : null } });
  });
  app.post("/files", async context => {
    const { access, command } = await authenticate(context.req.raw, filesCommand);
    const { current } = resolveApplication(access, command.invoiceId);
    const source = await service.download(access, current.id);
    const basePath = options.basePath === "/" ? "" : options.basePath ?? "";
    const path = `${basePath}/epay${new URL(context.req.url).pathname}`;
    return context.json({ ok: true, data: { merchantId: access.merchantId, url: files.issue(source, command.invoiceId, path) } });
  });
  app.get("/files/:token", context => files.download(context.req.param("token"), context.req.raw.signal));
  return app;
}
