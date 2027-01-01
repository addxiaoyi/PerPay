import { useEffect, useMemo, useState, type FormEvent } from "react";
import { Link, useSearchParams } from "react-router";
import { useQuery } from "@tanstack/react-query";
import { merchantRequest, centsText, dateText, paymentLabel } from "@/api/merchant-console";
import { ConsolePagination, ConsoleQuery } from "@/components/merchant-console-state";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { MerchantConsoleCallbacks } from "@/pages/merchant-console-callbacks";
import { channelLabels, portalParams, recordStatus, usePortal, type PortalRecord } from "./context";

const titles = { orders: "订单记录", notifications: "通知记录", ledger: "余额账本", refunds: "退款申请", settlements: "提现申请" };
const sources: Record<string, string> = { epay: "支付网关", main_site: "主站历史", native: "StarPAY", legacy: "旧网关", perpay_epay: "StarPAY", legacy_synchronization: "历史同步", imported_main: "主站历史" };
const states = { orders: ["pending", "pending_payment", "paid", "closed", "partial_refund", "refund_processing", "refunded", "frozen"], notifications: ["pending", "leased", "success", "succeeded", "failed"], ledger: ["posted"], refunds: ["requested", "ready", "processing", "unknown", "succeeded", "rejected", "closed"], settlements: ["pending", "paid", "rejected"] };
const queryClasses = [
  ["awaiting_buyer", "渠道待付款"], ["not_found", "渠道查无此单"], ["review", "渠道状态待核对"], ["unclassified", "尚无查单分类"],
  ["not_queued", "未进入查单队列"], ["failed", "最近查单失败"], ["overdue", "查单已超期"], ["stalled", "连续失败"], ["invalid", "查单数据异常"],
] as const;

export function PortalRecordsPage({ kind, scoped = false, onlySource }: { kind: keyof typeof titles; scoped?: boolean; onlySource?: string }) {
  const portal = usePortal(), params = portalParams(portal, scoped), global = params.scope === "admin";
  const [searchParams, setSearchParams] = useSearchParams();
  const pageFilterKey = searchParams.toString();
  const pageFilters = useMemo(() => {
    const query = new URLSearchParams(pageFilterKey);
    return {
      page: Math.min(100_000, Math.max(1, Number.parseInt(query.get("page") ?? "1", 10) || 1)),
      search: query.get("search") ?? "",
      status: query.get("status") ?? "",
      source: onlySource ?? query.get("source") ?? "",
      targetMerchantId: global ? query.get("targetMerchantId") ?? "" : "",
      queryClass: global && kind === "orders" ? query.get("queryClass") ?? "" : "",
      channel: query.get("channel") ?? "",
      receivedDays: query.get("receivedDays") ?? "",
      receivedThrough: query.get("receivedThrough") ?? "",
      callbackTask: query.get("callbackTask") ?? "",
      workflowTask: query.get("workflowTask") ?? "",
      recordId: query.get("recordId") ?? "",
    };
  }, [pageFilterKey, onlySource, global, kind]);
  const [draft, setDraft] = useState(pageFilters.search);
  const [filters, setFilters] = useState(pageFilters);
  const [callback, setCallback] = useState<{ merchantId: string; tradeNo: string } | null>(null);

  useEffect(() => {
    setDraft(pageFilters.search);
    setCallback(null);
    setFilters(pageFilters);
  }, [pageFilters]);

  const hasRecordFilter = Boolean(filters.recordId || filters.receivedDays || filters.callbackTask || filters.workflowTask);
  const hasLinkedFilter = Boolean((filters.source && !onlySource) || filters.targetMerchantId || hasRecordFilter);
  const hasActiveFilters = Boolean(filters.search || filters.status || filters.channel || filters.queryClass || hasLinkedFilter);
  const scopeQuery = new URLSearchParams(params);
  const ledgerPath = scoped ? "/merchants/" + encodeURIComponent(params.merchantId) + "/ledger" : "/ledger";
  const ledgerLink = (id: string) => ledgerPath + "?" + scopeQuery + "&recordId=" + encodeURIComponent(id);

  const records = useQuery({
    queryKey: ["merchant-console", params.merchantId, "portal-records", params.scope, kind, filters],
    queryFn: ({ signal }) => merchantRequest<{ records: PortalRecord[]; total: number; hasNext: boolean }>(`portal/${kind}`, {
      ...params, page: String(filters.page), search: filters.search, status: filters.status, source: filters.source,
      ...(global ? { targetMerchantId: filters.targetMerchantId } : {}),
      ...(global && kind === "orders" && filters.queryClass ? { queryClass: filters.queryClass } : {}),
      ...(kind === "orders" && filters.channel ? { channel: filters.channel } : {}),
      ...(kind === "orders" && filters.receivedDays ? { receivedDays: filters.receivedDays, receivedThrough: filters.receivedThrough } : {}),
      ...((kind === "orders" || kind === "ledger" || kind === "notifications") && filters.recordId ? { recordId: filters.recordId } : {}),
      ...(kind === "notifications" && filters.callbackTask ? { callbackTask: filters.callbackTask } : {}),
      ...((kind === "refunds" || kind === "settlements") && filters.workflowTask ? { workflowTask: filters.workflowTask } : {}),
    }, signal),
    retry: false,
  });

  function updateFilters(next: typeof pageFilters) {
    setFilters(next);
    setCallback(null);
    const nextSearch = new URLSearchParams(searchParams);
    for (const key of ["search", "status", "source", "targetMerchantId", "queryClass", "channel", "receivedDays", "receivedThrough", "callbackTask", "workflowTask", "recordId", "page"]) nextSearch.delete(key);
    const linkedFilters: Record<string, string | number | undefined> = {
      search: next.search,
      status: next.status,
      source: next.source,
      ...(global ? { targetMerchantId: next.targetMerchantId } : {}),
      ...(global && kind === "orders" ? { queryClass: next.queryClass } : {}),
      ...(kind === "orders" ? { channel: next.channel, receivedDays: next.receivedDays, receivedThrough: next.receivedThrough } : {}),
      ...(kind === "notifications" ? { callbackTask: next.callbackTask } : {}),
      ...(kind === "refunds" || kind === "settlements" ? { workflowTask: next.workflowTask } : {}),
      ...(["orders", "ledger", "notifications"].includes(kind) ? { recordId: next.recordId } : {}),
      ...(next.page > 1 ? { page: next.page } : {}),
    };
    for (const [key, value] of Object.entries(linkedFilters)) if (value !== undefined && value !== "") nextSearch.set(key, String(value));
    setSearchParams(nextSearch);
  }

  function search(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    updateFilters({ ...filters, page: 1, search: draft.trim() });
  }

  function filter(key: "status" | "channel" | "targetMerchantId" | "queryClass", value: string | null) {
    const selected = value ?? "";
    updateFilters({ ...filters, page: 1, [key]: selected, ...(key === "status" && selected !== "" && selected !== "pending" ? { queryClass: "" } : {}) });
  }

  return <div className="space-y-6">
    <Card><CardHeader><CardTitle>{titles[kind]}</CardTitle></CardHeader><CardContent className="space-y-5">
      <form aria-label={`筛选${titles[kind]}`} onSubmit={search} className="flex flex-wrap items-end gap-3">
        <div className="min-w-0 grow space-y-1"><label className="sr-only" htmlFor="portal-search">搜索记录</label><Input id="portal-search" type="search" autoComplete="off" value={draft} maxLength={150} placeholder="搜索订单号、商户或备注" onChange={event => setDraft(event.target.value)} /></div>
        <Select value={filters.status} onValueChange={value => filter("status", value)}><SelectTrigger aria-label="状态筛选" className="w-36"><SelectValue>{filters.status ? recordStatus(filters.status) : "全部状态"}</SelectValue></SelectTrigger><SelectContent><SelectItem value="">全部状态</SelectItem>{states[kind].map(state => <SelectItem value={state} key={state}>{state === "pending" && kind === "orders" ? "网关待支付" : state === "pending_payment" ? "主站待支付" : recordStatus(state)}</SelectItem>)}</SelectContent></Select>
        {kind === "orders" && <Select value={filters.channel} onValueChange={value => filter("channel", value)}><SelectTrigger aria-label="收款渠道筛选" className="w-36"><SelectValue>{channelLabels[filters.channel as keyof typeof channelLabels] ?? "全部渠道"}</SelectValue></SelectTrigger><SelectContent><SelectItem value="">全部渠道</SelectItem>{Object.entries(channelLabels).map(([value, label]) => <SelectItem key={value} value={value}>{label}</SelectItem>)}</SelectContent></Select>}
        {global && kind === "orders" && !hasRecordFilter && <Select value={filters.queryClass} onValueChange={value => filter("queryClass", value)}><SelectTrigger aria-label="渠道查单结果筛选" className="w-44"><SelectValue>{queryClasses.find(([value]) => value === filters.queryClass)?.[1] ?? "全部待支付订单"}</SelectValue></SelectTrigger><SelectContent><SelectItem value="">全部待支付订单</SelectItem>{queryClasses.map(([value, label]) => <SelectItem value={value} key={value}>{label}</SelectItem>)}</SelectContent></Select>}
        {global && <Select value={filters.targetMerchantId} onValueChange={value => filter("targetMerchantId", value)}><SelectTrigger aria-label="商户筛选" className="w-40"><SelectValue>{portal.merchants.find(merchant => merchant.merchantId === filters.targetMerchantId)?.name ?? (filters.targetMerchantId ? "该商户不可用" : "全部商户")}</SelectValue></SelectTrigger><SelectContent><SelectItem value="">全部商户</SelectItem>{portal.merchants.map(merchant => <SelectItem value={merchant.merchantId} key={merchant.merchantId}>{merchant.name}</SelectItem>)}</SelectContent></Select>}
        <Button type="submit" disabled={records.isFetching}>{records.isFetching ? "正在搜索…" : "搜索"}</Button>
        {hasActiveFilters && <Button type="button" variant="ghost" disabled={records.isFetching} onClick={() => { setDraft(""); updateFilters({ ...pageFilters, search: "", status: "", source: onlySource ?? "", channel: "", queryClass: "", targetMerchantId: "", callbackTask: "", workflowTask: "", recordId: "", receivedDays: "", receivedThrough: "", page: 1 }); }}>清除筛选</Button>}
      </form>
      {hasLinkedFilter && <div className="flex flex-wrap items-center gap-3 text-sm text-muted-foreground">
        {filters.source && <span>来源：{sources[filters.source] ?? filters.source}</span>}
        {filters.targetMerchantId && <span>商户：{portal.merchants.find(merchant => merchant.merchantId === filters.targetMerchantId)?.name ?? "该商户不可用"}</span>}
        {filters.recordId && <span className="portal-id">记录编号 {filters.recordId}</span>}
        {filters.receivedDays && <span>截至 {filters.receivedThrough}（北京时间），近 {filters.receivedDays} 天收款</span>}
        {filters.callbackTask && <span>{filters.callbackTask === "failed_paid" ? "已支付且回调失败" : "待处理回调"}</span>}
        {filters.workflowTask && <span>{kind === "refunds" ? "待审批或核实退款" : "待审批提现"}</span>}
        <Link to={{ search: "?" + scopeQuery }} className="underline underline-offset-4">清除联动筛选</Link>
      </div>}
      <ConsoleQuery query={records} label={titles[kind]}>{value => <><p aria-live="polite" className="text-xs text-muted-foreground">共 {value.total} 条记录 · 不同来源保留原始编号{kind === "ledger" ? " · 金额表示可用余额变动" : ""}</p>
        <div className="overflow-x-auto"><table className="portal-table"><caption className="sr-only">{titles[kind]}，共 {value.total} 条，当前第 {filters.page} 页</caption><thead><tr>{global && <th scope="col">商户</th>}<th scope="col">{kind === "ledger" ? "账务项目" : "记录"}</th><th scope="col">来源</th><th scope="col">状态</th><th scope="col" className="portal-number">{kind === "ledger" ? "余额变动" : "金额"}</th><th scope="col">时间</th><th scope="col"><span className="sr-only">操作</span></th></tr></thead><tbody>{value.records.map(row => <tr key={`${row.source}:${row.id}`}>
          {global && <td><p className="min-w-24 font-medium">{row.merchantName}</p><p className="text-xs text-muted-foreground">{row.epayMerchantId}</p></td>}
          <td className="min-w-48 max-w-80"><p className="portal-id font-medium">{kind === "ledger" ? paymentLabel(row.name) : row.name || row.merchantOrderId || row.orderId || row.id}</p><p className="portal-id mt-1 text-xs text-muted-foreground">{row.merchantOrderId ?? row.orderId ?? row.id}</p>{row.merchantOrderId && <p className="portal-id text-xs text-muted-foreground">{row.id}</p>}{row.provider && <p className="mt-2 text-xs text-muted-foreground">{row.provider === "alipay" ? "支付宝" : row.provider === "wxpay" ? "微信支付" : row.provider} · 提交 {row.submissionState ?? "无渠道提交"}</p>}{row.query && <p className="mt-1 text-xs text-muted-foreground">{queryClasses.find(([value]) => value === row.category)?.[1] ?? "尚无查单分类"} · 最近查询 {row.query.outcome ?? "尚未执行"} · 第 {row.query.attempt ?? 0} 次</p>}</td>
          <td className="whitespace-nowrap text-xs text-muted-foreground">{sources[row.source] ?? "历史账本"}</td><td className="whitespace-nowrap"><span className="rounded-md border px-2 py-0.5 text-xs">{kind === "orders" && row.status === "pending" ? "待支付" : recordStatus(row.status)}</span></td><td className="portal-number">{row.amountCents === null ? "—" : `${kind === "ledger" && row.amountCents > 0 ? "+" : ""}¥${centsText(row.amountCents)}`}{row.frozenDeltaCents ? <p className="mt-1 text-xs text-muted-foreground">冻结 {row.frozenDeltaCents > 0 ? "+" : ""}{centsText(row.frozenDeltaCents)}</p> : null}</td><td className="whitespace-nowrap text-xs text-muted-foreground">{row.createdAt ? dateText(row.createdAt) : "时间待核对"}</td><td>
            {row.merchantId && (kind === "notifications" && row.source === "native" || kind === "orders" && row.source === "epay") ? <Button variant="ghost" size="sm" onClick={() => setCallback({ merchantId: row.merchantId!, tradeNo: row.orderId ?? row.id })} type="button">查看回调</Button> : global && row.merchantId && portal.merchants.some(merchant => merchant.merchantId === row.merchantId) ? <Link className="whitespace-nowrap text-sm hover:underline" to={`/merchants/${encodeURIComponent(row.merchantId)}/${kind}`}>进入处理 →</Link> : null}
            {row.ledger && <Link className="ml-2 whitespace-nowrap text-sm hover:underline" to={ledgerLink(row.ledger.entryId)}>账本凭证</Link>}
          </td></tr>)}</tbody></table>{value.records.length === 0 && <p className="py-14 text-center text-muted-foreground">暂无符合条件的记录。</p>}</div>
        {kind === "orders" && <section className="space-y-3 border-t pt-5" aria-label="订单和交易凭证"><h3 className="font-semibold">订单联动</h3>{value.records.filter(row => row.source === "epay" && row.paymentStatus !== "pending").map(row => <details className="rounded-lg border p-4" key={row.id}><summary className="cursor-pointer font-medium">{row.merchantName} · {row.merchantOrderId ?? row.id} · {recordStatus(row.status)}</summary><div className="mt-4 grid gap-3 text-sm sm:grid-cols-2"><p>收款渠道：{row.channel ? channelLabels[row.channel] : "其他"}</p><p>收款时间：{row.paidAt ? dateText(row.paidAt) : "暂无时间"}</p><p>订单状态：{recordStatus(row.status)}</p><p>余额账本：{row.ledger ? `${row.ledger.entryId} · 可用变动 ¥${centsText(row.ledger.availableDeltaCents)} · 冻结变动 ¥${centsText(row.ledger.frozenDeltaCents)}` : "无支付入账凭证"}</p><div className="flex flex-wrap gap-3 sm:col-span-2">{row.merchantId && <Button size="sm" variant="outline" onClick={() => setCallback({ merchantId: row.merchantId!, tradeNo: row.orderId ?? row.id })} type="button">查看回调详情</Button>}{row.ledger && <Link className="text-sm underline underline-offset-4" to={ledgerLink(row.ledger.entryId)}>打开余额账本凭证</Link>}</div></div></details>)}</section>}
        <ConsolePagination page={filters.page} hasNext={value.hasNext} busy={records.isFetching} label={`${titles[kind]}分页`} change={page => updateFilters({ ...filters, page })} /></>}</ConsoleQuery>
    </CardContent></Card>{callback && <Card><CardContent><MerchantConsoleCallbacks key={`${callback.merchantId}:${callback.tradeNo}`} {...callback} close={() => setCallback(null)} /></CardContent></Card>}</div>;
}
