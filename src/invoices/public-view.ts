import type { InvoiceAccess, InvoiceProvider, PublicInvoice, StoredInvoiceProfile } from "./model.ts";

type InvoiceRole = InvoiceAccess["role"];
export type PublicInvoiceProvider = "wechat" | "platform" | "fa-piao";
export type PublicInvoiceProfile =
  | (Omit<StoredInvoiceProfile, "provider"> & { provider: Exclude<PublicInvoiceProvider, "platform"> | undefined })
  | (Omit<StoredInvoiceProfile, "provider" | "subMchId" | "billingPersonId"> & { provider: "platform" });

const providerErrors: Readonly<Record<string, string>> = {
  fapiao_service_expired: "invoice_service_expired",
  fapiao_sms_required: "invoice_not_authorized",
  fapiao_face_required: "invoice_not_authorized",
  fapiao_authorization_expired: "invoice_not_authorized",
  fapiao_reconcile_required: "invoice_reconcile_required",
  fapiao_sales_empty: "invoice_sales_empty",
  fapiao_no_match: "invoice_reconcile_required",
  fapiao_sales_manual: "invoice_reconcile_required",
  fapiao_sales_denied: "invoice_reconcile_required",
};
const providerMessages: Readonly<Record<string, string>> = {
  invoice_permanent_access: "本商户已获永久开票资格，无需购买年服务。",
  invoice_service_expired: "平台开票服务有效期正在核对，请联系平台管理员处理。",
  invoice_not_authorized: "平台开票授权正在核对，请联系平台管理员处理，购方资料无需重复填写。",
  invoice_reconcile_required: "平台正在核对原开票申请，请联系平台管理员处理；请勿重复申请。",
  invoice_provider_unavailable: "平台开票状态需要核对，请联系平台管理员处理并保留原申请。",
};

export function invoiceProviderView(kind: InvoiceProvider["kind"], role: InvoiceRole = "owner"): PublicInvoiceProvider {
  return kind === "fa-piao" && role !== "admin" ? "platform" : kind ?? "wechat";
}

export function invoiceProfileView(profile: StoredInvoiceProfile | null, role: InvoiceRole = "owner"): PublicInvoiceProfile | null {
  if (!profile) return null;
  if (profile.provider === "fa-piao" && role !== "admin") return {
    provider: "platform", sellerName: profile.sellerName, sellerTaxId: profile.sellerTaxId,
    itemName: profile.itemName, taxCode: profile.taxCode, taxRateBps: profile.taxRateBps,
    enabled: profile.enabled, authorized: profile.authorized,
    authorizationCheckedAt: profile.authorizationCheckedAt, version: profile.version,
  };
  return { ...profile, provider: profile.provider };
}

export function invoiceErrorCode(code: string, role?: InvoiceRole): string;
export function invoiceErrorCode(code: string | null, role?: InvoiceRole): string | null;
export function invoiceErrorCode(code: string | null, role: InvoiceRole = "owner"): string | null {
  if (!code?.startsWith("fapiao_") || role === "admin") return code;
  return providerErrors[code] ?? "invoice_provider_unavailable";
}

export function invoiceErrorView(code: string, message: string, role: InvoiceRole = "owner") {
  const publicCode = invoiceErrorCode(code, role);
  return { code: publicCode, error: publicCode === code ? message : providerMessages[publicCode]! };
}

export function invoiceView<T extends Pick<PublicInvoice, "errorCode">>(invoice: T, role: InvoiceRole = "owner") {
  return { ...invoice, errorCode: invoiceErrorCode(invoice.errorCode, role) };
}

export function invoiceProviderStateView<T extends { code: string | null }>(state: T | null, role: InvoiceRole = "owner") {
  return state ? { ...state, code: invoiceErrorCode(state.code, role) } : null;
}
