import { lstatSync, readFileSync } from "node:fs";
import { z } from "zod";
import type { AppDatabase } from "../database/database.ts";
import { parseStrictJson } from "../http/strict-json.ts";
import { createFaPiaoInvoiceProvider, matchesFaPiaoSeller } from "./fa-piao-provider.ts";
import { savedReceipt, saveReceipt } from "./receipts.ts";
import type { RuntimeSecretCipher } from "../settings/crypto.ts";
import { storedProfile } from "./store.ts";
import { readInvoiceSubscription } from "./subscription.ts";
import { taxLoginStore } from "./tax-login-store.ts";

const credentialsSchema = z.object({
  appKey: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/),
  appSecret: z.string().regex(/^[\x21-\x7e]{16,256}$/),
  accountId: z.string().regex(/^\d{1,32}$/),
  sellerTaxId: z.string().regex(/^[A-Z0-9]{15,20}$/),
  sellerName: z.string().trim().min(1).max(120),
  username: z.string().regex(/^1[3-9]\d{9}$/),
  plan: z.enum(["6", "7"]),
  sellerAddressPhone: z.string().trim().min(1).max(200).optional(),
  sellerBankAccount: z.string().trim().min(1).max(200).optional(),
  platformFees: z.object({
    itemName: z.string().trim().min(1).max(90), taxCode: z.string().regex(/^\d{19}$/),
    taxRateBps: z.union([z.literal(100), z.literal(300)]),
    enabled: z.boolean(), validUntil: z.number().int().safe().positive(),
  }).strict().optional(),
}).strict();

export function readFaPiaoCredentials(path: string, allowIssue = false) {
  const stat = lstatSync(path);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 8192 || (process.platform !== "win32" && (stat.mode & 0o077) !== 0))
    throw new Error("fa-piao credentials must be a private ordinary file no larger than 8192 bytes");
  const parsed = credentialsSchema.safeParse(parseStrictJson(readFileSync(path)));
  if (!parsed.success) throw new Error("fa-piao credential file has invalid or missing fields");
  const credentials = parsed.data;
  if (allowIssue && (!credentials.sellerAddressPhone || !credentials.sellerBankAccount))
    throw new Error("fa-piao issuance requires confirmed seller address, phone and bank account");
  return credentials;
}

export function createFaPiaoRuntime(options: {
  cipher?: RuntimeSecretCipher;
  permanentInvoiceMerchantIds?: readonly string[] | undefined;
  database: Pick<AppDatabase, "read" | "write">; credentialFile: string; allowIssue: boolean; globalIssuanceEnabled?: boolean;
  transport?: typeof fetch; clock?: () => number; tokenFile?: string | undefined;
}) {
  const credentials = readFaPiaoCredentials(options.credentialFile, options.allowIssue), clock = options.clock ?? Date.now;
  const tokenFile = options.tokenFile ?? `${options.credentialFile}.token`;
  function eligible({ merchantId, epayMerchantId }: { merchantId: string; epayMerchantId: number }) {
    return options.allowIssue && options.database.read(sql => {
      const merchant = sql.prepare(`SELECT 1 FROM epay_merchant_bindings b JOIN epay_merchant_accounts m
        ON m.merchant_id=b.epay_merchant_id AND m.enabled=1 WHERE b.main_merchant_id=? AND b.epay_merchant_id=?`)
        .get(merchantId, epayMerchantId);
      const profile = storedProfile(sql, epayMerchantId);
      if (!merchant || !profile?.enabled || !matchesFaPiaoSeller(profile, credentials)) return false;
      return options.permanentInvoiceMerchantIds?.includes(merchantId) ||
        (options.globalIssuanceEnabled === true && readInvoiceSubscription(sql, epayMerchantId, clock()).active);
    });
  }
  return createFaPiaoInvoiceProvider({ ...options, tokenFile, credentials,
    ...(options.cipher ? { taxLoginOptions: { store: taxLoginStore(tokenFile, options.cipher), eligible } } : {}),
    receipts: {
      load: requestNo => options.database.read(sql => savedReceipt(sql, requestNo)),
      belongsToOtherOrder: (request, invoiceNo, cents) => options.database.read(sql => Boolean(sql.prepare(
        `SELECT 1 FROM epay_tax_invoice_provider_receipts r JOIN epay_tax_invoice_requests q USING(request_no)
         WHERE r.invoice_no=? AND q.merchant_id=? AND q.trade_no<>? AND q.application_no<>?
           AND q.amount_cents=? AND q.status IN ('UNKNOWN','PROCESSING','ISSUED')
           AND (q.invoice_no IS NULL OR q.invoice_no=r.invoice_no)`
      ).get(invoiceNo, request.merchantId, request.tradeNo, request.applicationNo, cents))),
      save: (requestNo, invoiceNo) => options.database.write(sql => saveReceipt(sql, requestNo, invoiceNo, clock())),
    },
  });
}
