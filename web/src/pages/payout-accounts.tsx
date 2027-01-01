import { useEffect, useState, type FormEvent } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { merchantRequest, dateText, MerchantConsoleError, type ConsoleMerchant } from "@/api/merchant-console";
import { accountStatuses, payoutKinds, type PayoutAccess, type PayoutAccount, type PayoutKind } from "@/api/payouts";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { WechatPayoutAuthorization, WechatRecipientBinding } from "./payout-wechat";

type Props = { merchantId: string; role: ConsoleMerchant["role"]; session: PayoutAccess; accounts: PayoutAccount[] };
export function PayoutAccounts({ merchantId, role, session, accounts, refresh }: Props & { refresh: () => Promise<PayoutAccount[]> }) {
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const selected = accounts.find(account => account.id === selectedId) ?? null;
  return <section className="space-y-5" aria-label="提现收款账户"><h3 className="font-semibold">收款账户</h3>
    {role !== "member" && session.canBind && <AccountForm merchantId={merchantId} />}
    {role !== "member" && session.wechatAuthorization && <WechatRecipientBinding merchantId={merchantId} />}
    {accounts.length === 0 ? <p className="rounded-md bg-muted/30 p-4 text-sm text-muted-foreground">尚未绑定收款账户。提交账户资料并通过审核后，符合条件的提现方式才会开放。</p> : <ul className="divide-y">{accounts.map(account => <li key={account.id} className="flex flex-wrap items-center justify-between gap-3 py-4"><div><p className="break-all font-medium">{account.label}</p><p className="mt-1 text-sm text-muted-foreground">{accountStatuses[account.status] ?? "状态待核对"} · {dateText(account.createdAt)}</p>{account.reviewReference && <p className="mt-1 text-sm">审核说明：{account.reviewReference}</p>}</div>{role === "admin" && session.canReview && <Button type="button" variant="outline" aria-label={"核对" + account.label + "的收款账户"} onClick={() => setSelectedId(account.id)}>核对收款账户</Button>}</li>)}</ul>}
    {role === "admin" && session.canReview && selected && <AccountReview key={selected.id} merchantId={merchantId} account={selected} refresh={refresh} close={() => setSelectedId(null)} />}
    {role !== "member" && session.wechatAuthorization && accounts.filter(account => account.kind === "wechat" && account.status === "APPROVED").map(account => <div className="space-y-3 rounded-lg border p-4" key={account.id}><p className="font-medium">{account.label}</p><WechatPayoutAuthorization merchantId={merchantId} accountId={account.id} /></div>)}
  </section>;
}

function AccountForm({ merchantId }: { merchantId: string }) {
  const [kind, setKind] = useState<PayoutKind>("bank"), [holderName, setHolderName] = useState(""), [account, setAccount] = useState("");
  const [bankName, setBankName] = useState(""), [bankCode, setBankCode] = useState(""), [accountType, setAccountType] = useState("business"), [appId, setAppId] = useState("");
  const [pending, setPending] = useState<Record<string, string> | null>(null), [validation, setValidation] = useState("");
  const client = useQueryClient();
  const save = useMutation({ retry: false, mutationFn: async (command: Record<string, string>) => {
    const session = await merchantRequest<PayoutAccess>("payouts/session", { merchantId });
    if (!session.canBind) {
      const error = new MerchantConsoleError(503, "payout_account_bind_unavailable");
      error.message = "当前暂不能绑定收款账户，申请尚未提交。";
      throw error;
    }
    return merchantRequest("payouts/accounts", { merchantId }, undefined, { token: session.csrfToken, body: command });
  }, onSuccess: async () => { setPending(null); setKind("bank"); setHolderName(""); setAccount(""); setBankName(""); setBankCode(""); setAccountType("business"); setAppId(""); setValidation(""); await client.invalidateQueries({ queryKey: ["merchant-console", merchantId] }); }, onError: error => { if (error instanceof MerchantConsoleError && ([400, 401, 403, 404, 409].includes(error.status) || error.code === "payout_account_bind_unavailable")) setPending(null); } });
  function submitAccount(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (pending) { save.mutate(pending); return; }
    if (!holderName.trim() || !account.trim() || (kind === "bank" && (!bankName.trim() || !/^\d{12}$/.test(bankCode))) || (kind === "wechat" && !/^wx[A-Za-z0-9]{16}$/.test(appId))) { setValidation("请填写完整收款人和账户资料；银行卡需 12 位联行号，微信需对应 AppID。"); return; }
    const command = { requestId: crypto.randomUUID(), kind, holderName: holderName.trim(), account: account.trim(), ...(kind === "bank" ? { bankName: bankName.trim(), bankCode, accountType } : {}), ...(kind === "wechat" ? { appId } : {}) };
    setValidation(""); setPending(command); save.mutate(command);
  }
  return <form aria-busy={save.isPending} className="max-w-xl space-y-4 rounded-lg border p-5" onSubmit={submitAccount}><h4 className="font-medium">绑定收款账户</h4><p className="text-sm leading-6 text-muted-foreground">银行卡资料需提供准确的开户行和联行号。提交后请等待平台核对账户归属。</p>
    <div className="space-y-2"><label htmlFor="payout-kind" className="text-sm">收款方式</label><Select value={kind} disabled={pending !== null} onValueChange={value => { if (value === "bank" || value === "alipay" || value === "wechat") setKind(value); }}><SelectTrigger id="payout-kind" className="h-11 w-full text-base"><SelectValue>{payoutKinds[kind]}</SelectValue></SelectTrigger><SelectContent>{Object.entries(payoutKinds).map(([value, label]) => <SelectItem value={value} key={value}>{label}</SelectItem>)}</SelectContent></Select></div>
    <div className="space-y-2"><label htmlFor="payout-holder" className="text-sm">收款户名</label><Input id="payout-holder" autoComplete="off" value={holderName} maxLength={100} disabled={pending !== null} onChange={event => setHolderName(event.target.value)} /></div>
    <div className="space-y-2"><label htmlFor="payout-account" className="text-sm">{kind === "bank" ? "银行账号" : kind === "alipay" ? "支付宝账号（手机号或邮箱）" : "微信收款 OpenID"}</label><Input id="payout-account" autoComplete="off" inputMode={kind === "bank" ? "numeric" : "text"} value={account} maxLength={128} disabled={pending !== null} onChange={event => setAccount(event.target.value)} /></div>
    {kind === "bank" && <><div className="space-y-2"><label htmlFor="payout-bank" className="text-sm">收款银行及支行</label><Input id="payout-bank" value={bankName} maxLength={80} disabled={pending !== null} onChange={event => setBankName(event.target.value)} /></div><div className="space-y-2"><label htmlFor="payout-bank-code" className="text-sm">收款行联行号</label><Input id="payout-bank-code" inputMode="numeric" value={bankCode} maxLength={12} disabled={pending !== null} onChange={event => setBankCode(event.target.value)} /></div><div className="space-y-2"><label htmlFor="payout-account-type" className="text-sm">账户类型</label><Select value={accountType} disabled={pending !== null} onValueChange={value => { if (value) setAccountType(value); }}><SelectTrigger id="payout-account-type" className="h-11 w-full"><SelectValue>{accountType === "business" ? "对公账户" : "个人银行卡"}</SelectValue></SelectTrigger><SelectContent><SelectItem value="business">对公账户</SelectItem><SelectItem value="personal">个人银行卡</SelectItem></SelectContent></Select></div></>}
    {kind === "wechat" && <><div className="space-y-2"><label htmlFor="payout-app-id" className="text-sm">微信应用 AppID</label><Input id="payout-app-id" value={appId} disabled={pending !== null} onChange={event => setAppId(event.target.value)} /></div><p className="text-sm text-muted-foreground">OpenID 必须来自对应应用的微信授权记录，填写微信号或收款码不能代替授权。平台核对后才可使用。</p></>}
    <p className="text-sm leading-6 text-muted-foreground">资料审核前不能自动提现。更换账户需要重新提交审核，不会改变已提交提现的收款方。</p>
    <Button type="submit" aria-busy={save.isPending} disabled={save.isPending}>{save.isPending ? "正在提交账户审核…" : pending ? "重试本次绑定" : "提交账户审核"}</Button>
    {validation && <p role="alert" className="text-sm text-destructive">{validation}</p>}{save.isError && <p role="alert" className="text-sm text-destructive">{save.error.message}</p>}{save.isSuccess && <p role="status" aria-live="polite" className="text-sm">账户已提交，等待审核。</p>}
  </form>;
}

function AccountReview({ merchantId, account, refresh, close }: { merchantId: string; account: PayoutAccount; refresh: () => Promise<PayoutAccount[]>; close: () => void }) {
  const [reference, setReference] = useState(""), [details, setDetails] = useState<Record<string, string> | null>(null), [confirming, setConfirming] = useState<"approve" | "reject" | "revoke" | null>(null), [reviewError, setReviewError] = useState(""), [checking, setChecking] = useState(false);
  const client = useQueryClient();
  useEffect(() => {
    if (!details) return;
    const timer = window.setTimeout(() => setDetails(null), 60000);
    function hideDetailsWhenBackgrounded() { if (document.visibilityState === "hidden") setDetails(null); }
    document.addEventListener("visibilitychange", hideDetailsWhenBackgrounded);
    return () => { window.clearTimeout(timer); document.removeEventListener("visibilitychange", hideDetailsWhenBackgrounded); };
  }, [details]);
  const operation = useMutation({ retry: false, mutationFn: async (decision: "reveal" | "approve" | "reject" | "revoke") => {
    const session = await merchantRequest<PayoutAccess>("payouts/session", { merchantId });
    if (!session.canReview) throw new Error("需要当前管理员权限。");
    if (decision !== "reveal" && !reference.trim()) throw new Error("请填写账户归属核对依据或拒绝原因。");
    const value = await merchantRequest<Record<string, string>>(`payouts/accounts/${account.id}/${decision === "reveal" ? "reveal" : "review"}`, { merchantId }, undefined, { token: session.csrfToken, body: decision === "reveal" ? {} : { decision, reference: reference.trim() } });
    if (decision === "reveal") setDetails(value);
    else { setDetails(null); await client.invalidateQueries({ queryKey: ["merchant-console", merchantId] }); close(); }
  } });
  const labels: Record<string, string> = { holderName: "收款户名", account: "收款账号", bankName: "开户银行", bankCode: "联行号", appId: "微信 AppID", accountType: "账户类型" };
  async function reviewAccount() {
    if (!confirming) return;
    setChecking(true); setReviewError("");
    try {
      const latest = (await refresh()).find(item => item.id === account.id);
      const expectedStatus = confirming === "revoke" ? "APPROVED" : "PENDING";
      if (!latest || latest.status !== expectedStatus || latest.label !== account.label) { setReviewError("账户状态已变化，刷新记录后重新核对。"); return; }
      await operation.mutateAsync(confirming);
    } catch (error) { setReviewError(error instanceof Error ? error.message : "审核结果未确认，请刷新账户记录后核对。"); }
    finally { setChecking(false); }
  }
  function prepare(decision: "approve" | "reject" | "revoke") { operation.reset(); setReviewError(""); setConfirming(decision); }
  return <section className="space-y-4 rounded-lg border p-5" aria-label="审核收款账户" aria-busy={operation.isPending || checking}><h4 className="font-medium">{account.label}</h4><div className="flex flex-wrap items-center gap-2"><Button type="button" variant="outline" disabled={operation.isPending || checking} onClick={() => { operation.reset(); operation.mutate("reveal"); }}>{operation.isPending && operation.variables === "reveal" ? "正在读取资料…" : details ? "重新读取完整资料" : "查看完整资料"}</Button>{details && <Button type="button" variant="ghost" onClick={() => setDetails(null)}>隐藏资料</Button>}</div>{details && <dl className="space-y-2 rounded-md bg-muted/40 p-3">{Object.entries(details).filter(([key]) => key in labels).map(([key, value]) => <div key={key}><dt className="text-sm text-muted-foreground">{labels[key]}</dt><dd className="break-all">{value === "business" ? "对公" : value === "personal" ? "个人" : value}</dd></div>)}</dl>}
    <div className="space-y-2"><label htmlFor="payout-account-reference" className="block text-sm">账户归属核对依据或审核说明</label><Input id="payout-account-reference" autoComplete="off" aria-invalid={(operation.isError || Boolean(reviewError)) && operation.variables !== "reveal" && !reference.trim()} aria-describedby="payout-account-reference-help" value={reference} maxLength={200} onChange={event => { setReference(event.target.value); operation.reset(); setReviewError(""); }} /><p id="payout-account-reference-help" className="flex justify-between text-xs text-muted-foreground"><span>批准、拒绝或停用时必填，供后续查阅。</span><span>{reference.length}/200</span></p></div><div className="flex flex-wrap gap-2">{account.status === "PENDING" && <><Button type="button" disabled={operation.isPending || checking || !reference.trim()} onClick={() => prepare("approve")}>核对并批准账户</Button><Button type="button" variant="outline" disabled={operation.isPending || checking || !reference.trim()} onClick={() => prepare("reject")}>拒绝账户</Button></>}{account.status === "APPROVED" && <Button type="button" variant="outline" disabled={operation.isPending || checking || !reference.trim()} onClick={() => prepare("revoke")}>停用收款账户</Button>}<Button type="button" variant="ghost" disabled={operation.isPending || checking} onClick={close}>关闭审核</Button></div>{confirming && <div role="group" aria-label="确认收款账户审核" className="space-y-3 rounded-md border border-amber-500/40 bg-amber-500/5 p-4"><p className="font-medium">{checking ? "正在刷新账户状态…" : confirming === "approve" ? `确认批准 ${account.label}，使其符合提现申请条件？` : confirming === "reject" ? `确认拒绝 ${account.label} 的收款账户？` : `确认停用 ${account.label}？`}</p><div className="flex flex-wrap gap-2"><Button type="button" disabled={operation.isPending || checking} onClick={() => { void reviewAccount(); }}>{operation.isPending ? "正在提交…" : checking ? "正在核对…" : confirming === "approve" ? "确认批准账户" : confirming === "reject" ? "确认拒绝账户" : "确认停用账户"}</Button><Button type="button" variant="ghost" disabled={operation.isPending || checking} onClick={() => setConfirming(null)}>返回核对</Button></div></div>}{(reviewError || operation.error) && <p role="alert" className="text-sm text-destructive">{reviewError || operation.error?.message}</p>}
  </section>;
}
