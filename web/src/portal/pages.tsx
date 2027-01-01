import { lazy, Suspense } from "react";
import { Link } from "react-router";
import { useQuery } from "@tanstack/react-query";
import { merchantRequest, dateText } from "@/api/merchant-console";
import { ConsoleQuery } from "@/components/merchant-console-state";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { portalParams, usePortal, type PortalOverview } from "./context";

const MerchantConsoleCreateOrder = lazy(() => import("@/pages/merchant-console-create-order").then(page => ({ default: page.MerchantConsoleCreateOrder })));
const MerchantConsoleInvoices = lazy(() => import("@/pages/merchant-console-records").then(page => ({ default: page.MerchantConsoleInvoices })));
const MerchantConsoleRefunds = lazy(() => import("@/pages/merchant-console-refunds").then(page => ({ default: page.MerchantConsoleRefunds })));
const MerchantConsoleSettlements = lazy(() => import("@/pages/merchant-console-settlements").then(page => ({ default: page.MerchantConsoleSettlements })));
const MerchantConsoleFee = lazy(() => import("@/pages/merchant-console-fee").then(page => ({ default: page.MerchantConsoleFee })));
const MerchantConsoleKeys = lazy(() => import("@/pages/merchant-console-keys").then(page => ({ default: page.MerchantConsoleKeys })));
const MerchantConsoleProfile = lazy(() => import("@/pages/merchant-console-profile").then(page => ({ default: page.MerchantConsoleProfile })));
const MerchantConsoleMembers = lazy(() => import("@/pages/merchant-console-members").then(page => ({ default: page.MerchantConsoleMembers })));
const MerchantConsoleEnrollment = lazy(() => import("@/pages/merchant-console-enrollment").then(page => ({ default: page.MerchantConsoleEnrollment })));
const MerchantConsoleManagement = lazy(() => import("@/pages/merchant-console-management").then(page => ({ default: page.MerchantConsoleManagement })));
const MerchantConsoleBalanceForm = lazy(() => import("@/pages/merchant-console-balance-form").then(page => ({ default: page.MerchantConsoleBalanceForm })));
const MerchantConsoleAdjustments = lazy(() => import("@/pages/merchant-console-adjustments").then(page => ({ default: page.MerchantConsoleAdjustments })));
const MerchantTopups = lazy(() => import("@/pages/merchant-topups").then(page => ({ default: page.MerchantTopups })));
const MerchantPayouts = lazy(() => import("@/pages/merchant-payouts").then(page => ({ default: page.MerchantPayouts })));
const MerchantSummary = lazy(() => import("./overview").then(page => ({ default: page.MerchantSummary })));
const PortalRecordsPage = lazy(() => import("./records").then(page => ({ default: page.PortalRecordsPage })));

const GATEWAY_SOURCE = "epay";

function PortalPageLoading() {
  return <p role="status" className="py-4 text-sm text-muted-foreground">正在加载当前功能…</p>;
}

function adminRecordHref(path: string, merchantId: string, filters: Record<string, string>) {
  const query = new URLSearchParams({ scope: "admin", merchantId, ...filters });
  return `/${path}?${query}`;
}

export function PortalMerchantsPage() {
  const portal = usePortal(), params = portalParams(portal);
  const overview = useQuery({ queryKey: ["merchant-console", params.merchantId, "portal-merchants"], queryFn: ({ signal }) => merchantRequest<PortalOverview>("portal/overview", params, signal), retry: false });
  return <div className="space-y-6"><div className="flex flex-wrap items-center justify-between gap-4"><div><h2 className="text-xl font-semibold">商户管理</h2><p className="mt-1 text-sm text-muted-foreground">管理商户、余额、费率与账户权限。</p></div><div className="flex gap-2"><Button variant="outline" render={<Link to="/management" />}>启停管理</Button><Button render={<Link to="/enrollment" />}>新增商户</Button></div></div><ConsoleQuery query={overview}>{value => <Suspense fallback={<PortalPageLoading />}><MerchantSummary overview={value} /></Suspense>}</ConsoleQuery></div>;
}
export function PortalOperationPage({ section }: { section: string }) {
  const { selected, mode, enabled, collectionChannels } = usePortal(), merchantId = selected.merchantId;
  const role = mode === "merchant" && selected.role === "admin" ? "owner" : selected.role;
  const admin = mode === "admin" && role === "admin";
  if (["members", "enrollment", "management", "adjustments"].includes(section) && !admin) return <p role="alert">此功能仅限平台管理员使用。</p>;
  return <Card><CardContent className="space-y-6"><Suspense key={`${merchantId}:${section}`} fallback={<PortalPageLoading />}>
    {section === "topups" && <MerchantTopups merchantId={merchantId} />}
    {section === "collect" && <MerchantConsoleCreateOrder merchantId={merchantId} enabled={enabled} availableChannels={collectionChannels} />}
    {section === "invoices" && <>
      {admin && <div className="rounded-lg border border-primary/30 bg-primary/5 p-4">
        <h2 className="font-semibold">开票授权核验</h2>
        <p className="mt-1 text-sm leading-6 text-muted-foreground">当前商户：{selected.name}。核验只查询平台授权状态，不会提交发票或扣款。</p>
        <Link className="mt-3 inline-flex min-h-9 items-center rounded-md border px-3 text-sm font-medium underline-offset-4 hover:bg-accent hover:underline" to="#invoice-authorization">定位授权核验入口 ↓</Link>
      </div>}
      <MerchantConsoleInvoices merchantId={merchantId} role={role} />
    </>}
    {section === "refunds" && <><MerchantConsoleRefunds merchantId={merchantId} administration={admin} requests={!admin} /><h3 className="font-medium">历史退款</h3><PortalRecordsPage kind="refunds" scoped onlySource="main_site" /></>}
    {section === "settlements" && <MerchantConsoleSettlements merchantId={merchantId} role={role} requests={!admin} />}
    {section === "fee" && <MerchantConsoleFee merchantId={merchantId} role={role} />}
    {section === "keys" && <MerchantConsoleKeys merchantId={merchantId} role={role} />}
    {section === "payouts" && <MerchantPayouts merchantId={merchantId} role={role} />}
    {section === "profile" && <MerchantConsoleProfile merchantId={merchantId} role={role} />}
    {section === "members" && <MerchantConsoleMembers merchantId={merchantId} />}
    {section === "enrollment" && <MerchantConsoleEnrollment merchantId={merchantId} role={role} />}
    {section === "management" && <MerchantConsoleManagement merchantId={merchantId} role={role} />}
    {section === "adjustments" && <><MerchantConsoleBalanceForm merchantId={merchantId} role={role} /><MerchantConsoleAdjustments merchantId={merchantId} role={role} /></>}
  </Suspense></CardContent></Card>;
}

type PaymentRecovery = {
  pending: number;
  notQueued: number;
  notQueuedOlder24h: number;
  notQueuedOlder7d: number;
  providerPending: number;
  providerPendingOlder24h: number;
  providerPendingOlder7d: number;
  providerNotFound: number;
  providerReview: number;
  withoutObservation: number;
  overdue: number;
  failed: number;
  stalled: number;
  invalid: number;
};

type Health = {
  observedAt: number;
  sourceSync: { ok: boolean; appliedAt: number | null };
  payments: { confirmed: number; inconsistent: number; unconfirmedLedger: number; unconfirmedCallbacks: number; intentPaidWithoutConfirmation: number };
  paymentRecovery?: PaymentRecovery;
  callbacks?: { total: number; delivered: number; failed: number; delayed: number; awaitingMerchant: number };
  refunds: { refunds: number; pending: number; uncertain: number; inconsistent: number };
  settlements: { settlements: number; pending: number; inconsistent: number };
  payouts: { total: number; processing: number; overdue: number; inconsistent: number };
  channels: Array<{ provider: string; product: string; enabled: boolean }>;
  invoiceEnabled: boolean;
};
export function PortalSystemPage() {
  const portal = usePortal(), params = portalParams(portal);
  const health = useQuery({ queryKey: ["merchant-console", params.merchantId, "portal-system"], queryFn: ({ signal }) => merchantRequest<Health>("portal/system", params, signal), retry: false, refetchInterval: 30000 });
  return <ConsoleQuery query={health}>{value => <div className="space-y-6">
    <Card><CardHeader><CardTitle>运行状态</CardTitle></CardHeader><CardContent className="space-y-4"><p className="text-sm text-muted-foreground">支付、回调、退款和结算检查按全平台统计，打开记录时会保留对应来源和待处理条件。</p><dl className="grid gap-6 sm:grid-cols-2">
      <Status label="历史数据同步" value={value.sourceSync.appliedAt === null ? "暂无同步记录" : `${value.sourceSync.ok ? "正常" : "待核对"}，最近同步 ${dateText(value.sourceSync.appliedAt)}`} actions={[{ label: "查看网关订单", to: adminRecordHref("orders", portal.selected.merchantId, { source: "epay" }) }]} />
      <Status label="支付与账本核对" value={`已确认 ${value.payments.confirmed} 笔，${discrepancies(value.payments.inconsistent + value.payments.unconfirmedLedger + value.payments.unconfirmedCallbacks + value.payments.intentPaidWithoutConfirmation)}`} />
      {value.callbacks && <Status label="商户回调" value={`已送达 ${value.callbacks.delivered}/${value.callbacks.total} 笔，失败 ${value.callbacks.failed} 笔，调度超期 ${value.callbacks.delayed} 笔，未送达超过 10 分钟 ${value.callbacks.awaitingMerchant} 笔`} actions={[
        { label: "待处理通知", to: adminRecordHref("notifications", portal.selected.merchantId, { source: "native", callbackTask: "open" }) },
        { label: "失败通知", to: adminRecordHref("notifications", portal.selected.merchantId, { source: "native", callbackTask: "failed_paid" }) },
      ]} />}
      <Status label="退款" value={`共 ${value.refunds.refunds} 笔，待处理 ${value.refunds.pending} 笔，渠道结果未确认 ${value.refunds.uncertain} 笔，${discrepancies(value.refunds.inconsistent)}`} actions={[{ label: "打开退款记录", to: adminRecordHref("refunds", portal.selected.merchantId, { source: "native" }) }]} />
      <Status label="结算" value={`共 ${value.settlements.settlements} 笔，待处理 ${value.settlements.pending} 笔，${discrepancies(value.settlements.inconsistent)}`} actions={[{ label: "处理待提现", to: adminRecordHref("settlements", portal.selected.merchantId, { source: "native", workflowTask: "open" }) }]} />
      <Status label="渠道打款" value={`共 ${value.payouts.total} 笔，处理中 ${value.payouts.processing} 笔，超期 ${value.payouts.overdue} 笔，${discrepancies(value.payouts.inconsistent)}`} />
      <Status label="开票服务" value={value.invoiceEnabled ? "已开启" : "已关闭"} />
      <Status label="最近检查" value={dateText(value.observedAt)} />
    </dl></CardContent></Card>
    {value.paymentRecovery && <Card><CardHeader className="flex flex-wrap items-center justify-between gap-3"><CardTitle>渠道查单</CardTitle><Button variant="outline" render={<Link to={adminRecordHref("orders", portal.selected.merchantId, { source: GATEWAY_SOURCE })} />}>查看网关订单</Button></CardHeader><CardContent className="space-y-5"><dl className="grid gap-6 sm:grid-cols-2">
      <Status label="查单队列" value={`共 ${value.paymentRecovery.pending} 笔，超期 ${value.paymentRecovery.overdue} 笔，连续失败 ${value.paymentRecovery.stalled} 笔，数据异常 ${value.paymentRecovery.invalid} 笔`} />
      {value.paymentRecovery.notQueued !== undefined && <Status label="未进入渠道查单队列" value={`共 ${value.paymentRecovery.notQueued} 笔，满 24 小时 ${value.paymentRecovery.notQueuedOlder24h} 笔，满 7 天 ${value.paymentRecovery.notQueuedOlder7d} 笔`} />}
      {value.paymentRecovery.withoutObservation !== undefined && <>
        <Status label="渠道确认待付款" value={`共 ${value.paymentRecovery.providerPending} 笔，满 24 小时 ${value.paymentRecovery.providerPendingOlder24h} 笔，满 7 天 ${value.paymentRecovery.providerPendingOlder7d} 笔`} />
        <Status label="其他查单结果" value={`渠道未查到 ${value.paymentRecovery.providerNotFound} 笔，渠道状态待核对 ${value.paymentRecovery.providerReview} 笔，尚无分类结果 ${value.paymentRecovery.withoutObservation} 笔`} />
      </>}
    </dl><nav aria-label="按查单结果查看订单" className="grid gap-2 border-t pt-4 sm:grid-cols-2 xl:grid-cols-3">
      {[
        ["awaiting_buyer", "渠道待付款", value.paymentRecovery.providerPending],
        ["not_found", "渠道查无此单", value.paymentRecovery.providerNotFound],
        ["review", "渠道状态待核对", value.paymentRecovery.providerReview],
        ["unclassified", "尚无分类", value.paymentRecovery.withoutObservation],
        ["not_queued", "未进入查单队列", value.paymentRecovery.notQueued],
        ["failed", "最近查单失败", value.paymentRecovery.failed],
        ["overdue", "查单超期", value.paymentRecovery.overdue],
        ["stalled", "连续失败", value.paymentRecovery.stalled],
        ["invalid", "查单数据异常", value.paymentRecovery.invalid],
      ].map(([queryClass, label, count]) => <Link key={queryClass} className="flex items-center justify-between gap-3 rounded-md border px-3 py-2 text-sm hover:bg-muted" to={adminRecordHref("orders", portal.selected.merchantId, { source: GATEWAY_SOURCE, queryClass: String(queryClass) })}>
        <span>查看{label}</span><span className="tabular-nums text-muted-foreground">{count}</span>
      </Link>)}
    </nav></CardContent></Card>}
    <Card><CardHeader><CardTitle>支付通道</CardTitle></CardHeader><CardContent><ul className="divide-y">{value.channels.map((channel, index) => <li className="flex justify-between gap-4 py-4" key={`${channel.provider}:${index}`}><span>{channel.provider === "ALIPAY" ? "支付宝" : channel.provider === "WECHAT" ? "微信支付" : "支付通道"} · {({ NATIVE: "扫码收款", WAP: "手机网页", PAGE: "网页支付", PC: "电脑网页", JSAPI: "公众号支付", PRECREATE: "扫码收款" })[channel.product.toUpperCase()] ?? "已保存配置"}</span><span className="text-sm text-muted-foreground">{channel.enabled ? "已启用" : "未启用"}</span></li>)}</ul></CardContent></Card>
  </div>}</ConsoleQuery>;
}
function Status({ label, value, actions = [] }: { label: string; value: string; actions?: Array<{ label: string; to: string }> }) {
  return <div><dt className="text-sm text-muted-foreground">{label}</dt><dd className="mt-2 font-medium">{value}</dd>{actions.length > 0 && <div className="mt-2 flex flex-wrap gap-x-4 gap-y-1">{actions.map(action => <Link className="text-sm text-primary underline-offset-4 hover:underline" key={action.label} to={action.to}>{action.label} →</Link>)}</div>}</div>;
}

function discrepancies(count: number) { return count === 0 ? "无差异" : `${count} 项差异`; }
