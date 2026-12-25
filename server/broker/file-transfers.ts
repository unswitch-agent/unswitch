import { checkAttachment } from "./transaction.ts";
import { authorizeProviderSend, withProviderAuthority } from "./provider-authority.ts";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { MAX_CONNECTOR_FILE_BYTES } from "../../shared/connector-files.ts";
import { mailFileLimit } from "../../shared/page-changes.ts";
import { attachmentRecipients, FILE_CHUNK_BYTES, fileStageArgs, GOOGLE_DRIVE_FOLDER_ID_RE, type AttachmentPlan, type FileStage } from "../connectors/composio/file-stage.ts";

type Provider = (name: string, args: Record<string, unknown>, signal: AbortSignal) => Promise<{ text: string; structured: unknown }>;
const invalid = () => new Error("Invalid attachment transfer.");
const slugs = { gmail: "GMAIL_SEND_EMAIL", outlook: "OUTLOOK_SEND_EMAIL", onedrive: "ONE_DRIVE_ONEDRIVE_UPLOAD_FILE", "google-drive": "GOOGLEDRIVE_UPLOAD_FILE" } as const;
/** Who a message goes to, by the name each provider gives that: one address, or a list. */
const RECIPIENTS = {
  gmail: { recipient_email: "one", extra_recipients: "list", cc: "list", bcc: "list" },
  outlook: { to: "one", cc_emails: "list", bcc_emails: "list" },
} as const;
const isMail = (app: AttachmentPlan["app"]) => app === "gmail" || app === "outlook";
const flag = (value: unknown) => value === undefined || typeof value === "boolean";

function checkedPlan(raw: unknown): AttachmentPlan {
  const p = raw as AttachmentPlan;
  if (!p || !Object.hasOwn(slugs, p.app) || typeof p.accountId !== "string" || !p.accountId ||
      (p.chatId !== undefined && (typeof p.chatId !== "string" || !p.chatId)) || !Number.isSafeInteger(p.connectedAt) || p.connectedAt <= 0 ||
      (p.selector !== "account" && p.selector !== "connected_account_id") ||
      !p.fields || typeof p.fields !== "object" || Array.isArray(p.fields) || !Array.isArray(p.files) ||
      !p.files.length || p.files.length > (isMail(p.app) ? 10 : 1)) throw invalid();
  const fields = p.fields;
  if (p.app === "onedrive") {
    if (Object.keys(fields).some(k => !["folder", "conflict_behavior"].includes(k)) ||
        typeof fields.folder !== "string" || fields.conflict_behavior !== "fail") throw invalid();
  } else if (p.app === "google-drive") {
    if (Object.keys(fields).some(k => k !== "folder_to_upload_to") ||
        (fields.folder_to_upload_to !== undefined &&
          (typeof fields.folder_to_upload_to !== "string" || !GOOGLE_DRIVE_FOLDER_ID_RE.test(fields.folder_to_upload_to)))) {
      throw invalid();
    }
  } else {
    const people = RECIPIENTS[p.app], own = p.app === "gmail" ? "include_signature" : "save_to_sent_items";
    if (typeof fields.subject !== "string" || typeof fields.body !== "string" || (!fields.subject && !fields.body) ||
        fields[own] !== (p.app === "outlook") || !flag(fields.is_html) || (fields.user_id !== undefined && fields.user_id !== "me") ||
        Object.keys(fields).some(k => !["user_id", "body", "subject", "is_html", own].includes(k) && !Object.hasOwn(people, k))) throw invalid();
    let count = 0;
    for (const [field, kind] of Object.entries(people)) {
      const value = fields[field];
      if (value === undefined) continue;
      if (kind === "one" ? typeof value !== "string" : !Array.isArray(value)) throw invalid();
      count += attachmentRecipients(value).length;
    }
    if (!count) throw invalid();
  }
  for (const f of p.files) {
    if (!f || (f.file_id !== undefined && (typeof f.file_id !== "string" || !/^art_[a-f0-9]{16}$/.test(f.file_id))) ||
        typeof f.name !== "string" || !f.name || typeof f.mimetype !== "string" ||
        !Number.isSafeInteger(f.bytes) || f.bytes < 0 || f.bytes > MAX_CONNECTOR_FILE_BYTES ||
        typeof f.sha256 !== "string" || !/^[a-f0-9]{64}$/.test(f.sha256)) throw invalid();
  }
  if (isMail(p.app) && p.files.reduce((n, f) => n + f.bytes, 0) > mailFileLimit(p.app)) throw invalid();
  return structuredClone(p);
}

const TRANSFER_IDLE_TIMEOUT_MS = 5 * 60_000;
const TRANSFER_MAX_LIFETIME_MS = 30 * 60_000;

interface Transfer {
  plan: AttachmentPlan;
  session: string;
  chunks: string[][];
  current: () => void;
  files: { nonce: string; offset: number; parts: Buffer[]; dirty: boolean; key?: string }[];
  closed: boolean;
  busy?: Promise<unknown>;
  timer: NodeJS.Timeout;
  hardTimer: NodeJS.Timeout;
}

/** Per broker channel. Only the broker mints staging names and assembles the final provider action. */
export class FileTransfers {
  private transfers = new Map<string, Transfer>();
  constructor(private provider: Provider, private enrollment?: () => () => void, private inspect = checkAttachment) {}

  begin(raw: unknown, session: unknown, chunks: unknown, checkPolicy?: () => void) {
    const plan = checkedPlan(raw);
    // Reserve a bounded channel-wide staging budget. No attachment byte leaves
    // the broker until the complete digest and credential checks have passed.
    const reserved = [...this.transfers.values()].flatMap(t => t.plan.files).concat(plan.files);
    if (reserved.reduce((sum, f) => sum + f.bytes, 0) > MAX_CONNECTOR_FILE_BYTES) throw invalid();
    if (typeof session !== "string" || !/^[\w-]{1,180}$/.test(session) || this.transfers.size >= 8) throw invalid();
    if (!Array.isArray(chunks) || chunks.length !== plan.files.length || chunks.some((v, i) => !Array.isArray(v) ||
        v.length !== Math.max(1, Math.ceil((plan.files[i]?.bytes ?? 0) / FILE_CHUNK_BYTES)) ||
        v.some(h => typeof h !== "string" || !/^[a-f0-9]{64}$/.test(h)))) throw invalid();
    const id = randomUUID();
    const expire = () => { void this.close(id).catch(() => console.warn("Temporary attachment cleanup failed.")); };
    const timer = setTimeout(expire, TRANSFER_IDLE_TIMEOUT_MS).unref();
    const hardTimer = setTimeout(expire, TRANSFER_MAX_LIFETIME_MS).unref();
    const enrolled = this.enrollment?.();
    this.transfers.set(id, { plan, session, chunks: structuredClone(chunks), timer, hardTimer, closed: false,
      current: () => { enrolled?.(); checkPolicy?.(); },
      files: plan.files.map(() => ({ nonce: randomBytes(16).toString("hex"), offset: 0, parts: [], dirty: false })) });
    return id;
  }

  async advance(params: Record<string, unknown>, signal: AbortSignal) {
    const t = this.transfers.get(String(params.id));
    if (!t || t.closed || t.busy) throw invalid();
    t.current();
    signal.throwIfAborted();
    t.timer.refresh();
    const work = this.step(t, params, signal);
    t.busy = work;
    try {
      const result = await work;
      if (!t.closed) t.timer.refresh();
      return result;
    }
    catch (err) { t.closed = true; throw err; }
    finally { t.busy = undefined; }
  }

  private async cell(session: string, nonce: string, step: FileStage, signal: AbortSignal) {
    const failure = () => new Error("Composio could not stage the attachment.");
    const args = fileStageArgs({ session, nonce, ...step });
    const r = await this.provider("COMPOSIO_REMOTE_WORKBENCH", args, signal).catch(() => { throw failure(); });
    const reply = r.structured as { successful?: boolean; error?: unknown; data?: { error?: unknown; stdout?: string } } | null;
    if (reply?.successful === false || reply?.error || reply?.data?.error) throw failure();
    return reply?.data?.stdout ?? r.text;
  }

  private async step(t: Transfer, p: Record<string, unknown>, signal: AbortSignal) {
    const { plan, files, session } = t;
    const keys = p.action === "deliver" ? ["id", "action"] : p.action === "seal" ? ["id", "action", "index"] : ["id", "action", "index", "offset", "encoded"];
    if (Object.keys(p).some(k => !keys.includes(k))) throw invalid();
    if (p.action === "deliver") {
      if (files.some(f => !f.key)) throw invalid();
      t.closed = true; // An uncertain send is never replayable.
      const refs = files.map((f, i) => {
        const meta = plan.files[i];
        if (!meta) throw invalid();
        return { name: meta.name, mimetype: meta.mimetype, s3key: f.key };
      });
      const fileField = isMail(plan.app) ? "attachment" : plan.app === "google-drive" ? "file_to_upload" : "file";
      return this.provider("COMPOSIO_MULTI_EXECUTE_TOOL", { session_id: session, sync_response_to_workbench: false,
        tools: [{ tool_slug: slugs[plan.app], [plan.selector]: plan.accountId,
          arguments: { ...plan.fields, [fileField]: refs.length === 1 ? refs[0] : refs } }] }, signal);
    }
    const i = p.index;
    if (typeof i !== "number" || !Number.isInteger(i)) throw invalid();
    const file = files[i], expected = plan.files[i];
    if (!file || file.key || !expected) throw invalid();
    if (p.action === "write") {
      if (typeof p.encoded !== "string" || p.offset !== file.offset) throw invalid();
      if (p.encoded.length > 4 * Math.ceil(FILE_CHUNK_BYTES / 3)) throw invalid();
      const bytes = Buffer.from(p.encoded, "base64");
      const size = bytes.length;
      if (size !== Math.min(expected.bytes - file.offset, FILE_CHUNK_BYTES) || (!size && file.parts.length > 0) ||
          createHash("sha256").update(bytes).digest("hex") !== t.chunks[i]?.[file.offset / FILE_CHUNK_BYTES]) throw invalid();
      if (bytes.toString("base64") !== p.encoded) throw invalid();
      file.parts.push(bytes);
      file.offset += size;
    } else if (p.action === "seal" && file.parts.length && file.offset === expected.bytes) {
      const content = Buffer.concat(file.parts);
      file.parts = [];
      if (createHash("sha256").update(content).digest("hex") !== expected.sha256) throw invalid();
      this.inspect(content);
      file.dirty = true;
      for (let offset = 0; offset < Math.max(content.length, 1); offset += FILE_CHUNK_BYTES) {
        // Each chunk used to have its own RPC. Revalidate on every provider write
        // even when a single seal operation drains the entire verified file.
        await authorizeProviderSend();
        signal.throwIfAborted();
        t.current();
        if (t.closed) throw invalid();
        t.timer.refresh();
        const encoded = content.subarray(offset, offset + FILE_CHUNK_BYTES).toString("base64");
        await this.cell(session, file.nonce, { action: "write", encoded, offset }, signal);
      }
      await authorizeProviderSend();
      signal.throwIfAborted();
      t.current();
      if (t.closed) throw invalid();
      const stdout = await this.cell(session, file.nonce, { action: "upload", digest: expected.sha256 }, signal);
      const key = new RegExp(`USW_${file.nonce}=([A-Za-z0-9._/+%=-]{1,1500})=END`).exec(stdout)?.[1];
      if (!key) throw new Error("Composio did not confirm the staged attachment.");
      file.key = key;
      await this.erase(t, file);
    } else throw invalid();
    return true;
  }

  private async erase(t: Transfer, file: Transfer["files"][number]) {
    t.current();
    const clean = () => withProviderAuthority(undefined, () => this.cell(t.session, file.nonce, { action: "clean" }, AbortSignal.timeout(8000)));
    try { await clean(); } catch { await clean(); }
    file.dirty = false;
  }

  async close(id: string) {
    const t = this.transfers.get(id);
    if (!t) return;
    this.transfers.delete(id);
    clearTimeout(t.timer);
    clearTimeout(t.hardTimer);
    t.closed = true;
    await t.busy?.catch(() => undefined);
    let failed = false;
    for (const f of t.files.filter(f => f.dirty)) {
      try { await this.erase(t, f); } catch { failed = true; }
    }
    if (failed) throw new Error("Composio could not confirm removal of its temporary attachment copy.");
  }

  async closeAll() {
    const results = await Promise.allSettled([...this.transfers.keys()].map(id => this.close(id)));
    if (results.some(result => result.status === "rejected")) console.warn("Temporary attachment cleanup failed.");
  }
}
