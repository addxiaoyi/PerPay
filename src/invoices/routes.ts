import { Hono } from "hono";
import QRCode from "qrcode";
import { z, ZodError } from "zod";
import type { AppDatabase } from "../database/database.ts";
import { MerchantAccessError } from "../epay-compat/merchant-access.ts";
import { merchantMutationAuth, type MerchantMutationOptions } from "../epay-compat/merchant-mutation-auth.ts";
import { readBoundedBody } from "../epay-compat/main-order-auth.ts";
import { parseStrictJson } from "../http/strict-json.ts";
import { InvoiceError, type InvoiceAccess, type InvoiceProvider } from "./model.ts";
import { createInvoiceService } from "./service.ts";
import { createInvoiceReconciliation } from "./reconciliation.ts";
import { readInvoiceSubscription } from "./subscription.ts";
import { createInvoiceFiles } from "./files.ts";
import { STATUS_REUSE_MS } from "./fa-piao-client.ts";
import { invoiceErrorCode, invoiceErrorView, invoiceProfileView, invoiceProviderView, invoiceView } from "./public-view.ts";

export type InvoiceRouteOptions = MerchantMutationOptions & {
  database: Pick<AppDatabase, "read" | "write" | "instanceId">;
  enabled: boolean;
  globalIssuanceEnabled?: boolean;
  autoSyncEnabled?: boolean;
  permanentInvoiceMerchantIds?: readonly string[];
  provider?: InvoiceProvider | undefined;
};

const messages: Record<string, string> = {
  invoice_login_busy: "正在处理登录请求，请稍后再试。重新发送验证码需间隔 60 秒。",
  invoice_login_invalid: "请核对开票员密码和验证信息。",
  invoice_login_expired: "登录验证已过期，请重新发起登录。",
  invoice_reconcile_conflict: "核对已过期、申请状态已变化或发票号已被使用，请重新预览。",
  invoice_reconcile_unverified: "无法核实原发票，请检查发票号、销购双方、金额、税目和税率；没有保存回填。",
  invoice_reconcile_unavailable: "当前开票平台不支持原发票核对。",
  invoice_unconfigured: "平台尚未配置电子发票服务商。",
  invoice_provider_mismatch: "开票主体配置与当前服务商不一致，请联系管理员核对。",
  invoice_disabled: "当前商户开票服务尚未启用，请联系平台管理员核对开票资料。",
  invoice_not_authorized: "平台开票授权正在核对，请联系平台管理员处理，购方资料无需重复填写。",
  invoice_provider_unavailable: "开票平台暂时无法确认结果，请查询原申请。",
  invoice_profile_conflict: "开票资料已变化，请刷新后重新保存。",
  invoice_request_conflict: "该订单已存在开票申请，请查询原申请。",
  invoice_buyer_conflict: "同一开票申请重试时不能修改购方类型、抬头、税号或邮箱，请恢复原资料。",
  invoice_order_unavailable: "订单尚未确认支付、正在退款或不属于当前商户。",
  invoice_payment_unsupported: "当前开票渠道不支持此订单的支付方式。",
  invoice_seller_conflict: "该微信商户号已绑定其他 StarPAY 商户。",
  invoice_not_found: "未找到当前商户的开票记录。",
  invoice_not_issued: "发票尚未开具完成，暂时无法下载。",
  invoice_file_expired: "下载链接已过期，请重新获取发票文件。",
  invoice_file_unavailable: "平台发票文件暂不可用，请稍后重新获取。",
  invoice_payment_merchant_mismatch: "原订单的微信收款商户与开票主体不一致，不能以当前商户开具。",
  invoice_profile_unavailable: "平台尚未为当前商户配置并启用开票主体，请联系平台管理员处理。",
  invoice_subscription_required: "请先开通100元/365天的年度开票服务，再提交新的发票申请；已有申请仍可查询和下载。",
  invoice_order_unconfirmed: "订单尚未确认支付成功，或不属于当前商户。",
  invoice_refund_conflict: "订单已退款或正在退款，不能提交开票。",
  invoice_legacy_conflict: "订单已有历史发票或申请，请核对原记录。",
  invoice_retry_limit: "该订单已达到五次申请上限，请核查原申请及失败原因。",
  invoice_retry_unconfirmed: "尚未确认上次开票失败，请先查询原申请，暂时不能补开。",
  invoice_lookup_denied: "无法读取纳税人信息或销项明细，请核对企业授权。",
  invoice_taxpayer_unconfirmed: "销方身份、数电资格或小规模纳税人身份未通过核验，请核对企业资料。",
};

const missingInvoice = z.object({ applicationNo: z.string().regex(/^[a-f0-9]{32}$/) }).strict();
const retryInvoice = missingInvoice.extend({
  evidenceRef: z.string().trim().min(6).max(240).regex(/^[^\x00-\x1f\x7f]+$/),
  unissuedConfirmed: z.literal(true),
}).strict();

function unavailable(): never {
  throw new InvoiceError("invoice_unconfigured", 503, "invoice provider is not configured");
}
const unavailableProvider: InvoiceProvider = {
  authorize: async () => unavailable(), issue: async () => unavailable(), query: async () => unavailable(),
  download: async () => unavailable(), invite: async () => unavailable(),
};
const faceAuthStatusInput = z.object({ rzid: z.string().regex(/^[A-Za-z0-9_-]{16,128}$/) }).strict();

export function createInvoiceRoutes(options: InvoiceRouteOptions) {
  const app = new Hono();
  const auth = merchantMutationAuth(options, "invoice");
  const roles = new WeakMap<Request, InvoiceAccess["role"]>();
  const authenticate = async (request: Request, write: boolean) => {
    const session = await auth.authenticate(request, write);
    roles.set(request, session.access.role);
    return session;
  };

  const logTaxLoginStateFailure = (error: unknown) => {
    const knownMessage = error instanceof Error && [
      "invalid tax login storage",
      "invalid tax login record",
      "runtime secret epay:config:fa-piao:tax-login could not be decrypted",
      "runtime secret epay:config:fa-piao:face could not be decrypted",
    ].includes(error.message) ? error.message : undefined;
    const errorCode = typeof error === "object" && error !== null && "code" in error && typeof error.code === "string"
      && /^[A-Z0-9_-]{1,64}$/.test(error.code) ? error.code : undefined;
    console.error("tax login state unavailable", { errorType: error instanceof Error ? error.name : "unknown",
      ...(knownMessage ? { reason: knownMessage } : {}), ...(errorCode ? { errorCode } : {}) });
  };
  const service = createInvoiceService({ database: options.database, provider: options.provider ?? unavailableProvider,
    ...(options.permanentInvoiceMerchantIds ? { permanentInvoiceMerchantIds: options.permanentInvoiceMerchantIds } : {}),
    canIssue: access => options.enabled && (options.globalIssuanceEnabled !== false || options.permanentInvoiceMerchantIds?.includes(access.merchantId) === true),
    ...(options.clock ? { clock: options.clock } : {}) });
  const files = createInvoiceFiles(options);
  const providerConfigured = Boolean(options.provider);
  const reconciliation = options.provider ? createInvoiceReconciliation({ ...options, provider: options.provider }) : null;
  app.use("*", async (context, next) => {
    context.header("Cache-Control", "no-store");
    context.header("Referrer-Policy", "no-referrer");
    await next();
  });
  app.onError((error, context) => {
    if (error instanceof MerchantAccessError) return context.json({ ok: false, code: error.code, error: "请检查当前商户权限和登录状态。" },
      error.code === "unauthenticated" ? 401 : error.code === "unavailable" ? 503 : 403);
    if (error instanceof ZodError) return context.json({ ok: false, code: "invoice_invalid", error: "请核对开票资料、税号、税目和税率。" }, 400);
    if (error instanceof InvoiceError) return context.json({ ok: false,
      ...invoiceErrorView(error.code, messages[error.code] ?? "开票操作未完成，请核对当前商户、订单和申请状态。", roles.get(context.req.raw)) }, error.status);
    const errorCode = typeof error === "object" && error !== null && "code" in error && typeof error.code === "string"
      && /^[A-Z0-9_-]{1,64}$/.test(error.code) ? error.code : undefined;
    console.error("invoice route failed", { path: context.req.path, errorType: error.name, ...(errorCode ? { errorCode } : {}) });
    return context.json({ ok: false, code: "invoice_unavailable", error: "开票服务暂不可用，请查询原申请状态。" }, 503);
  });

  const canPrepare = options.provider?.kind === "fa-piao";
  const clock = options.clock ?? Date.now;
  const canServeInvoices = () => options.enabled;
  const canIssueFor = (merchantId: string) => options.enabled
    && (options.globalIssuanceEnabled !== false || options.permanentInvoiceMerchantIds?.includes(merchantId) === true);
  const supportsReconcile = canPrepare && Boolean(options.provider?.reviewInvoice);
  const authenticateWrite = async (request: Request, requireProvider = true, preparing = false) => {
    const session = await authenticate(request, true);
    if (!["admin", "owner"].includes(session.access.role)) throw new MerchantAccessError("forbidden");
    if (!canServeInvoices() && !(preparing && canPrepare)) throw new InvoiceError("invoice_disabled", 503, "invoice changes are disabled");
    if (requireProvider && !providerConfigured) unavailable();
    return session;
  };
  const body = async (request: Request) => {
    if (!/^application\/json(?:;|$)/i.test(request.headers.get("content-type") ?? ""))
      throw new InvoiceError("invoice_invalid", 400, "expected JSON");
    try { return parseStrictJson(await readBoundedBody(request.body, 8192)); }
    catch { throw new InvoiceError("invoice_invalid", 400, "invalid invoice request body"); }
  };

  app.get("/session", async context => {
    const { access, cookie } = await authenticate(context.req.raw, false);
    const profile = service.getProfile(access);
    const permanentInvoiceAccess = options.permanentInvoiceMerchantIds?.includes(access.merchantId) === true;
    const canWrite = canServeInvoices() && canIssueFor(access.merchantId) && ["owner", "admin"].includes(access.role);
    const canConfigure = (canServeInvoices() || canPrepare) && access.role === "admin";
    const canReconcile = supportsReconcile && access.role === "admin";
    const subscriptionRequired = !permanentInvoiceAccess && (options.provider?.kind === "fa-piao" || profile?.provider === "fa-piao");
    const subscription = subscriptionRequired ? options.database.read(sql => readInvoiceSubscription(sql, access.epayMerchantId, (options.clock ?? Date.now)())) : null;
    const hasAccess = canWrite && providerConfigured && (!subscriptionRequired || subscription?.active === true);
    const current = profile?.provider === "fa-piao" && !hasAccess
      ? { profile, reason: subscriptionRequired && !subscription?.active ? "invoice_subscription_required" : null }
      : await service.sellerReadiness(profile, hasAccess);
    let taxLogin: ReturnType<NonNullable<InvoiceProvider["taxLogin"]>["state"]> | undefined;
    let taxLoginStateAvailable: boolean | undefined;
    if (canConfigure && hasAccess && options.provider?.taxLogin) {
      try {
        taxLogin = options.provider.taxLogin.state(access);
        taxLoginStateAvailable = true;
      } catch (error) {
        taxLoginStateAvailable = false;
        logTaxLoginStateFailure(error);
      }
    }
    const canRequest = hasAccess && Boolean(current.profile?.enabled && current.profile.authorized);
    // A successful face scan explains a pending status, but never grants invoice access.
    const resolved = canRequest || current.reason === "fapiao_sms_required";
    let faceVerifiedAt: number | undefined;
    if (canConfigure && hasAccess && profile?.enabled && options.provider?.taxLogin) {
      try {
        faceVerifiedAt = options.provider.taxLogin.pendingFace(access, resolved);
      } catch (error) {
        taxLoginStateAvailable = false;
        logTaxLoginStateFailure(error);
      }
    }
    const faceRecheckMs = faceVerifiedAt ? Math.max(0, faceVerifiedAt + STATUS_REUSE_MS - clock()) : undefined;
    return context.json({ ok: true, data: { merchantId: access.merchantId, enabled: canWrite, providerConfigured,
      ...(taxLogin ? { taxLogin } : {}),
        ...(taxLoginStateAvailable === undefined ? {} : { taxLoginStateAvailable }),
      providerKind: invoiceProviderView(options.provider?.kind, access.role), profile: invoiceProfileView(current.profile, access.role),
      authorizationIssue: invoiceErrorCode(current.reason, access.role),
      platformFeesConfigured: Boolean(options.provider?.platformFees),
      permanentInvoiceAccess, subscriptionRequired, subscription,
      canConfigure, canReconcile, canRequest, faceVerifiedAt,
      faceRecheckMs,
      csrfToken: canWrite || canConfigure || canReconcile ? auth.issue(cookie, access) : null } });
  });
  app.get("/", async context => {
    const { access } = await authenticate(context.req.raw, false);
    const page = context.req.query("page") ?? "1";
    if (!/^[1-9]\d{0,4}$/.test(page)) throw new InvoiceError("invoice_invalid_page", 400, "invalid invoice page");
    const invoices = service.list(access, Number(page));
    return context.json({ ok: true, data: { merchantId: access.merchantId, ...invoices,
      invoices: invoices.invoices.map(invoice => invoiceView(invoice, access.role)) } });
  });
  app.post("/profile", async context => {
    const { access } = await authenticateWrite(context.req.raw, false, true);
    if (access.role !== "admin") throw new MerchantAccessError("forbidden");
    const input = await body(context.req.raw);
      if (!canServeInvoices() && input && typeof input === "object" && "enabled" in input && input.enabled === true)
      throw new InvoiceError("invoice_disabled", 503, "invoice issuance is disabled");
    if (input && typeof input === "object" && "enabled" in input && input.enabled === true && !providerConfigured) unavailable();
    return context.json({ ok: true, data: { merchantId: access.merchantId, profile: await service.saveProfile(access, input) } });
  });
  app.post("/authorization", async context => {
    const { access } = await authenticateWrite(context.req.raw, true, canPrepare);
    if (options.provider?.kind === "fa-piao" && access.role !== "admin") throw new MerchantAccessError("forbidden");
    return context.json({ ok: true, data: { merchantId: access.merchantId, ...await service.checkAuthorization(access) } });
  });
  app.post("/invite", async context => {
    const { access } = await authenticateWrite(context.req.raw, true, canPrepare);
    if (options.provider?.kind === "fa-piao" && access.role !== "admin") throw new MerchantAccessError("forbidden");
    return context.json({ ok: true, data: { merchantId: access.merchantId, url: await service.invite(access) } });
  });
  app.post("/tax-login", async context => {
    const { access } = await authenticateWrite(context.req.raw);
    if (access.role !== "admin") throw new MerchantAccessError("forbidden");
    const login = options.provider?.taxLogin;
    if (!login || !canIssueFor(access.merchantId)) unavailable();
    const input = await body(context.req.raw);
    const profile = service.getProfile(access);
    if (!profile?.enabled) throw new InvoiceError("invoice_profile_unavailable", 409, "invoice profile is disabled");
    const reply = await login.login(access, profile, input, async () => {
      const checked = await service.checkAuthorization(access);
      return checked.profile.enabled && checked.profile.authorized;
    });
    return context.json({ ok: true, data: { merchantId: access.merchantId, ...reply } });
  });
  app.post("/tax-login/disable", async context => {
    const { access } = await authenticateWrite(context.req.raw, true, true);
    if (access.role !== "admin") throw new MerchantAccessError("forbidden");
    const login = options.provider?.taxLogin;
    if (!login) unavailable();
    z.object({}).strict().parse(await body(context.req.raw));
    login.disable(access);
    return context.json({ ok: true, data: { merchantId: access.merchantId, autoRenew: false } });
  });
  app.post("/face-auth/start", async context => {
    const { access } = await authenticateWrite(context.req.raw, true, true);
    if (options.provider?.kind === "fa-piao" && access.role !== "admin") throw new MerchantAccessError("forbidden");
    if (!options.provider?.startFaceAuth) unavailable();
    try {
      const session = await options.provider.startFaceAuth();
      const qrImage = session.source === "grsds" && session.qrData.startsWith("data:image/")
        ? session.qrData : await QRCode.toDataURL(session.qrData, { errorCorrectionLevel: "M", margin: 2, width: 320 });
      return context.json({ ok: true, data: { merchantId: access.merchantId, rzid: session.rzid, source: session.source, qrImage } });
    } catch (error) {
      if (error instanceof Error && "code" in error && typeof (error as { code?: unknown }).code === "string")
        throw new InvoiceError(String((error as { code: string }).code), 409, "invoice provider authorization requires action");
      throw new InvoiceError("invoice_provider_unavailable", 503, "invoice authorization QR code is unavailable");
    }
  });
  app.post("/face-auth/status", async context => {
    const { access } = await authenticateWrite(context.req.raw, true, true);
    if (options.provider?.kind === "fa-piao" && access.role !== "admin") throw new MerchantAccessError("forbidden");
    if (!options.provider?.checkFaceAuth) unavailable();
    const input = faceAuthStatusInput.parse(await body(context.req.raw));
    try {
      const status = await options.provider.checkFaceAuth(input.rzid);
      if (status.status !== "AUTHORIZED") return context.json({ ok: true, data: { merchantId: access.merchantId, ...status } });
      options.provider.taxLogin?.rememberFace(access);
      const authorization = await service.checkAuthorization(access);
      return context.json({ ok: true, data: { merchantId: access.merchantId, ...status, profile: authorization.profile } });
    } catch (error) {
      if (error instanceof InvoiceError) throw error;
      if (error instanceof Error && "code" in error && typeof (error as { code?: unknown }).code === "string")
        throw new InvoiceError(String((error as { code: string }).code), 409, "invoice provider authorization requires action");
      throw new InvoiceError("invoice_provider_unavailable", 503, "invoice authorization status is unavailable");
    }
  });
  app.post("/applications", async context => {
    const { access } = await authenticateWrite(context.req.raw);
    const invoice = await service.createAndIssue(access, await body(context.req.raw));
    return context.json({ ok: true, data: { merchantId: access.merchantId, invoice: invoiceView(invoice, access.role) } });
  });
  app.post("/:id/refresh", async context => {
    const { access } = await authenticateWrite(context.req.raw);
    return context.json({ ok: true, data: { merchantId: access.merchantId,
      invoice: invoiceView(await service.refresh(access, context.req.param("id")), access.role) } });
  });
  const authenticateReconcile = async (request: Request) => {
    const { access } = await authenticate(request, true);
    if (access.role !== "admin") throw new MerchantAccessError("forbidden");
    if (!supportsReconcile || !reconciliation) throw new InvoiceError("invoice_reconcile_unavailable", 503, "invoice reconciliation unavailable");
    return access;
  };
  app.post("/:id/reconcile/preview", async context => {
    const access = await authenticateReconcile(context.req.raw);
    const review = await reconciliation!.preview(access, context.req.param("id"), await body(context.req.raw));
    return context.json({ ok: true, data: { merchantId: access.merchantId, review } });
  });
  app.post("/:id/reconcile/unissued", async context => {
    const access = await authenticateReconcile(context.req.raw);
    const input = missingInvoice.parse(await body(context.req.raw));
    const { row, method } = await service.reviewMissing(access, context.req.param("id"), input.applicationNo);
    const profile = service.getProfile(access);
    if (!profile) throw new InvoiceError("invoice_profile_unavailable", 409, "seller not found");
    return context.json({ ok: true, data: { merchantId: access.merchantId, applicationNo: row.application_no, amountCents: row.amount_cents,
      method, itemName: profile.itemName, taxRateBps: profile.taxRateBps, title: row.title } });
  });
  app.post("/:id/reconcile/retry", async context => {
    const access = await authenticateReconcile(context.req.raw);
    const input = retryInvoice.parse(await body(context.req.raw));
    const invoice = await service.retryMissing(access, context.req.param("id"), input.applicationNo, input.evidenceRef);
    return context.json({ ok: true, data: { merchantId: access.merchantId, invoice: invoiceView(invoice, access.role) } });
  });
  app.post("/:id/reconcile/confirm", async context => {
    const access = await authenticateReconcile(context.req.raw);
    const invoice = await reconciliation!.confirm(access, context.req.param("id"), await body(context.req.raw));
    return context.json({ ok: true, data: { merchantId: access.merchantId, invoice } });
  });
  app.post("/:id/files", async context => {
    const { access } = await authenticateWrite(context.req.raw);
    const id = context.req.param("id"), source = await service.download(access, id);
    return context.json({ ok: true, data: { merchantId: access.merchantId, url: files.issue(source, id, new URL(context.req.url).pathname) } });
  });
  app.get("/:id/files/:token", context => files.download(context.req.param("token"), context.req.raw.signal, context.req.param("id")));
  return app;
}
