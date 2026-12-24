import { randomUUID } from "node:crypto";
import { lstatSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { z } from "zod";
import { ensurePrivateDirectory } from "../infrastructure/storage/permissions.ts";
import type { RuntimeSecretCipher } from "../settings/crypto.ts";

const PURPOSE = "epay:config:fa-piao:tax-login";
const NONCE_BYTES = 12;
const HEADER_BYTES = NONCE_BYTES + 16;
const savedLogin = z.object({
  merchantId: z.string().min(1), epayMerchantId: z.number().int().positive(),
  accountId: z.string(), sellerTaxId: z.string(), username: z.string(),
  password: z.string().min(1).max(256),
  paused: z.boolean(), smsUntil: z.number().int().nonnegative(),
}).strict();
export type SavedTaxLogin = z.infer<typeof savedLogin>;

export function taxLoginStore(tokenFile: string, cipher: RuntimeSecretCipher) {
  const file = join(dirname(tokenFile), "fa-piao-login.private");
  function read(): SavedTaxLogin | null {
    const stat = lstatSync(file, { throwIfNoEntry: false });
    if (!stat) return null;
    if (!stat.isFile() || stat.size <= HEADER_BYTES || stat.size > 8192 ||
        (process.platform !== "win32" && (stat.mode & 0o077) !== 0)) throw new Error("invalid tax login storage");
    const entry = readFileSync(file);
    const clear = cipher.decrypt(PURPOSE, 1, {
      cipherVersion: 1, nonce: entry.subarray(0, NONCE_BYTES),
      authenticationTag: entry.subarray(NONCE_BYTES, HEADER_BYTES), ciphertext: entry.subarray(HEADER_BYTES),
    });
    try {
      const parsed = savedLogin.safeParse(JSON.parse(clear.toString("utf8")));
      if (!parsed.success) throw new Error("invalid tax login record");
      return parsed.data;
    } finally {
      clear.fill(0);
    }
  }
  function save(login: SavedTaxLogin) {
    const encrypted = cipher.encrypt(PURPOSE, 1, JSON.stringify(login));
    ensurePrivateDirectory(dirname(file));
    const temporary = file + "." + randomUUID() + ".tmp";
    try {
      writeFileSync(temporary, Buffer.concat([encrypted.nonce, encrypted.authenticationTag, encrypted.ciphertext]),
        { flag: "wx", mode: 0o600, flush: true });
      renameSync(temporary, file);
    } finally {
      rmSync(temporary, { force: true });
    }
  }
  return { read, save, remove: () => rmSync(file, { force: true }) };
}
