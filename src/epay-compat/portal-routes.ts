import { Hono } from "hono";
import type { AppDatabase } from "../database/database.ts";
import { RuntimeSecretCipher } from "../settings/crypto.ts";
import { authorizeMerchant, MerchantAccessError } from "./merchant-access.ts";
import { pendingCallbackStatuses, portalChannels, portalOrderLedger, portalOrderPage, portalOverview, portalPaymentQueryOrders, portalReceiptWindow, portalRecords, type PaymentQueryFilter, type PortalChannel, type PortalScope } from "./portal-read-model.ts";
import { auditConfirmedPayments } from "./confirmation-audit.ts";
import { auditNativeRefunds } from "./refund-audit.ts";
import { auditNativeSettlements } from "./settlement-workflow.ts";
import { auditPayouts } from "./payout-audit.ts";
import { auditPaymentQueries, auditUnqueuedPayments } from "./payment-query-jobs.ts";
import { callbackHealth } from "./callback-health.ts";
import { sourceSynchronizationReady } from "./source-sync-status.ts";

type Options = { database: Pick<AppDatabase, "read" | "instanceId">; masterKey: Uint8Array; identityOrigin: string; identityFetch?: typeof fetch; clock?: () => number; invoiceProvider?: unknown };
const kinds = ["orders", "notifications", "ledger", "refunds", "settlements"] as const;
const ranges = [7, 30, 90];
export function createPortalRoutes(options: Options) {
  const app = new Hono();
  const cipher = new RuntimeSecretCipher(options.masterKey, options.database.instanceId());
  app.use("*", async (context, next) => { context.header("Cache-Control", "no-store"); await next(); });
  app.onError((error, context) => {
    if (error instanceof MerchantAccessError) return context.json({ ok: false, error: error.code }, error.code === "unauthenticated" ? 401 : error.code === "unavailable" ? 503 : 403);
    return context.json({ ok: false, error: "service_unavailable" }, 503);
  });
  app.get("/:kind", async context => {
    const kind = context.req.param("kind"), query = new URL(context.req.url).searchParams;
    if (![...kinds, "overview", "system"].includes(kind)) return context.json({ ok: false, error: "not_found" }, 404);
    const allowed = ["merchantId", "scope", "days", "page", "search", "status", "source", "targetMerchantId", "queryClass", "channel", "receivedDays", "receivedThrough", "callbackTask", "workflowTask", "recordId"];
    if ([...query.keys()].some(key => !allowed.includes(key) || query.getAll(key).length !== 1)) return context.json({ ok: false, error: "invalid_query" }, 400);
    const days = Number(query.get("days") ?? 30), page = Number(query.get("page") ?? 1), search = (query.get("search") ?? "").trim();
    if (["status", "source"].some(key => query.has(key) && !/^[A-Za-z_]{0,64}$/.test(query.get(key)!)) || (query.get("targetMerchantId") ?? "").length > 128 || (query.get("recordId") ?? "").length > 150 || /[\x00-\x1f\x7f]/.test(query.get("recordId") ?? "")) return context.json({ ok: false, error: "invalid_query" }, 400);
    if (!ranges.includes(days) || !Number.isSafeInteger(page) || page < 1 || page > 100000 || search.length > 150 || /[\x00-\x1f\x7f]/.test(search) || !["merchant", "admin"].includes(query.get("scope") ?? "merchant")) return context.json({ ok: false, error: "invalid_query" }, 400);
    const status = query.get("status") ?? "", source = query.get("source") ?? "", targetMerchantId = query.get("targetMerchantId") ?? "";
    const channel = query.get("channel"), recordId = query.get("recordId"), callbackTask = query.get("callbackTask"), workflowTask = query.get("workflowTask");
    const receivedDays = query.get("receivedDays"), receivedThrough = query.get("receivedThrough");
    const receiptAnchor = receivedThrough && /^\d{4}-\d{2}-\d{2}$/.test(receivedThrough) ? Date.parse(receivedThrough + "T00:00:00+08:00") : NaN;
    if (channel !== null && (kind !== "orders" || !portalChannels.includes(channel as PortalChannel))) return context.json({ ok: false, error: "invalid_query" }, 400);
    if (recordId !== null && (!["orders", "ledger", "notifications"].includes(kind) || !recordId || recordId.length > 150 || /[\x00-\x1f\x7f]/.test(recordId))) return context.json({ ok: false, error: "invalid_query" }, 400);
    if (callbackTask !== null && (kind !== "notifications" || !["open", "failed_paid"].includes(callbackTask)) || workflowTask !== null && (kind !== "refunds" && kind !== "settlements" || workflowTask !== "open")) return context.json({ ok: false, error: "invalid_query" }, 400);
    const receiptFilter = receivedDays !== null || receivedThrough !== null;
    if (receiptFilter && (kind !== "orders" || ![1, ...ranges].includes(Number(receivedDays)) || !Number.isFinite(receiptAnchor)
      || new Date(receiptAnchor).toLocaleDateString("sv-SE", { timeZone: "Asia/Shanghai" }) !== receivedThrough)) return context.json({ ok: false, error: "invalid_query" }, 400);
    const access = await authorizeMerchant({ database: options.database, origin: options.identityOrigin, cookie: context.req.header("cookie") ?? "", merchantId: query.get("merchantId") ?? "", ...(options.identityFetch ? { fetch: options.identityFetch } : {}) });
    const all = query.get("scope") === "admin";
    if ((all || kind === "system") && (access.role !== "admin" || !access.userId)) throw new MerchantAccessError("forbidden");
    if (!all && query.has("targetMerchantId")) throw new MerchantAccessError("forbidden");
    const scope: PortalScope = { ...access, all };
    const queryClass = query.get("queryClass");
    if (queryClass !== null && (kind !== "orders" || !all || receiptFilter || recordId !== null || !["awaiting_buyer", "not_found", "review", "unclassified", "not_queued", "failed", "overdue", "stalled", "invalid"].includes(queryClass))) return context.json({ ok: false, error: "invalid_query" }, 400);
    const data = options.database.read(sql => {
      sql.exec("BEGIN");
      try {
        if (!sql.prepare(`SELECT 1 FROM epay_merchant_bindings b JOIN epay_merchant_accounts m ON m.merchant_id=b.epay_merchant_id
          WHERE b.main_merchant_id=? AND b.main_api_id=? AND b.epay_merchant_id=? AND m.enabled=1`).get(access.merchantId, access.mainApiId, access.epayMerchantId)) throw new MerchantAccessError("invalid_binding");
        if (kind === "overview") return portalOverview(sql, scope, (options.clock ?? Date.now)(), days);
        if (kind === "system") {
          const sync = sql.prepare("SELECT value FROM system_metadata WHERE key='epay_source_sync'").get();
          const source = sync ? JSON.parse(String(sync.value)) as { ok?: boolean; appliedAt?: number } : null;
          const observedAt = (options.clock ?? Date.now)();
          return { observedAt, sourceSync: { ok: sourceSynchronizationReady(sql, observedAt), appliedAt: source?.appliedAt ?? null },
            paymentRecovery: { ...auditPaymentQueries(sql, observedAt), ...auditUnqueuedPayments(sql, observedAt) }, callbacks: callbackHealth(sql, observedAt),
            payments: auditConfirmedPayments(sql), refunds: auditNativeRefunds(sql), settlements: auditNativeSettlements(sql), payouts: auditPayouts(sql, observedAt),
            channels: sql.prepare("SELECT provider,product,enabled FROM epay_channels ORDER BY channel_id").all().map(row => ({ provider: String(row.provider), product: String(row.product), enabled: Number(row.enabled) === 1 })), invoiceEnabled: Boolean(options.invoiceProvider) };
        }
        if (kind === "orders" && queryClass !== null) return portalPaymentQueryOrders(sql, scope, (options.clock ?? Date.now)(), queryClass as PaymentQueryFilter, page, targetMerchantId || undefined, search, status, channel ?? undefined);
        const receiptWindow = receiptFilter ? portalReceiptWindow(receiptAnchor, Number(receivedDays)) : null;
        if (kind === "orders" && !search && (source === "epay" || channel !== null && source !== "main_site" || receiptWindow)) {
          return portalOrderPage(sql, scope, { page, status, source, ...(targetMerchantId ? { targetMerchantId } : {}), ...(channel !== null ? { channel: channel as PortalChannel } : {}), ...(recordId !== null ? { recordId } : {}), receiptWindow });
        }
        const includeMainHistory = !receiptFilter && channel === null && callbackTask === null && (!source || source === "main_site");
        const needle = search.toLowerCase();
        const rows = portalRecords(sql, cipher, scope, kind as typeof kinds[number], includeMainHistory).filter(row => {
          if (targetMerchantId && row.merchantId !== targetMerchantId) return false;
          if (status && row.status !== status || source && row.source !== source) return false;
          if (recordId !== null && row.id !== recordId && row.orderId !== recordId || channel !== null && row.channel !== channel) return false;
          if (callbackTask === "open" && (row.source !== "native" || !pendingCallbackStatuses.includes(row.status))) return false;
          if (callbackTask === "failed_paid" && (row.source !== "native" || row.status !== "failed" || row.paymentStatus !== "paid")) return false;
          if (workflowTask === "open" && (row.source !== "native" || kind === "refunds" && !["requested", "unknown"].includes(row.status) || kind === "settlements" && row.status !== "pending")) return false;
          if (receiptWindow && (row.paidAt == null || row.paidAt < receiptWindow.start || row.paidAt >= receiptWindow.end
            || row.paymentStatus !== "paid" && row.paymentStatus !== "refunded")) return false;
          return !needle || [row.id, row.orderId, row.merchantOrderId, row.name, row.merchantName].some(value => value?.toLowerCase().includes(needle));
        });
        if (receiptWindow) rows.sort((a, b) => (b.paidAt ?? 0) - (a.paidAt ?? 0));
        const pageRows = rows.slice((page - 1) * 20, page * 20);
        const records = kind === "orders" ? pageRows.map(row => ({ ...row, ledger: portalOrderLedger(sql, row) })) : kind === "ledger" && recordId !== null ? pageRows.map(row => ({ ...row, ledger: null })) : pageRows;
        return { records, total: rows.length, page, hasNext: rows.length > page * 20 };
      } finally { sql.exec("ROLLBACK"); }
    });
    return context.json({ ok: true, data });
  });
  return app;
}
