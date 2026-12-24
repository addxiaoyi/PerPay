import { randomBytes } from "node:crypto";
import { request as requestHttps } from "node:https";
import type { IncomingMessage } from "node:http";
import { BlockList, isIP } from "node:net";
import { startHostnameResolution, type HostnameResolutionAddress } from "../infrastructure/network/cancellable-dns.ts";
import { normalizeIpAddress } from "../infrastructure/network/ip-policy.ts";
import { isPublicWebhookAddress, isValidWebhookDnsHostname } from "../infrastructure/network/public-address.ts";
import { InvoiceError, invoiceTime } from "./model.ts";

const LINK_TTL_MS = 2 * 60_000;
const DOWNLOAD_TIMEOUT_MS = 15_000;
const MAX_FILE_BYTES = 10 * 1024 * 1024;
const MAX_LINKS = 1_024;
const MAX_ACTIVE_DOWNLOADS = 8;
type FileLink = { source: URL; invoiceId: string; expiresAt: number };

const unavailable = () => new InvoiceError("invoice_file_unavailable", 503, "platform invoice file download is unavailable");
const expired = () => new InvoiceError("invoice_file_expired", 404, "invoice file link expired; request a new link");

// Shanghai delivers electronic invoices through its signed 8443 export URL.
export function isShanghaiInvoicePdf(url: URL, expectedNumber?: string): boolean {
  const numbers = url.searchParams.getAll("Fphm");
  return url.origin === "https://dppt.shanghai.chinatax.gov.cn:8443" && !url.username && !url.password && !url.hash
    && url.pathname === "/kpfw/fpjfzz/v1/exportDzfpwjEwm" && url.searchParams.get("Wjgs") === "PDF"
    && numbers.length === 1 && /^\d{20}$/.test(numbers[0]!) && (!expectedNumber || numbers[0] === expectedNumber);
}

function fileSource(value: string): URL {
  let url: URL;
  try { url = new URL(value); }
  catch { throw unavailable(); }
  if (value.length > 4_096 || url.protocol !== "https:" || url.username || url.password || (url.port && !isShanghaiInvoicePdf(url)) || url.hash
      || !isValidWebhookDnsHostname(url.hostname) || !url.hostname.includes(".")) throw unavailable();
  return url;
}

async function publicAddresses(hostname: string, signal: AbortSignal): Promise<readonly HostnameResolutionAddress[]> {
  if (signal.aborted) throw unavailable();
  const resolution = startHostnameResolution(hostname);
  const cancel = () => resolution.cancel();
  signal.addEventListener("abort", cancel, { once: true });
  try {
    const addresses = await resolution.result;
    if (signal.aborted || addresses.length === 0 || addresses.some(address => !isPublicWebhookAddress(address.address, address.family))) throw unavailable();
    return addresses;
  } catch { throw unavailable(); }
  finally { signal.removeEventListener("abort", cancel); }
}

function approvedConnection(addresses: readonly HostnameResolutionAddress[], remoteAddress: string | undefined): boolean {
  const address = normalizeIpAddress(remoteAddress);
  if (!address) return false;
  const approved = new BlockList();
  for (const entry of addresses) approved.addAddress(entry.address, entry.family === 4 ? "ipv4" : "ipv6");
  return approved.check(address, isIP(address) === 4 ? "ipv4" : "ipv6");
}

async function fetchPdf(source: URL, signal: AbortSignal): Promise<Buffer> {
  const addresses = await publicAddresses(source.hostname, signal);
  return new Promise<Buffer>((resolve, reject) => {
    let response: IncomingMessage | undefined;
    let settled = false;
    let length = 0;
    const chunks: Buffer[] = [];
    const fail = () => {
      if (settled) return;
      settled = true;
      response?.destroy();
      request.destroy();
      reject(unavailable());
    };
    const request = requestHttps({
      protocol: "https:", hostname: source.hostname, port: 443,
      path: `${source.pathname}${source.search}`, method: "GET", servername: source.hostname,
      rejectUnauthorized: true, minVersion: "TLSv1.2", maxHeaderSize: 16 * 1024,
      agent: false, signal,
      headers: { Accept: "application/pdf, application/octet-stream", "Accept-Encoding": "identity", Connection: "close" },
      lookup: (hostname, options, callback) => {
        if (hostname !== source.hostname) {
          callback(new Error("invoice file hostname changed"), "", 4);
          return;
        }
        if (options.all) callback(null, addresses.map(address => ({ ...address })));
        else {
          const first = addresses[0];
          if (!first) callback(new Error("invoice file has no public address"), "", 4);
          else callback(null, first.address, first.family);
        }
      },
    }, incoming => {
      if (settled) { incoming.destroy(); return; }
      response = incoming;
      incoming.once("error", fail);
      incoming.once("aborted", fail);
      const contentType = incoming.headers["content-type"]?.split(";", 1)[0]?.trim().toLowerCase();
      const contentLength = incoming.headers["content-length"];
      const encoding = incoming.headers["content-encoding"];
      if (incoming.statusCode !== 200 || !approvedConnection(addresses, incoming.socket.remoteAddress)
          || !contentType || !["application/pdf", "application/octet-stream", "application/x-pdf"].includes(contentType)
          || (encoding !== undefined && encoding.toLowerCase() !== "identity")
          || (contentLength !== undefined && (!/^[1-9]\d*$/.test(contentLength) || Number(contentLength) > MAX_FILE_BYTES))) {
        fail();
        return;
      }
      incoming.on("data", (chunk: Buffer) => {
        if (settled) return;
        length += chunk.byteLength;
        if (length > MAX_FILE_BYTES) { fail(); return; }
        chunks.push(chunk);
      });
      incoming.once("end", () => {
        if (settled) return;
        const pdf = Buffer.concat(chunks, length);
        if (signal.aborted || pdf.subarray(0, 5).toString("ascii") !== "%PDF-"
            || (contentLength !== undefined && Number(contentLength) !== length)) { fail(); return; }
        settled = true;
        resolve(pdf);
      });
    });
    request.once("error", fail);
    request.end();
  });
}

export function createInvoiceFiles(options: { publicOrigin: string; clock?: (() => number) | undefined }) {
  const links = new Map<string, FileLink>();
  const clock = options.clock ?? Date.now;
  let activeDownloads = 0;
  const prune = (now: number) => {
    for (const [token, link] of links) if (link.expiresAt <= now) links.delete(token);
  };
  return {
    issue(sourceUrl: string, invoiceId: string, requestPath: string): string {
      const now = invoiceTime(clock());
      prune(now);
      if (!/^[a-f0-9-]{36}$/i.test(invoiceId) || !requestPath.startsWith("/") || requestPath.startsWith("//")
          || /[?#\r\n]/.test(requestPath) || links.size >= MAX_LINKS) throw unavailable();
      const source = fileSource(sourceUrl);
      const target = new URL(options.publicOrigin);
      if (target.protocol !== "https:" || target.username || target.password || target.pathname !== "/" || target.search || target.hash) throw unavailable();
      const token = randomBytes(32).toString("base64url");
      target.pathname = `${requestPath}/${token}`;
      links.set(token, { source, invoiceId, expiresAt: invoiceTime(now + LINK_TTL_MS) });
      return target.href;
    },
    async download(token: string, requestSignal: AbortSignal, invoiceId?: string): Promise<Response> {
      const now = invoiceTime(clock());
      prune(now);
      const link = /^[A-Za-z0-9_-]{43}$/.test(token) ? links.get(token) : undefined;
      if (!link || (invoiceId !== undefined && link.invoiceId !== invoiceId)) throw expired();
      // The official export accepts browser connections but can refuse datacenter
      // traffic. Keep the short-lived merchant link and redirect only this endpoint.
      if (isShanghaiInvoicePdf(link.source)) {
        return new Response(null, { status: 302, headers: { Location: link.source.href,
          "Cache-Control": "private, no-store, max-age=0", "Referrer-Policy": "no-referrer" } });
      }
      if (activeDownloads >= MAX_ACTIVE_DOWNLOADS) throw unavailable();
      activeDownloads += 1;
      try {
        const signal = AbortSignal.any([requestSignal, AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS)]);
        const pdf = await fetchPdf(link.source, signal);
        if (link.expiresAt <= invoiceTime(clock())) throw expired();
        return new Response(new Uint8Array(pdf), { headers: {
          "Content-Type": "application/pdf", "Content-Length": String(pdf.byteLength),
          "Content-Disposition": `attachment; filename="invoice-${link.invoiceId}.pdf"`,
          "Cache-Control": "private, no-store, max-age=0", "Referrer-Policy": "no-referrer", "X-Content-Type-Options": "nosniff",
        } });
      } finally { activeDownloads -= 1; }
    },
  };
}
