import { useEffect, useState, type FormEvent } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { merchantRequest, centsText, dateText, MerchantConsoleError, type ConsoleMerchant } from "@/api/merchant-console";
import { type Payout, type PayoutAccount, type PayoutAccess, payoutKinds, payoutStatuses } from "@/api/payouts";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";

export function PayoutRequests({ merchantId, role, session, accounts, payouts, refresh }: { merchantId: string; role: ConsoleMerchant["role"]; session: PayoutAccess; accounts: PayoutAccount[]; payouts: Payout[]; refresh: () => Promise<Payout[]> }) {
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const selected = payouts.find(payout => payout.id === selectedId) ?? null;
  useEffect(() => { if (selectedId && !selected) setSelectedId(null); }, [selectedId, selected]);
  const usable = accounts.filter(account => account.status === "APPROVED" && session.channels.some(channel => channel.kind === account.kind && channel.enabled));
  return <section className="space-y-5" aria-label="自动提现记录"><h3 className="font-semibold">自动提现</h3>
    {session.canRequest && role !== "member" && usable.length > 0 ? <PayoutForm merchantId={merchantId} accounts={usable} /> : <p role="status" className="text-sm text-muted-foreground">需收款账户审核通过且对应出款通道开放后才能申请自动提现。</p>}
    {payouts.length ? <ul className="divide-y">{payouts.map(payout => <li key={payout.id} className="space-y-2 py-4"><p className="font-medium">¥ {centsText(payout.amountCents)} · {payoutKinds[payout.channel]}</p><p>{payout.returnedCents ? "款项已退回商户余额" : payoutStatuses[payout.status] ?? "等待核对"}</p><p className="break-all text-xs text-muted-foreground">提现单号 {payout.outNo} · {dateText(payout.createdAt)}</p>{payout.returnedAt && <p className="text-sm">退回 ¥ {centsText(payout.returnedCents ?? 0)} · {dateText(payout.returnedAt)}</p>}{payout.providerId && <p className="break-all text-xs">渠道单号 {payout.providerId}</p>}{payout.lastError && <p className="text-sm text-muted-foreground">渠道结果尚未确认，资金继续冻结，系统将查询原单。</p>}{role === "admin" && session.canReview && payout.canReject && <Button variant="outline" onClick={() => setSelectedId(payout.id)} type="button">审核自动提现</Button>}</li>)}</ul> : <p className="text-sm text-muted-foreground">暂无自动提现记录。</p>}
    {role === "admin" && session.canReview && selected && <PayoutReview key={selected.id} merchantId={merchantId} payout={selected} accountLabel={accounts.find(account => account.id === selected.accountId)?.label ?? "账户信息不可用"} enabled={session.channels.some(channel => channel.kind === selected.channel && channel.enabled)} refresh={refresh} close={() => setSelectedId(null)} />}
  </section>;
}

function PayoutForm({ merchantId, accounts }: { merchantId: string; accounts: PayoutAccount[] }) {
  const [accountId, setAccountId] = useState(accounts[0]!.id), [amount, setAmount] = useState(""), [note, setNote] = useState("");
  const [command, setCommand] = useState<{ requestId: string; accountId: string; amountCents: number; note: string } | null>(null), [validation, setValidation] = useState("");
  const client = useQueryClient();
  useEffect(() => {
    if (!command && !accounts.some(account => account.id === accountId)) setAccountId(accounts[0]!.id);
  }, [accountId, accounts, command]);
  const save = useMutation({ retry: false, mutationFn: async (body: NonNullable<typeof command>) => {
    const access = await merchantRequest<PayoutAccess>("payouts/session", { merchantId });
    if (!access.canRequest) throw new MerchantConsoleError(403, "payout_forbidden");
    return merchantRequest("payouts/requests", { merchantId }, undefined, { token: access.csrfToken, body });
  }, onSuccess: async () => { setCommand(null); setAmount(""); setNote(""); await client.invalidateQueries({ queryKey: ["merchant-console", merchantId] }); },
  onError: error => { if (error instanceof MerchantConsoleError && [400, 401, 403, 404, 409].includes(error.status)) setCommand(null); } });
  function submitPayout(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (command) { save.mutate(command); return; }
    const match = /^(0|[1-9]\d{0,9})(?:\.(\d{1,2}))?$/.exec(amount.trim());
    const amountCents = match ? Number(match[1]) * 100 + Number((match[2] ?? "").padEnd(2, "0")) : 0;
    if (!accounts.some(account => account.id === accountId)) { setValidation("所选收款账户已更新，请重新选择。"); return; }
    if (!Number.isSafeInteger(amountCents) || amountCents < 1) { setValidation("请填写有效的提现金额，最多两位小数。"); return; }
    const body = { requestId: crypto.randomUUID(), accountId, amountCents, note: note.trim() };
    setValidation(""); setCommand(body); save.mutate(body);
  }
  return (
    <form aria-busy={save.isPending} className="max-w-xl space-y-4 rounded-lg border p-5" onSubmit={submitPayout}>
      <div className="space-y-2">
        <label htmlFor="withdraw-account" className="block text-sm">收款账户</label>
        <Select value={accountId} disabled={command !== null || save.isPending} onValueChange={value => { if (value) { setAccountId(value); setValidation(""); } }}>
          <SelectTrigger id="withdraw-account" className="h-11 w-full"><SelectValue>{accounts.find(account => account.id === accountId)?.label ?? "选择收款账户"}</SelectValue></SelectTrigger>
          <SelectContent>{accounts.map(account => <SelectItem value={account.id} key={account.id}>{account.label}</SelectItem>)}</SelectContent>
        </Select>
      </div>
      <div className="space-y-2">
        <label htmlFor="withdraw-amount" className="block text-sm">自动提现金额（元）</label>
        <Input id="withdraw-amount" type="text" inputMode="decimal" autoComplete="off" aria-invalid={Boolean(validation)} aria-describedby={validation ? "withdraw-amount-error" : "withdraw-amount-help"} value={amount} disabled={command !== null || save.isPending} onChange={event => { setAmount(event.target.value); setValidation(""); }} />
        <p id="withdraw-amount-help" className="text-xs text-muted-foreground">最多两位小数，提交后会冻结对应余额。</p>
      </div>
      <div className="space-y-2">
        <label htmlFor="withdraw-note" className="block text-sm">提现备注</label>
        <Input id="withdraw-note" autoComplete="off" value={note} maxLength={300} disabled={command !== null || save.isPending} onChange={event => setNote(event.target.value)} />
        <p className="text-right text-xs text-muted-foreground">{note.length}/300</p>
      </div>
      <p className="text-sm leading-6 text-muted-foreground">管理员批准后出款。渠道处理中不会重复打款，最终失败后退回可用余额。</p>
      <Button type="submit" disabled={save.isPending}>{save.isPending ? "正在提交…" : command ? "重试原提现申请" : "提交自动提现"}</Button>
      {validation && <p id="withdraw-amount-error" role="alert" className="text-sm text-destructive">{validation}</p>}
      {save.isError && <p role="alert" className="text-sm text-destructive">{save.error.message}</p>}
      {save.isError && command === null && <Button type="button" variant="outline" onClick={() => { save.reset(); setValidation(""); }}>重新填写提现</Button>}
      {save.isSuccess && <p role="status" aria-live="polite" className="text-sm">提现申请已保存，等待审核。</p>}
    </form>
  );
}

function PayoutReview({ merchantId, payout, accountLabel, enabled, refresh, close }: { merchantId: string; payout: Payout; accountLabel: string; enabled: boolean; refresh: () => Promise<Payout[]>; close: () => void }) {
  const [reference, setReference] = useState(""), [confirming, setConfirming] = useState<"approve" | "reject" | null>(null), [reviewError, setReviewError] = useState(""), [checking, setChecking] = useState(false); const client = useQueryClient();
  const save = useMutation({ retry: false, mutationFn: async (decision: "approve" | "reject") => {
    if (!reference.trim()) throw new Error("请填写审核依据或驳回原因。");
    const access = await merchantRequest<PayoutAccess>("payouts/session", { merchantId });
    if (!access.canReview) throw new Error("需要当前管理员权限。");
    return merchantRequest(`payouts/requests/${payout.id}/review`, { merchantId }, undefined, { token: access.csrfToken, body: { decision, reference: reference.trim() } });
  }, onSuccess: async () => { await client.invalidateQueries({ queryKey: ["merchant-console", merchantId] }); close(); } });
  const canReject = payout.canReject;
  const canApprove = payout.status === "PENDING" && enabled;
  async function review() {
    if (!confirming) return;
    setReviewError("");
    setChecking(true);
    try {
      const current = await refresh();
      const latest = current.find(item => item.id === payout.id);
      const statusCanDecide = confirming === "approve" ? latest?.status === "PENDING" : Boolean(latest?.canReject);
      if (!latest || !statusCanDecide || latest.amountCents !== payout.amountCents || latest.accountId !== payout.accountId) { setReviewError("申请状态或金额已变化，刷新后请重新核对。"); return; }
      if (confirming === "approve" && !enabled) { setReviewError("当前出款通道未开放，请刷新后核对。"); return; }
      await save.mutateAsync(confirming);
    } catch (error) {
      setReviewError(error instanceof Error ? error.message : "操作结果未确认，请刷新提现记录后核对。");
    } finally { setChecking(false); }
  }
  return <section aria-label="审核自动提现" aria-busy={save.isPending || checking} className="space-y-4 rounded-lg border p-5"><h4 className="font-medium">审核 ¥ {centsText(payout.amountCents)} 的自动提现</h4><dl className="grid gap-2 rounded-md bg-muted/40 p-3 text-sm sm:grid-cols-2"><div><dt className="text-muted-foreground">出款渠道</dt><dd>{payoutKinds[payout.channel]}</dd></div><div><dt className="text-muted-foreground">收款账户</dt><dd className="break-words">{accountLabel}</dd></div><div><dt className="text-muted-foreground">申请单号</dt><dd className="break-all font-mono">{payout.outNo}</dd></div></dl><p className="text-sm text-muted-foreground">批准后系统将向以上固定收款账户打款，请核对账户和金额。</p><div className="space-y-2"><label htmlFor="payout-review-reference" className="block text-sm">审核说明或驳回原因</label><Input id="payout-review-reference" autoComplete="off" maxLength={200} aria-describedby="payout-review-reference-help" aria-invalid={(save.isError || Boolean(reviewError)) && !reference.trim()} value={reference} onChange={event => { setReference(event.target.value); save.reset(); setReviewError(""); }} /><p id="payout-review-reference-help" className="flex justify-between gap-3 text-xs text-muted-foreground"><span>请留下可供后续核对的依据。</span><span>{reference.length}/200</span></p></div><div className="flex flex-wrap gap-2">{payout.status === "PENDING" && <Button type="button" disabled={!canApprove || save.isPending || checking || !reference.trim()} onClick={() => { save.reset(); setReviewError(""); setConfirming("approve"); }}>准备批准自动打款</Button>}{canReject && <Button type="button" variant="outline" disabled={save.isPending || checking || !reference.trim()} onClick={() => { save.reset(); setReviewError(""); setConfirming("reject"); }}>准备驳回申请</Button>}<Button type="button" variant="ghost" disabled={save.isPending || checking} onClick={close}>取消审核</Button></div>{payout.status !== "PENDING" && payout.status !== "READY" && <p role="status" className="text-sm text-muted-foreground">申请状态已更新，请刷新记录后再处理。</p>}{payout.status === "PENDING" && !enabled && <p role="status" className="text-sm text-muted-foreground">当前出款通道未开放，批准操作不可用。</p>}{confirming && <div role="group" aria-label="确认自动提现审核" className="space-y-3 rounded-md border border-amber-500/40 bg-amber-500/5 p-4"><p className="font-medium">{checking ? "正在刷新申请状态…" : confirming === "approve" ? `确认向 ${accountLabel} 发起 ${payoutKinds[payout.channel]} 出款 ¥ ${centsText(payout.amountCents)}？` : `确认驳回并释放 ¥ ${centsText(payout.amountCents)} 冻结余额？`}</p><div className="flex flex-wrap gap-2"><Button type="button" disabled={save.isPending || checking || !canApprove && confirming === "approve" || !canReject && confirming === "reject"} onClick={() => { void review(); }}>{save.isPending ? "正在处理…" : checking ? "正在核对…" : confirming === "approve" ? "确认并发起自动打款" : "确认驳回申请"}</Button><Button type="button" variant="ghost" disabled={save.isPending || checking} onClick={() => setConfirming(null)}>返回修改</Button></div></div>}{(reviewError || save.error) && <p role="alert" className="text-sm text-destructive">{reviewError || save.error?.message}</p>}</section>;
}
