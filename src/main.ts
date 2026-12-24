import { serve } from "@hono/node-server";
import { AlipayAccountStore } from "./alipay-accounts/store.ts";
import { AlipayAccountService } from "./alipay-accounts/service.ts";

import { createAsyncBackupHealthProvider } from "./backup/health.ts";
import { loadConfig } from "./config.ts";
import { AppDatabase } from "./database/database.ts";
import { createApp } from "./http/app.ts";
import { createEPayRuntime } from "./epay-compat/gateway-runtime.ts";
import { createInvoiceRuntime } from "./invoices/runtime.ts";
import { InvoiceQueryScheduler } from "./invoices/scheduler.ts";
import { IdentityService } from "./identity/service.ts";
import { hardenProcessFileCreation } from "./infrastructure/storage/permissions.ts";
import { LedgerStore } from "./ledger/index.ts";
import { WebhookStore } from "./notifications/index.ts";
import { OrderService } from "./orders/service.ts";
import { ReconciliationStore } from "./reconciliation/index.ts";
import { RuntimeController } from "./runtime/index.ts";
import { RuntimeSettingsService, RuntimeSettingsStore } from "./settings/index.ts";
import { APP_VERSION } from "./version.ts";

hardenProcessFileCreation();
const startedAt = new Date();
const config = loadConfig();
const backupHealth = createAsyncBackupHealthProvider({
  backupDirectory: config.backupDir,
  dataDirectory: config.dataDir,
  intervalMilliseconds: config.backupIntervalMilliseconds,
});
const database = await AppDatabase.open(config.databasePath, { masterKey: config.masterKey });
const identity = new IdentityService(database, config);
const ledger = new LedgerStore(database);
const reconciliation = new ReconciliationStore(database);
const webhooks = new WebhookStore(database);
const settingsStore = new RuntimeSettingsStore(database, config.masterKey);
const accountStore = new AlipayAccountStore(database, config.masterKey);
const sites = settingsStore.siteStore();
if (!sites) throw new Error("schema 34 website configuration is required");
let settings!: RuntimeSettingsService;
const orders: OrderService = new OrderService(database, () => settings.instanceSnapshot(), undefined, sites, undefined, {
  accounts: () => accountStore.snapshots(), available: id => runtime.accountHealth(id).collectionReady,
});
const runtime: RuntimeController = new RuntimeController({
  database,
  orders,
  ledger,
  reconciliation,
  webhooks,
  sites,
  accounts: () => accountStore.snapshots(),
});
const alipayAccounts = new AlipayAccountService({
  store: accountStore,
  onMutationStarted: id => runtime.beginAccountTransition(id),
  onApplied: id => runtime.applyAccounts(id),
  guardProviderSwitch: ({ current }) => runtime.assertAccountProviderSwitchAllowed(current),
});
settings = new RuntimeSettingsService({
  store: settingsStore,
  alipayAccounts,
  guardProviderSwitch: ({ current, currentProviderAccountKey }) =>
    runtime.assertProviderSwitchAllowed(current, currentProviderAccountKey),
  onPaymentMutationStarted: () => runtime.beginPaymentTransition(),
  providerHistory: () => ledger.providerIdentityHistory(),
  onCollectionApplied: (collection, providerAccountKey) => {
    orders.syncCollectionProfile(collection, providerAccountKey);
  },
  onApplied: (snapshot) => runtime.apply(settingsStore.siteStore() ? settingsStore.instanceSnapshot() : snapshot),
});

let epayGateway: ReturnType<typeof createEPayRuntime> | undefined;
let invoiceProvider: ReturnType<typeof createInvoiceRuntime> | undefined;
let stopTaxLogin: (() => Promise<void>) | undefined;
let invoiceQueries: InvoiceQueryScheduler | undefined;
let feeInvoiceScheduler: import("./invoices/fee-scheduler.ts").FeeInvoiceScheduler | undefined;
try {
  await identity.initialize();
  if (config.taxInvoices) invoiceProvider = createInvoiceRuntime({ database, masterKey: config.masterKey,
    permanentInvoiceMerchantIds: config.permanentInvoiceMerchantIds, ...config.taxInvoices });
  const snapshot = settings.initialize();
  await runtime.start(settingsStore.siteStore() ? settingsStore.instanceSnapshot() : snapshot);
  if (config.epayGateway) {
    epayGateway = createEPayRuntime({ database, masterKey: config.masterKey, config: config.epayGateway, identityOrigin: config.merchantShadowIdentityOrigin, publicOrigin: config.publicOrigin, basePath: config.basePath, ...(invoiceProvider ? { invoiceProvider } : {}), ...(config.permanentInvoiceMerchantIds ? { permanentInvoiceMerchantIds: config.permanentInvoiceMerchantIds } : {}), globalInvoiceIssuanceEnabled: config.taxInvoices?.provider === "fa-piao" ? config.taxInvoices.globalIssuanceEnabled : config.taxInvoices !== undefined, onError: event => console.error(JSON.stringify({ level: "error", event })) });
  }
  if (invoiceProvider && config.taxInvoices?.autoSync) {
    invoiceQueries = new InvoiceQueryScheduler({ database, query: (request, signal) => invoiceProvider!.query(request, signal),
      onError: event => console.error(JSON.stringify({ level: "error", event })) });
    void invoiceQueries.start().catch(error => logError("invoice_query_start_failed", error));
    if (invoiceProvider.platformFees) {
      const { createFeeInvoiceService } = await import("./invoices/fee-service.ts");
      const { FeeInvoiceScheduler } = await import("./invoices/fee-scheduler.ts");
      feeInvoiceScheduler = new FeeInvoiceScheduler(createFeeInvoiceService({ database, provider: invoiceProvider,
        canIssue: () => config.epayGateway?.mode === "live" }), event => logError(event, new Error(event)));
      void feeInvoiceScheduler.start().catch(error => logError("fee_invoice_start_failed", error));
    }
  }
  if (config.epayGateway?.mode === "live") stopTaxLogin = invoiceProvider?.taxLogin?.start();
} catch (error) {
  await Promise.allSettled([stopTaxLogin?.(), runtime.stop(), epayGateway?.close(), invoiceQueries?.stop(), feeInvoiceScheduler?.stop()]);
  database.close();
  throw error;
}

const app = createApp({
  config,
  database,
  ...(epayGateway ? { epayGateway } : {}),
  ...(invoiceProvider ? { invoiceProvider } : {}),
  ...(config.merchantShadowIdentityOrigin ? { merchantWorkspace: { identityOrigin: config.merchantShadowIdentityOrigin, includeMainOrders: config.merchantShadowMainOrders, includeShadowBalance: config.merchantShadowBalance } } : {}),
  identity,
  onSetupToken: (token) => {
    console.log(JSON.stringify({
      level: "info",
      event: "administrator_setup_required",
      setup_token: token,
    }));
  },
  settings,
  alipayAccounts,
  accountHealth: id => runtime.accountHealth(id),
  sites,
  runtimeStatus: () => runtime.status(),
  orders,
  ledger,
  reconciliation,
  startedAt,
  backupHealth,
  ledgerHealth: () => runtime.ledgerHealth(),
  ledgerNextRunAt: () => runtime.ledgerNextRunAt(),
  ledgerManualScan: (accountId?: string) => runtime.ledgerManualScan(accountId),
  requestLedgerScan: (accountId?: string) => runtime.requestLedgerScan(accountId),
  reconciliationHealth: () => runtime.reconciliationHealth(),
  webhookStore: webhooks,
  webhookHealth: () => runtime.webhookHealth(),
  onWebhookAvailable: () => runtime.triggerWebhook("http"),
  checkoutVerification: (orderId) => runtime.checkoutVerification(orderId),
  requestCheckoutVerification: (orderId) => runtime.requestCheckoutVerification(orderId),
  onOrderAvailable: (orderId) => {
    void runtime.triggerOrder(orderId).catch((error: unknown) => {
      logError("reconciliation_order_trigger_failed", error);
    });
  },
});

let shuttingDown = false;
let databaseClosed = false;
const server = serve(
  {
    fetch: app.fetch,
    hostname: config.host,
    port: config.port,
  },
  (info) => {
    // Receive channel callbacks before draining a potentially slow recovery backlog.
    void epayGateway?.start().catch(error => logError("epay_recovery_start_failed", error));
    console.log(JSON.stringify({
      level: "info",
      event: "server_started",
      host: info.address,
      port: info.port,
      version: APP_VERSION,
      instance_id: database.instanceId(),
    }));
  },
);

if ("requestTimeout" in server) server.requestTimeout = 30_000;
if ("headersTimeout" in server) server.headersTimeout = 10_000;
if ("keepAliveTimeout" in server) server.keepAliveTimeout = 5_000;
if ("keepAliveTimeoutBuffer" in server) server.keepAliveTimeoutBuffer = 1_000;
if ("maxRequestsPerSocket" in server) server.maxRequestsPerSocket = 1_000;
if ("maxHeadersCount" in server) server.maxHeadersCount = 100;
server.setTimeout(30_000);

server.once("error", (error) => {
  if (shuttingDown) return;
  shuttingDown = true;
  logError("server_failed", error);
  void stopRuntimes().finally(() => {
    closeDatabase();
    process.exitCode = 1;
  });
});

function shutdown(signal: NodeJS.Signals): void {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(JSON.stringify({ level: "info", event: "shutdown_started", signal }));
  const backgroundTasksStopped = stopRuntimes();
  let finalized = false;
  const finalize = (error?: Error) => {
    if (finalized) return;
    finalized = true;
    void backgroundTasksStopped.finally(() => {
      closeDatabase();
      if (error) {
        logError("shutdown_failed", error);
        process.exitCode = 1;
      }
    });
  };
  try {
    server.close((error) => finalize(error ?? undefined));
    if ("closeIdleConnections" in server) server.closeIdleConnections();
  } catch (error) {
    finalize(error instanceof Error ? error : new Error("HTTP server shutdown failed"));
  }
}

async function stopRuntimes(): Promise<void> {
  const stopped = await Promise.allSettled([stopTaxLogin?.(), feeInvoiceScheduler?.stop(), invoiceQueries?.stop(), runtime.stop(), epayGateway?.close()]);
  for (const outcome of stopped) if (outcome.status === "rejected") {
    logError("runtime_shutdown_failed", outcome.reason);
    process.exitCode = 1;
  }
}

function closeDatabase(): void {
  if (databaseClosed) return;
  databaseClosed = true;
  try {
    database.close();
  } catch (error) {
    logError("database_close_failed", error);
  }
}

function logError(event: string, error: unknown): void {
  console.error(JSON.stringify({
    level: "error",
    event,
    message: error instanceof Error ? error.message : "unknown_error",
  }));
}

process.once("SIGINT", shutdown);
process.once("SIGTERM", shutdown);
