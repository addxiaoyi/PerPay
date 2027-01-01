import { useState, type FormEvent } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { adminMountPath } from "@/admin-base";
import { MerchantConsoleError } from "@/api/merchant-console";
import { merchantSessionFetch } from "@/api/merchant-session";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";

type Command = { merchantOrderId: string; amount: string; subject: string; channel: string };
const channels = [{ value: "alipay_scan", label: "支付宝扫码" }, { value: "alipay_web", label: "支付宝网页" }, { value: "wechat_native", label: "微信扫码" }];
export function MerchantConsoleCreateOrder({ merchantId, enabled, availableChannels }: { merchantId: string; enabled: boolean; availableChannels?: string[] | undefined }) {
  const available = availableChannels ? channels.filter(item => availableChannels.includes(item.value)) : channels;
  const [amount, setAmount] = useState(""), [subject, setSubject] = useState(""), [channel, setChannel] = useState(available[0]?.value ?? "");
  const [command, setCommand] = useState<Command | null>(null), [validation, setValidation] = useState("");
  const client = useQueryClient();
  const create = useMutation({ retry: false, mutationFn: async (input: Command) => {
    const response = await merchantSessionFetch(`${adminMountPath()}/api/merchant/orders?merchantId=${encodeURIComponent(merchantId)}`, {
      method: "POST", credentials: "same-origin", redirect: "error", cache: "no-store", headers: { "content-type": "application/json" }, body: JSON.stringify(input),
    });
    const reply = await response.json() as { ok?: boolean; checkoutUrl?: string; order?: { status: string }; error?: string; code?: string };
    if (reply.code === "channel_unavailable") {
      const error = new MerchantConsoleError(response.status, reply.code);
      error.message = reply.error ?? "当前选择的支付方式暂不可用，请重新选择。";
      throw error;
    }
    if (!response.ok || reply.ok !== true || !reply.checkoutUrl) throw new Error(response.status === 401 ? "登录已失效，请重新登录。" : "收款链接尚未生成，可重试本次订单。");
    const url = new URL(reply.checkoutUrl);
    if (url.origin !== window.location.origin || !url.pathname.startsWith(`${adminMountPath()}/epay/main/checkout/`)) throw new Error("收款链接无效，请刷新后核对订单。");
    return { url: url.toString(), pending: reply.order?.status === "pending_sync" };
  }, onSuccess: async () => { await client.invalidateQueries({ queryKey: ["merchant-console", merchantId] }); }, onError: error => { if (error instanceof MerchantConsoleError && ([400, 401, 403, 404, 409].includes(error.status) || error.code === "channel_unavailable")) setCommand(null); } });
  function submitOrder(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (command) { create.mutate(command); return; }
    if (!/^(?:[1-9]\d{0,7}(?:\.\d{1,2})?|0\.\d{1,2})$/.test(amount.trim()) || Number(amount) <= 0 || !subject.trim()) { setValidation("请填写有效金额（最多两位小数）和收款说明。"); return; }
    if (!available.some(item => item.value === channel)) { setValidation("当前所选支付方式已不可用，请刷新后重新选择。"); return; }
    const input = { merchantOrderId: `console_${crypto.randomUUID().replaceAll("-", "")}`, amount: amount.trim(), subject: subject.trim(), channel };
    setCommand(input); setValidation(""); create.mutate(input);
  }
  if (!enabled) return <p className="text-sm text-muted-foreground">升级期间暂不创建新收款订单。</p>;
  if (!available.length) return <p role="status" className="text-sm text-muted-foreground">当前没有可用的收款方式，请联系管理员配置。</p>;
  return <form aria-busy={create.isPending} onSubmit={submitOrder} className="max-w-xl space-y-4 rounded-lg border p-5"><h2 className="text-xl font-semibold">创建收款</h2><p className="text-sm leading-6 text-muted-foreground">收款链接使用所选渠道创建订单。网络中断后可重试同一笔订单，避免重复生成。</p><div className="space-y-2"><label htmlFor="collect-subject" className="text-sm">收款说明</label><Input id="collect-subject" autoComplete="off" value={subject} maxLength={127} disabled={command !== null} aria-invalid={Boolean(validation && !subject.trim())} onChange={event => { setSubject(event.target.value); setValidation(''); }} /></div><div className="grid gap-4 sm:grid-cols-2"><div className="space-y-2"><label htmlFor="collect-amount" className="text-sm">金额（元）</label><Input id="collect-amount" type="text" inputMode="decimal" autoComplete="off" value={amount} maxLength={12} disabled={command !== null} aria-invalid={Boolean(validation && !/^(?:[1-9]\d{0,7}(?:\.\d{1,2})?|0\.\d{1,2})$/.test(amount.trim()))} onChange={event => { setAmount(event.target.value); setValidation(''); }} /></div><div className="space-y-2"><label htmlFor="collect-channel" className="text-sm">支付方式</label><Select value={channel} disabled={command !== null || create.isPending} onValueChange={value => { if (value) { setChannel(value); setValidation(''); } }}><SelectTrigger id="collect-channel"><SelectValue>{channels.find(item => item.value === channel)?.label ?? "选择支付方式"}</SelectValue></SelectTrigger><SelectContent>{available.map(item => <SelectItem key={item.value} value={item.value}>{item.label}</SelectItem>)}</SelectContent></Select></div></div>{create.data ? <div className="space-y-3 rounded-md border p-4"><p role="status" aria-live="polite" className="text-sm font-medium">{create.data.pending ? "订单已保存，正在获取渠道收款信息。" : "收款链接已生成。"}</p><a className="block break-all text-sm font-medium underline underline-offset-4" href={create.data.url} target="_blank" rel="noopener noreferrer">打开收款页面（新标签页）</a><p className="text-xs text-muted-foreground">此链接对应当前订单。新收款请先使用“创建下一笔”。</p><Button type="button" variant="outline" onClick={() => { setCommand(null); create.reset(); setAmount(''); setSubject(''); setValidation(''); }}>创建下一笔</Button></div> : <Button disabled={create.isPending} type="submit">{create.isPending ? "正在生成…" : command ? "重试本次订单" : "生成收款链接"}</Button>}{validation && <p role="alert" className="text-sm text-destructive">{validation}</p>}{create.isError && <p role="alert" className="text-sm text-destructive">{create.error instanceof MerchantConsoleError && create.error.status === 409 ? create.error.message : create.error.message}</p>}</form>;
}
