import type { UseQueryResult } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { MerchantConsoleError } from "@/api/merchant-console";
import { Button } from "./ui/button";

export function ConsoleQuery<T>({ query, children, label = "记录" }: { query: UseQueryResult<T>; children: (value: T) => ReactNode; label?: string }) {
  const busy = query.isFetching;
  const error = query.error instanceof MerchantConsoleError ? query.error : null;
  const authorizationChanged = error?.status === 401 || error?.status === 403;
  if (query.isError && (query.data === undefined || authorizationChanged)) {
    const needsLogin = error?.status === 401;
    const forbidden = error?.status === 403;
    return <div aria-busy={busy} className="space-y-3 rounded-lg border p-4">
      <p role="alert" className="text-sm">{error?.message ?? `${label}加载失败，请重试。`}</p>
      {needsLogin ? <Button variant="outline" render={<a href={`/login?returnTo=${encodeURIComponent(window.location.pathname + window.location.search + window.location.hash)}`} />}>重新登录</Button>
        : forbidden ? <p className="text-sm text-muted-foreground">请检查当前账号是否有权访问此功能。</p>
          : <Button type="button" variant="outline" disabled={query.isFetching} onClick={() => void query.refetch()}>{query.isFetching ? "正在重试…" : "重试加载"}</Button>}
    </div>;
  }
  if (query.data === undefined) return <p role="status" aria-live="polite" className="py-6 text-sm text-muted-foreground">{query.fetchStatus === "paused" ? "网络暂不可用，连接恢复后将继续读取。" : `${label}读取中…`}</p>;
  return <div aria-busy={busy} className="space-y-3">
    {query.isError && <div className="flex flex-wrap items-center justify-between gap-3 rounded-md border border-amber-500/40 bg-amber-500/5 p-3">
      <p role="status" className="text-sm">{error?.message ?? `${label}刷新失败，以下显示的是最近一次成功读取的数据。`}</p>
      {error?.status === 401 ? <Button type="button" size="sm" variant="outline" render={<a href={`/login?returnTo=${encodeURIComponent(window.location.pathname + window.location.search + window.location.hash)}`} />}>重新登录</Button>
        : error?.status === 403 ? null
          : <Button type="button" size="sm" variant="outline" disabled={busy} onClick={() => void query.refetch()}>{busy ? "正在重试…" : "重试刷新"}</Button>}
    </div>}
    {children(query.data)}
  </div>;
}

export function ConsolePagination({ page, hasNext, change, label = "记录分页", busy = false }: { page: number; hasNext: boolean; change: (page: number) => void; label?: string; busy?: boolean }) {
  if (page === 1 && !hasNext) return null;
  return <nav aria-label={label} aria-busy={busy} className="mt-5 flex flex-wrap items-center justify-end gap-2 sm:gap-3">
    <span aria-current="page" className="text-sm tabular-nums text-muted-foreground">第 {page} 页</span>
    {page > 2 && <Button type="button" variant="ghost" disabled={busy} onClick={() => change(1)}>回到首页</Button>}
    <Button type="button" variant="outline" disabled={busy || page <= 1} onClick={() => change(page - 1)}>上一页</Button>
    <Button type="button" variant="outline" disabled={busy || !hasNext} onClick={() => change(page + 1)}>下一页</Button>
  </nav>;
}
