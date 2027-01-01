import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { merchantRequest, type ConsoleMerchant } from "@/api/merchant-console";
import { type Payout, type PayoutAccess, type PayoutAccount, payoutKinds } from "@/api/payouts";
import { ConsolePagination, ConsoleQuery } from "@/components/merchant-console-state";
import { PayoutAccounts } from "./payout-accounts";
import { PayoutRequests } from "./payout-requests";
import { PayoutReconciliation } from "./payout-reconciliation";

export function MerchantPayouts({ merchantId, role }: { merchantId: string; role: ConsoleMerchant["role"] }) {
  const [accountPage, setAccountPage] = useState(1), [page, setPage] = useState(1);
  const access = useQuery({ queryKey: ["merchant-console", merchantId, "payout-access", role], queryFn: ({ signal }) => merchantRequest<PayoutAccess>("payouts/session", { merchantId }, signal), retry: false });
  const accounts = useQuery({ queryKey: ["merchant-console", merchantId, "payout-accounts", accountPage], queryFn: ({ signal }) => merchantRequest<{ accounts: PayoutAccount[]; hasNext: boolean }>("payouts/accounts", { merchantId, page: String(accountPage) }, signal), retry: false });
  const requests = useQuery({ queryKey: ["merchant-console", merchantId, "payout-requests", page], queryFn: ({ signal }) => merchantRequest<{ payouts: Payout[]; hasNext: boolean }>("payouts/requests", { merchantId, page: String(page) }, signal), retry: false, refetchInterval: 15000 });
  return <section aria-labelledby="payout-title" className="space-y-7"><div><h2 id="payout-title" className="text-xl font-semibold">收款账户与自动提现</h2><p className="mt-2 text-sm leading-6 text-muted-foreground">绑定本人或本商户账户，经平台审核后用于提现。自动打款按通道开放，未开放时继续使用线下提现结算。</p></div>
    <ConsoleQuery query={access} label="提现权限">{session => <>
      <section aria-labelledby="payout-channels-title" className="space-y-3"><h3 id="payout-channels-title" className="font-medium">自动打款通道</h3><ul className="grid gap-3 sm:grid-cols-3" aria-label="自动打款通道">{session.channels.map(channel => <li key={channel.kind} className="rounded-lg border p-4"><h4 className="font-medium">{payoutKinds[channel.kind]}</h4><p className="mt-2 text-sm">{channel.enabled ? "可申请自动提现" : "暂未开放"}</p>{channel.reason && <p className="mt-2 text-sm leading-5 text-muted-foreground">{channel.reason}</p>}</li>)}</ul></section>
      <section aria-labelledby="payout-accounts-title" className="space-y-3 border-t pt-5"><h3 id="payout-accounts-title" className="text-lg font-semibold">收款账户</h3><ConsoleQuery query={accounts} label="收款账户">{value => <><PayoutAccounts key={`${merchantId}:${role}`} merchantId={merchantId} role={role} session={session} accounts={value.accounts} refresh={async () => { const current = await accounts.refetch(); if (current.isError || !current.data) throw current.error ?? new Error("无法读取最新收款账户。"); return current.data.accounts; }} /><ConsolePagination page={accountPage} hasNext={value.hasNext} busy={accounts.isFetching} label="收款账户分页" change={setAccountPage} /></>}</ConsoleQuery></section>
      <section aria-labelledby="payout-requests-title" className="space-y-3 border-t pt-5"><h3 id="payout-requests-title" className="text-lg font-semibold">自动提现申请</h3><ConsoleQuery query={requests} label="自动提现申请">{value => <><PayoutRequests key={`${merchantId}:${role}`} merchantId={merchantId} role={role} session={session} accounts={accounts.data?.accounts ?? []} payouts={value.payouts} refresh={async () => { const current = await requests.refetch(); if (current.isError || !current.data) throw current.error ?? new Error("无法读取最新提现申请。"); return current.data.payouts; }} /><ConsolePagination page={page} hasNext={value.hasNext} busy={requests.isFetching} label="自动提现分页" change={setPage} /></>}</ConsoleQuery></section>
      {role === "admin" && session.canReview && <PayoutReconciliation merchantId={merchantId} canRun={Boolean(session.canReconcile)} />}
    </>}</ConsoleQuery>
  </section>;
}
