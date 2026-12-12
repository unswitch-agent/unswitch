import { randomUUID } from "node:crypto";
import { browserAddress, type BrowserLoginInfo } from "../../shared/browser-navigation.ts";
import { assertPublicHostLiteral } from "../security/ssrf.ts";
import type { EncryptedVaultStore } from "../store/credentials.ts";
import type { BrowserAuthority } from "./browser-authority.ts";

const KEY = "hosted-browser:logins:v1";
type Login = BrowserLoginInfo & { password: string };

function read(vault: EncryptedVaultStore): Login[] {
  const rows = vault.readBlob<Login[]>(KEY);
  if (vault.locked || (rows !== undefined && !Array.isArray(rows))) throw new Error("Browser logins unavailable.");
  return rows ?? [];
}

export function browserLoginList(vault: EncryptedVaultStore): BrowserLoginInfo[] {
  return read(vault).map(({ id, origin, username }) => ({ id, origin, username }));
}

// Called only when the broker consumes the signed, single-use request. No RPC returns a saved password.
export async function applyBrowserLogin(vault: EncryptedVaultStore, browser: BrowserAuthority,
  sessionId: string, fill: boolean, body: Record<string, unknown>) {
  const { origin, username, password, id, field, scopeId, modeEpoch, docEpoch } = body;
  const url = typeof origin === "string" ? browserAddress(origin) : undefined;
  if (!url || url.protocol !== "https:" || origin !== url.origin) throw new Error("Expected an HTTPS site.");
  assertPublicHostLiteral(url);
  const rows = read(vault);
  const entry = rows.find(row => row.origin === origin && row.id === id);
  if (fill) {
    if (!entry || (field !== "username" && field !== "password") || typeof scopeId !== "string" ||
        typeof modeEpoch !== "number" || typeof docEpoch !== "number") throw new Error("Invalid sign-in request.");
    await browser.sendPrivateInput({ origin, field, value: entry[field], scopeId, controllerSessionId: sessionId, modeEpoch, docEpoch });
    return;
  }
  if (body.action === "delete" && entry) {
    const remaining = rows.filter(row => row !== entry);
    if (remaining.length) vault.writeBlob(KEY, remaining);
    else vault.eraseBlobs([KEY]);
    return;
  }
  if (body.action !== "save" || (id !== undefined && !entry) || typeof username !== "string" || !username.trim() ||
      username.length > 320 || /[\p{C}]/u.test(username) || typeof password !== "string" ||
      !password || password.length > 4096 || /[\r\n\0]/.test(password) ||
      rows.some(row => row !== entry && row.origin === origin && row.username === username.trim()) ||
      (!entry && rows.length >= 256)) throw new Error("Invalid or duplicate login.");
  // Rotate the ID on replacement to prevent stale fill or deletion requests.
  vault.writeBlob(KEY, [...rows.filter(row => row !== entry), { origin, username: username.trim(), password, id: randomUUID() }]);
}
