import { useEffect, useRef, useState, type FormEvent } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { Radio } from "@base-ui/react/radio";
import { RadioGroup } from "@base-ui/react/radio-group";
import { merchantRequest, MerchantConsoleError } from "@/api/merchant-console";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { TaxQrCode } from "@/components/TaxQrCode";
import type { TaxInvoiceSession } from "./merchant-tax-invoices";

type LoginMethod = "sms" | "qr";
type LoginReply = {
  merchantId: string;
  status: "AUTHORIZED" | "SMS_REQUIRED" | "QR_REQUIRED" | "FACE_REQUIRED" | "PENDING" | "FAILED";
  challenge?: string;
  qrData?: string;
};
type Verification = { challenge: string; qrData?: string; useSaved: boolean };
type LoginProps = {
  merchantId: string;
  session: TaxInvoiceSession;
  needsLogin: boolean;
  loginSession: (signal: AbortSignal) => Promise<TaxInvoiceSession>;
  onFaceRequired: (required: boolean) => void;
};

export function InvoiceTaxLogin({ merchantId, session, needsLogin, loginSession, onFaceRequired }: LoginProps) {
  const client = useQueryClient();
  const sessionKey = ["merchant-console", merchantId, "tax-invoice-session", "admin"];
  const password = useRef<HTMLInputElement>(null);
  const sms = useRef<HTMLInputElement>(null);
  const request = useRef<AbortController | null>(null);
  const [busy, setBusy] = useState<"login" | "disable" | null>(null);
  const [method, setMethod] = useState<LoginMethod>("sms");
  const [remember, setRemember] = useState(false);
  const [verification, setVerification] = useState<Verification | null>(null);
  const [restart, setRestart] = useState(false);
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");
  const autoRenew = session.taxLogin?.autoRenew === true;
  const awaitingFace = session.authorizationIssue === "fapiao_face_required";
  const setupRenewal = (session.canRequest || awaitingFace) && !!session.taxLogin && !autoRenew && !verification;
  const pendingSms = session.taxLogin?.smsPending === true && !restart && !verification;
  const useSaved = verification?.useSaved ?? autoRenew;
  const needsSms = pendingSms || (!!verification && !verification.qrData);
  const showLogin = session.canConfigure && session.providerConfigured && !!session.profile &&
    (setupRenewal || needsLogin || session.taxLogin?.smsPending
      || (session.taxLogin?.paused && session.taxLogin.pauseReason !== "face") || !!verification);

  useEffect(() => () => request.current?.abort(), []);

  function clearLogin() {
    if (password.current) password.current.value = "";
    if (sms.current) sms.current.value = "";
    setVerification(null);
    setRemember(false);
    setRestart(false);
    setNotice("");
    setError("");
    onFaceRequired(false);
  }

  function restartLogin() {
    clearLogin();
    setRestart(true);
  }

  function acceptReply(reply: LoginReply) {
    switch (reply.status) {
      case "SMS_REQUIRED":
      case "QR_REQUIRED": {
        const qrData = reply.status === "QR_REQUIRED" ? reply.qrData : undefined;
        if (!reply.challenge || (reply.status === "QR_REQUIRED" && !qrData)) {
          clearLogin();
          setError("未收到完整的验证信息，请重新发起登录。");
          return;
        }
        setVerification({ challenge: reply.challenge, qrData, useSaved });
        return;
      }
      case "PENDING":
        setNotice("验证仍在处理中，请完成验证后再次确认。");
        return;
      case "FACE_REQUIRED":
        clearLogin();
        onFaceRequired(true);
        if (!setupRenewal && !session.faceVerifiedAt) setNotice("请使用下方的人脸核验入口完成开票员身份验证。");
        return;
      case "AUTHORIZED":
        clearLogin();
        setNotice(setupRenewal ? "已加密保存开票员密码。" : "开票授权已核验。");
        return;
      default:
        clearLogin();
        setError("数电平台登录失败，请核对密码和验证信息后重新登录。");
    }
  }

  function showLoginError(cause: unknown, action: "login" | "disable") {
    const code = cause instanceof MerchantConsoleError ? cause.code : "";
    switch (code) {
      case "fapiao_code_429":
        clearLogin();
        setNotice("数电平台繁忙，正在等待自动核验登录状态。");
        return;
      case "invoice_login_busy":
        setError("登录请求正在处理。两次发起登录至少间隔 60 秒，请稍后再试。");
        return;
      case "invoice_login_expired":
        restartLogin();
        setError("本次验证已过期，请重新发起登录。");
        return;
      case "invoice_login_invalid":
        if (sms.current) sms.current.value = "";
        setError("请核对开票员密码，短信验证码应为 4 至 8 位数字。");
        return;
      default:
        setError(action === "disable" ? "关闭续登的结果尚未确认，请核对最新状态。" : "登录结果尚未确认，请先核对开票授权状态。");
    }
  }

  // Keep credentials in the form for this challenge only, outside the mutation cache.
  async function submit(action: "login" | "disable") {
    if (request.current) return;
    const controller = new AbortController();
    request.current = controller;
    setBusy(action);
    setNotice("");
    setError("");
    let submitted = false;
    try {
      const current = await loginSession(controller.signal);
      if (controller.signal.aborted) return;
      const token = current.csrfToken!;
      const newSms = current.taxLogin?.smsPending && !pendingSms && !verification && !restart;
      const statusChanged = current.canRequest !== session.canRequest || current.taxLogin?.autoRenew !== session.taxLogin?.autoRenew;
      if (current.profile?.version !== session.profile?.version || (action === "login" && (statusChanged || newSms))) {
        clearLogin();
        client.setQueryData(sessionKey, current);
        return;
      }
      submitted = true;
      if (action === "disable") {
        await merchantRequest("tax-invoices/tax-login/disable", { merchantId }, controller.signal, { token, body: {} });
        if (!controller.signal.aborted) clearLogin();
      } else {
        const code = sms.current?.value.trim();
        const body = pendingSms ? { method: "sms", sms: code } : {
          method: setupRenewal ? "renew" : method, remember: useSaved || remember,
          ...(!useSaved && { password: password.current?.value }),
          ...(verification && { challenge: verification.challenge }),
          ...(needsSms && { sms: code }),
        };
        const reply = await merchantRequest<LoginReply>("tax-invoices/tax-login", { merchantId }, controller.signal, { token, body });
        if (!controller.signal.aborted) {
          if (sms.current) sms.current.value = "";
          acceptReply(reply);
          if (["SMS_REQUIRED", "QR_REQUIRED", "PENDING"].includes(reply.status)) submitted = false;
        }
      }
    } catch (cause) {
      if (controller.signal.aborted) return;
      if (cause instanceof MerchantConsoleError && (cause.status === 401 || cause.status === 403)) {
        submitted = false;
        setError("管理员会话已失效，请在另一标签页重新登录后返回此处提交。");
      } else if (!submitted) {
        setError("暂时无法刷新管理员会话，请稍后重试。");
      } else {
        showLoginError(cause, action);
      }
    } finally {
      if (!controller.signal.aborted) {
        if (submitted) await client.invalidateQueries({ queryKey: sessionKey });
        request.current = null;
        setBusy(null);
      }
    }
  }

  function login(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    void submit("login");
  }

  if (!showLogin && !autoRenew && !error) return null;
  const startLabel = method === "qr" ? "获取登录二维码" : "发送短信验证码";
  const confirmLabel = needsSms ? "提交短信验证码" : "已扫码，确认登录";
  const renewalLabel = awaitingFace ? "保存密码，授权后自动续登" : "保存并开启自动续登";
  const submitLabel = setupRenewal ? renewalLabel : verification || pendingSms ? confirmLabel : startLabel;
  const renewalHelp = awaitingFace
    ? "可先加密保存密码。数电平台确认授权后，系统才会恢复自动续登。保存时不会发送短信。"
    : "当前已获授权。这里的密码将在下次登录失效时使用，保存时不会发送短信。";
  return <section className="space-y-4 rounded-md bg-muted/40 p-4">
    <h3 className="font-medium">{setupRenewal ? "自动续登（可选）" : "数电平台登录"}</h3>
    {showLogin && <form autoComplete="off" onSubmit={login} className="space-y-4">
      <p className="text-sm text-muted-foreground">{setupRenewal ? renewalHelp : pendingSms
        ? "自动续登已发送短信，请填写开票员收到的验证码。"
        : session.taxLogin?.paused && session.taxLogin.pauseReason === "sms"
          ? "上次短信验证已过期，可使用已保存密码重新发送验证码。"
          : session.taxLogin?.paused && session.taxLogin.pauseReason === "face"
            ? "数电平台要求人脸核验。请完成页面下方的核验后，系统会自动检查授权状态。"
          : session.taxLogin?.paused && session.taxLogin.pauseReason === "provider"
            ? "自动登录未完成，请确认平台状态后使用已保存密码重新发起验证。"
            : "使用本商户已绑定的开票企业和开票员资料。"}</p>
      {!pendingSms && <>
        {!useSaved && <label className="block max-w-md space-y-2 text-sm">开票员密码
          <Input ref={password} type="password" autoComplete="off" maxLength={256} required readOnly={!!verification || !!busy} />
        </label>}
        {!setupRenewal && !verification && <RadioGroup<LoginMethod> aria-label="登录验证方式" value={method} onValueChange={setMethod} disabled={!!busy} className="flex flex-wrap gap-4 text-sm">
          {(["sms", "qr"] as const).map(value => <label key={value} className="flex cursor-pointer items-center gap-2">
            <Radio.Root value={value} className="flex size-4 items-center justify-center rounded-full border border-input focus-visible:ring-2 focus-visible:ring-ring">
              <Radio.Indicator className="size-2 rounded-full bg-primary" />
            </Radio.Root>
            {value === "sms" ? "短信验证" : "税务 APP 扫码"}
          </label>)}
        </RadioGroup>}
        {!useSaved && !verification && <div className="space-y-2">
          <label className="flex items-center gap-2 text-sm"><Checkbox checked={remember} onCheckedChange={setRemember} disabled={!!busy} />加密保存开票员密码并自动续登</label>
          <p className="text-sm leading-6 text-muted-foreground">开启后每 15 分钟检查一次登录状态。登录失效时自动尝试一次，可能触发短信。需要验证时由开票员在此完成。</p>
        </div>}
      </>}
      {needsSms && <label className="block max-w-md space-y-2 text-sm">开票员短信验证码
        <Input ref={sms} inputMode="numeric" autoComplete="off" minLength={4} maxLength={8} required pattern="[0-9]{4,8}" disabled={!!busy} />
      </label>}
      {verification?.qrData && <div className="space-y-2">
        <p className="text-sm">请用税务 APP 扫码并确认登录。</p>
        <TaxQrCode image={verification.qrData} label="数电平台登录二维码" />
      </div>}
      <div className="flex flex-wrap gap-3">
        <Button type="submit" disabled={!!busy || !!session.taxLogin?.retryAfterMs || (setupRenewal && !remember)}>{busy === "login" ? "正在处理…" : submitLabel}</Button>
        {(verification || pendingSms) && <Button type="button" variant="outline" disabled={!!busy} onClick={restartLogin}>重新发起登录</Button>}
      </div>
    </form>}
    {autoRenew && <div className="flex flex-wrap items-center gap-3">
      <span className="text-sm">{session.taxLogin?.paused
        ? session.taxLogin.smsPending ? "密码已加密保存。短信验证码待提交，完成后系统会检查授权并恢复续登。"
          : session.taxLogin.pauseReason === "face" ? "密码已加密保存。完成数电平台人脸核验后，系统会自动恢复续登。"
            : session.taxLogin.pauseReason === "provider" ? "密码已加密保存。上次自动登录未完成，请由开票员手动重新验证。"
            : session.taxLogin.pauseReason === "sms" ? "密码已加密保存。短信验证码已过期，可点击上方按钮重新发送。"
              : "密码已加密保存。自动续登会每 15 分钟检查状态，并在登录失效时重试。"
        : "已启用加密保存和自动续登，每 15 分钟检查一次登录状态。"}</span>
      <Button type="button" variant="outline" disabled={!!busy} onClick={() => void submit("disable")}>
        {busy === "disable" ? "正在关闭…" : "关闭续登并删除已保存密码"}
      </Button>
    </div>}
    {autoRenew && session.taxLogin?.lastCheckedAt && <p className="text-xs text-muted-foreground">
      最近一次自动核验：{new Date(session.taxLogin.lastCheckedAt).toLocaleString()}（平台状态 {session.taxLogin.lastProviderCode ?? "未知"}）
      {session.taxLogin.loginRecordId ? "，核验编号 " + session.taxLogin.loginRecordId : ""}
    </p>}
    {notice && <p role="status" className="text-sm">{notice}</p>}
    {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
  </section>;
}
