// The broker alone owns the encrypted jar. No cookie values, names or paths
// appear in settings, automation results, telemetry or live browser events.
import { getDomain } from "tldts";
import type { EncryptedVaultStore } from "../store/credentials.ts";
import { sendGuestCommand } from "./browser-actions.ts";
import type { ActiveScope } from "./browser-egress-gate.ts";

const KEY = "hosted-browser:cookies:v1";
const MAX_BYTES = 6 * 1024 * 1024;
const invalid = () => new Error("Hosted Browser cookies unavailable.");

interface StoredCookie {
  name: string;
  value: string;
  domain: string;
  path: string;
  secure: boolean;
  httpOnly: boolean;
  expires: number;
  sameSite: "Strict" | "Lax" | "None";
  partitionKey?: string;
  _crHasCrossSiteAncestor?: boolean;
}

function siteOf(host: string) {
  return getDomain(host, { allowPrivateDomains: true }) ?? host;
}

// Reconstruct only Playwright's cookie fields. Never accept a URL override,
// public-suffix domain cookie or a partitioned cookie with a lost partition.
function parseCookie(raw: unknown): StoredCookie {
  if (!raw || typeof raw !== "object") throw invalid();
  const { name, value, domain, path, secure, httpOnly, expires, sameSite, partitionKey, _crHasCrossSiteAncestor } =
    raw as Partial<StoredCookie>;
  if (typeof name !== "string" || typeof value !== "string" || name.length + value.length > 8192 ||
      /[\r\n\0]/.test(name + value) || typeof domain !== "string" || domain.length > 255 ||
      !/^\.?[a-z0-9_-]+(?:\.[a-z0-9_-]+)*\.?$/.test(domain) ||
      (domain.startsWith(".") && !getDomain(domain.slice(1), { allowPrivateDomains: true })) ||
      typeof path !== "string" || !path.startsWith("/") || path.length > 8192 || /[\r\n\0]/.test(path) ||
      typeof secure !== "boolean" || typeof httpOnly !== "boolean" ||
      typeof expires !== "number" || !Number.isFinite(expires) || (expires < 0 && expires !== -1) ||
      (sameSite !== "Lax" && sameSite !== "Strict" && sameSite !== "None")) throw invalid();
  const row: StoredCookie = { name, value, domain, path, secure, httpOnly, expires, sameSite };
  if (partitionKey !== undefined || _crHasCrossSiteAncestor !== undefined) {
    if (!secure || typeof partitionKey !== "string" || !/^https?:\/\/[a-z0-9.-]{1,255}$/.test(partitionKey) ||
        new URL(partitionKey).origin !== partitionKey || typeof _crHasCrossSiteAncestor !== "boolean") throw invalid();
    row.partitionKey = partitionKey;
    row._crHasCrossSiteAncestor = _crHasCrossSiteAncestor;
  }
  return row;
}

function validate(raw: unknown): StoredCookie[] {
  if (!Array.isArray(raw) || raw.length > 6000 || Buffer.byteLength(JSON.stringify(raw)) > MAX_BYTES) throw invalid();
  return raw.map(parseCookie);
}

function unexpired(row: StoredCookie) {
  return row.expires === -1 || row.expires > Date.now() / 1000;
}

function read(vault: EncryptedVaultStore) {
  const raw = vault.readBlob<unknown>(KEY);
  if (vault.locked) throw invalid();
  const rows = raw === undefined ? [] : validate(raw);
  const live = rows.filter(unexpired);
  if (live.length !== rows.length) vault.writeBlob(KEY, live);
  return live;
}

const siteFor = (row: StoredCookie) => siteOf(row.domain.replace(/^\./, ""));

export function browserCookieSites(vault: EncryptedVaultStore) {
  return [...new Set(read(vault).map(siteFor))].sort();
}

export function clearBrowserCookies(vault: EncryptedVaultStore, site: unknown) {
  if (site === null) {
    vault.eraseBlobs([KEY]);
    return;
  }
  const rows = read(vault);
  if (typeof site !== "string" || !rows.some(row => siteFor(row) === site)) throw invalid();
  const remaining = rows.filter(row => siteFor(row) !== site &&
    (!row.partitionKey || new URL(row.partitionKey).hostname !== site));
  if (remaining.length) vault.writeBlob(KEY, remaining);
  else vault.eraseBlobs([KEY]);
}

// Keep host-only, Domain, Secure and partition scopes distinct. Chromium
// enforces Path, SameSite, HttpOnly and the other request-time checks.
function cookieFilter(origins: Iterable<string>) {
  const domains = new Set<string>();
  const secureDomains = new Set<string>();
  const partitions = new Set<string>();
  for (const origin of origins) {
    const { hostname, protocol } = new URL(origin);
    const site = siteOf(hostname);
    partitions.add(protocol + "//" + site);
    const add = (domain: string) => {
      domains.add(domain);
      if (protocol === "https:") secureDomains.add(domain);
    };
    add(hostname);
    let domain = hostname;
    while (domain.length >= site.length) {
      add("." + domain);
      if (domain === site || !domain.includes(".")) break;
      domain = domain.slice(domain.indexOf(".") + 1);
    }
  }
  return (row: StoredCookie) => (row.secure ? secureDomains : domains).has(row.domain) &&
    (!row.partitionKey || partitions.has(row.partitionKey));
}

export class BrowserCookieSession {
  private readonly checkEnrollment: () => void;
  private included = cookieFilter([]);
  private revision = 0;
  private restoring = 0;
  private restoreFailed = false;
  private reading = false;
  private readonly loaded = new Set<string>();

  constructor(private readonly vault: EncryptedVaultStore) {
    read(vault);
    this.checkEnrollment = vault.bindBlobEnrollment(KEY);
  }

  // Push only newly approved cookies, before the next queued page command.
  // Reapproving an origin must never undo a rotation or logout in this VM.
  async include(scope: ActiveScope) {
    this.restoring++;
    try {
      this.checkEnrollment();
      const previous = this.included;
      for (const origin of scope.approvedOrigins) this.loaded.add(origin);
      this.included = cookieFilter(this.loaded);
      this.revision++;
      const cookies = read(this.vault).filter(row => this.included(row) && !previous(row));
      if (!cookies.length) return;
      const ok = await sendGuestCommand<boolean>(scope, { op: "restore_cookies", cookies }, { timeoutMs: 10_000 });
      if (ok !== true) throw invalid();
    } catch {
      this.restoreFailed = true;
      throw invalid();
    } finally {
      this.restoring--;
    }
  }

  async checkpoint(scope: ActiveScope, final = false) {
    if (this.restoreFailed || this.restoring || (!final && (this.reading || scope.stopped))) return;
    if (!scope.guest.child.stdin.writable) throw invalid();
    this.reading = true;
    const revision = this.revision;
    const allowed = cookieFilter(scope.approvedOrigins);
    try {
      const raw = await sendGuestCommand<unknown>(scope, { op: "cookie_checkpoint" }, { timeoutMs: final ? 400 : 2000 });
      if ((!final && scope.stopped) || revision !== this.revision) return;
      this.checkEnrollment();
      const current = cookieFilter(scope.approvedOrigins);
      const managed = (row: StoredCookie) => this.included(row) && allowed(row) && current(row);
      const fresh = validate(raw).filter(row => unexpired(row) && managed(row));
      const rows = read(this.vault);
      // A complete snapshot replaces just this VM's approved subset. This
      // propagates server/JS deletions without dropping unrelated sites.
      if (JSON.stringify(rows.filter(managed)) !== JSON.stringify(fresh)) {
        const next = [...rows.filter(row => !managed(row)), ...fresh];
        this.vault.writeBlob(KEY, validate(next));
      }
    } finally {
      this.reading = false;
    }
  }
}
