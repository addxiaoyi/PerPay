import { createHmac, randomBytes } from "node:crypto";
import { closeSync, lstatSync, openSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, resolve } from "node:path";
import { readBoundedBody } from "../epay-compat/main-order-auth.ts";
import { ensurePrivateDirectory } from "../infrastructure/storage/permissions.ts";
import { parseStrictJson } from "../http/strict-json.ts";

const ORIGIN = "https://api.fa-piao.com";
const TIMEOUT_MS = 10_000;
export const STATUS_REUSE_MS = 120_000;
const MAX_REPLY_BYTES = 64 * 1024;
const TOKEN_TTL_MS = 30 * 24 * 60 * 60_000;
const TOKEN_FAILURE_TTL_MS = 60_000;
const MAX_TOKEN_FILE_BYTES = 16_384;
const TOKEN_PATH = "/v5/enterprise/authorization";
const PATHS = {
  login: "/v5/enterprise/queryFaceAuthState",
  signIn: "/v5/enterprise/loginDppt",
  faceImage: "/v5/enterprise/getFaceImg",
  faceState: "/v5/enterprise/getFaceState",
  issue: "/v5/enterprise/blueTicket",
  salesDetails: "/v5/enterprise/queryMx",
  salesList: "/v5/enterprise/queryRepair",
  seller: "/v5/enterprise/seachNsrxx",
  credit: "/v5/enterprise/creditLine",
  details: "/v5/enterprise/retMsg",
  files: "/v5/enterprise/pdfOfdXml",
} as const;

export type FaPiaoCredentials = {
  appKey: string; appSecret: string; accountId: string; sellerTaxId: string; sellerName: string;
  username: string; plan: "6" | "7"; sellerAddressPhone?: string | undefined; sellerBankAccount?: string | undefined;
  platformFees?: { itemName: string; taxCode: string; taxRateBps: 100 | 300; enabled: boolean; validUntil: number } | undefined;
};
export type FaPiaoReply = { code: number; fields: Record<string, unknown> };

function rateLimitDelay(fields: FaPiaoReply["fields"]) {
  const message = [fields.msg, fields.data].filter(value => typeof value === "string").join(" ");
  const seconds = message.match(/([0-9]{1,5}) *秒/);
  return seconds ? (Number(seconds[1]) + 2) * 1000 : STATUS_REUSE_MS;
}
export type FaPiaoFaceAuthSession = { rzid: string; source: "swj" | "grsds"; qrData: string };
export type FaPiaoFaceAuthStatus = { rzid: string; state: "PENDING" | "AUTHORIZED" | "EXPIRED" };
export class FaPiaoError extends Error {
  readonly code: string;
  readonly outcome: "NOT_SUBMITTED" | "UNKNOWN";
  constructor(code: string, outcome: "NOT_SUBMITTED" | "UNKNOWN") {
    super(`fa-piao protocol: ${code}`);
    this.name = "FaPiaoError";
    this.code = code;
    this.outcome = outcome;
  }
}

export function faPiaoSignature(method: string, path: string, nonce: string, timestamp: string, appKey: string, appSecret: string): string {
  const canonical = `Method=${method}&Path=${path}&RandomString=${nonce}&TimeStamp=${timestamp}&AppKey=${appKey}`;
  return createHmac("sha256", appSecret).update(canonical, "utf8").digest("hex").toUpperCase();
}

export function faPiaoFields(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new FaPiaoError("invalid_response", "UNKNOWN");
  return value as Record<string, unknown>;
}

// Match the provider SDK's nested field names for blue invoice lines.
function invoiceForm(fields: Record<string, unknown>): FormData {
  const form = new FormData();
  for (const [key, value] of Object.entries(fields)) {
    if (key === "fyxm" && Array.isArray(value)) {
      value.forEach((line, index) => {
        for (const [field, entry] of Object.entries(faPiaoFields(line))) {
          form.append(`fyxm[${index}][${field}]`, String(entry));
        }
      });
    } else if (value !== undefined && value !== null) {
      form.append(key, String(value));
    }
  }
  return form;
}

export function createFaPiaoClient(options: {
  credentials: FaPiaoCredentials; allowIssue: boolean; transport?: typeof fetch; clock?: () => number;
  tokenFile?: string | undefined;
}) {
  const credentials = { ...options.credentials }, transport = options.transport ?? fetch, clock = options.clock ?? Date.now;
  let token: string | undefined, tokenUntil = 0, pendingToken: Promise<string> | undefined;
  let tokenFailure: FaPiaoError | undefined, retryTokenAt = 0;
  let tokenLoaded = false;
  const tokenFile = options.tokenFile ? resolve(options.tokenFile) : undefined;

  function loadToken(): { token: string; expiresAt: number } | undefined {
    if (!tokenFile) return undefined;
    try {
      const linkStat = lstatSync(tokenFile);
      if (!linkStat.isFile() || linkStat.isSymbolicLink()) throw new Error("fa-piao token file must be a private ordinary file");
      const tokenStat = statSync(tokenFile);
      if (tokenStat.size > MAX_TOKEN_FILE_BYTES
          || (process.platform !== "win32" && (tokenStat.mode & 0o077) !== 0)) throw new Error("fa-piao token file must be private");
      const entry = faPiaoFields(parseStrictJson(readFileSync(tokenFile)));
      if (entry.appKey !== credentials.appKey || entry.accountId !== credentials.accountId
          || entry.sellerTaxId !== credentials.sellerTaxId || entry.username !== credentials.username
          || entry.plan !== credentials.plan || typeof entry.token !== "string"
          || !/^[\x21-\x7e]{1,4096}$/.test(entry.token) || !Number.isSafeInteger(entry.expiresAt)) return undefined;
      if (Number(entry.expiresAt) <= clock()) return undefined;
      return { token: entry.token, expiresAt: Number(entry.expiresAt) };
    } catch (error) {
      if (error instanceof Error && "code" in error && (error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw error;
    }
  }

  function saveToken(value: string, expiresAt: number): void {
    if (!tokenFile) return;
    const directory = ensurePrivateDirectory(dirname(tokenFile));
    const temporary = resolve(directory, `.${basename(tokenFile)}-${randomBytes(12).toString("hex")}.tmp`);
    let tokenFileDescriptor: number | undefined;
    try {
      tokenFileDescriptor = openSync(temporary, "wx", 0o600);
      writeFileSync(tokenFileDescriptor, JSON.stringify({ appKey: credentials.appKey, accountId: credentials.accountId,
        sellerTaxId: credentials.sellerTaxId, username: credentials.username, plan: credentials.plan,
        token: value, expiresAt }) + "\n");
      renameSync(temporary, tokenFile);
    } catch (error) {
      try { unlinkSync(temporary); }
      catch (cleanupError) {
        if (!(cleanupError instanceof Error) || !("code" in cleanupError) || (cleanupError as NodeJS.ErrnoException).code !== "ENOENT") throw cleanupError;
      }
      throw error;
    } finally {
      if (tokenFileDescriptor !== undefined) closeSync(tokenFileDescriptor);
    }
  }

  function clearToken(rejectedToken: string): void {
    if (token === rejectedToken) {
      token = undefined;
      tokenUntil = 0;
      tokenLoaded = false;
    }
    if (!tokenFile) return;
    if (loadToken()?.token !== rejectedToken) return;
    try { unlinkSync(tokenFile); }
    catch (error) {
      if (!(error instanceof Error) || !("code" in error) || (error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }

  async function request(path: string, body: Record<string, unknown>, authorization?: string, signal?: AbortSignal): Promise<FaPiaoReply> {
    const isIssue = path === PATHS.issue;
    if (isIssue && !options.allowIssue) throw new FaPiaoError("issuance_disabled", "NOT_SUBMITTED");
    if (signal?.aborted) throw new FaPiaoError("request_aborted", "NOT_SUBMITTED");
    const timestamp = clock();
    if (!Number.isSafeInteger(timestamp) || timestamp < 0) throw new FaPiaoError("invalid_clock", "NOT_SUBMITTED");
    const nonce = randomBytes(10).toString("hex"), seconds = String(Math.floor(timestamp / 1000));
    const rawBody = JSON.stringify(body);
    const multipart = isIssue || path === PATHS.salesDetails || path === PATHS.salesList
      || path === PATHS.seller || path === PATHS.credit;
    if (Buffer.byteLength(rawBody, "utf8") > 256 * 1024) throw new FaPiaoError("request_too_large", "NOT_SUBMITTED");
    try {
      const response = await transport(`${ORIGIN}${path}`, {
        method: "POST", redirect: "error", cache: "no-store",
        signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(TIMEOUT_MS)]) : AbortSignal.timeout(TIMEOUT_MS),
        headers: {
          ...(multipart ? {} : { "Content-Type": "application/json" }), Accept: "application/json", AppKey: credentials.appKey,
          TimeStamp: seconds, RandomString: nonce,
          Sign: faPiaoSignature("POST", path, nonce, seconds, credentials.appKey, credentials.appSecret),
          ...(authorization ? { Authorization: authorization } : {}),
        }, body: multipart ? invoiceForm(body) : rawBody,
      });
      if (!response.ok) throw new Error("upstream HTTP failure");
      const limit = path === PATHS.signIn ? 256 * 1024 : MAX_REPLY_BYTES;
      const fields = faPiaoFields(parseStrictJson(await readBoundedBody(response.body, limit)));
      if (!Number.isSafeInteger(fields.code)) throw new Error("missing provider code");
      return { code: Number(fields.code), fields };
    } catch {
      // A transport failure cannot establish whether a tax invoice was issued.
      throw new FaPiaoError("response_unavailable", isIssue ? "UNKNOWN" : "NOT_SUBMITTED");
    }
  }

  async function acquireToken(signal?: AbortSignal): Promise<string> {
    const reply = await request(TOKEN_PATH, { nsrsbh: credentials.sellerTaxId, type: credentials.plan, username: credentials.username }, undefined, signal);
    if (reply.code !== 200) throw new FaPiaoError(providerError(reply.code, reply.fields), "NOT_SUBMITTED");
    const grant = faPiaoFields(reply.fields.data).token;
    if (typeof grant !== "string" || !/^[\x21-\x7e]{1,4096}$/.test(grant)) throw new FaPiaoError("invalid_token", "NOT_SUBMITTED");
    token = grant;
    tokenFailure = undefined; retryTokenAt = 0;
    tokenUntil = clock() + TOKEN_TTL_MS;
    saveToken(token, tokenUntil);
    return grant;
  }

  async function accessToken(signal?: AbortSignal): Promise<string> {
    if (signal?.aborted) throw new FaPiaoError("request_aborted", "NOT_SUBMITTED");
    if (!tokenLoaded) {
      const cached = loadToken();
      token = cached?.token;
      tokenUntil = cached?.expiresAt ?? 0;
      tokenLoaded = true;
    }
    if (token && clock() < tokenUntil) return token;
    if (tokenFailure && clock() < retryTokenAt) throw tokenFailure;
    pendingToken ??= acquireToken(signal).catch(error => {
      if (error instanceof FaPiaoError && error.code !== "request_aborted") { tokenFailure = error; retryTokenAt = clock() + TOKEN_FAILURE_TTL_MS; }
      throw error;
    }).finally(() => { pendingToken = undefined; });
    return pendingToken;
  }

  async function authenticated(path: string, body: Record<string, unknown>, signal?: AbortSignal): Promise<FaPiaoReply> {
    const authorization = await accessToken(signal);
    const reply = await request(path, { ...body, username: credentials.username }, authorization, signal);
    // Refresh only the next call. An issuance request is never replayed automatically.
    if (reply.code === 401) { clearToken(authorization); }
    return reply;
  }

  async function requestGet(path: string, query: Record<string, string>, authorization?: string, signal?: AbortSignal): Promise<FaPiaoReply> {
    if (signal?.aborted) throw new FaPiaoError("request_aborted", "NOT_SUBMITTED");
    const timestamp = clock();
    if (!Number.isSafeInteger(timestamp) || timestamp < 0) throw new FaPiaoError("invalid_clock", "NOT_SUBMITTED");
    const nonce = randomBytes(10).toString("hex"), seconds = String(Math.floor(timestamp / 1000));
    const queryString = new URLSearchParams(query).toString();
    try {
      const response = await transport(`${ORIGIN}${path}?${queryString}`, { method: "GET", redirect: "error", cache: "no-store",
        signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(TIMEOUT_MS)]) : AbortSignal.timeout(TIMEOUT_MS),
        headers: { Accept: "application/json", AppKey: credentials.appKey, TimeStamp: seconds, RandomString: nonce,
          Sign: faPiaoSignature("GET", path, nonce, seconds, credentials.appKey, credentials.appSecret), ...(authorization ? { Authorization: authorization } : {}) }, });
      if (!response.ok) throw new Error("upstream HTTP failure");
      const fields = faPiaoFields(parseStrictJson(await readBoundedBody(response.body, MAX_REPLY_BYTES)));
      if (!Number.isSafeInteger(fields.code)) throw new Error("missing provider code");
      return { code: Number(fields.code), fields };
    } catch { throw new FaPiaoError("response_unavailable", "NOT_SUBMITTED"); }
  }

  async function authenticatedGet(path: string, query: Record<string, string>, signal?: AbortSignal): Promise<FaPiaoReply> {
    const authorization = await accessToken(signal);
    const reply = await requestGet(path, query, authorization, signal);
    if (reply.code === 401) clearToken(authorization);
    return reply;
  }

  let lastStatus: { reply: FaPiaoReply; until: number } | undefined;
  let checking: Promise<FaPiaoReply> | undefined;

  function retryAfterMs() {
    return lastStatus?.reply.code === 429 ? Math.max(0, lastStatus.until - clock()) : 0;
  }

  // Session reads share a short-lived result. Issuance always requires live authorization.
  async function checkLogin(signal?: AbortSignal, fresh = false, reuse = false): Promise<FaPiaoReply> {
    if (lastStatus && lastStatus.until > clock() && (reuse || lastStatus.reply.code === 429)) return lastStatus.reply;
    if (checking && !signal) return checking;
    if (fresh) { tokenFailure = undefined; retryTokenAt = 0; }
    const request = authenticated(PATHS.login, { nsrsbh: credentials.sellerTaxId }, signal);
    if (!signal) checking = request;
    try {
      const reply = await request;
      if (checking === request) {
        const duration = reply.code === 429 ? rateLimitDelay(reply.fields) : STATUS_REUSE_MS;
        lastStatus = [200, 420, 430, 429].includes(reply.code) ? { reply, until: clock() + duration } : undefined;
      }
      return reply;
    } finally {
      if (checking === request) checking = undefined;
    }
  }

  function resetLoginStatus() {
    checking = undefined;
    if (!retryAfterMs()) lastStatus = undefined;
  }

  return {
    checkLogin,
    retryAfterMs,
    loginStatus: () => checkLogin(undefined, true, true),
    async signIn(password: string, verification: { sms?: string; ewmlx?: "10"; ewmid?: string }) {
      const reply = await authenticated(PATHS.signIn, { nsrsbh: credentials.sellerTaxId, password, ...verification });
      if (reply.code === 200 || reply.code === 430) resetLoginStatus();
      if (reply.code === 429) lastStatus = { reply, until: clock() + rateLimitDelay(reply.fields) };
      return reply;
    },
    async faceAuthImage(signal?: AbortSignal): Promise<FaPiaoFaceAuthSession> {
      const reply = await authenticatedGet(PATHS.faceImage, { nsrsbh: credentials.sellerTaxId, username: credentials.username, type: "1" }, signal);
      if (reply.code !== 200) throw new FaPiaoError(providerError(reply.code, reply.fields), "NOT_SUBMITTED");
      const data = faPiaoFields(reply.fields.data), rzid = data.rzid, qrData = data.ewm;
      // The type=1 API may return a tax-app QR payload without an explicit source.
      const source = data.ewmly ?? (typeof qrData === "string" && qrData.startsWith("qrcode_id=") ? "swj" : undefined);
      if (typeof rzid !== "string" || !/^[A-Za-z0-9_-]{16,128}$/.test(rzid) || (source !== "swj" && source !== "grsds")
          || typeof qrData !== "string" || qrData.length < 1 || qrData.length > MAX_REPLY_BYTES) throw new FaPiaoError("invalid_face_auth_response", "NOT_SUBMITTED");
      return { rzid, source, qrData };
    },
    async faceAuthState(rzid: string, signal?: AbortSignal): Promise<FaPiaoFaceAuthStatus> {
      if (!/^[A-Za-z0-9_-]{16,128}$/.test(rzid)) throw new FaPiaoError("invalid_face_auth_id", "NOT_SUBMITTED");
      const reply = await authenticatedGet(PATHS.faceState, { nsrsbh: credentials.sellerTaxId, username: credentials.username, rzid, type: "1" }, signal);
      if (reply.code !== 200) throw new FaPiaoError(providerError(reply.code, reply.fields), "NOT_SUBMITTED");
      const state = String(faPiaoFields(reply.fields.data).slzt);
      if (state !== "1" && state !== "2" && state !== "3") throw new FaPiaoError("invalid_face_auth_state", "NOT_SUBMITTED");
      if (state === "2") resetLoginStatus();
      return { rzid, state: state === "1" ? "PENDING" : state === "2" ? "AUTHORIZED" : "EXPIRED" };
    },
    async issueBlue(body: Record<string, unknown>) {
      if (!options.allowIssue) throw new FaPiaoError("issuance_disabled", "NOT_SUBMITTED");
      return authenticated(PATHS.issue, body);
    },
    async salesInvoice(applicationNo: string, signal?: AbortSignal) {
      return authenticated(PATHS.salesDetails, { nsrsbh: credentials.sellerTaxId, fpqqlsh: applicationNo }, signal);
    },
    async sellerInfo() {
      return authenticated(PATHS.seller, { nsrsbh: credentials.sellerTaxId });
    },
    async creditLine() {
      return authenticated(PATHS.credit, { nsrsbh: credentials.sellerTaxId });
    },
    async blueSales(from: string, through: string, page: number) {
      return authenticated(PATHS.salesList, {
        nsrsbh: credentials.sellerTaxId, qqsj: from, zzsj: through, fplxdm: "82",
        sflzfp: "Y", page, size: 100,
      });
    },
    async blueReceipt(day: string, number: string, signal?: AbortSignal) {
      return authenticated(PATHS.salesList, {
        nsrsbh: credentials.sellerTaxId, qqsj: day, zzsj: day, fplxdm: "82",
        fphm: number, sflzfp: "Y", page: 1, size: 100,
      }, signal);
    },
    async salesCount(from: string, through: string, title?: string, signal?: AbortSignal) {
      return authenticated(PATHS.salesList, {
        nsrsbh: credentials.sellerTaxId, qqsj: from, zzsj: through, fplxdm: "82",
        ...(title ? { ghdwmc: title } : {}), sflzfp: "Y", page: 1, size: 1, count: 1,
      }, signal);
    },
    async invoiceDetails(invoiceNo: string, signal?: AbortSignal) {
      return authenticated(PATHS.details, { nsrsbh: credentials.sellerTaxId, fphm: invoiceNo, sqyy: "2" }, signal);
    },
    async invoiceFiles(invoiceNo: string) {
      return authenticated(PATHS.files, { nsrsbh: credentials.sellerTaxId, fphm: invoiceNo, downflag: "4" });
    },
  };
}

export function providerError(code: number, fields?: Record<string, unknown>): string {
  const message = [fields?.msg, typeof fields?.data === "string" ? fields.data : ""].filter(value => typeof value === "string").join(" ");
  if (code === 3002 || /服务.*(?:到期|过期)|(?:续费|续期)/.test(message)) return "fapiao_service_expired";
  if (code === 420) return "fapiao_sms_required";
  if (code === 430) return "fapiao_face_required";
  if (code === 401) return "fapiao_authorization_expired";
  return `fapiao_code_${code}`;
}
