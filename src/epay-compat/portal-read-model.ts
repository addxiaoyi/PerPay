import type { DatabaseSync } from "node:sqlite";
import type { RuntimeSecretCipher } from "../settings/crypto.ts";
import { readCurrentMainPayment } from "./main-delta-store.ts";
import { BalanceUnavailable, safeCents } from "./live-balance.ts";
import { orderReadSource } from "./order-read-source.ts";
import { paymentQueryState, type PaymentQueryObservation } from "./payment-query-jobs.ts";

type Row = Record<string, unknown>;
export type PortalScope = { epayMerchantId: number; merchantId: string; mainApiId: string; all: boolean };
export const portalChannels = ["alipay", "wxpay", "balance", "unionpay", "other"] as const;
export type PortalChannel = (typeof portalChannels)[number];
type PaymentLedger = { entryId: string; availableDeltaCents: number; frozenDeltaCents: number };
export type PortalRecord = {
  id: string; merchantId: string | null; merchantName: string; epayMerchantId: number; source: string; status: string; createdAt: number; amountCents: number | null; name: string;
  orderId?: string; merchantOrderId?: string; attempts?: number; frozenDeltaCents?: number; channel?: PortalChannel; paymentStatus?: string; paidAt?: number | null;
};
export type PaymentQueryFilter = PaymentQueryObservation | "unclassified" | "not_queued" | "failed" | "overdue" | "stalled" | "invalid";
export type PaymentQueryOrder = PortalRecord & {
  provider: string;
  submissionState: string | null;
  query: { observation: PaymentQueryObservation | null; outcome: string | null; attempt: number | null; checkedAt: number | null; nextAt: number | null; failureSince: number | null };
  ledger: PaymentLedger | null;
  callback: { status: string; attempts: number; updatedAt: number } | null;
};
export function portalInteger(value: unknown): number {
  const number = Number(value);
  if (!Number.isSafeInteger(number)) throw new Error("portal stored integer is invalid");
  return number;
}
const count = (sql: DatabaseSync, query: string, ids: readonly number[]) => portalInteger(sql.prepare(query).get(...ids)?.n);
const sum = (values: readonly number[]) => portalInteger(values.reduce((total, value) => total + BigInt(value), 0n));
const DAY_MS = 86_400_000;
const BEIJING_OFFSET_MS = 8 * 3_600_000;

export function portalReceiptWindow(now: number, days: number) {
  const today = Math.floor((now + BEIJING_OFFSET_MS) / DAY_MS) * DAY_MS - BEIJING_OFFSET_MS;
  return { start: today - (days - 1) * DAY_MS, end: today + DAY_MS };
}

function orderChannel(code: unknown): PortalChannel {
  return portalChannels.find(channel => channel === code) ?? "other";
}

export const pendingCallbackStatuses = ["pending", "leased", "failed"];

function paymentLedger(row: Row): PaymentLedger {
  return { entryId: String(row.entry_id), availableDeltaCents: portalInteger(row.available_delta_cents), frozenDeltaCents: portalInteger(row.frozen_delta_cents) };
}

export function portalOrderLedger(sql: DatabaseSync, order: PortalRecord): PaymentLedger | null {
  if (order.source !== "epay" || !["paid", "refunded"].includes(order.paymentStatus ?? "")) return null;
  const posting = sql.prepare(`SELECT entry_id,available_delta_cents,frozen_delta_cents FROM epay_balance_ledger
    WHERE entry_id='epay_payment:' || ? AND merchant_id=? AND entry_type='payment_paid'`).get(order.id, order.epayMerchantId);
  return posting ? paymentLedger(posting) : null;
}

type PortalOrderPageOptions = {
  page: number;
  status: string;
  source: string;
  targetMerchantId?: string;
  channel?: PortalChannel;
  recordId?: string;
  receiptWindow?: { start: number; end: number } | null;
};

export function portalOrderPage(sql: DatabaseSync, scope: PortalScope, options: PortalOrderPageOptions) {
  const { page, status, source, targetMerchantId, channel, recordId, receiptWindow } = options;
  if (source && source !== "epay") return { records: [], total: 0, page, hasNext: false };
  const merchants = portalMerchants(sql, scope);
  const target = targetMerchantId ? merchants.find(merchant => merchant.merchantId === targetMerchantId) : undefined;
  if (targetMerchantId && !target) return { records: [], total: 0, page, hasNext: false };
  const clauses: string[] = [];
  const values: Array<number | string> = [];
  if (target) { clauses.push("merchant_id=?"); values.push(target.epayMerchantId); }
  else if (!scope.all) { clauses.push("merchant_id=?"); values.push(scope.epayMerchantId); }
  if (status) { clauses.push("lower(status)=?"); values.push(status); }
  if (channel) {
    clauses.push("(CASE WHEN type_code IN ('alipay','wxpay','balance','unionpay') THEN type_code ELSE 'other' END)=?");
    values.push(channel);
  }
  if (recordId) { clauses.push("trade_no=?"); values.push(recordId); }
  const sourceTable = orderReadSource(sql);
  const paymentStatus = sourceTable === "epay_order_states" ? "payment_status" : "status";
  if (receiptWindow) {
    clauses.push(`${paymentStatus} IN ('PAID','REFUNDED') AND paid_at>=? AND paid_at<?`);
    values.push(receiptWindow.start, receiptWindow.end);
  }
  const where = clauses.length ? ` WHERE ${clauses.join(" AND ")}` : "";
  const total = portalInteger(sql.prepare(`SELECT count(*) n FROM ${sourceTable}${where}`).get(...values)?.n);
  const orderBy = receiptWindow ? "paid_at DESC,created_at DESC,trade_no DESC" : "created_at DESC,trade_no DESC";
  const rows = sql.prepare(`SELECT trade_no,out_trade_no,merchant_id,name,money_cents,status,created_at,type_code,paid_at,${paymentStatus} AS base_status
    FROM ${sourceTable}${where} ORDER BY ${orderBy} LIMIT ? OFFSET ?`)
    .all(...values, 20, (page - 1) * 20);
  const merchantById = new Map(merchants.map(merchant => [merchant.epayMerchantId, merchant]));
  const records = rows.map(row => {
    const merchant = merchantById.get(portalInteger(row.merchant_id));
    if (!merchant) throw new Error("portal order is outside merchant scope");
    const order: PortalRecord = {
      merchantId: merchant.merchantId, merchantName: merchant.name, epayMerchantId: merchant.epayMerchantId,
      id: String(row.trade_no), orderId: String(row.trade_no), merchantOrderId: String(row.out_trade_no), name: String(row.name),
      amountCents: portalInteger(row.money_cents), status: String(row.status).toLowerCase(), createdAt: portalInteger(row.created_at),
      source: "epay", channel: orderChannel(row.type_code), paymentStatus: String(row.base_status).toLowerCase(),
      paidAt: row.paid_at === null ? null : portalInteger(row.paid_at),
    };
    return { ...order, ledger: portalOrderLedger(sql, order) };
  });
  const offset = (page - 1) * 20;
  return { records, total, page, hasNext: total > offset + 20 };
}

export function portalMerchants(sql: DatabaseSync, scope: PortalScope) {
  const ledgerScope = scope.all ? "" : "WHERE merchant_id=?";
  const accountScope = scope.all ? "1=1" : "m.merchant_id=?";
  const ids = scope.all ? [] : [scope.epayMerchantId];
  const query = sql.prepare(`WITH ledger_totals AS (
      SELECT merchant_id,sum(available_delta_cents) available_delta_cents,sum(frozen_delta_cents) frozen_delta_cents
      FROM epay_balance_ledger ${ledgerScope} GROUP BY merchant_id
    )
    SELECT m.merchant_id,m.name,m.enabled,m.fee_rate_bps,b.main_merchant_id,
      live.available_cents,live.frozen_cents,live.version,opening.historical_extra_cents,opening.opened_at,
      totals.available_delta_cents ledger_available,totals.frozen_delta_cents ledger_frozen
    FROM epay_merchant_accounts m LEFT JOIN epay_merchant_bindings b ON b.epay_merchant_id=m.merchant_id
      LEFT JOIN epay_balance_openings opening ON opening.merchant_id=m.merchant_id
      LEFT JOIN epay_live_balances live ON live.merchant_id=m.merchant_id
      LEFT JOIN ledger_totals totals ON totals.merchant_id=m.merchant_id
    WHERE ${accountScope} ORDER BY m.merchant_id`);
  query.setReadBigInts(true);
  return query.all(...ids, ...ids).map(row => {
      const merchantId = portalInteger(row.merchant_id);
      let balance: { availableCents: number; frozenCents: number } | null = null;
      if (row.opened_at !== null) {
        if (row.available_cents === null || row.frozen_cents === null || row.version === null || row.historical_extra_cents === null) throw new BalanceUnavailable("merchant balance has no verified migration opening");
        const ledgerAvailable = row.ledger_available === null ? 0n : row.ledger_available as bigint;
        const ledgerFrozen = row.ledger_frozen === null ? 0n : row.ledger_frozen as bigint;
        if (row.available_cents !== ledgerAvailable + (row.historical_extra_cents as bigint) || row.frozen_cents !== ledgerFrozen) throw new BalanceUnavailable("merchant balance and ledger differ");
        safeCents(row.version as bigint);
        safeCents(row.opened_at as bigint);
        balance = { availableCents: safeCents(row.available_cents as bigint), frozenCents: safeCents(row.frozen_cents as bigint) };
      }
      return { epayMerchantId: merchantId, merchantId: row.main_merchant_id === null ? null : String(row.main_merchant_id), name: String(row.name), enabled: Number(row.enabled) === 1,
        feeBps: portalInteger(row.fee_rate_bps), availableCents: balance?.availableCents ?? null, frozenCents: balance?.frozenCents ?? null, reconciled: Boolean(balance) };
  });
}

export function portalRecords(sql: DatabaseSync, cipher: RuntimeSecretCipher, scope: PortalScope, kind: "orders" | "notifications" | "ledger" | "refunds" | "settlements", includeMainHistory = true) {
  const merchants = portalMerchants(sql, scope), byId = new Map(merchants.map(merchant => [merchant.epayMerchantId, merchant]));
  const byMain = new Map(merchants.filter(merchant => merchant.merchantId).map(merchant => [merchant.merchantId, merchant]));
  const merchantFields = (id: unknown) => {
    const merchant = byId.get(portalInteger(id));
    if (!merchant) throw new Error("portal record is outside authorized scope");
    return { merchantId: merchant.merchantId, merchantName: merchant.name, epayMerchantId: merchant.epayMerchantId };
  };
  let rows: PortalRecord[];
  const where = " WHERE (?=1 OR merchant_id=?)", args = [scope.all ? 1 : 0, scope.epayMerchantId];
  if (kind === "orders") {
    const source = orderReadSource(sql);
    const paymentStatus = source === "epay_order_states" ? "payment_status" : "status";
    rows = sql.prepare(`SELECT trade_no,out_trade_no,merchant_id,name,money_cents,status,created_at,type_code,paid_at,${paymentStatus} AS base_status
      FROM ${source}${where}`).all(...args).map(row => ({
      ...merchantFields(row.merchant_id), id: String(row.trade_no), orderId: String(row.trade_no), merchantOrderId: String(row.out_trade_no), name: String(row.name),
      amountCents: portalInteger(row.money_cents), status: String(row.status).toLowerCase(), createdAt: portalInteger(row.created_at), source: "epay",
      channel: orderChannel(row.type_code), paymentStatus: String(row.base_status).toLowerCase(), paidAt: row.paid_at === null ? null : portalInteger(row.paid_at) }));
  } else if (kind === "notifications") {
    rows = sql.prepare(`SELECT j.trade_no,j.merchant_id,j.status,j.attempts,j.updated_at,o.status AS payment_status
      FROM epay_callback_jobs j JOIN epay_orders o ON o.trade_no=j.trade_no AND o.merchant_id=j.merchant_id
      WHERE ?=1 OR j.merchant_id=?`).all(...args).map(row => ({
      ...merchantFields(row.merchant_id), id: String(row.trade_no), orderId: String(row.trade_no), name: "收款结果通知", amountCents: null,
      status: String(row.status).toLowerCase(), attempts: portalInteger(row.attempts), createdAt: portalInteger(row.updated_at), source: "native",
      paymentStatus: String(row.payment_status).toLowerCase() }));
    const history = sql.prepare(`SELECT n.notify_id id,n.trade_no,o.merchant_id,n.status,n.created_at FROM epay_notify_logs n JOIN epay_orders o ON o.trade_no=n.trade_no
      WHERE ?=1 OR o.merchant_id=?`).all(...args);
    rows.push(...history.map(row => ({ ...merchantFields(row.merchant_id), id: String(row.id), orderId: String(row.trade_no), name: "历史收款通知", amountCents: null,
      status: String(row.status).toLowerCase(), createdAt: portalInteger(row.created_at), source: "legacy" })));
  } else if (kind === "ledger") {
    rows = sql.prepare(`SELECT entry_id,merchant_id,entry_type,available_delta_cents,frozen_delta_cents,occurred_at,source FROM epay_balance_ledger${where}`).all(...args).map(row => ({
      ...merchantFields(row.merchant_id), id: String(row.entry_id), name: String(row.entry_type), amountCents: portalInteger(row.available_delta_cents), frozenDeltaCents: portalInteger(row.frozen_delta_cents),
      ...(row.entry_type === "payment_paid" && String(row.entry_id).startsWith("epay_payment:") ? { orderId: String(row.entry_id).slice("epay_payment:".length) } : {}),
      status: "posted", createdAt: portalInteger(row.occurred_at), source: String(row.source) }));
  } else {
    const table = kind === "refunds" ? "epay_native_refunds" : "epay_native_settlements", id = kind === "refunds" ? "refund_no" : "settlement_id";
    rows = sql.prepare(`SELECT ${id} id,merchant_id,amount_cents,status,created_at,${kind === "refunds" ? "reason,trade_no" : "note"} FROM ${table}${where}`).all(...args).map(row => ({
      ...merchantFields(row.merchant_id), id: String(row.id), name: String(row.reason ?? row.note ?? ""), amountCents: portalInteger(row.amount_cents),
      status: String(row.status).toLowerCase(), createdAt: portalInteger(row.created_at), source: "native", ...(row.trade_no ? { orderId: String(row.trade_no) } : {}) }));
  }
  if (kind !== "ledger" && includeMainHistory) {
    const payment = readCurrentMainPayment(sql, cipher).payment;
    const history = payment[kind === "notifications" ? "callbacks" : kind];
    if (!Array.isArray(history)) throw new Error("portal historical collection is unavailable");
    for (const row of history as Row[]) {
      const merchant = byMain.get(String(row.merchantId));
      if (!merchant) continue;
      const createdAt = typeof row.createdAt === "string" ? Date.parse(row.createdAt) : 0;
      rows.push({ ...merchantFields(merchant.epayMerchantId), id: String(row.id), name: String(row.subject ?? row.name ?? row.reason ?? row.note ?? ""),
        amountCents: row.amountCents === undefined ? null : portalInteger(row.amountCents), status: String(row.status ?? "unknown"), createdAt: portalInteger(createdAt), source: "main_site",
        ...(row.orderId ? { orderId: String(row.orderId) } : {}), ...(row.merchantOrderId ? { merchantOrderId: String(row.merchantOrderId) } : {}) });
    }
  }
  return rows.sort((a, b) => b.createdAt - a.createdAt || b.source.localeCompare(a.source) || b.id.localeCompare(a.id));
}

export function portalPaymentQueryOrders(sql: DatabaseSync, scope: PortalScope, now: number, filter: PaymentQueryFilter, page: number, targetMerchantId?: string, search = "", status = "", channel?: string) {
  if (!scope.all || !Number.isSafeInteger(now) || now < 0 || !Number.isSafeInteger(page) || page < 1) throw new Error("invalid admin payment query inspection");
  if (status && status !== "pending") return { records: [], total: 0, page, hasNext: false };
  const merchants = portalMerchants(sql, scope);
  const target = targetMerchantId ? merchants.find(merchant => merchant.merchantId === targetMerchantId) : undefined;
  if (targetMerchantId && !target) throw new Error("payment query merchant is outside admin scope");
  const merchantById = new Map(merchants.map(merchant => [merchant.epayMerchantId, merchant]));
  const rows = sql.prepare(`SELECT o.trade_no,o.out_trade_no,o.merchant_id,o.name,o.money_cents,o.status,o.created_at,o.type_code,o.channel_code,
      a.state alipay_state,a.updated_at alipay_updated_at,w.state wechat_state,w.updated_at wechat_updated_at,m.value query_value,m.updated_at query_updated_at,
      (SELECT entry_id FROM epay_balance_ledger l WHERE l.entry_id='epay_payment:' || o.trade_no AND l.merchant_id=o.merchant_id AND l.entry_type='payment_paid' LIMIT 1) ledger_entry_id,
      (SELECT available_delta_cents FROM epay_balance_ledger l WHERE l.entry_id='epay_payment:' || o.trade_no AND l.merchant_id=o.merchant_id AND l.entry_type='payment_paid' LIMIT 1) ledger_available_delta,
      (SELECT frozen_delta_cents FROM epay_balance_ledger l WHERE l.entry_id='epay_payment:' || o.trade_no AND l.merchant_id=o.merchant_id AND l.entry_type='payment_paid' LIMIT 1) ledger_frozen_delta,
      j.status callback_status,j.attempts callback_attempts,j.updated_at callback_updated_at
    FROM epay_orders o LEFT JOIN epay_alipay_submissions a ON a.trade_no=o.trade_no
      LEFT JOIN epay_wechat_submissions w ON w.trade_no=o.trade_no LEFT JOIN system_metadata m ON m.key='epay_payment_query:' || o.trade_no
      LEFT JOIN epay_callback_jobs j ON j.trade_no=o.trade_no AND j.merchant_id=o.merchant_id
    WHERE o.status='PENDING' AND (? IS NULL OR o.merchant_id=?)
    ORDER BY o.created_at DESC,o.trade_no DESC`).all(target ? target.epayMerchantId : null, target ? target.epayMerchantId : null);
  const records: Array<PaymentQueryOrder & { category: PaymentQueryFilter }> = [];
  for (const row of rows) {
    const merchant = merchantById.get(portalInteger(row.merchant_id));
    if (!merchant) throw new Error("payment query order is outside admin scope");
    const provider = String(row.type_code);
    const paymentChannel = orderChannel(row.type_code);
    if (channel && channel !== paymentChannel) continue;
    const submission = provider === "alipay" ? row.alipay_state : provider === "wxpay" ? row.wechat_state : null;
    const queued = (provider === "alipay" || provider === "wxpay") && (submission === "IN_FLIGHT" || submission === "UNCERTAIN");
    let state = null;
    const hasSubmission = row.alipay_state !== null || row.wechat_state !== null;
    let invalid = hasSubmission && (provider !== "alipay" && provider !== "wxpay" || submission !== "IN_FLIGHT" && submission !== "UNCERTAIN");
    if (queued) {
      try { state = paymentQueryState(row.query_value ?? null, String(row.trade_no), provider); }
      catch { invalid = true; }
    }
    const submissionUpdatedAt = provider === "alipay" && row.alipay_updated_at !== null ? portalInteger(row.alipay_updated_at)
      : provider === "wxpay" && row.wechat_updated_at !== null ? portalInteger(row.wechat_updated_at) : null;
    const updatedAt = row.query_updated_at === null || row.query_updated_at === undefined ? submissionUpdatedAt : portalInteger(row.query_updated_at);
    let category: PaymentQueryFilter;
    if (invalid) category = "invalid";
    else if (!queued) category = "not_queued";
    else if (state?.failureSince !== undefined && now - state.failureSince >= 300_000) category = "stalled";
    else if (state?.lastOutcome === "failed") category = "failed";
    else if (state && now - state.nextAt > 120_000) category = "overdue";
    else category = state?.observation ?? "unclassified";
    const matches = filter === "not_queued" ? !queued && !invalid
      : filter === "invalid" ? invalid
      : filter === "failed" ? state?.lastOutcome === "failed"
      : filter === "stalled" ? state?.failureSince !== undefined && now - state.failureSince >= 300_000
      : filter === "overdue" ? state ? now - state.nextAt > 120_000 : queued && now - portalInteger(row.created_at) > 120_000
      : filter === "unclassified" ? queued && !state?.observation && !invalid
      : state?.observation === filter;
    if (!matches) continue;
    const tradeNo = String(row.trade_no);
    const merchantOrderId = String(row.out_trade_no);
    const name = String(row.name);
    if (search && ![tradeNo, merchantOrderId, name, merchant.name].some(value => value.toLowerCase().includes(search.toLowerCase()))) continue;
    records.push({
      id: tradeNo, orderId: tradeNo, merchantOrderId, merchantId: merchant.merchantId, merchantName: merchant.name, epayMerchantId: merchant.epayMerchantId,
      source: "epay", status: String(row.status).toLowerCase(), createdAt: portalInteger(row.created_at), amountCents: portalInteger(row.money_cents), name, provider, channel: paymentChannel,
      submissionState: typeof submission === "string" ? submission : null,
      query: { observation: state?.observation ?? null, outcome: state?.lastOutcome ?? null, attempt: state?.attempt ?? null, checkedAt: updatedAt, nextAt: state?.nextAt ?? null, failureSince: state?.failureSince ?? null },
      ledger: row.ledger_entry_id === null ? null : { entryId: String(row.ledger_entry_id), availableDeltaCents: portalInteger(row.ledger_available_delta), frozenDeltaCents: portalInteger(row.ledger_frozen_delta) },
      callback: row.callback_status === null ? null : { status: String(row.callback_status), attempts: portalInteger(row.callback_attempts), updatedAt: portalInteger(row.callback_updated_at) }, category,
    });
  }
  const offset = (page - 1) * 20;
  return { records: records.slice(offset, offset + 20), total: records.length, page, hasNext: records.length > offset + 20 };
}

export function portalOverview(sql: DatabaseSync, scope: PortalScope, now: number, days: number) {
  const merchants = portalMerchants(sql, scope), ids = [scope.all ? 1 : 0, scope.epayMerchantId];
  const { start } = portalReceiptWindow(now, days);
  const trend = Array.from({ length: days }, (_, index) => ({ date: new Date(start + index * DAY_MS + BEIJING_OFFSET_MS).toISOString().slice(0, 10), amountCents: 0, confirmed: 0, created: 0 }));
  const channels = new Map(portalChannels.map(channel => [channel, { channel, pending: 0, confirmed: 0, amountCents: 0 }]));
  let pending = 0;
  const pendingRows = sql.prepare(`SELECT type_code,count(*) n FROM epay_orders
    WHERE (?=1 OR merchant_id=?) AND status='PENDING' GROUP BY type_code`).all(...ids);
  for (const row of pendingRows) {
    const channel = channels.get(orderChannel(row.type_code))!;
    channel.pending = portalInteger(row.n);
    pending = sum([pending, channel.pending]);
  }
  const missingPaidAt = portalInteger(sql.prepare(`SELECT count(*) n FROM epay_orders
    WHERE (?=1 OR merchant_id=?) AND status IN ('PAID','REFUNDED') AND paid_at IS NULL`).get(...ids)?.n);
  const startBucket = Math.floor((start + BEIJING_OFFSET_MS) / DAY_MS);
  const createdRows = sql.prepare(`SELECT CAST((created_at + ?) / ? AS INTEGER) day_bucket,count(*) n FROM epay_orders
    WHERE (?=1 OR merchant_id=?) AND created_at>=? AND created_at<? GROUP BY day_bucket`).all(BEIJING_OFFSET_MS, DAY_MS, ...ids, start, start + days * DAY_MS);
  for (const row of createdRows) {
    const day = trend[portalInteger(row.day_bucket) - startBucket];
    if (day) day.created = portalInteger(row.n);
  }
  const paidRows = sql.prepare(`SELECT type_code,CAST((paid_at + ?) / ? AS INTEGER) day_bucket,count(*) confirmed,sum(money_cents) amount_cents
    FROM epay_orders WHERE (?=1 OR merchant_id=?) AND status IN ('PAID','REFUNDED') AND paid_at>=? AND paid_at<?
    GROUP BY type_code,day_bucket`).all(BEIJING_OFFSET_MS, DAY_MS, ...ids, start, start + days * DAY_MS);
  for (const row of paidRows) {
    const channel = channels.get(orderChannel(row.type_code))!;
    const amountCents = portalInteger(row.amount_cents);
    const confirmed = portalInteger(row.confirmed);
    const day = trend[portalInteger(row.day_bucket) - startBucket];
    if (!day) continue;
    day.confirmed = sum([day.confirmed, confirmed]);
    day.amountCents = sum([day.amountCents, amountCents]);
    channel.confirmed = sum([channel.confirmed, confirmed]);
    channel.amountCents = sum([channel.amountCents, amountCents]);
  }
  const callbacks = portalInteger(sql.prepare("SELECT count(*) n FROM epay_callback_jobs WHERE (?=1 OR merchant_id=?) AND status IN (?, ?, ?)")
    .get(...ids, ...pendingCallbackStatuses.map(status => status.toUpperCase()))?.n);
  const failedPaidCallbacks = count(sql, `SELECT count(*) n FROM epay_callback_jobs j
    JOIN epay_orders o ON o.trade_no=j.trade_no AND o.merchant_id=j.merchant_id
    WHERE (?=1 OR j.merchant_id=?) AND j.status='FAILED' AND o.status='PAID'`, ids);
  const refunds = count(sql, "SELECT count(*) n FROM epay_native_refunds WHERE (?=1 OR merchant_id=?) AND status IN ('REQUESTED','UNKNOWN')", ids);
  const settlements = count(sql, "SELECT count(*) n FROM epay_native_settlements WHERE (?=1 OR merchant_id=?) AND status='PENDING'", ids);
  return { observedAt: now, days, trend, today: trend[days - 1]!, periodCents: sum(trend.map(day => day.amountCents)), pending,
    tasks: { callbacks, failedPaidCallbacks, refunds, settlements }, missingPaidAt, merchants, channels: [...channels.values()].filter(channel => channel.confirmed || channel.pending),
    balances: { availableCents: sum(merchants.map(row => row.availableCents ?? 0)), frozenCents: sum(merchants.map(row => row.frozenCents ?? 0)) }, statisticsScope: "epay" as const };
}
