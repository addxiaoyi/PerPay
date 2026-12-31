import type { AppDatabase } from "../database/database.ts";
import type { DatabaseSync } from "node:sqlite";

export type QueryProvider = "alipay" | "wxpay";
export type QueryJob = { tradeNo: string; provider: QueryProvider; attempt: number; reservedUntil: number };
const PREFIX = "epay_payment_query:";
const PREFIX_END = "epay_payment_query;";
const QUERY_LEASE_MS = 60_000;
const FAILED_INTERVAL_MS = 60_000;
const RECOVERY_GRACE_MS = 120_000;
const MAX_FAILURE_AGE_MS = 300_000;
const AGED_PENDING_MS = 24 * 60 * 60 * 1000;
const VERY_OLD_PENDING_MS = 7 * AGED_PENDING_MS;
const FAST_QUERY_ATTEMPTS = 60;
const SHORT_QUERY_ATTEMPTS = 180;
const NORMAL_QUERY_ATTEMPTS = 432;
const FAST_QUERY_INTERVAL_MS = 15_000;
const SHORT_QUERY_INTERVAL_MS = 60_000;
const NORMAL_QUERY_INTERVAL_MS = 300_000;
const LONG_QUERY_INTERVAL_MS = 900_000;

const QUERY_OBSERVATIONS = ["awaiting_buyer", "not_found", "review"] as const;
export type PaymentQueryObservation = (typeof QUERY_OBSERVATIONS)[number];
export type PaymentQueryState = { version: 1; tradeNo: string; provider: QueryProvider; attempt: number; nextAt: number; lastOutcome: "reserved" | "pending" | "confirmed" | "failed"; observation?: PaymentQueryObservation | undefined; failureSince?: number | undefined };

export function paymentQueryState(value: unknown, tradeNo: string, provider: QueryProvider): PaymentQueryState | null {
  if (value === null) return null;
  const parsed: unknown = JSON.parse(String(value));
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("EPay payment query state is invalid");
  const fields = parsed as Record<string, unknown>;
  if (fields.version !== 1 || fields.tradeNo !== tradeNo || fields.provider !== provider || !Number.isSafeInteger(fields.attempt) || Number(fields.attempt) < 1 || !Number.isSafeInteger(fields.nextAt) || Number(fields.nextAt) < 0 || !["reserved", "pending", "confirmed", "failed"].includes(String(fields.lastOutcome))) throw new Error("EPay payment query state is invalid");
  if (fields.observation !== undefined && !QUERY_OBSERVATIONS.some(value => value === fields.observation)) throw new Error("EPay channel observation is invalid");
  if (fields.failureSince !== undefined && (!Number.isSafeInteger(fields.failureSince) || Number(fields.failureSince) < 0)) throw new Error("EPay payment failure time is invalid");
  return fields as PaymentQueryState;
}

function store(sql: DatabaseSync, state: PaymentQueryState, now: number) {
  sql.prepare("INSERT INTO system_metadata(key,value,updated_at) VALUES(?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at")
    .run(PREFIX + state.tradeNo, JSON.stringify(state), now);
}

function pruneCompletedQueries(sql: DatabaseSync): void {
  sql.prepare("DELETE FROM system_metadata WHERE key>=? AND key<? AND EXISTS (SELECT 1 FROM epay_orders o WHERE system_metadata.key=? || o.trade_no AND o.status<>'PENDING')")
    .run(PREFIX, PREFIX_END, PREFIX);
}

function pendingQueryInterval(attempt: number): number {
  if (attempt <= FAST_QUERY_ATTEMPTS) return FAST_QUERY_INTERVAL_MS;
  if (attempt <= SHORT_QUERY_ATTEMPTS) return SHORT_QUERY_INTERVAL_MS;
  if (attempt <= NORMAL_QUERY_ATTEMPTS) return NORMAL_QUERY_INTERVAL_MS;
  return LONG_QUERY_INTERVAL_MS;
}

export function reservePaymentQuery(database: Pick<AppDatabase, "write">, now: number, onInvalidState?: () => void): QueryJob | null {
  if (!Number.isSafeInteger(now) || now < 0 || !Number.isSafeInteger(now + QUERY_LEASE_MS)) throw new Error("invalid EPay payment query time");
  return database.write(sql => {
    pruneCompletedQueries(sql);
    const rows = sql.prepare(`SELECT o.trade_no,o.type_code,m.value,m.updated_at FROM epay_orders o
      LEFT JOIN system_metadata m ON m.key=? || o.trade_no
      WHERE o.status='PENDING' AND o.created_at<=?
        AND ((o.type_code='alipay' AND EXISTS(SELECT 1 FROM epay_alipay_submissions s WHERE s.trade_no=o.trade_no AND s.state IN ('IN_FLIGHT','UNCERTAIN')))
          OR (o.type_code='wxpay' AND EXISTS(SELECT 1 FROM epay_wechat_submissions s WHERE s.trade_no=o.trade_no AND s.state IN ('IN_FLIGHT','UNCERTAIN'))))
        AND (CASE WHEN json_valid(m.value) AND json_type(m.value,'$.nextAt')='integer' THEN json_extract(m.value,'$.nextAt') ELSE 0 END)<=?
      ORDER BY CASE WHEN json_valid(m.value) THEN coalesce(json_extract(m.value,'$.nextAt'),0) ELSE 0 END,o.trade_no`).all(PREFIX, now - 5_000, now);
    for (const row of rows) {
      if (row.type_code !== "alipay" && row.type_code !== "wxpay") throw new Error("invalid EPay query provider");
      const tradeNo = String(row.trade_no), provider = row.type_code;
      let current: PaymentQueryState | null;
      try { current = paymentQueryState(row.value, tradeNo, provider); }
      catch (error) {
        if (!onInvalidState) throw error;
        onInvalidState();
        continue;
      }
      if (current?.lastOutcome === "pending" && current.nextAt <= now) {
        const updatedAt = Number(row.updated_at);
        const interval = pendingQueryInterval(current.attempt);
        if (Number.isSafeInteger(updatedAt) && updatedAt >= 0 && current.nextAt < updatedAt + interval) {
          store(sql, { ...current, nextAt: now + interval }, now);
          continue;
        }
      }
      if (current && current.nextAt > now) continue;
      const attempt = (current?.attempt ?? 0) + 1, reservedUntil = now + QUERY_LEASE_MS;
      if (!Number.isSafeInteger(attempt)) throw new Error("EPay query attempt limit exceeded");
      store(sql, { version: 1, tradeNo, provider, attempt, nextAt: reservedUntil, lastOutcome: "reserved", observation: current?.observation, failureSince: current?.failureSince }, now);
      return { tradeNo, provider, attempt, reservedUntil };
    }
    return null;
  });
}

export function completePaymentQuery(database: Pick<AppDatabase, "write">, job: QueryJob, outcome: "pending" | "confirmed" | "failed", now: number, tradeStatus?: string): void {
  if (!Number.isSafeInteger(now) || now < job.reservedUntil - QUERY_LEASE_MS || !["pending", "confirmed", "failed"].includes(outcome)) throw new Error("invalid EPay query completion");
  database.write(sql => {
    const order = sql.prepare("SELECT status FROM epay_orders WHERE trade_no=?").get(job.tradeNo);
    const saved = sql.prepare("SELECT value FROM system_metadata WHERE key=?").get(PREFIX + job.tradeNo);
    // Another worker can prune a finished order while this query returns.
    if (!saved && order && order.status !== "PENDING") return;
    const state = paymentQueryState(saved?.value ?? null, job.tradeNo, job.provider);
    if (!state || state.attempt !== job.attempt || state.nextAt !== job.reservedUntil || state.lastOutcome !== "reserved") throw new Error("EPay query reservation is stale");
    if (!order || order.status !== "PENDING") {
      sql.prepare("DELETE FROM system_metadata WHERE key=?").run(PREFIX + job.tradeNo);
      return;
    }
    const nextAt = now + (outcome === "failed" ? FAILED_INTERVAL_MS : pendingQueryInterval(job.attempt));
    if (!Number.isSafeInteger(nextAt)) throw new Error("EPay query schedule overflow");
    const observation = outcome === "pending" ? classifyObservation(job.provider, tradeStatus) : state.observation;
    store(sql, { ...state, nextAt, lastOutcome: outcome, observation, failureSince: outcome === "failed" ? state.failureSince ?? now : undefined }, now);
  });
}

function classifyObservation(provider: QueryProvider, tradeStatus: string | undefined): PaymentQueryObservation | undefined {
  if (!tradeStatus) return undefined;
  if (provider === "alipay") {
    if (tradeStatus === "WAIT_BUYER_PAY") return "awaiting_buyer";
    if (tradeStatus === "TRADE_NOT_EXIST") return "not_found";
  }
  if (provider === "wxpay" && (tradeStatus === "NOTPAY" || tradeStatus === "USERPAYING")) return "awaiting_buyer";
  return "review";
}

export function auditUnqueuedPayments(sql: DatabaseSync, now: number) {
  if (!Number.isSafeInteger(now) || now < 0) throw new Error("invalid recovery audit time");
  const counts = sql.prepare(`SELECT count(*) total,
    coalesce(sum(CASE WHEN created_at<=? THEN 1 ELSE 0 END),0) older24h,
    coalesce(sum(CASE WHEN created_at<=? THEN 1 ELSE 0 END),0) older7d
    FROM epay_orders o WHERE status='PENDING' AND NOT (
      coalesce(type_code='alipay' AND EXISTS(SELECT 1 FROM epay_alipay_submissions s WHERE s.trade_no=o.trade_no AND s.state IN ('IN_FLIGHT','UNCERTAIN')),0) OR
      coalesce(type_code='wxpay' AND EXISTS(SELECT 1 FROM epay_wechat_submissions s WHERE s.trade_no=o.trade_no AND s.state IN ('IN_FLIGHT','UNCERTAIN')),0))`)
    .get(now - AGED_PENDING_MS, now - VERY_OLD_PENDING_MS) as { total: number | bigint; older24h: number | bigint; older7d: number | bigint };
  return { notQueued: Number(counts.total), notQueuedOlder24h: Number(counts.older24h), notQueuedOlder7d: Number(counts.older7d) };
}

// Local payment status alone cannot show that missed channel notifications are still being recovered.
export function auditPaymentQueries(sql: DatabaseSync, now: number) {
  if (!Number.isSafeInteger(now) || now < 0) throw new Error("invalid recovery audit time");
  const rows = sql.prepare(`SELECT o.trade_no,o.type_code,o.created_at,m.value,m.updated_at,
    a.state alipay_state,w.state wechat_state FROM epay_orders o
    LEFT JOIN epay_alipay_submissions a ON a.trade_no=o.trade_no
    LEFT JOIN epay_wechat_submissions w ON w.trade_no=o.trade_no
    LEFT JOIN system_metadata m ON m.key=? || o.trade_no
    WHERE o.status='PENDING' AND (a.trade_no IS NOT NULL OR w.trade_no IS NOT NULL)`).all(PREFIX);
  let queued = 0, overdue = 0, failed = 0, stalled = 0, invalid = 0;
  let providerPending = 0, providerPendingOlder24h = 0, providerPendingOlder7d = 0, withoutObservation = 0;
  let providerNotFound = 0, providerReview = 0;
  for (const row of rows) {
    try {
      const provider = row.type_code;
      const submission = provider === "alipay" ? row.alipay_state : row.wechat_state;
      if ((provider !== "alipay" && provider !== "wxpay") || !["IN_FLIGHT", "UNCERTAIN"].includes(String(submission))) throw new Error("invalid pending submission");
      queued++;
      const state = paymentQueryState(row.value, String(row.trade_no), provider);
      if (!state) {
        withoutObservation++;
        if (now - Number(row.created_at) > RECOVERY_GRACE_MS) overdue++;
        continue;
      }
      const updatedAt = Number(row.updated_at);
      const maximumDelay = state.lastOutcome === "failed" ? FAILED_INTERVAL_MS : state.lastOutcome === "pending" ? pendingQueryInterval(state.attempt) : 0;
      if (!Number.isSafeInteger(updatedAt) || updatedAt < 0 || updatedAt > now || state.nextAt > updatedAt + QUERY_LEASE_MS + maximumDelay || state.lastOutcome === "confirmed" || (state.failureSince !== undefined && state.failureSince > updatedAt)) throw new Error("invalid recovery deadline");
      if (state.observation === "awaiting_buyer") {
        const age = now - Number(row.created_at);
        if (!Number.isSafeInteger(age) || age < 0) throw new Error("invalid pending payment age");
        providerPending++;
        if (age >= AGED_PENDING_MS) providerPendingOlder24h++;
        if (age >= VERY_OLD_PENDING_MS) providerPendingOlder7d++;
      }
      if (state.observation === "not_found") providerNotFound++;
      if (state.observation === "review") providerReview++;
      if (!state.observation) withoutObservation++;
      if (now - state.nextAt > RECOVERY_GRACE_MS) overdue++;
      if (state.lastOutcome === "failed") failed++;
      if (state.failureSince !== undefined && now - state.failureSince >= MAX_FAILURE_AGE_MS) stalled++;
    } catch { invalid++; }
  }
  return {
    healthy: overdue + stalled + invalid === 0,
    pending: queued,
    providerPending, providerPendingOlder24h, providerPendingOlder7d, providerNotFound, providerReview,
    withoutObservation,
    overdue, failed, stalled, invalid,
  };
}
