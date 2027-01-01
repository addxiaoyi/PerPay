import { useState } from "react";
import { Link, useLocation } from "react-router";
import { useQuery } from "@tanstack/react-query";
import { lazy, Suspense } from "react";
import { ArrowRight, ChevronRight, TriangleAlert } from "lucide-react";
import { merchantRequest, centsText, dateText } from "@/api/merchant-console";
import { ConsoleQuery } from "@/components/merchant-console-state";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { channelLabels, portalParams, recordStatus, usePortal, type PortalOverview, type PortalRecord } from "./context";

const PortalTrendChart = lazy(() => import("./trend-chart"));
const GATEWAY_SOURCE = "epay";
const CALLBACK_SOURCE = "native";

export function PortalOverviewPage({ scoped = false, tasksOnly = false }: { scoped?: boolean; tasksOnly?: boolean }) {
  const portal = usePortal(), [days, setDays] = useState(30), [daily, setDaily] = useState(false), [metric, setMetric] = useState<"amountCents" | "created">("amountCents");
  const params = portalParams(portal, scoped);
  const base = scoped ? `/merchants/${encodeURIComponent(portal.selected.merchantId)}` : "";
  const overview = useQuery({ queryKey: ["merchant-console", params.merchantId, "portal-overview", params.scope, days], queryFn: ({ signal }) => merchantRequest<PortalOverview>("portal/overview", { ...params, days: String(days) }, signal), retry: false, refetchInterval: 30000 });
  const recent = useQuery({ queryKey: ["merchant-console", params.merchantId, "portal-recent", params.scope, GATEWAY_SOURCE], queryFn: ({ signal }) => merchantRequest<{ records: PortalRecord[] }>("portal/orders", { ...params, source: GATEWAY_SOURCE }, signal), retry: false, enabled: !tasksOnly });
  function recordHref(path: string, filters: Record<string, string | number | undefined> = {}) {
    const query = new URLSearchParams();
    if (path === "orders" && Object.keys(filters).length === 0) query.set("source", GATEWAY_SOURCE);
    if (portal.mode === "merchant") query.set("merchantId", portal.selected.merchantId);
    if (portal.mode === "admin" && !scoped) {
      query.set("scope", "admin");
      query.set("merchantId", portal.selected.merchantId);
    }
    for (const [key, value] of Object.entries(filters)) {
      if (value !== undefined && value !== "") query.set(key, String(value));
    }
    return base + "/" + path + (query.size ? "?" + query : "");
  }
  function taskHref(path: string) {
    if (path === "tasks") return recordHref(path);
    const task = path === "notifications"
      ? { callbackTask: "open", source: CALLBACK_SOURCE }
      : { workflowTask: "open", source: CALLBACK_SOURCE };
    if (portal.mode === "admin") {
      const query = new URLSearchParams({ scope: "admin", merchantId: portal.selected.merchantId });
      if (task.callbackTask) query.set("callbackTask", task.callbackTask);
      if (task.workflowTask) query.set("workflowTask", task.workflowTask);
      query.set("source", task.source);
      if (scoped) query.set("targetMerchantId", portal.selected.merchantId);
      return "/" + path + "?" + query;
    }
    return recordHref(path, task);
  }
  return <ConsoleQuery query={overview}>{value => {
    const through = value.trend.at(-1)?.date;
    const receiptRange = (range: number) => ({ source: GATEWAY_SOURCE, ...(through ? { receivedDays: String(range), receivedThrough: through } : {}) });
    const orderRange = receiptRange(value.days);
    const todayRange = receiptRange(1);
    return <div className="space-y-6">
    {portal.mode === "admin" && <Card className="border-primary/30 bg-primary/5"><CardContent className="flex flex-wrap items-center justify-between gap-4"><div><h2 className="font-semibold">开票授权核验</h2><p className="mt-1 text-sm text-muted-foreground">选择商户后直接进入平台授权状态和人脸核验入口。</p></div><Button variant="outline" render={<Link to={`/invoices?merchantId=${encodeURIComponent(portal.selected.merchantId)}#invoice-authorization`} />}>立即核验</Button></CardContent></Card>}
    {!!value.tasks.failedPaidCallbacks && <div role="alert" className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-warning/40 bg-warning/10 p-4">
      <p className="flex items-center gap-2 font-medium"><TriangleAlert aria-hidden="true" className="size-5 shrink-0" />{value.tasks.failedPaidCallbacks} 笔订单已支付，商户回调投递失败。</p>
      <Link className="underline underline-offset-4" to={recordHref("notifications", { callbackTask: "failed_paid", source: CALLBACK_SOURCE })}>查看失败回调</Link>
    </div>}
    {!tasksOnly && <><div className="grid grid-cols-2 gap-4 xl:grid-cols-4">{[
      ["今日收款金额", `¥${centsText(value.today.amountCents)}`], ["今日收款笔数", String(value.today.confirmed)], ["当前待付款", String(value.pending)], ["需处理事项", String(value.tasks.callbacks + value.tasks.refunds + value.tasks.settlements)],
    ].map(([label, number], index) => <Link key={label} to={index === 2 ? recordHref("orders", { status: "pending", source: GATEWAY_SOURCE }) : index === 3 ? taskHref("tasks") : recordHref("orders", todayRange)}><Card className="h-full transition-colors hover:border-foreground/40"><CardContent><p className="text-sm text-muted-foreground">{label}</p><p className="mt-1 text-2xl font-semibold tabular-nums">{number}</p></CardContent></Card></Link>)}</div>
    <Card><CardHeader className="flex flex-wrap items-center justify-between gap-4"><CardTitle>收款趋势</CardTitle><div className="flex gap-1">{[7, 30, 90].map(range => <Button key={range} size="sm" variant={days === range ? "secondary" : "ghost"} aria-pressed={days === range} onClick={() => setDays(range)} type="button">近 {range} 天</Button>)}</div></CardHeader><CardContent className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3"><div className="flex gap-1"><Button variant={!daily ? "secondary" : "ghost"} size="sm" aria-pressed={!daily} onClick={() => setDaily(false)} type="button">图表</Button><Button variant={daily ? "secondary" : "ghost"} size="sm" aria-pressed={daily} onClick={() => setDaily(true)} type="button">每日数据</Button></div><p className="text-xs text-muted-foreground">{value.trend[0]?.date} — {value.trend.at(-1)?.date}</p></div>
      <div className="flex flex-wrap items-center justify-between gap-3"><Link className="text-sm text-muted-foreground underline-offset-4 hover:underline" to={recordHref("orders", orderRange)}>区间累计 <strong className="ml-2 text-xl text-foreground tabular-nums">¥{centsText(value.periodCents)}</strong></Link><div className="flex gap-1"><Button size="sm" variant={metric === "amountCents" ? "secondary" : "ghost"} aria-pressed={metric === "amountCents"} onClick={() => setMetric("amountCents")} type="button">收款金额</Button><Button size="sm" variant={metric === "created" ? "secondary" : "ghost"} aria-pressed={metric === "created"} onClick={() => setMetric("created")} type="button">新建订单</Button></div></div>
      {daily ? <div className="max-h-80 overflow-auto"><table className="portal-table"><caption className="sr-only">按北京时间统计每日支付网关收款数据</caption><thead><tr><th scope="col">日期</th><th scope="col" className="portal-number">收款金额</th><th scope="col" className="portal-number">已收款</th><th scope="col" className="portal-number">新建订单</th></tr></thead><tbody>{value.trend.map(day => <tr key={day.date}><th scope="row">{day.date}</th><td className="portal-number">¥{centsText(day.amountCents)}</td><td className="portal-number">{day.confirmed}</td><td className="portal-number">{day.created}</td></tr>)}</tbody></table></div> : <Suspense fallback={<div className="portal-chart" role="status" aria-live="polite">正在加载收款趋势图…</div>}><PortalTrendChart days={days} metric={metric} trend={value.trend} /></Suspense>}
      <div className="flex flex-wrap gap-x-5 gap-y-2 text-sm">{value.channels.map(channel => <div className="flex items-center gap-3 rounded-md border px-3 py-2" key={channel.channel}><Link className="hover:underline" to={recordHref("orders", { ...orderRange, channel: channel.channel, source: GATEWAY_SOURCE })}><span>{channelLabels[channel.channel]}</span><span className="ml-3 text-muted-foreground">{channel.confirmed} 笔 · ¥{centsText(channel.amountCents)}</span></Link><Link className="text-muted-foreground hover:underline" to={recordHref("orders", { status: "pending", channel: channel.channel, source: GATEWAY_SOURCE })}>待付 {channel.pending}</Link></div>)}</div>
      <p className="text-xs leading-5 text-muted-foreground">按北京时间统计支付网关收款，含迁移的历史记录；退款不从收款总额冲减。主站历史订单保留在订单列表。{value.missingPaidAt > 0 ? ` ${value.missingPaidAt} 条缺少收款时间的历史记录未计入每日趋势。` : ""}</p>
    </CardContent></Card>
    {portal.mode === "admin" && !scoped ? <MerchantSummary overview={value} /> : <Card><CardContent className="grid gap-5 sm:grid-cols-3"><Metric label="可用余额" value={`¥${centsText(value.balances.availableCents)}`} /><Metric label="冻结余额" value={`¥${centsText(value.balances.frozenCents)}`} /><Metric label="当前费率" value={`${(portal.selected.feeBps / 100).toFixed(2)}%`} /></CardContent></Card>}</>}
    <div className={tasksOnly ? "" : "grid gap-6 xl:grid-cols-[1fr_1.4fr]"}><Card><CardHeader><CardTitle>{portal.mode === "admin" && !scoped ? "全局待处理" : "待处理事项"}</CardTitle></CardHeader><CardContent className="space-y-2">{[["notifications", "收款通知待处理", value.tasks.callbacks], ["refunds", portal.mode === "admin" ? "退款待审批或核实" : "退款处理进度", value.tasks.refunds], ["settlements", portal.mode === "admin" ? "提现申请待审批" : "提现处理进度", value.tasks.settlements]].map(([path, label, count]) => <Link key={String(path)} to={taskHref(String(path))} className="flex items-center justify-between gap-4 rounded-lg px-2 py-4 hover:bg-accent"><span>{label}</span><span className="flex items-center gap-2 tabular-nums">{count}<ChevronRight className="size-4" /></span></Link>)}</CardContent></Card>
      {!tasksOnly && <Card><CardHeader className="flex flex-row items-center justify-between"><CardTitle>最近订单</CardTitle><Link className="flex items-center gap-2 text-sm" to={recordHref("orders")} >全部订单<ArrowRight className="size-4" /></Link></CardHeader><CardContent><ConsoleQuery query={recent}>{orders => orders.records.length ? <ul className="divide-y">{orders.records.slice(0, 5).map(order => <li key={`${order.source}:${order.id}`} className="flex items-start justify-between gap-4 py-3"><Link className="min-w-0 grow" to={recordHref("orders", { recordId: order.id, source: order.source, ...(portal.mode === "admin" && !scoped && order.merchantId ? { targetMerchantId: order.merchantId } : {}) })}><p className="truncate font-medium">{order.name || order.merchantOrderId || order.id}</p><p className="portal-id mt-1 text-xs text-muted-foreground">{order.merchantOrderId || order.id}</p><time className="text-xs text-muted-foreground">{dateText(order.createdAt)}</time></Link><div className="shrink-0 text-right"><p className="font-medium tabular-nums">¥{centsText(order.amountCents ?? 0)}</p><p className="mt-1 text-xs text-muted-foreground">{recordStatus(order.status)}</p></div></li>)}</ul> : <p className="py-8 text-center text-muted-foreground">暂无订单，创建收款后会显示在这里。</p>}</ConsoleQuery></CardContent></Card>}
    </div>
    </div>;
  }}</ConsoleQuery>;
}
function Metric({ label, value }: { label: string; value: string }) { return <div><p className="text-sm text-muted-foreground">{label}</p><p className="mt-2 text-2xl font-semibold tabular-nums">{value}</p></div>; }
export function MerchantSummary({ overview }: { overview: PortalOverview }) {
  const location = useLocation();
  return <Card><CardHeader className="flex flex-row items-center justify-between"><CardTitle>各商户概览</CardTitle>{location.pathname !== "/merchants" && <Link className="text-sm" to="/merchants">管理商户 →</Link>}</CardHeader><CardContent><div className="overflow-x-auto"><table className="portal-table min-w-[840px]"><thead><tr><th>商户</th><th>状态</th><th className="portal-number">可用余额</th><th className="portal-number">冻结余额</th><th className="portal-number">费率</th><th>快捷入口</th></tr></thead><tbody>{overview.merchants.map(merchant => {
    const merchantPath = merchant.merchantId ? `/merchants/${encodeURIComponent(merchant.merchantId)}` : "";
    return <tr key={merchant.epayMerchantId}><td><p className="min-w-24 font-medium">{merchant.name}</p><p className="text-xs text-muted-foreground">商户号 {merchant.epayMerchantId}</p></td><td className="whitespace-nowrap">{!merchant.merchantId ? "待确认归属" : merchant.enabled ? "已启用" : "已停用"}</td><td className="portal-number">{merchant.availableCents === null ? "待核对" : `¥${centsText(merchant.availableCents)}`}</td><td className="portal-number">{merchant.frozenCents === null ? "—" : `¥${centsText(merchant.frozenCents)}`}</td><td className="portal-number">{(merchant.feeBps / 100).toFixed(2)}%</td><td>{merchant.merchantId && merchant.enabled ? <nav aria-label={`${merchant.name}快捷入口`} className="flex min-w-80 flex-wrap gap-x-3 gap-y-1">
      <Link className="whitespace-nowrap text-sm underline-offset-4 hover:underline" to={`${merchantPath}/orders?source=${GATEWAY_SOURCE}`}>订单</Link>
      <Link className="whitespace-nowrap text-sm underline-offset-4 hover:underline" to={`${merchantPath}/tasks`}>待办</Link>
      <Link className="whitespace-nowrap text-sm underline-offset-4 hover:underline" to={`${merchantPath}/invoices#invoice-authorization`}>开票核验</Link>
      <Link className="whitespace-nowrap text-sm underline-offset-4 hover:underline" to={`/refunds?scope=admin&merchantId=${encodeURIComponent(merchant.merchantId)}&targetMerchantId=${encodeURIComponent(merchant.merchantId)}&source=native&workflowTask=open`}>退款</Link>
      <Link className="whitespace-nowrap text-sm underline-offset-4 hover:underline" to={`/settlements?scope=admin&merchantId=${encodeURIComponent(merchant.merchantId)}&targetMerchantId=${encodeURIComponent(merchant.merchantId)}&source=native&workflowTask=open`}>提现</Link>
    </nav> : <span className="text-xs text-muted-foreground">历史记录保留</span>}</td></tr>;
  })}</tbody></table></div></CardContent></Card>;
}
