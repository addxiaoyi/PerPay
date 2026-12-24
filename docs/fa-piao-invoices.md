# fa-piao merchant invoicing

The fa-piao adapter uses the existing merchant invoice routes and signed business API. It supports confirmed Alipay and WeChat payments; amount, merchant ownership, refund conflicts and duplicate application guards remain enforced by PerPay. Only ordinary blue electronic invoices (`82`) with a positive, finance-confirmed tax rate are supported initially. Red cancellation and zero-rate/exempt treatment need a separate implementation and validation.

## Configuration

Keep the credential JSON outside the release package, with mode `0600` on Linux and access limited to the application user on Windows. Never place credentials in frontend code, source control or diagnostic output. Files ending in `.private.json` and local `.env.*` files are ignored by this checkout.

```json
{
  "appKey": "REPLACE_WITH_APP_KEY",
  "appSecret": "REPLACE_WITH_APP_SECRET",
  "accountId": "1000",
  "sellerTaxId": "REPLACE_WITH_SELLER_TAX_ID",
  "sellerName": "REPLACE_WITH_LEGAL_SELLER_NAME",
  "username": "REPLACE_WITH_BILLING_PHONE",
  "plan": "6"
}
```

For preparation, set these variables alongside the existing deployment configuration:

```dotenv
PERPAY_TAX_INVOICE_PROVIDER=fa-piao
PERPAY_TAX_INVOICE_FAPIAO_CREDENTIAL_FILE=/run/secrets/fa-piao.private.json
PERPAY_TAX_INVOICE_ENABLED=false
PERPAY_TAX_INVOICE_AUTO_SYNC_ENABLED=false
PERPAY_EPAY_INVOICE_ENABLED=false
```

Startup validates the credential file but makes no remote requests in this mode. Administrators can save a disabled invoice profile through the existing console; issuance, authorization probes and background queries remain off. Use the fa-piao enterprise ID for the account field and the registered billing phone for the billing-person field. This does not require a WeChat service-provider identity.

Before activation, supply the confirmed `sellerAddressPhone` and `sellerBankAccount` fields in the private JSON, select the actual tax classification and rate in the merchant profile, confirm fa-piao service validity and the server's outbound IP whitelist. The permanent customer-invoice list can enable individual merchants while platform fee issuance stays off.

## Recovering a tax login

For provider code 420, an administrator can open **客户开票 → 数电平台登录** for the bound merchant. Enter the billing agent's password there and complete the requested SMS or tax app confirmation. Code 430 uses the separate face verification control. The application form depends on a successful live authorization check.

**加密保存开票员密码并自动续登** is opt-in. On 430, choose **保存密码，授权后自动续登** to save the merchant-bound credential in `fa-piao-login.private` with renewal paused. In live mode the service checks every 15 minutes and resumes renewal after a successful status check. On 420 it attempts login once, which can trigger an SMS. Further automatic attempts pause until authorization recovers. Use **关闭续登并删除已保存密码** to remove the credential.

After a successful scan, PerPay keeps the confirmation time and seller binding encrypted in `fa-piao-face.private` while authorization is pending. The admin page rechecks after the provider cooldown. Click **核验开票授权** to refresh an unresolved status. Only live authorization enables applications. Codes and QR images are transient.

## Protocol and recovery

Signing follows the publisher's [Python SDK](https://github.com/fapiaoapi/invoice-sdk-python/blob/master/tax/invoice/utils/signature.py). Requests use HTTPS, prohibit redirects, bound reply sizes and time out. PerPay caches the API token for up to 30 days. A 401 invalidates the cache for the next call. The tax login expires independently.

The application ID is persisted before submission and sent as `fpqqlsh`. A successful response's invoice number is stored in an immutable receipt before querying its seller, buyer and total. Only a matching verified receipt becomes `ISSUED` or downloadable. SMS/face requirements remain unresolved states and cannot trigger automatic reissuance.

For customer requests missing a receipt, the basic plan uses `queryRepair` for the buyer and application date in China. The standard plan first checks [销项发票详细查询](https://open.fa-piao.com/doc) (`queryMx`) with the original `fpqqlsh`. A matching positive invoice must pass the seller, buyer, total and tax checks before its number is saved. A daily count cannot identify an invoice or confirm failure. These results require manual review and pause background polling. **刷新开票状态** only queries the existing application.

When an invoice exists, an administrator can use **核对并回填原发票号**. Find the original `fpqqlsh` at the provider and retain an evidence reference. Enter its 20-digit invoice number, preview the invoice, and confirm that it belongs to the original application and is a valid unreversed blue invoice.

For an unresolved blue invoice, **核对未出票记录** checks buyer sales and available credit. The basic plan requires a valid seller login and matches every ordinary blue invoice from the application date through today to a receipt for a different order. The count, net and tax must agree with the seller’s credit totals. Unmatched sales block retries. The operator verifies taxpayer status and the transaction's invoicing date. The standard plan checks seller details and the original application by serial number. Only after confirming non-issuance and entering an evidence reference may an administrator choose **沿用原流水重新申请开票**. That action repeats the queries and reserves the next attempt in the transaction that closes the prior attempt. It retains the buyer, application number and payment identity.

The merchant-scoped routes are `POST /:id/reconcile/preview` and `POST /:id/reconcile/confirm` under the existing console tax-invoice mount. Both require administrator identity, same origin and CSRF. Preview makes no database writes. The five-minute review is bound to operator and immutable request state; confirmation rechecks details and saves receipt, status and audit in one transaction. A reused invoice number, changed snapshot, terminal request, expired token or failed provider query saves nothing. Never call the issuance route to recover a timeout.

Schema 70 preserves migration 69 and migrates existing request history unchanged. Take a database backup before upgrading; rollback requires restoring that backup before starting rc.13 or an earlier version. Existing WeChat snapshots remain tagged as WeChat and are rejected by the fa-piao adapter instead of being queried under the new account.

Once collection has resumed, do not overwrite the active database with a pre-upgrade backup: it may discard later payment or accounting records. Quiesce writers and reconcile all post-cutover records before planning a schema downgrade. Same-schema code rollback retains the current database.

## StarMC deployment verification, 2026-11-22

The source candidate was deployed to `star-web.top` as rc.14 / schema 70. Public payment health and readiness returned 200; the signed application, query and file endpoints returned `503 / invoice_disabled`. Both invoice execution switches and automatic synchronization remain disabled. Credentials are provisioned separately in the payment user's private secrets directory.

The ECS public IPv4 is `121.196.161.249`, matching the currently configured fa-piao whitelist. A read-only provider authorization probe reached fa-piao and returned service expiration; no invoice was submitted. The independent external IP probe was unavailable. Seller bank information, invoice address/phone and finance-confirmed classification/rate remain to be supplied.

The upgrade and rollback rehearsal preserved 133 business tables. The pre-existing aged pending-payment alert remains active; its monitor criterion was not changed and no backlog order was marked paid or closed. Accounting records were compared before restoring prior payment admission. Full evidence is under `artifacts/fa-piao-deployment-20261122/deployment-summary.json`.

## Local verification

```sh
node --experimental-strip-types --test test/invoice-fa-piao.test.ts
npx vitest run --config web/vite.config.ts web/test/fa-piao-invoices.test.tsx
```

These are synthetic checks, not evidence of a live invoice or provider account authorization.

For the ignored local `.env.fa-piao` overlay and `fa-piao.private.json` prepared in this checkout, run:

```sh
node --env-file=.env.fa-piao --experimental-strip-types scripts/verify-fa-piao-off.ts
```

This validates the actual private file and runtime selection without touching a database or making network requests. To load the overlay with the existing local environment after deployment preparation, use `node --env-file=.env --env-file=.env.fa-piao dist/main.js`. Do not copy the private file into release artifacts; provision it separately for the application user.
