import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { createFaPiaoClient, FaPiaoCredentials, FaPiaoReply } from "./fa-piao-client.ts";
import { InvoiceError, type InvoiceAccess, type InvoiceProfile } from "./model.ts";
import type { TaxLoginBinding, taxLoginStore } from "./tax-login-store.ts";

const CHALLENGE_MS = 5 * 60_000;
const RESEND_MS = 60_000;
const RENEW_CHECK_MS = 15 * 60_000;
const inputSchema = z.object({
  method: z.enum(["sms", "qr", "renew"]), password: z.string().min(1).max(256).optional(),
  sms: z.string().regex(/^\d{4,8}$/).optional(), challenge: z.string().uuid().optional(),
  remember: z.boolean().default(false),
}).strict().refine(input => {
  if (input.method === "renew") return input.remember && !!input.password && !input.challenge && !input.sms;
  return input.method === "sms" ? !input.challenge || Boolean(input.sms) : !input.sms;
});

type Challenge = {
  id: string; merchantId: string; userId: string; method: "sms" | "qr"; expiresAt: number; qrId?: string;
};
type LoginReply = {
  status: "AUTHORIZED" | "SMS_REQUIRED" | "QR_REQUIRED" | "FACE_REQUIRED" | "PENDING" | "FAILED";
  challenge?: string; qrData?: string;
};
type Merchant = Pick<InvoiceAccess, "merchantId" | "epayMerchantId">;
type Options = {
  client: ReturnType<typeof createFaPiaoClient>;
  credentials: FaPiaoCredentials;
  matches: (profile: InvoiceProfile) => boolean;
  store: ReturnType<typeof taxLoginStore>;
  eligible: (merchant: Merchant) => boolean;
  clock: () => number;
};
export type TaxLogin = ReturnType<typeof createTaxLogin>;

const qrResponse = z.object({
  ewmid: z.string().min(1).max(512),
  qrcode: z.string().transform(value => value.replace(/^data:image\/(?:png|jpeg);base64,/i, ""))
    .pipe(z.string().regex(/^[A-Za-z0-9+/]+={0,2}$/)),
});

function smsSent(reply: FaPiaoReply) {
  return reply.code === 200 && typeof reply.fields.msg === "string" && /验证码|短信/.test(reply.fields.msg);
}

export function createTaxLogin({ client, credentials, matches, store, eligible, clock }: Options) {
  let challenge: Challenge | undefined;
  let busy = false;
  let nextStart = 0;
  const identity = { accountId: credentials.accountId, sellerTaxId: credentials.sellerTaxId, username: credentials.username };

  function sameSeller(saved: TaxLoginBinding) {
    return saved.accountId === identity.accountId && saved.sellerTaxId === identity.sellerTaxId && saved.username === identity.username;
  }

  function bound(saved: TaxLoginBinding, merchant: Merchant) {
    return saved.merchantId === merchant.merchantId && saved.epayMerchantId === merchant.epayMerchantId && sameSeller(saved);
  }

  function rememberFace(merchant: Merchant) {
    if (!eligible(merchant)) return;
    store.face.save({ ...identity, merchantId: merchant.merchantId, epayMerchantId: merchant.epayMerchantId, verifiedAt: clock() });
  }

  function pendingFace(merchant: Merchant, resolved: boolean) {
    const face = store.face.read();
    if (!face || !bound(face, merchant)) return undefined;
    if (!resolved) return face.verifiedAt;
    store.face.remove();
    return undefined;
  }

  function state(merchant: Merchant) {
    const saved = store.read();
    const autoRenew = Boolean(saved && bound(saved, merchant));
    return { autoRenew, paused: autoRenew && saved?.paused === true,
      smsPending: autoRenew && (saved?.smsUntil ?? 0) > clock(), retryAfterMs: client.retryAfterMs() };
  }

  function disable(merchant: Merchant) {
    if (busy) throw new InvoiceError("invoice_login_busy", 409, "tax login in progress");
    const saved = store.read();
    if (saved && bound(saved, merchant)) store.remove();
    if (challenge?.merchantId === merchant.merchantId) challenge = undefined;
  }

  async function login(access: InvoiceAccess, profile: InvoiceProfile, body: unknown,
    checkAuthorization: () => Promise<boolean>): Promise<LoginReply> {
    const parsed = inputSchema.safeParse(body);
    if (!parsed.success) throw new InvoiceError("invoice_login_invalid", 400, "invalid login input");
    if (access.role !== "admin" || !access.userId || !matches(profile) || !eligible(access))
      throw new InvoiceError("invoice_forbidden", 403, "tax login unavailable");
    if (busy) throw new InvoiceError("invoice_login_busy", 409, "tax login in progress");
    const input = parsed.data;
    const saved = store.read();
    const current = saved && bound(saved, access) ? saved : null;
    const password = input.password ?? current?.password;
    if (!password) throw new InvoiceError("invoice_login_invalid", 400, "missing login password");
    const pending = challenge;
    if (input.challenge) {
      if (!pending || pending.expiresAt <= clock() || pending.id !== input.challenge || pending.method !== input.method ||
          pending.merchantId !== access.merchantId || pending.userId !== access.userId)
        throw new InvoiceError("invoice_login_expired", 409, "login challenge expired");
    } else if (input.sms) {
      if (!current || input.password || current.smsUntil <= clock())
        throw new InvoiceError("invoice_login_expired", 409, "login challenge expired");
    } else if (input.method !== "renew" && clock() < nextStart) {
      throw new InvoiceError("invoice_login_busy", 409, "login recently requested");
    }
    busy = true;
    try {
      const first = !input.challenge && !input.sms;
      if (client.retryAfterMs()) throw new InvoiceError("fapiao_code_429", 409, "tax login rate limited");
      if (input.method === "renew") {
        const status = await client.loginStatus();
        if (status.code === 429) throw new InvoiceError("fapiao_code_429", 409, "tax login rate limited");
        const awaitingFace = status.code === 430;
        if ((status.code !== 200 && !awaitingFace) || !eligible(access))
          throw new InvoiceError("invoice_not_authorized", 409, "seller login required");
        store.save({ ...identity, merchantId: access.merchantId, epayMerchantId: access.epayMerchantId,
          password, paused: awaitingFace, smsUntil: 0 });
        challenge = undefined;
        return { status: awaitingFace ? "FACE_REQUIRED" : "AUTHORIZED" };
      }
      if (first) {
        const before = await client.loginStatus();
        if (before.code === 429) throw new InvoiceError("fapiao_code_429", 409, "tax login rate limited");
        if (before.code === 200) {
          challenge = undefined;
          return { status: await checkAuthorization() ? "AUTHORIZED" : "FAILED" };
        }
        if (before.code === 430) return { status: "FACE_REQUIRED" };
        if (before.code !== 420 || !eligible(access)) return { status: "FAILED" };
        nextStart = clock() + RESEND_MS;
        challenge = undefined;
        if (current) store.save({ ...current, paused: true, smsUntil: 0 });
      } else if (input.sms) {
        challenge = undefined;
        if (current?.smsUntil) store.save({ ...current, smsUntil: 0 });
      }
      const reply = await client.signIn(password, input.method === "qr"
        ? { ewmlx: "10", ...(input.challenge && pending?.qrId ? { ewmid: pending.qrId } : {}) }
        : input.sms ? { sms: input.sms } : {});
      if (reply.code === 429) {
        challenge = undefined;
        throw new InvoiceError("fapiao_code_429", 409, "tax login rate limited");
      }
      const remember = input.remember || (current && !input.password);
      const renewal = { ...identity, merchantId: access.merchantId, epayMerchantId: access.epayMerchantId,
        password, smsUntil: 0 };
      if (reply.code === 430) {
        challenge = undefined;
        // Preserve the administrator's opt-in across the SMS/QR to face verification transition.
        if (!first && remember && eligible(access)) store.save({ ...renewal, paused: true });
        return { status: "FACE_REQUIRED" };
      }
      if (first && input.method === "qr" && reply.code === 310) {
        const qr = qrResponse.safeParse(reply.fields.data);
        if (!qr.success) return { status: "FAILED" };
        challenge = { id: randomUUID(), method: "qr", expiresAt: clock() + CHALLENGE_MS,
          merchantId: access.merchantId, userId: access.userId, qrId: qr.data.ewmid };
        return { status: "QR_REQUIRED", challenge: challenge.id, qrData: qr.data.qrcode };
      }
      if (first && input.method === "sms" && smsSent(reply)) {
        challenge = { id: randomUUID(), method: "sms", expiresAt: clock() + CHALLENGE_MS,
          merchantId: access.merchantId, userId: access.userId };
        return { status: "SMS_REQUIRED", challenge: challenge.id };
      }
      if (input.method === "qr" && !first && reply.code === 310) {
        const qr = qrResponse.safeParse(reply.fields.data);
        const waiting = typeof reply.fields.msg === "string" && /等待扫码|尚未扫码|未确认登录|等待确认/.test(reply.fields.msg);
        if (waiting || (qr.success && qr.data.ewmid === pending?.qrId)) return { status: "PENDING" };
      }
      challenge = undefined;
      if (reply.code !== 200 || !eligible(access)) return { status: "FAILED" };
      // A successful second step returns a login ID. Keep renewal paused until the seller is verified.
      if (remember && !first && typeof reply.fields.data === "string" && reply.fields.data.length > 0)
        store.save({ ...renewal, paused: true });
      if (!await checkAuthorization() || !eligible(access)) return { status: "FAILED" };
      if (remember) store.save({ ...renewal, paused: false });
      return { status: "AUTHORIZED" };
    } catch (error) {
      if (error instanceof InvoiceError && error.code === "fapiao_face_required") return { status: "FACE_REQUIRED" };
      if (error instanceof InvoiceError && error.code === "fapiao_sms_required") return { status: "FAILED" };
      throw error;
    } finally {
      busy = false;
    }
  }

  async function renew() {
    if (busy || clock() < nextStart || (challenge && challenge.expiresAt > clock())) return;
    const saved = store.read();
    if (!saved || !sameSeller(saved) || !eligible(saved)) return;
    busy = true;
    try {
      const status = await client.checkLogin(undefined, true);
      if (status.code === 200 && saved.paused) store.save({ ...saved, paused: false, smsUntil: 0 });
      if (status.code !== 420 || saved.paused || !eligible(saved)) return;
      // Persist the pause before making a call that may send an SMS, including across restarts.
      store.save({ ...saved, paused: true, smsUntil: 0 });
      nextStart = clock() + RESEND_MS;
      const reply = await client.signIn(saved.password, {});
      if (smsSent(reply)) store.save({ ...saved, paused: true, smsUntil: clock() + CHALLENGE_MS });
      else if (reply.code === 200 && (await client.checkLogin(undefined, true)).code === 200)
        store.save({ ...saved, paused: false, smsUntil: 0 });
    } finally {
      busy = false;
    }
  }

  function start() {
    let running: Promise<void> | undefined;
    const timer = setInterval(() => {
      running = renew().catch(() => console.error("tax_login_renewal_unavailable"));
    }, RENEW_CHECK_MS);
    timer.unref();
    return async () => {
      clearInterval(timer);
      await running;
    };
  }
  return { login, state, disable, start, rememberFace, pendingFace };
}
