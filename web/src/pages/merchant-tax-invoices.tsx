import { useEffect, useState, type FormEvent, type ReactNode } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { CheckCircle2, Download, RefreshCw } from "lucide-react";
import { merchantRequest, centsText, dateText, MerchantConsoleError, type ConsoleMerchant } from "@/api/merchant-console";
import { ConsolePagination, ConsoleQuery } from "@/components/merchant-console-state";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Checkbox } from "@/components/ui/checkbox";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { Radio } from "@base-ui/react/radio";
import { RadioGroup } from "@base-ui/react/radio-group";
import { InvoiceReconciliation } from "./invoice-reconciliation";
import { MerchantFeeInvoices } from "./merchant-fee-invoices";
import { InvoiceSubscription } from "./invoice-subscription";
import { InvoiceTaxLogin } from "./invoice-tax-login";
import { TaxQrCode } from "@/components/TaxQrCode";

type InvoiceProviderKind = "wechat" | "platform" | "fa-piao";
type InvoiceProfile = {
  provider?: InvoiceProviderKind;
  subMchId?: string; sellerName: string; sellerTaxId: string;
  itemName: string; taxCode: string; taxRateBps: number; enabled: boolean; billingPersonId?: string;
  authorized: boolean; authorizationCheckedAt: number; version: number;
};
export type TaxInvoiceSession = {
  taxLoginStateAvailable?: boolean;
  platformFeesConfigured?: boolean;
  providerKind?: InvoiceProviderKind;
  authorizationIssue?: string | null;
  taxLogin?: { autoRenew: boolean; loginRecordId?: string; paused?: boolean; pauseReason?: "sms" | "face" | "provider";
    renewalAttempts?: number; lastProviderCode?: number; lastCheckedAt?: number; smsExpiresAt?: number;
    smsPending: boolean; retryAfterMs?: number };
  faceVerifiedAt?: number;
  faceRecheckMs?: number;
  permanentInvoiceAccess?: boolean;
  subscriptionRequired?: boolean;
  enabled: boolean; providerConfigured: boolean; canConfigure: boolean; canRequest: boolean;
  canReconcile?: boolean;
  csrfToken: string | null; profile: InvoiceProfile | null;
};
type TaxInvoice = {
  id: string; tradeNo: string; title: string; amountCents: number;
  applicationNo?: string;
  status: string; attempt: number; createdAt: number; invoiceNo?: string | null;
  errorCode?: string | null;
};
type InvoiceCommand = { requestId: string; tradeNo: string; buyerType: "INDIVIDUAL" | "ORGANIZATION"; title: string; taxId: string; email: string };
type FaceAuthSession = { rzid: string; source: "swj" | "grsds"; qrImage: string; trackingId: string; status: "PENDING" | "AUTHORIZED" | "EXPIRED" };

const statuses: Record<string, string> = {
  PENDING: "等待提交", PROCESSING: "开票处理中", UNKNOWN: "正在核实开票结果",
  ISSUED: "已开票", FAILED: "开票失败", REVERSING: "红冲处理中", REVERSED: "已红冲",
};
const providerProblems: Record<string, string> = {
  invoice_service_expired: "平台开票服务有效期正在核对，请联系平台管理员处理。",
  invoice_not_authorized: "平台开票授权正在核对，请联系平台管理员处理，购方资料无需重复填写。",
  invoice_reconcile_required: "请联系管理员核对原申请，避免重复开票。",
  invoice_sales_empty: "查询时未找到申请当日该抬头的数电普票。请联系管理员核对原申请，避免重复开票。",
  fapiao_sales_empty: "按申请日和抬头未查到数电普票。请核对销项记录和原申请回执。",
  fapiao_no_match: "按原申请流水未查到发票。请核对销项记录后再决定是否重新申请。",
  invoice_unissued_confirmed: "已核对原申请并沿用原流水发起下一次申请。请查看最新记录。",
  fapiao_sales_manual: "请在税务平台核对原流水、购方和金额，确认原票有效后再回填发票号。",
  fapiao_sales_denied: "当前服务商权限无法查询原票，请在税务平台核对原申请。",
  invoice_provider_unavailable: "平台开票状态需要核对，请联系平台管理员处理并保留原申请。",
  fapiao_service_expired: "开票服务有效期正在核对，请联系平台管理员处理。",
  fapiao_code_429: "数电平台限制了查询频率（429）。本页将在限制解除后自动核验，请勿重复提交验证码。",
  fapiao_sms_required: "开票服务正在核对授权状态，请联系平台管理员处理，购方资料无需重复填写。",
  fapiao_face_required: "数电平台返回人脸核验要求（430）。已经扫过码的开票员可先点击“核验开票授权”同步状态。",
  fapiao_authorization_expired: "开票服务授权需要更新，请联系平台管理员处理。",
  fapiao_reconcile_required: "本次开票结果需要核对，请联系平台管理员查询原申请，暂时不要重复申请。",
};
const taxRatesBps = [0, 100, 150, 300, 500, 600, 900, 1000, 1100, 1300, 1600, 1700];
const MAX_INVOICE_ATTEMPTS = 5;
const MAX_EMAIL_BYTES = 214;
const INVOICE_POLL_INTERVAL_MS = 5_000;
const PENDING_INVOICE_STATUSES = new Set(["PENDING", "PROCESSING", "UNKNOWN", "REVERSING"]);
const REVIEW_CODES = new Set(["invoice_sales_empty", "invoice_reconcile_required", "fapiao_sales_empty", "fapiao_no_match", "fapiao_sales_manual", "fapiao_sales_denied"]);
function needsReview(invoice: TaxInvoice) {
  return invoice.status === "UNKNOWN" && REVIEW_CODES.has(invoice.errorCode ?? "");
}
const errors: Record<string, string> = {
  invoice_lookup_denied: "无法读取纳税人信息或销项明细，请核对企业授权。原申请已保留。",
  invoice_taxpayer_unconfirmed: "请核对销方企业的数电资格、纳税人性质和税率。",
  invoice_retry_unconfirmed: "原申请未出票的凭据不足，请在数电平台核对开票流水和销项记录。",
  invoice_reconcile_conflict: "核对期间原申请发生了变化，请刷新记录。",
  invoice_not_configured: "平台开票服务尚未配置，请联系管理员。",
  invoice_not_authorized: "平台开票授权正在核对，请联系平台管理员处理。",
  invoice_service_expired: "平台开票服务有效期正在核对，请联系平台管理员处理。",
  invoice_reconcile_required: "平台正在核对原开票申请，请联系平台管理员处理；请勿重复申请。",
  invoice_file_expired: "下载链接已过期，请重新获取发票文件。",
  invoice_file_unavailable: "平台发票文件暂不可用，请稍后重新获取。",
  invoice_not_ready: "订单未确认收款，或已进入退款流程，暂时不能开票。",
  invoice_conflict: "该订单已有申请或资料已变更，请刷新原申请查看。",
  invoice_invalid: "请核对订单号、客户资料和开票配置。",
  invoice_unavailable: "开票服务暂时不可用，请稍后刷新原申请。",
  invoice_provider_unavailable: "开票服务暂时不可用，请稍后刷新原申请。",
  invoice_profile_conflict: "开票配置已发生变化，请刷新后再保存。",
  invoice_profile_unavailable: "本商户尚未启用平台开票资料，请联系平台管理员处理。",
  invoice_order_unconfirmed: "订单尚未确认收款，暂时不能开票。",
  invoice_refund_conflict: "订单存在退款申请，暂时不能开票。",
  invoice_legacy_conflict: "该订单已有历史发票或申请，请先核对原记录。",
  invoice_request_conflict: "该订单已有开票申请，请在列表核对原申请。",
  invoice_buyer_conflict: "同一开票申请重试时不能修改购方类型、抬头、税号或邮箱，请恢复原资料。",
  invoice_unconfigured: "平台尚未配置开票服务，请联系管理员。",
  invoice_provider_mismatch: "开票资料与当前服务商不一致，请联系管理员核对。",
  invoice_disabled: "当前开票操作未启用，请联系管理员。",
  invoice_order_unavailable: "订单尚未确认支付、正在退款或不属于当前商户。",
  invoice_payment_unsupported: "当前服务商暂不支持此订单的支付类型。",
  invoice_payment_merchant_mismatch: "开票主体与微信订单实际收款商户不一致，请先核对商户绑定。",
  invoice_seller_conflict: "该微信子商户号已绑定其他商户，请联系管理员核对。",
  invoice_not_found: "未找到当前商户的开票记录，请刷新列表。",
  invoice_not_issued: "发票尚未开具完成或已进入红冲流程，暂时无法下载。",
  invoice_retry_limit: "该订单已达到 5 次申请上限，请联系管理员核查失败原因。",
};

function failureMessage(error: Error) {
  return error instanceof MerchantConsoleError ? errors[error.code] ?? providerProblems[error.code] ?? (error.code.startsWith("fapiao_") ? "平台开票授权正在核对，请联系平台管理员处理。" : error.message) : "操作未完成，请刷新后重试。";
}

async function invoiceSession(merchantId: string, capability: "canRequest" | "canConfigure" | "enabled", signal?: AbortSignal) {
  const session = await merchantRequest<TaxInvoiceSession>("tax-invoices/session", { merchantId }, signal);
  if (capability === "canRequest" && !session.canRequest && session.authorizationIssue)
    throw new MerchantConsoleError(409, session.authorizationIssue);
  if (!session[capability] || !session.csrfToken) throw new MerchantConsoleError(403, "forbidden");
  return session;
}

export function MerchantTaxInvoices({ merchantId, role }: { merchantId: string; role: ConsoleMerchant["role"] }) {
  const [page, setPage] = useState(1);
  const [billingPeople, setBillingPeople] = useState<{ subMchId: string; ids: string[] } | null>(null);
  function rememberBillingPeople(subMchId: string, ids: string[]) { setBillingPeople({ subMchId, ids }); }
  const session = useQuery({
    queryKey: ["merchant-console", merchantId, "tax-invoice-session", role],
    queryFn: ({ signal }) => merchantRequest<TaxInvoiceSession>("tax-invoices/session", { merchantId }, signal), retry: false,
    refetchInterval: query => {
      const taxLogin = query.state.data?.taxLogin;
      if (taxLogin?.retryAfterMs) return taxLogin.retryAfterMs;
      if (query.state.data?.faceRecheckMs) return query.state.data.faceRecheckMs;
      if (taxLogin?.smsPending && taxLogin.smsExpiresAt) return Math.max(1_000, taxLogin.smsExpiresAt - Date.now() + 1_000);
      return taxLogin?.paused ? 15 * 60_000 : false;
    },
  });
  const invoices = useQuery({
    queryKey: ["merchant-console", merchantId, "tax-invoices", page],
    queryFn: ({ signal }) => merchantRequest<{ invoices: TaxInvoice[]; hasNext: boolean }>("tax-invoices", { merchantId, page: String(page) }, signal), retry: false,
    refetchInterval: query => session.data?.enabled && query.state.data?.invoices.some(invoice => PENDING_INVOICE_STATUSES.has(invoice.status) && !needsReview(invoice))
      ? INVOICE_POLL_INTERVAL_MS : false,
    refetchIntervalInBackground: false,
  });
  useEffect(() => {
    if (session.data && window.location.hash === "#invoice-authorization") requestAnimationFrame(() => document.getElementById("invoice-authorization")?.scrollIntoView());
  }, [session.data]);
  return <section aria-labelledby="customer-invoice-title" className="space-y-6">
    <div><h2 id="customer-invoice-title" className="text-xl font-semibold">客户开票</h2><p className="mt-2 text-sm leading-6 text-muted-foreground">以已审核的实际销方主体开票，金额以已确认收款的订单为准。</p></div>
    <nav aria-label="开票页面导航" className="sticky top-0 z-10 -mx-1 flex flex-wrap gap-2 border-y bg-background/95 px-1 py-2 backdrop-blur">
      <a className="inline-flex min-h-10 items-center rounded-md border px-3 text-sm font-medium hover:bg-muted" href="#invoice-authorization">授权核验</a>
      {role !== "member" && session.data?.platformFeesConfigured && !session.data?.permanentInvoiceAccess && <a className="inline-flex min-h-10 items-center rounded-md border px-3 text-sm font-medium hover:bg-muted" href="#invoice-subscription">年服务与余额</a>}
      {role !== "member" && session.data?.canConfigure && <a className="inline-flex min-h-10 items-center rounded-md border px-3 text-sm font-medium hover:bg-muted" href="#invoice-profile">开票资料</a>}
      {role !== "member" && session.data?.canRequest && <a className="inline-flex min-h-10 items-center rounded-md border px-3 text-sm font-medium hover:bg-muted" href="#invoice-request">申请开票</a>}
      <a className="inline-flex min-h-10 items-center rounded-md border px-3 text-sm font-medium hover:bg-muted" href="#invoice-applications">申请记录</a>
    </nav>
    {session.data?.permanentInvoiceAccess && <p role="status" className="rounded-md border border-primary/30 bg-primary/5 p-3 text-sm">此商户已永久开放客户开票，无需购买年度开票服务。</p>}
    <ConsoleQuery query={session}>{access => <>
      {role !== "member" && access.platformFeesConfigured && !access.permanentInvoiceAccess && <div id="invoice-subscription" className="scroll-mt-20"><InvoiceSubscription merchantId={merchantId} /></div>}
      <InvoiceReadiness key={merchantId} merchantId={merchantId} session={access} role={role} onBillingPeople={rememberBillingPeople} />
      {role !== "member" && access.canConfigure && <div id="invoice-profile" className="scroll-mt-20"><InvoiceProfileForm key={merchantId + ":" + (access.profile?.version ?? 0)} merchantId={merchantId} profile={access.profile} providerKind={access.providerKind ?? "wechat"} allowEnable={access.enabled} billingPersonIds={billingPeople?.subMchId === access.profile?.subMchId ? billingPeople?.ids ?? [] : []} /></div>}
      {role !== "member" && access.canRequest && <div id="invoice-request" className="scroll-mt-20"><InvoiceRequestForm merchantId={merchantId} /></div>}
    </>}</ConsoleQuery>
    <div id="invoice-applications" className="scroll-mt-20"><h3 className="font-medium">开票申请</h3><ConsoleQuery query={invoices} label="开票申请记录">{value => <>
      <ul className="mt-4 divide-y border-y">{value.invoices.map(invoice => <InvoiceRecord key={invoice.id} merchantId={merchantId} invoice={invoice} canOperate={role !== "member" && session.data?.enabled === true} canReconcile={role === "admin" && session.data?.canReconcile === true} />)}</ul>
      {!value.invoices.length && <p className="py-6 text-sm text-muted-foreground">暂无客户开票申请。</p>}
      <ConsolePagination page={page} hasNext={value.hasNext} busy={invoices.isFetching} label="开票申请分页" change={setPage} />
    </>}</ConsoleQuery></div>
    {session.data?.platformFeesConfigured && <MerchantFeeInvoices merchantId={merchantId} admin={role === "admin"} />}
  </section>;
}

function InvoiceReadiness({ merchantId, session, role, onBillingPeople }: { merchantId: string; session: TaxInvoiceSession; role: ConsoleMerchant["role"]; onBillingPeople: (subMchId: string, ids: string[]) => void }) {
  const client = useQueryClient();
  const [faceAuth, setFaceAuth] = useState<FaceAuthSession | null>(null);
  const [loginRequiresFace, setLoginRequiresFace] = useState(false);
  const authorizationCapability = session.providerKind === "fa-piao" ? "canConfigure" : "enabled";
  const check = useMutation({
    retry: false, mutationFn: async () => {
      // Fetching the session also queries the provider. Avoid two consecutive authorization checks.
      const access = session.csrfToken ? session : await invoiceSession(merchantId, authorizationCapability);
      return merchantRequest<{ profile: InvoiceProfile & { subMchId: string; billingPersonId: string }; billingPersonIds: string[] }>("tax-invoices/authorization", { merchantId }, undefined, { token: access.csrfToken!, body: {} });
    },
    onSuccess: reply => { onBillingPeople(reply.profile.subMchId, reply.billingPersonIds); },
    onError: () => { if (session.profile?.subMchId) onBillingPeople(session.profile.subMchId, []); },
    onSettled: async () => { await client.invalidateQueries({ queryKey: ["merchant-console", merchantId] }); },
  });
  const invite = useMutation({
    retry: false, mutationFn: async () => {
      const access = await invoiceSession(merchantId, authorizationCapability);
      const reply = await merchantRequest<{ url: string }>("tax-invoices/invite", { merchantId }, undefined, { token: access.csrfToken!, body: {} });
      return invoiceUrl(reply.url);
    },
  });
  const startFaceAuth = useMutation({
    retry: false, mutationFn: async () => {
      const access = await invoiceSession(merchantId, "canConfigure");
      // The original page session may have expired before the operator starts scanning.
      client.setQueryData(["merchant-console", merchantId, "tax-invoice-session", role], access);
      if (access.canRequest || access.faceRecheckMs || access.taxLogin?.retryAfterMs) return null;
      return merchantRequest<{ rzid: string; source: "swj" | "grsds"; qrImage: string; trackingId: string }>("tax-invoices/face-auth/start", { merchantId }, undefined, { token: access.csrfToken!, body: {} });
    },
    onSuccess: reply => setFaceAuth(reply ? { ...reply, status: "PENDING" } : null),
  });
  const checkFaceAuth = useMutation({
    retry: false, mutationFn: async ({ rzid, trackingId }: Pick<FaceAuthSession, "rzid" | "trackingId">) => {
      const access = session.csrfToken ? session : await invoiceSession(merchantId, "canConfigure");
      return merchantRequest<{ rzid: string; status: FaceAuthSession["status"] }>("tax-invoices/face-auth/status", { merchantId }, undefined, { token: access.csrfToken!, body: { rzid, trackingId } });
    },
    onSuccess: reply => {
      setFaceAuth(current => current && current.rzid === reply.rzid ? { ...current, status: reply.status } : current);
      if (reply.status === "AUTHORIZED") void client.invalidateQueries({ queryKey: ["merchant-console", merchantId] });
    },
    onError: () => { void client.invalidateQueries({ queryKey: ["merchant-console", merchantId, "tax-invoice-session"] }); },
  });
  useEffect(() => {
    if (!faceAuth || faceAuth.status !== "PENDING" || checkFaceAuth.isPending || checkFaceAuth.isError || session.canRequest || session.faceRecheckMs) return;
    const timer = window.setTimeout(() => checkFaceAuth.mutate(faceAuth), 5_000);
    return () => window.clearTimeout(timer);
  }, [faceAuth?.rzid, faceAuth?.status, checkFaceAuth.isPending, checkFaceAuth.isError, session.canRequest, session.faceRecheckMs]);
  useEffect(() => {
    if (session.canRequest || session.faceRecheckMs) setFaceAuth(null);
  }, [session.canRequest, session.faceRecheckMs]);
  function checkAuthorization() { check.mutate(); }
  function requestAuthorization() { invite.mutate(); }
  function loginSession(signal: AbortSignal) { return invoiceSession(merchantId, "canConfigure", signal); }
  function beginFaceAuth() { setFaceAuth(null); checkFaceAuth.reset(); startFaceAuth.mutate(); }
  function refreshFaceAuth() { if (faceAuth) checkFaceAuth.mutate(faceAuth); }
  const profile = session.profile;
  const platformManaged = session.providerKind === "platform" || session.providerKind === "fa-piao";
  const canAuthorize = role === "admin" || (role === "owner" && !platformManaged);
  const needsLogin = role === "admin" && session.authorizationIssue === "fapiao_sms_required";
  const canStartFaceAuth = role === "admin" && session.providerKind === "fa-piao" && session.providerConfigured && !session.canRequest && !session.taxLogin?.retryAfterMs &&
    (loginRequiresFace || session.authorizationIssue === "fapiao_face_required"
      || session.taxLogin?.pauseReason === "face" || !!faceAuth);
  return <div id="invoice-authorization" className="scroll-mt-16 space-y-4 rounded-lg border p-5">
    {role === "admin" && session.taxLoginStateAvailable === false && <p role="alert" className="text-sm text-destructive">无法读取已保存的数电登录状态，系统已记录脱敏诊断信息。请刷新页面后重试，仍失败时联系平台管理员查看服务日志。</p>}
    {!session.providerConfigured && <p role="status" className="text-sm">请联系平台管理员配置开票服务。</p>}
    {!session.enabled && role === "member" && <p role="status" className="text-sm">客户开票申请和资料维护由商户负责人操作。</p>}
    {!session.enabled && role !== "member" && <p role="status" className="text-sm">客户开票申请暂未开放。请先查看上方年服务状态和商户可用余额，平台开票服务就绪后再提交申请。</p>}
    {!profile && session.providerKind === "platform" && <p className="text-sm text-muted-foreground">平台统一销方主体由系统自动带入，无需填写本商户的销方名称、税号或开票员。请展开下方“商户开票配置”，填写开票项目名称、税收分类编码和税率并保存。</p>}
    {!profile && session.providerKind === "fa-piao" && <p className="text-sm text-muted-foreground">此商户的客户开票配置尚未保存。请由商户负责人展开下方“商户开票配置”，填写开票项目名称、税收分类编码和税率并保存。系统会自动关联平台统一销方，商户无需填写自己的销方主体、税号或开票员，也无需管理员逐户关联。</p>}
    {!profile && session.providerKind !== "platform" && session.providerKind !== "fa-piao" && <p className="text-sm text-muted-foreground">本商户开票档案尚未配置。请联系平台管理员核对商户开票服务。</p>}
    {profile && <>
      {canAuthorize && !session.canRequest && (session.providerKind === "fa-piao" || !profile.authorized) && (session.enabled || session.providerKind === "fa-piao") && session.providerConfigured && <div className="flex flex-wrap gap-3 rounded-md border border-primary/30 bg-primary/5 p-3">
        <Button onClick={checkAuthorization} disabled={check.isPending || !!session.taxLogin?.retryAfterMs} type="button">{check.isPending ? "核验中…" : "核验开票授权"}</Button>
        <Button variant="outline" onClick={requestAuthorization} disabled={invite.isPending} type="button">{invite.isPending ? "加载中…" : platformManaged ? "打开授权中心" : "获取微信授权"}</Button>
      </div>}
      {canAuthorize && invite.data && <a className="inline-flex min-h-8 items-center text-sm underline underline-offset-4" href={invite.data} target="_blank" rel="noopener noreferrer" referrerPolicy="no-referrer">{platformManaged ? "前往平台授权" : "完成微信授权"}</a>}
      <dl className="grid gap-4 text-sm sm:grid-cols-2">
        <div><dt className="text-muted-foreground">销方名称</dt><dd className="mt-1 break-all font-medium">{profile.sellerName}</dd></div>
        <div><dt className="text-muted-foreground">销方税号</dt><dd className="mt-1 break-all">{profile.sellerTaxId}</dd></div>
        <div><dt className="text-muted-foreground">开票项目</dt><dd className="mt-1 break-all">{profile.itemName}</dd></div>
        <div><dt className="text-muted-foreground">开票授权</dt><dd className="mt-1">{profile.authorized ? "已授权" : "待核验"}</dd></div>
      </dl>
      {!profile.enabled && <p className="text-sm text-muted-foreground">此商户的开票档案已停用。</p>}
      {profile.authorizationCheckedAt > 0 && <p className="text-xs text-muted-foreground">最近核验时间 {dateText(profile.authorizationCheckedAt)}</p>}
      {session.faceVerifiedAt && <p role="status" className="text-sm">
        人脸核验已于 {dateText(session.faceVerifiedAt)} 通过。
        {session.faceRecheckMs || session.taxLogin?.retryAfterMs ? "正在等待数电平台确认开票授权，请保留此页，系统会自动复核。" : "数电平台仍未确认开票授权，请先点击“核验开票授权”同步状态。"}
      </p>}
      {session.authorizationIssue && !(session.faceVerifiedAt && session.authorizationIssue === "fapiao_face_required") && <p role="status" className="text-sm">
        {needsLogin ? "开票员的数电平台登录已失效（420），请重新登录以恢复开票授权。" :
          providerProblems[session.authorizationIssue] ?? "开票授权待核验，请联系平台管理员。"}
      </p>}
    </>}
    {role === "admin" && (session.providerKind === "fa-piao" || session.taxLogin?.autoRenew) && <InvoiceTaxLogin
      key={String(profile?.version) + ":" + session.canRequest} merchantId={merchantId} session={session}
      needsLogin={needsLogin} loginSession={loginSession} onFaceRequired={setLoginRequiresFace}
    />}
    {profile && <>
      {canStartFaceAuth && !session.faceRecheckMs && <div className="space-y-3 rounded-md bg-muted/40 p-4">
        <p className="text-sm leading-6">需要人脸核验时，请开票员用税务 APP 扫码，核验期间保持本页打开。</p>
        <div className="flex flex-wrap gap-3">
          <Button variant="outline" onClick={beginFaceAuth} disabled={startFaceAuth.isPending || checkFaceAuth.isPending} type="button">{startFaceAuth.isPending ? "正在生成…" : "生成人脸核验二维码"}</Button>
          {faceAuth && <Button variant="outline" onClick={refreshFaceAuth} disabled={checkFaceAuth.isPending || faceAuth.status === "EXPIRED"} type="button">{checkFaceAuth.isPending ? "正在核验…" : faceAuth.status === "AUTHORIZED" ? "刷新平台授权" : "刷新人脸核验状态"}</Button>}
        </div>
        {faceAuth && <div className="flex flex-wrap items-start gap-4">
          {faceAuth.status === "PENDING" && <TaxQrCode image={faceAuth.qrImage} label="税务 APP 人脸核验二维码" />}
          <p role="status" className="text-sm">{faceAuth.status === "PENDING" ? "等待扫码核验" : faceAuth.status === "AUTHORIZED" ? "人脸认证已收到。平台开票授权仍在复核，系统会继续查询，请保留此页。" : "二维码已失效，请重新生成。"}</p>
        </div>}
        {startFaceAuth.isError && <p role="alert" className="text-sm text-destructive">{failureMessage(startFaceAuth.error)}</p>}
        {checkFaceAuth.isError && <p role="alert" className="text-sm text-destructive">{failureMessage(checkFaceAuth.error)}</p>}
      </div>}
    </>}
    {check.isError && !session.canRequest && !session.faceVerifiedAt && <p role="alert" className="text-sm text-destructive">{failureMessage(check.error)}</p>}
    {check.isSuccess && check.data.billingPersonIds.length > 0 && !session.profile?.billingPersonId && <p role="status" className="text-sm">已读取可开票人员，请在商户开票资料中选择一位。</p>}
    {invite.isError && <p role="alert" className="text-sm text-destructive">{failureMessage(invite.error)}</p>}
  </div>;
}

function InvoiceField({ id, label, children }: { id: string; label: string; children: ReactNode }) {
  return <div className="space-y-2"><label htmlFor={id} className="text-sm">{label}</label>{children}</div>;
}

function InvoiceProfileForm({ merchantId, profile, billingPersonIds, providerKind, allowEnable }: { merchantId: string; profile: InvoiceProfile | null; billingPersonIds: string[]; providerKind: InvoiceProviderKind; allowEnable: boolean }) {
  const isFaPiao = providerKind === "fa-piao" || providerKind === "platform";
  const hasHiddenProviderFields = providerKind === "platform" || providerKind === "fa-piao";
  const [subMchId, setSubMchId] = useState(profile?.subMchId ?? "");
  const [sellerName, setSellerName] = useState(profile?.sellerName ?? "");
  const [sellerTaxId, setSellerTaxId] = useState(profile?.sellerTaxId ?? "");
  const [itemName, setItemName] = useState(profile?.itemName ?? "");
  const [billingPersonId, setBillingPersonId] = useState(profile?.billingPersonId ?? "");
  const [taxCode, setTaxCode] = useState(profile?.taxCode ?? "");
  const [taxRate, setTaxRate] = useState(profile ? String(profile.taxRateBps / 100) : "");
  const [enabled, setEnabled] = useState(profile?.enabled ?? false);
  const [validation, setValidation] = useState("");
  const client = useQueryClient();
  const save = useMutation({
    retry: false, mutationFn: async (taxRateBps: number) => {
      const access = await invoiceSession(merchantId, "canConfigure");
      return merchantRequest("tax-invoices/profile", { merchantId }, undefined, {
        token: access.csrfToken!, body: { ...(isFaPiao ? { provider: "fa-piao" } : {}), expectedVersion: profile?.version ?? 0,
          ...(!hasHiddenProviderFields ? { subMchId: subMchId.trim() } : {}),
          ...(!hasHiddenProviderFields ? { sellerName: sellerName.trim(), sellerTaxId: sellerTaxId.trim().toUpperCase(),
            billingPersonId: billingPersonId.trim() } : {}),
          itemName: itemName.trim(), taxCode: taxCode.trim(), taxRateBps, enabled: allowEnable && enabled },
      });
    }, onSuccess: async () => { await client.invalidateQueries({ queryKey: ["merchant-console", merchantId] }); },
  });
  function saveProfile(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const rate = /^(0|[1-9]\d?)(?:\.(\d{1,2}))?$/.exec(taxRate.trim());
    const taxRateBps = rate ? Number(rate[1]) * 100 + Number((rate[2] ?? "").padEnd(2, "0")) : -1;
    const accountValid = (isFaPiao ? /^\d{1,32}$/ : /^\d{6,32}$/).test(subMchId.trim());
    const missingBillingPerson = allowEnable && enabled && !hasHiddenProviderFields && !billingPersonId.trim();
    if (!rate || !taxRatesBps.includes(taxRateBps) || (!hasHiddenProviderFields && !accountValid)
        || (!hasHiddenProviderFields && (!sellerName.trim() || !/^[A-Z0-9]{15,20}$/.test(sellerTaxId.trim().toUpperCase())))
        || missingBillingPerson || !itemName.trim() || !/^\d{19}$/.test(taxCode.trim())) {
      setValidation("请填写完整的商户开票资料，并由财务确认税收分类编码和税率。"); return;
    }
    setValidation(""); save.mutate(taxRateBps);
  }
  return <Collapsible className="rounded-lg border p-5"><CollapsibleTrigger render={<Button variant="outline" />}>商户开票配置</CollapsibleTrigger><CollapsibleContent>
    <form className="mt-5 space-y-4" onSubmit={saveProfile}>
      <p className="text-sm leading-6 text-muted-foreground">{hasHiddenProviderFields ? "客户发票统一使用平台登记的销方主体。请由商户财务确认开票项目、税收分类编码和税率。" : isFaPiao ? "填写开票企业 ID 和电子税务局登记的开票员手机号。销方须与平台登记主体一致。税收分类编码、税率及项目名称由商户财务确认。" : "绑定当前商户自己的微信子商户号和税务主体。开票主体须与微信订单的实际收款商户一致。税收分类编码、税率及项目名称由商户财务确认。"}</p>
      <fieldset disabled={save.isPending} className="grid min-w-0 gap-4 sm:grid-cols-2">
        {!hasHiddenProviderFields && <InvoiceField id="invoice-submerchant" label={isFaPiao ? "开票企业 ID" : "微信子商户号"}><Input id="invoice-submerchant" value={subMchId} onChange={event => setSubMchId(event.target.value)} maxLength={32} required /></InvoiceField>}
        {!hasHiddenProviderFields && <InvoiceField id="invoice-seller" label="开票主体名称"><Input id="invoice-seller" value={sellerName} onChange={event => setSellerName(event.target.value)} maxLength={120} required /></InvoiceField>}
        {!hasHiddenProviderFields && <InvoiceField id="invoice-seller-tax" label="开票主体税号"><Input id="invoice-seller-tax" value={sellerTaxId} onChange={event => setSellerTaxId(event.target.value)} maxLength={32} required /></InvoiceField>}
        {!hasHiddenProviderFields && <InvoiceField id="invoice-billing-person" label={isFaPiao ? "开票员手机号" : "开票员 ID"}><Input id="invoice-billing-person" value={billingPersonId} onChange={event => setBillingPersonId(event.target.value)} maxLength={64} required={allowEnable && enabled} list="invoice-billing-people" aria-describedby="invoice-billing-help" /><p id="invoice-billing-help" className="text-xs leading-5 text-muted-foreground">{isFaPiao ? "须与平台登记的开票员一致。平台未启用真实开票时可保存配置，不能启用开票。" : "首次设置可留空并关闭启用开关保存，完成微信授权后检查授权状态，再填写开票员 ID 并启用。"}</p>{subMchId === profile?.subMchId && billingPersonIds.length > 0 && <><datalist id="invoice-billing-people">{billingPersonIds.map(id => <option key={id} value={id} />)}</datalist><p className="text-xs text-muted-foreground">可用开票员，请核对后选择或填写：</p><ul aria-label="可用开票员" className="space-y-1 text-xs">{billingPersonIds.map(id => <li key={id} className="break-all">{id}</li>)}</ul></>}</InvoiceField>}
        <InvoiceField id="invoice-item" label="开票项目名称"><Input id="invoice-item" value={itemName} onChange={event => setItemName(event.target.value)} maxLength={90} required /></InvoiceField>
        <InvoiceField id="invoice-tax-code" label="税收分类编码"><Input id="invoice-tax-code" value={taxCode} onChange={event => setTaxCode(event.target.value)} maxLength={19} required /></InvoiceField>
        <InvoiceField id="invoice-tax-rate" label="税率（%）"><Input id="invoice-tax-rate" value={taxRate} inputMode="decimal" onChange={event => setTaxRate(event.target.value)} maxLength={6} required /></InvoiceField>
      </fieldset>
      <label className="flex items-center gap-2 text-sm"><Checkbox checked={allowEnable && enabled} onCheckedChange={setEnabled} disabled={save.isPending || !allowEnable} />启用本商户开票</label>
      <Button type="submit" disabled={save.isPending}>{save.isPending ? "正在保存…" : "保存开票配置"}</Button>
      {(validation || save.isError) && <p role="alert" className="text-sm text-destructive">{validation || (save.error && failureMessage(save.error))}</p>}
    </form>
  </CollapsibleContent></Collapsible>;
}

function InvoiceRequestForm({ merchantId }: { merchantId: string }) {
  const [tradeNo, setTradeNo] = useState(""), [title, setTitle] = useState("");
  const [buyerType, setBuyerType] = useState<InvoiceCommand["buyerType"]>("ORGANIZATION");
  const [taxId, setTaxId] = useState(""), [email, setEmail] = useState("");
  const [pending, setPending] = useState<InvoiceCommand | null>(null), [validation, setValidation] = useState("");
  const client = useQueryClient();
  const submit = useMutation({
    retry: false, mutationFn: async (command: InvoiceCommand) => {
      const access = await invoiceSession(merchantId, "canRequest");
      return merchantRequest("tax-invoices/applications", { merchantId }, undefined, { token: access.csrfToken!, body: command });
    }, onSuccess: async () => {
      setPending(null); setTradeNo(""); setTitle(""); setTaxId(""); setEmail("");
      await client.invalidateQueries({ queryKey: ["merchant-console", merchantId] });
    }, onError: error => {
      const declined = error instanceof MerchantConsoleError && ([400, 401, 403, 404].includes(error.status)
        || ["invoice_order_unconfirmed", "invoice_payment_unsupported", "invoice_payment_merchant_mismatch", "invoice_refund_conflict",
          "invoice_legacy_conflict", "invoice_profile_unavailable", "invoice_profile_conflict", "invoice_request_conflict", "invoice_buyer_conflict",
          "invoice_not_authorized", "invoice_retry_limit", "invoice_unconfigured"].includes(error.code));
      if (declined) setPending(null);
    },
  });
  function requestInvoice(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (pending) { submit.mutate(pending); return; }
    if (new TextEncoder().encode(email.trim()).byteLength > MAX_EMAIL_BYTES) {
      setValidation("接收邮箱过长，请使用不超过 214 字节的邮箱地址。"); return;
    }
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(tradeNo.trim()) || !title.trim() || (buyerType === "ORGANIZATION" && !/^[A-Z0-9]{15,20}$/.test(taxId.trim().toUpperCase())) || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim())) {
      setValidation("请填写有效的订单号、客户抬头、税号和邮箱。"); return;
    }
    const command = { requestId: crypto.randomUUID(), tradeNo: tradeNo.trim(), buyerType, title: title.trim(), taxId: buyerType === "INDIVIDUAL" ? "" : taxId.trim().toUpperCase(), email: email.trim() };
    setValidation(""); setPending(command); submit.mutate(command);
  }
  return <form className="space-y-4 rounded-lg border p-5" onSubmit={requestInvoice}>
    <h3 className="font-medium">为客户申请开票</h3>
    <p className="text-sm leading-6 text-muted-foreground">请核对真实交易及客户资料。申请受理后，下方列表会自动更新开票结果。</p>
    <p className="text-sm leading-6 text-muted-foreground">订单最新申请确认失败后，可使用同一订单号重新申请，每笔订单最多 5 次。重试须保留原购方类型、抬头、税号和邮箱；税目等开票配置请联系管理员修正。处理中或结果待核实的申请请先查询原结果。</p>
    <fieldset disabled={pending !== null} className="grid min-w-0 gap-4 sm:grid-cols-2">
      <RadioGroup<InvoiceCommand["buyerType"]> aria-label="客户类型" name="invoice-buyer-type" value={buyerType} onValueChange={setBuyerType} disabled={pending !== null} className="flex flex-wrap gap-4 text-sm sm:col-span-2"><BuyerType value="ORGANIZATION">企业或组织</BuyerType><BuyerType value="INDIVIDUAL">个人</BuyerType></RadioGroup>
      <InvoiceField id="invoice-order" label="平台订单号"><Input id="invoice-order" value={tradeNo} onChange={event => setTradeNo(event.target.value)} maxLength={64} required /></InvoiceField>
      <InvoiceField id="invoice-buyer" label="客户抬头"><Input id="invoice-buyer" value={title} onChange={event => setTitle(event.target.value)} maxLength={160} required /></InvoiceField>
      {buyerType === "ORGANIZATION" && <InvoiceField id="invoice-buyer-tax" label="客户税号"><Input id="invoice-buyer-tax" value={taxId} onChange={event => setTaxId(event.target.value)} maxLength={20} required /></InvoiceField>}
      <InvoiceField id="invoice-email" label="接收邮箱"><Input id="invoice-email" type="email" value={email} onChange={event => setEmail(event.target.value)} maxLength={MAX_EMAIL_BYTES} required /></InvoiceField>
    </fieldset>
    <Button type="submit" disabled={submit.isPending}>{submit.isPending ? "正在提交…" : pending ? "核实并重试原申请" : "提交开票申请"}</Button>
    {pending && !submit.isPending && <p className="text-sm text-muted-foreground">上次提交结果尚未确认，重试会继续使用原申请资料。</p>}
    {(validation || submit.isError) && <p role="alert" className="text-sm text-destructive">{validation || (submit.error && failureMessage(submit.error))}</p>}
    {submit.isSuccess && <p role="status" className="text-sm">申请已提交，请在申请列表查看实际开票结果。</p>}
  </form>;
}

function InvoiceRecord({ merchantId, invoice, canOperate, canReconcile }: { merchantId: string; invoice: TaxInvoice; canOperate: boolean; canReconcile: boolean }) {
  const client = useQueryClient();
  const refresh = useMutation({
    retry: false, mutationFn: async () => {
      const access = await invoiceSession(merchantId, "enabled");
      return merchantRequest(`tax-invoices/${encodeURIComponent(invoice.id)}/refresh`, { merchantId }, undefined, { token: access.csrfToken!, body: {} });
    }, onSettled: async () => { await client.invalidateQueries({ queryKey: ["merchant-console", merchantId] }); },
  });
  const files = useMutation({
    retry: false, mutationFn: async () => {
      const access = await invoiceSession(merchantId, "enabled");
      const reply = await merchantRequest<{ url: string }>(`tax-invoices/${encodeURIComponent(invoice.id)}/files`, { merchantId }, undefined, { token: access.csrfToken!, body: {} });
      return invoiceUrl(reply.url);
    },
    onSettled: async () => { await client.invalidateQueries({ queryKey: ["merchant-console", merchantId] }); },
  });
  function refreshInvoice() { refresh.mutate(); }
  function readFiles() {
    // Each click requests a fresh link. The per-call callback is dropped when
    // the merchant changes or this record leaves the current page.
    files.mutate(undefined, { onSuccess: url => {
      const link = document.createElement("a");
      link.href = url;
      link.rel = "noopener noreferrer";
      link.referrerPolicy = "no-referrer";
      document.body.append(link);
      link.click();
      link.remove();
      files.reset();
    } });
  }
  if (invoice.status === "FAILED" && invoice.errorCode === "invoice_unissued_confirmed") {
    return <li className="py-3 text-sm text-muted-foreground">
      <details>
        <summary className="cursor-pointer break-all py-1">{invoice.title} · ¥ {centsText(invoice.amountCents)} · 第 {invoice.attempt} 次申请（已重试）</summary>
        <p className="mt-2 break-all">订单 {invoice.tradeNo}</p>
        <p className="mt-1">{dateText(invoice.createdAt)} · {providerProblems.invoice_unissued_confirmed}</p>
      </details>
    </li>;
  }
  const issued = invoice.status === "ISSUED" && !!invoice.invoiceNo;
  const busy = refresh.isPending || files.isPending;
  const problem = invoice.errorCode && (providerProblems[invoice.errorCode] ??
    (canReconcile && /^fapiao_code_\d+$/.test(invoice.errorCode) ? `服务商返回码 ${invoice.errorCode.slice(12)}，请核对原申请。` : null));
  return <li className="space-y-3 py-5">
    <div className="flex items-start justify-between gap-3">
      <div className="min-w-0">
        <p className="break-all font-medium">{invoice.title}</p>
        <p className="mt-1 break-all text-xs text-muted-foreground">订单 {invoice.tradeNo}</p>
        <p className="mt-1 text-xs text-muted-foreground">{dateText(invoice.createdAt)}</p>
      </div>
      <div className="shrink-0 text-right">
        <p className="font-semibold tabular-nums">¥ {centsText(invoice.amountCents)}</p>
        {issued ? <span className="mt-1 inline-flex items-center gap-1 rounded-full bg-emerald-500/10 px-2 py-1 text-xs font-medium text-emerald-700 dark:text-emerald-300">
          <CheckCircle2 className="size-3.5" aria-hidden />已开票
        </span> : <p className="mt-1 text-sm">{needsReview(invoice) ? "待人工核对" : statuses[invoice.status] ?? "待核实"}</p>}
      </div>
    </div>
    {invoice.invoiceNo && <p className="break-all text-sm">发票号码 <span className="select-all font-mono">{invoice.invoiceNo}</span></p>}
    {problem && <p role="status" className="text-sm leading-6 text-muted-foreground">{problem}</p>}
    {!issued && <p className="text-xs text-muted-foreground">第 {invoice.attempt} / {MAX_INVOICE_ATTEMPTS} 次申请</p>}
    {invoice.status === "FAILED" && <p className="text-sm leading-6 text-muted-foreground">{invoice.attempt >= MAX_INVOICE_ATTEMPTS
      ? "该订单已达到 5 次申请上限，请联系管理员核查失败原因。"
      : "本次申请已确认失败。若该订单没有更新的申请，可保留原购方类型、抬头、税号和邮箱，使用同一订单号重新提交；税目等开票配置请联系管理员修正。"}</p>}
    <div className="flex flex-wrap gap-3">
      {canOperate && issued && <Button onClick={readFiles} disabled={busy} aria-busy={files.isPending} type="button">
        <Download aria-hidden />{files.isPending ? "正在获取发票…" : "下载发票 PDF"}
      </Button>}
      {canOperate && !["FAILED", "REVERSED"].includes(invoice.status) && <Button variant="outline" onClick={refreshInvoice} disabled={busy} type="button">
        <RefreshCw aria-hidden />{refresh.isPending ? "正在查询…" : "刷新开票状态"}
      </Button>}
    </div>
    {canReconcile && invoice.applicationNo && ["UNKNOWN", "PROCESSING"].includes(invoice.status) && <InvoiceReconciliation key={`${invoice.id}:${invoice.status}`} merchantId={merchantId} invoiceId={invoice.id} applicationNo={invoice.applicationNo} />}
    {canReconcile && canOperate && invoice.status === "UNKNOWN" && invoice.applicationNo && invoice.attempt < MAX_INVOICE_ATTEMPTS &&
      ["fapiao_sales_empty", "fapiao_no_match"].includes(invoice.errorCode ?? "") &&
      <UnissuedInvoice merchantId={merchantId} invoiceId={invoice.id} applicationNo={invoice.applicationNo} />}
    {(refresh.isError || files.isError) && <p role="alert" className="text-sm text-destructive">{failureMessage(refresh.error ?? files.error!)}</p>}
  </li>;
}

type UnissuedReview = { title: string; amountCents: number; itemName: string; taxRateBps: number;
  method: "sales_and_credit" | "application_and_seller" };

function UnissuedInvoice({ merchantId, invoiceId, applicationNo }: { merchantId: string; invoiceId: string; applicationNo: string }) {
  const client = useQueryClient();
  const [reference, setReference] = useState("");
  const [confirmed, setConfirmed] = useState(false);
  async function post<T>(action: "unissued" | "retry", body: unknown) {
    const session = await invoiceSession(merchantId, "canRequest");
    if (!session.canReconcile) throw new MerchantConsoleError(403, "forbidden");
    return merchantRequest<T>(`tax-invoices/${encodeURIComponent(invoiceId)}/reconcile/${action}`, { merchantId }, undefined,
      { token: session.csrfToken!, body });
  }
  const review = useMutation({ retry: false, mutationFn: () => post<UnissuedReview>("unissued", { applicationNo }) });
  const retry = useMutation({
    retry: false,
    mutationFn: () => post("retry", { applicationNo, evidenceRef: reference.trim(), unissuedConfirmed: confirmed }),
    onSettled: async () => {
      setConfirmed(false);
      review.reset();
      await client.invalidateQueries({ queryKey: ["merchant-console", merchantId] });
    },
  });
  function checkOriginal() {
    retry.reset();
    review.mutate();
  }
  function retryOriginal() { retry.mutate(); }
  return <div className="space-y-3 text-sm">
    {!review.data && <Button variant="outline" disabled={review.isPending || retry.isPending} onClick={checkOriginal} type="button">
      {review.isPending ? "正在核对…" : "核对未出票记录"}
    </Button>}
    {review.data && <>
      {review.data.method === "sales_and_credit" && <p role="status">基础版核对结果：本单未查到已开发票，销项记录与蓝票金额、税额及张数一致，开票额度充足。请核对销方纳税人性质及本笔交易的开票时点。</p>}
      <p>抬头 {review.data.title} · ¥ {centsText(review.data.amountCents)} · {review.data.itemName} · 税率 {review.data.taxRateBps / 100}%</p>
      <label className="block">数电平台核对凭据<Input value={reference} maxLength={240} disabled={retry.isPending}
        onChange={event => { setReference(event.target.value); setConfirmed(false); }} /></label>
      <label className="flex items-start gap-2"><Checkbox checked={confirmed} onCheckedChange={setConfirmed} disabled={retry.isPending} />
        已确认原申请未出票，本笔交易可以开票，购方资料、纳税人性质及适用税率准确。
      </label>
      <Button disabled={!confirmed || reference.trim().length < 6 || retry.isPending} onClick={retryOriginal} type="button">
        {retry.isPending ? "正在重新申请…" : "沿用原流水重新申请开票"}
      </Button>
    </>}
    {(review.isError || retry.isError) && <p role="alert" className="text-destructive">{failureMessage(review.error ?? retry.error!)}</p>}
  </div>;
}

function invoiceUrl(value: string): string {
  const url = new URL(value);
  if (url.protocol !== "https:" || url.username || url.password || url.hash) throw new Error("invalid invoice URL");
  return url.href;
}

function BuyerType({ value, children }: { value: InvoiceCommand["buyerType"]; children: ReactNode }) {
  return <label className="flex cursor-pointer items-center gap-2"><Radio.Root value={value} className="flex size-4 shrink-0 items-center justify-center rounded-full border border-input outline-none data-checked:border-primary focus-visible:ring-2 focus-visible:ring-ring data-disabled:cursor-not-allowed data-disabled:opacity-50"><Radio.Indicator className="size-2 rounded-full bg-primary" /></Radio.Root>{children}</label>;
}
