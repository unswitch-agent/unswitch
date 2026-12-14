// The broker alone owns encrypted site data. No storage or cookie values, names or paths
// appear in settings, automation results, telemetry or live browser events.
import { getDomain } from "tldts";
import { browserAddress } from "../../shared/browser-navigation.ts";
import type { EncryptedVaultStore } from "../store/credentials.ts";
import { sendGuestCommand } from "./browser-actions.ts";
import type { ActiveScope } from "./browser-egress-gate.ts";

const KEY = "hosted-browser:cookies:v1";
const STORAGE_KEY = "hosted-browser:storage:v1";
const MAX_BYTES = 6 * 1024 * 1024;
const invalid = () => new Error("Hosted Browser site data unavailable.");

type StorageArea = [string, string][];
interface SiteStorage {
  origin: string;
  local: StorageArea;
  session: StorageArea;
}

function parseArea(raw: unknown): StorageArea {
  if (!Array.isArray(raw) || raw.length > 4096) throw invalid();
  const keys = new Set<string>();
  return raw.map(item => {
    if (!Array.isArray(item) || item.length !== 2 || typeof item[0] !== "string" ||
        typeof item[1] !== "string" || keys.has(item[0])) throw invalid();
    keys.add(item[0]);
    return [item[0], item[1]];
  });
}

function validateStorage(raw: unknown, maxBytes = MAX_BYTES): SiteStorage[] {
  if (!Array.isArray(raw) || raw.length > 1024 || Buffer.byteLength(JSON.stringify(raw)) > maxBytes) throw invalid();
  const seen = new Set<string>();
  return raw.map(row => {
    const { origin, local, session } = row ?? {};
    if (typeof origin !== "string" || !origin.startsWith("https://") ||
        browserAddress(origin)?.origin !== origin || seen.has(origin)) throw invalid();
    seen.add(origin);
    return { origin, local: parseArea(local), session: parseArea(session) };
  });
}

function readStorage(vault: EncryptedVaultStore) {
  const raw = vault.readBlob<unknown>(STORAGE_KEY);
  if (vault.locked) throw invalid();
  return raw === undefined ? [] : validateStorage(raw);
}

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
const storageSite = (row: SiteStorage) => siteOf(new URL(row.origin).hostname);

export function browserCookieSites(vault: EncryptedVaultStore) {
  return [...new Set([...read(vault).map(siteFor), ...readStorage(vault).map(storageSite)])].sort();
}

export function clearBrowserCookies(vault: EncryptedVaultStore, site: unknown) {
  if (site === null) {
    vault.eraseBlobs([KEY, STORAGE_KEY]);
    return;
  }
  const rows = read(vault);
  const storage = readStorage(vault);
  if (typeof site !== "string" || !(rows.some(row => siteFor(row) === site) ||
      storage.some(row => storageSite(row) === site))) throw invalid();
  const remaining = rows.filter(row => siteFor(row) !== site &&
    (!row.partitionKey || new URL(row.partitionKey).hostname !== site));
  const kept = storage.filter(row => storageSite(row) !== site);
  if (remaining.length !== rows.length && remaining.length) vault.writeBlob(KEY, remaining);
  if (kept.length !== storage.length && kept.length) vault.writeBlob(STORAGE_KEY, kept);
  const empty = [...(remaining.length ? [] : [KEY]), ...(kept.length ? [] : [STORAGE_KEY])];
  if (empty.length) vault.eraseBlobs(empty);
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
    readStorage(vault);
    const checkCookies = vault.bindBlobEnrollment(KEY);
    const checkStorage = vault.bindBlobEnrollment(STORAGE_KEY);
    this.checkEnrollment = () => { checkCookies(); checkStorage(); };
  }

  // Push only newly approved cookies, before the next queued page command.
  // Reapproving an origin must never undo a rotation or logout in this VM.
  async include(scope: ActiveScope) {
    this.restoring++;
    try {
      this.checkEnrollment();
      const previous = this.included;
      // Web Storage belongs to an exact HTTPS origin. Never include sibling
      // hosts, resource-only dependencies or a downgrade to HTTP.
      const storage = readStorage(this.vault).filter(row => scope.approvedOrigins.has(row.origin) && !this.loaded.has(row.origin));
      for (const origin of scope.approvedOrigins) this.loaded.add(origin);
      this.included = cookieFilter(this.loaded);
      this.revision++;
      const cookies = read(this.vault).filter(row => this.included(row) && !previous(row));
      if (!cookies.length && !storage.length) return;
      const ok = await sendGuestCommand<boolean>(scope, { op: "restore_cookies", cookies, storage }, { timeoutMs: 10_000 });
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
    const approved = new Set(scope.approvedOrigins);
    const allowed = cookieFilter(approved);
    try {
      const raw = await sendGuestCommand<{ cookies: unknown; storage: unknown }>(scope,
        { op: "cookie_checkpoint" }, { timeoutMs: final ? 400 : 2000 });
      if ((!final && scope.stopped) || revision !== this.revision) return;
      this.checkEnrollment();
      const current = cookieFilter(scope.approvedOrigins);
      const managed = (row: StoredCookie) => this.included(row) && allowed(row) && current(row);
      const fresh = validate(raw.cookies).filter(row => unexpired(row) && managed(row));
      const rows = read(this.vault);
      // A complete snapshot replaces just this VM's approved subset. This
      // propagates server/JS deletions without dropping unrelated sites.
      if (JSON.stringify(rows.filter(managed)) !== JSON.stringify(fresh)) {
        const next = [...rows.filter(row => !managed(row)), ...fresh];
        this.vault.writeBlob(KEY, validate(next));
      }
      // Only replace origins that reported changes. An explicit empty pair
      // means logout. Missing, failed or oversized reads cannot erase a login.
      const updates = validateStorage(raw.storage, 1024 * 1024).filter(row =>
        approved.has(row.origin) && scope.approvedOrigins.has(row.origin) && this.loaded.has(row.origin));
      if (updates.length) {
        const stored = readStorage(this.vault);
        const next = new Map(stored.map(row => [row.origin, row]));
        for (const row of updates) {
          if (row.local.length || row.session.length) next.set(row.origin, row);
          else next.delete(row.origin);
        }
        const values = [...next.values()];
        if (JSON.stringify(values) !== JSON.stringify(stored)) this.vault.writeBlob(STORAGE_KEY, validateStorage(values));
      }
    } finally {
      this.reading = false;
    }
  }
}
