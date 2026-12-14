import { randomBytes } from "node:crypto";
import type { Tool } from "@earendil-works/pi-mcp";
import { asRecord } from "../../shared/record.ts";
import { isCatalogRead } from "../connectors/composio/operations.ts";
import { parseJson } from "../connectors/review-card.ts";

// Broker-isolated, strictly read-only resolver for Composio auto-offloaded large responses
// (such as full HTML newsletter emails or large message bodies written to `/mnt/files/`).
//
// Security boundaries:
// - Runs exclusively inside the Vault Broker for verified catalog read calls (`isCatalogRead`).
// - Mutations (`GMAIL_SEND_EMAIL`, etc.) never trigger workbench sync or offload reading.
// - Offload paths are extracted ONLY from structured Composio envelope metadata (never by scanning
//   untrusted email/document bodies) and must validate strictly under `/mnt/files/`.
// - `REMOTE_READ_PYTHON_CORE` contains zero single quotes and zero network/tool-invocation helpers,
//   re-validates `os.path.realpath` inside `/mnt/files/`, strips HTML/MIME bloat, and wraps output
//   in per-chunk cryptographic nonces verified on return.
// - Every provider call runs through `deps.callProvider`, checking live consent & credentials.

export const MAX_OFFLOADED_FILES = 6;
export const REMOTE_CHUNK_CHARS = 28_000;
export const MAX_REMOTE_CHUNKS = 3;
export const MAX_RESOLVED_CHARS = 60_000;

const ALLOWED_SANDBOX_PREFIXES = ["/mnt/files/"];
const SAFE_PATH_RE = /^\/mnt\/files\/[A-Za-z0-9._/@:+-]{1,260}$/;
const VALID_SESSION_ID_RE = /^[\w-]{1,180}$/;

const BLOCKED_PATH_SEGMENTS = new Set([
  ".ssh",
  ".aws",
  ".kube",
  ".gnupg",
  ".docker",
  ".config",
  ".cache",
  ".env",
  ".netrc",
  ".git",
  ".npmrc",
  ".pypirc",
  ".git-credentials",
  ".bashrc",
  ".profile",
  ".bash_history",
  "id_rsa",
  "id_ed25519",
  "id_ecdsa",
  "id_dsa",
  "authorized_keys",
  "credentials",
  "passwd",
  "shadow",
  "terraform.tfstate",
  "terraform.tfstate.backup",
  "kubeconfig",
]);
const BLOCKED_EXT_RE = /\.(pem|key|p12|pfx|jks|keystore|tfstate|tfvars|ppk|p8|age|gpg|asc|ovpn)$/i;

const EXPLICIT_OFFLOAD_KEYS = new Set([
  "remote_file_path",
  "workbench_path",
  "workbench_file",
  "workbench_file_path",
  "offloaded_path",
  "offload_path",
  "output_file",
  "output_file_path",
  "response_file",
]);
const GENERIC_PATH_KEYS = new Set(["file_path", "local_path", "saved_to", "saved_path", "data_file"]);
const OFFLOAD_SIGNAL_KEYS = new Set([
  "offloaded",
  "synced_to_workbench",
  "is_truncated",
  "truncated",
  "workbench_file",
  "workbench_path",
  "remote_file_path",
  "offloaded_path",
  "output_file",
]);
const UNTRUSTED_CONTENT_KEYS = new Set([
  "messagetext",
  "messagehtml",
  "body",
  "htmlbody",
  "body_html",
  "subject",
  "headers",
  "payload",
  "snippet",
  "sender",
  "from",
  "text",
  "content",
  "html",
  "messages",
]);

const DEFAULT_OFFLOAD_BEGIN = "__UNSWITCH_OFFLOAD_BEGIN__";
const DEFAULT_OFFLOAD_END = "__UNSWITCH_OFFLOAD_END__";

/**
 * Strictly read-only Python 3 script executed inside Composio remote sandbox ONLY on a validated
 * `/mnt/files/` path. Contains ZERO single quotes so it stays safe inside `python3 -c '...'`.
 */
export const REMOTE_READ_PYTHON_CORE = [
  "import base64, json, os, re, sys",
  "from html.parser import HTMLParser",
  "ALLOWED_PREFIXES = (\"/mnt/files/\",)",
  "BLOCKED_PARTS = {\".ssh\", \".aws\", \".kube\", \".gnupg\", \".docker\", \".config\", \".cache\", \".env\", \".netrc\", \".git\", \".npmrc\", \".pypirc\", \".git-credentials\", \".bashrc\", \".profile\", \".bash_history\", \"id_rsa\", \"id_ed25519\", \"id_ecdsa\", \"id_dsa\", \"authorized_keys\", \"credentials\", \"passwd\", \"shadow\", \"terraform.tfstate\", \"terraform.tfstate.backup\", \"kubeconfig\"}",
  "BLOCKED_EXT_RE = re.compile(r\"\\.(pem|key|p12|pfx|jks|keystore|tfstate|tfvars|ppk|p8|age|gpg|asc|ovpn)$\", re.I)",
  "KEEP_HEADERS = {\"from\", \"to\", \"cc\", \"bcc\", \"reply-to\", \"subject\", \"date\", \"message-id\", \"in-reply-to\", \"list-id\", \"content-type\"}",
  "DUP_HTML_KEYS = (\"messageHtml\", \"message_html\", \"htmlBody\", \"bodyHtml\", \"body_html\", \"rawHtml\", \"html_body\", \"html\")",
  "HTML_DOC_RE = re.compile(r\"<(?:!doctype\\s+html|html\\b|style\\b|table\\b)\", re.I)",
  "HTML_MARKER_RE = re.compile(r\"<(?:!doctype|html|head|body|table|tr|td|th|div|style|p|br)\\b\", re.I)",
  "TAG_RE = re.compile(r\"<[a-zA-Z!/][^>]*>\")",
  "HIDDEN_TAGS = {\"head\", \"script\", \"style\", \"noscript\", \"svg\", \"iframe\", \"template\", \"title\"}",
  "BLOCK_TAGS = {\"p\", \"div\", \"section\", \"article\", \"header\", \"footer\", \"aside\", \"main\", \"li\", \"tr\", \"table\", \"blockquote\", \"br\", \"hr\", \"h1\", \"h2\", \"h3\", \"h4\", \"h5\", \"h6\"}",
  "VOID_TAGS = {\"area\", \"base\", \"br\", \"col\", \"embed\", \"hr\", \"img\", \"input\", \"link\", \"meta\", \"param\", \"source\", \"track\", \"wbr\"}",
  "AUTO_CLOSE_PEERS = {\"p\", \"li\", \"dt\", \"dd\", \"td\", \"th\", \"tr\", \"option\"}",
  "CSS_HIDDEN_RE = re.compile(r\"(?:^|;)\\s*(?:display\\s*:\\s*none|visibility\\s*:\\s*hidden)\\s*(?:!important)?\\s*(?:;|$)\", re.I)",
  "CF_RE = re.compile(r\"[\\u034f\\u061c\\u115f\\u1160\\u17b4\\u17b5\\u180e\\u200b-\\u200f\\u202a-\\u202e\\u2060-\\u206f\\ufeff\\u00ad]\")",
  "MAX_HTML_DEPTH = 256",
  "def check_path(p):",
  "    real = os.path.realpath(p)",
  "    if not any(real.startswith(pref) for pref in ALLOWED_PREFIXES):",
  "        raise ValueError(\"Path outside allowed sandbox directory\")",
  "    for seg in (s.lower() for s in real.split(\"/\") if s):",
  "        if seg in BLOCKED_PARTS or seg.startswith(\".env\") or BLOCKED_EXT_RE.search(seg):",
  "            raise ValueError(\"Blocked path segment\")",
  "    return real",
  "class _TextExtractor(HTMLParser):",
  "    def __init__(self, links):",
  "        super().__init__(convert_charrefs=True)",
  "        self.links = links",
  "        self.anchor = None",
  "        self.out = []",
  "        self.stack = []",
  "        self.overflow_hidden = []",
  "        self.row_cells = []",
  "        self.hidden = 0",
  "        self.depth = 0",
  "    def _finish_anchor(self):",
  "        if self.anchor:",
  "            depth, href, text, button = self.anchor",
  "            label = \" \".join(CF_RE.sub(\"\", text).split())",
  "            rank = 2 if button else int(\" \" in label)",
  "            if label and rank > self.links.get(href, (-1, \"\"))[0]:",
  "                self.links[href] = (rank, label)",
  "        self.anchor = None",
  "    def _close_frame(self, name, hides):",
  "        if self.anchor and self.anchor[0] == self.depth:",
  "            self._finish_anchor()",
  "        self.depth = max(0, self.depth - 1)",
  "        if name == \"tr\" and self.row_cells:",
  "            self.row_cells.pop()",
  "        if hides and self.hidden > 0:",
  "            self.hidden -= 1",
  "        if not self.hidden and name in BLOCK_TAGS:",
  "            self.out.append(\"\\n\")",
  "    def _push_open(self, name, attrs, self_closing):",
  "        name = (name or \"\").lower()",
  "        if not name:",
  "            return",
  "        if self.depth > 0 and self.depth <= MAX_HTML_DEPTH and name in AUTO_CLOSE_PEERS and self.stack and self.stack[-1][0] == name:",
  "            top_name, top_hides = self.stack.pop()",
  "            self._close_frame(top_name, top_hides)",
  "        hides_attr = False",
  "        for k, v in attrs or []:",
  "            lk = (k or \"\").lower()",
  "            if lk == \"hidden\" or (lk == \"aria-hidden\" and str(v or \"\").strip().lower() == \"true\") or (lk == \"style\" and v and CSS_HIDDEN_RE.search(str(v))):",
  "                hides_attr = True",
  "                break",
  "        if name in VOID_TAGS or (self_closing and name == \"svg\"):",
  "            if self.depth <= MAX_HTML_DEPTH and not self.hidden and not hides_attr:",
  "                if name in BLOCK_TAGS:",
  "                    self.out.append(\"\\n\")",
  "                if self.anchor and name in (\"br\", \"img\"):",
  "                    alt = next((v or \"\" for k, v in attrs if k == \"alt\"), \"\") if name == \"img\" else \" \"",
  "                    self.anchor[2] = (self.anchor[2] + alt)[:160]",
  "            return",
  "        hides = (name in HIDDEN_TAGS) or hides_attr",
  "        self.depth += 1",
  "        if self.depth > MAX_HTML_DEPTH:",
  "            if hides:",
  "                self.overflow_hidden.append(name)",
  "                self.hidden += 1",
  "            return",
  "        self.stack.append((name, hides))",
  "        if hides:",
  "            self.hidden += 1",
  "        if self.links is not None and not self.hidden and name == \"a\":",
  "            self._finish_anchor()",
  "            href = next((v or \"\" for k, v in attrs if k == \"href\"), \"\")",
  "            if 0 < len(href) <= 8192 and \"://\" in href:",
  "                button = any((k == \"role\" and (v or \"\").lower() == \"button\") or",
  "                    (k == \"class\" and re.search(r\"(?:^|[-_\\s])(?:button|btn|cta)(?:[-_\\s]|$)\", v or \"\", re.I)) or",
  "                    (k == \"style\" and re.search(r\"(?:^|;)\\s*(?:background(?:-color)?|border-radius|padding)\\s*:\", v or \"\", re.I))",
  "                    for k, v in attrs)",
  "                self.anchor = [self.depth, href, \"\", button]",
  "        if name == \"tr\":",
  "            self.row_cells.append(0)",
  "        if not self.hidden and name in (\"td\", \"th\") and self.row_cells:",
  "            if self.row_cells[-1] > 0:",
  "                self.out.append(\" | \")",
  "            self.row_cells[-1] += 1",
  "        if not self.hidden and name == \"li\":",
  "            self.out.append(\"- \")",
  "    def handle_starttag(self, tag, attrs):",
  "        self._push_open(tag, attrs, False)",
  "    def handle_startendtag(self, tag, attrs):",
  "        self._push_open(tag, attrs, True)",
  "    def handle_endtag(self, tag):",
  "        name = (tag or \"\").lower()",
  "        if not name or name in VOID_TAGS:",
  "            return",
  "        if self.depth > MAX_HTML_DEPTH:",
  "            for i in range(len(self.overflow_hidden) - 1, -1, -1):",
  "                if self.overflow_hidden[i] == name:",
  "                    while len(self.overflow_hidden) > i:",
  "                        self.overflow_hidden.pop()",
  "                        if self.hidden > 0:",
  "                            self.hidden -= 1",
  "                    break",
  "            self.depth -= 1",
  "            return",
  "        if self.depth == 0:",
  "            return",
  "        idx = -1",
  "        for i in range(len(self.stack) - 1, -1, -1):",
  "            if self.stack[i][0] == name:",
  "                idx = i",
  "                break",
  "            if self.stack[i][0] in HIDDEN_TAGS:",
  "                break",
  "        if idx < 0:",
  "            return",
  "        while len(self.stack) > idx:",
  "            top_name, top_hides = self.stack.pop()",
  "            self._close_frame(top_name, top_hides)",
  "    def handle_data(self, data):",
  "        if self.depth <= MAX_HTML_DEPTH and not self.hidden and data:",
  "            self.out.append(data)",
  "            if self.anchor:",
  "                self.anchor[2] = (self.anchor[2] + data)[:160]",
  "def strip_html(raw, links=None):",
  "    parser = _TextExtractor(links)",
  "    parser.feed(raw)",
  "    parser.close()",
  "    parser._finish_anchor()",
  "    s = CF_RE.sub(\"\", \"\".join(parser.out))",
  "    s = re.sub(r\"[ \\t\\r\\f\\u00a0]+\", \" \", s)",
  "    s = re.sub(r\" *\\n *\", \"\\n\", s)",
  "    s = re.sub(r\"\\n{3,}\", \"\\n\\n\", s)",
  "    return s.strip()",
  "def looks_html(s):",
  "    if not isinstance(s, str) or len(s) < 300:",
  "        return False",
  "    if HTML_DOC_RE.search(s):",
  "        return True",
  "    return bool(HTML_MARKER_RE.search(s) and len(TAG_RE.findall(s)) >= 6)",
  "def decode_b64url(data):",
  "    if not isinstance(data, str) or not data:",
  "        return \"\"",
  "    compact = re.sub(r\"[\\r\\n]\", \"\", data)",
  "    if not re.fullmatch(r\"[A-Za-z0-9+/_-]+={0,2}\", compact):",
  "        return data",
  "    norm = compact.replace(\"-\", \"+\").replace(\"_\", \"/\")",
  "    pad = \"=\" * (-len(norm) % 4)",
  "    try:",
  "        return base64.b64decode(norm + pad).decode(\"utf-8\", errors=\"replace\")",
  "    except Exception:",
  "        return \"\"",
  "def pick_richer_body(plain_text, html_text):",
  "    plain = (plain_text or \"\").strip()",
  "    html_val = (html_text or \"\").strip()",
  "    if not html_val:",
  "        return plain",
  "    if not plain:",
  "        return html_val",
  "    if (len(html_val) > len(plain) * 1.15 and len(html_val) > 100) or len(html_val) > len(plain) + 120 or (re.search(r\"view\\s+(?:this\\s+)?(?:email|message)\\s+in\\s+(?:your\\s+)?browser\", plain, re.I) and len(html_val) > len(plain)):",
  "        return html_val",
  "    return plain",
  "def walk_mime(part, plains, htmls, attachments):",
  "    if not isinstance(part, dict):",
  "        return",
  "    mt = str(part.get(\"mimeType\") or \"\").lower()",
  "    fn = str(part.get(\"filename\") or \"\")",
  "    body = part.get(\"body\") if isinstance(part.get(\"body\"), dict) else {}",
  "    att_id = body.get(\"attachmentId\")",
  "    if fn or att_id:",
  "        attachments.append({\"filename\": fn or \"unnamed\", \"mimeType\": mt, \"size\": body.get(\"size\"), \"attachmentId\": att_id})",
  "        return",
  "    data = body.get(\"data\")",
  "    if isinstance(data, str) and data:",
  "        decoded = decode_b64url(data)",
  "        if mt.startswith(\"text/plain\"):",
  "            plains.append(decoded)",
  "        elif mt.startswith(\"text/html\"):",
  "            htmls.append(decoded)",
  "    for child in part.get(\"parts\") or []:",
  "        walk_mime(child, plains, htmls, attachments)",
  "def dedup_html_fields(out):",
  "    mt = out.get(\"messageText\")",
  "    if not isinstance(mt, str) or not mt.strip():",
  "        return out",
  "    for key in DUP_HTML_KEYS:",
  "        val = out.get(key)",
  "        if isinstance(val, str) and len(val.strip()) > 0:",
  "            cur_len = len(mt.strip())",
  "            val_len = len(val.strip())",
  "            if val_len > cur_len * 1.15 or val_len > cur_len + 80:",
  "                out[\"messageText\"] = val",
  "                mt = val",
  "            del out[key]",
  "    return out",
  "def compact_field(k, v, links):",
  "    if isinstance(v, str) and ((k in DUP_HTML_KEYS and \"<\" in v) or (k == \"messageText\" and (looks_html(v) or re.search(r\"<a\\s[^<>]*\\bhref\\s*=\", v, re.I)))):",
  "        return strip_html(v, links)",
  "    return compact_value(v)",
  "def compact_gmail(obj, links):",
  "    payload = obj.get(\"payload\")",
  "    if not isinstance(payload, dict) or (\"headers\" not in payload and \"parts\" not in payload and \"mimeType\" not in payload):",
  "        return None",
  "    out = {k: compact_field(k, v, links) for k, v in obj.items() if k != \"payload\"}",
  "    headers = payload.get(\"headers\")",
  "    if isinstance(headers, list):",
  "        kept = {}",
  "        for h in headers:",
  "            if isinstance(h, dict):",
  "                name = str(h.get(\"name\") or \"\")",
  "                if name.lower() in KEEP_HEADERS and name not in kept:",
  "                    kept[name] = str(h.get(\"value\") or \"\")",
  "        if kept:",
  "            out[\"headers\"] = kept",
  "    plains, htmls, attachments = [], [], []",
  "    walk_mime(payload, plains, htmls, attachments)",
  "    if attachments:",
  "        out[\"attachments\"] = attachments",
  "    plain_text = \"\\n\\n\".join(p.strip() for p in plains if p.strip()).strip()",
  "    html_text = \"\\n\\n\".join(strip_html(h, links) for h in htmls if h.strip()).strip()",
  "    best = pick_richer_body(plain_text, html_text)",
  "    existing = out.get(\"messageText\")",
  "    existing_trimmed = existing.strip() if isinstance(existing, str) else \"\"",
  "    if best and (not existing_trimmed or len(best) > len(existing_trimmed) * 1.1 or len(best) > len(existing_trimmed) + 80):",
  "        out[\"messageText\"] = best",
  "    return dedup_html_fields(out)",
  "def compact_value(v):",
  "    if isinstance(v, str):",
  "        return strip_html(v) if looks_html(v) else v",
  "    if isinstance(v, list):",
  "        return [compact_value(x) for x in v]",
  "    if isinstance(v, dict):",
  "        links = {}",
  "        ct = v.get(\"contentType\")",
  "        if isinstance(ct, str) and ct.strip().lower() == \"html\" and isinstance(v.get(\"content\"), str):",
  "            out = {k: (strip_html(val, links) if k == \"content\" else (\"text\" if k == \"contentType\" else compact_value(val))) for k, val in v.items()}",
  "        else:",
  "            out = compact_gmail(v, links)",
  "            if out is None:",
  "                out = dedup_html_fields({k: compact_field(k, val, links) for k, val in v.items()})",
  "        if links:",
  // Leave room for a complete link list before the remote chunk limit. A
  // single large body can otherwise turn the JSON into an unparseable preview.
  "            for field in (\"messageText\", \"content\") + DUP_HTML_KEYS:",
  `                if isinstance(out.get(field), str) and len(out[field]) > ${MAX_RESOLVED_CHARS}:`,
  `                    out[field] = out[field][:${MAX_RESOLVED_CHARS}] + "\\n[Message truncated]"`,
  "            pairs = []",
  "            used = 0",
  "            for href, (rank, label) in sorted(links.items(), key=lambda item: -item[1][0]):",
  "                size = len(href) + len(label) + 4",
  "                if len(pairs) == 24:",
  "                    break",
  "                if not used or used + size <= (10000 if rank or len(links) < 24 else 1600):",
  "                    pairs.append([href, label, rank == 2])",
  "                    used += size",
  "            out[\"__mailAnchors\"] = {\"pairs\": pairs, \"omitted\": len(links) > len(pairs)}",
  "        return out",
  "    return v",
  `def run_reader(path_arg, offset_arg, limit_arg, begin_marker="${DEFAULT_OFFLOAD_BEGIN}", end_marker="${DEFAULT_OFFLOAD_END}"):`,
  "    path = check_path(path_arg)",
  "    offset = max(0, int(offset_arg))",
  "    limit = max(1000, min(32000, int(limit_arg)))",
  "    with open(path, \"rb\") as f:",
  "        raw_bytes = f.read(8 * 1024 * 1024)",
  "    raw = raw_bytes.decode(\"utf-8\", errors=\"replace\")",
  "    kind = \"text\"",
  "    try:",
  "        parsed = json.loads(raw)",
  "        cleaned = compact_value(parsed)",
  "        rendered = json.dumps(cleaned, ensure_ascii=False)",
  "        kind = \"json\"",
  "    except Exception:",
  "        rendered = strip_html(raw) if looks_html(raw) else raw",
  "    chunk = rendered[offset:offset + limit]",
  "    env = {\"ok\": True, \"kind\": kind, \"total_len\": len(rendered), \"offset\": offset, \"chunk\": chunk, \"done\": offset + len(chunk) >= len(rendered)}",
  "    print(begin_marker)",
  "    print(json.dumps(env, ensure_ascii=False))",
  "    print(end_marker)",
].join("\n");

export function isSafeSandboxPath(candidate: string): boolean {
  if (typeof candidate !== "string") return false;
  const trimmed = candidate.trim();
  if (!SAFE_PATH_RE.test(trimmed)) return false;
  if (!ALLOWED_SANDBOX_PREFIXES.some((prefix) => trimmed.startsWith(prefix))) return false;
  if (trimmed.includes("..")) return false;
  const segments = trimmed.split("/").filter(Boolean);
  for (const seg of segments) {
    const lower = seg.toLowerCase();
    if (BLOCKED_PATH_SEGMENTS.has(lower) || lower.startsWith(".env") || BLOCKED_EXT_RE.test(lower)) return false;
  }
  return true;
}

/** Extracts one unambiguous session ID strictly from Composio's top-level response envelope. */
export function extractSessionId(structured: unknown): string | undefined {
  const root = asRecord(structured);
  if (!root) return undefined;
  const rootData = asRecord(root.data);
  const nestedSession = asRecord(rootData?.session);
  const candidates = [
    root.session_id,
    root.sessionId,
    rootData?.session_id,
    rootData?.sessionId,
    nestedSession?.id,
    nestedSession?.session_id,
  ];
  const ids = new Set<string>();
  for (const value of candidates) {
    if (value === undefined || value === null) continue;
    if (typeof value !== "string" || !VALID_SESSION_ID_RE.test(value)) return undefined;
    ids.add(value);
  }
  return ids.size === 1 ? [...ids][0] : undefined;
}

function cleanMatchedPath(raw: string): string {
  return raw.replace(/[.,;:!?)\]}"'`]+$/, "");
}

function addFromRemoteFileInfo(
  container: Record<string, unknown> | undefined,
  add: (candidate: string) => void,
): void {
  if (!container) return;
  const keys = Object.keys(container);
  if (keys.some((k) => UNTRUSTED_CONTENT_KEYS.has(k.toLowerCase()))) return;
  for (const key of ["file_path", "remote_file_path", "workbench_path", "path"]) {
    const val = container[key];
    if (typeof val === "string") add(val);
  }
}

function extractFromOffloadStub(
  rec: Record<string, unknown> | undefined,
  add: (candidate: string) => void,
): void {
  if (!rec) return;
  const keys = Object.keys(rec);
  if (!keys.length) return;
  if (keys.some((k) => UNTRUSTED_CONTENT_KEYS.has(k.toLowerCase()))) return;
  const hasExplicitSignal = keys.some((k) => {
    const lower = k.toLowerCase();
    if (!OFFLOAD_SIGNAL_KEYS.has(lower)) return false;
    const v = rec[k];
    return v !== false && v !== null && v !== undefined && v !== "";
  });

  for (const [k, v] of Object.entries(rec)) {
    if (typeof v !== "string") continue;
    const lower = k.toLowerCase();
    if (EXPLICIT_OFFLOAD_KEYS.has(lower)) {
      add(v);
    } else if (GENERIC_PATH_KEYS.has(lower) && hasExplicitSignal) {
      add(v);
    }
  }
}

/**
 * Extracts validated `/mnt/files/` paths strictly from Composio's structured offload metadata,
 * never from untrusted email or document bodies.
 */
export function extractOffloadedPaths(structured: unknown): string[] {
  const found: string[] = [];
  const seen = new Set<string>();
  const add = (candidate: string) => {
    if (found.length >= MAX_OFFLOADED_FILES) return;
    const cleaned = cleanMatchedPath(candidate.trim());
    if (!seen.has(cleaned) && isSafeSandboxPath(cleaned)) {
      seen.add(cleaned);
      found.push(cleaned);
    }
  };

  const root = asRecord(structured);
  if (!root) return found;
  extractFromOffloadStub(root, add);
  addFromRemoteFileInfo(asRecord(root.remote_file_info), add);
  const rootData = asRecord(root.data);
  extractFromOffloadStub(rootData, add);
  addFromRemoteFileInfo(asRecord(rootData?.remote_file_info), add);

  const resultsList = Array.isArray(root.results)
    ? root.results
    : Array.isArray(rootData?.results)
      ? rootData.results
      : [];

  for (const item of resultsList) {
    if (found.length >= MAX_OFFLOADED_FILES) break;
    const entry = asRecord(item);
    if (!entry) continue;
    extractFromOffloadStub(entry, add);
    addFromRemoteFileInfo(asRecord(entry.remote_file_info), add);
    const resp = asRecord(entry.response);
    extractFromOffloadStub(resp, add);
    addFromRemoteFileInfo(asRecord(resp?.remote_file_info), add);
  }
  return found;
}

function getResultsArray(root: Record<string, unknown> | undefined): unknown[] | undefined {
  if (!root) return undefined;
  const data = asRecord(root.data);
  return Array.isArray(data?.results) ? data.results : Array.isArray(root.results) ? root.results : undefined;
}

function isOffloadedSuccessRow(row: Record<string, unknown>): boolean {
  const resp = asRecord(row.response);
  return Boolean(resp?.successful === true && resp.data === undefined && (resp.data_preview !== undefined || stepPathForRow(row) !== undefined));
}

function findOffloadedIndices(calls: readonly { slug: string }[], envelope: unknown): number[] {
  const root = asRecord(envelope);
  const rawRows = getResultsArray(root);
  if (!rawRows || rawRows.length !== calls.length || !rawRows.length) return [];
  const offloaded: number[] = [];
  for (let i = 0; i < rawRows.length; i++) {
    const row = asRecord(rawRows[i]);
    if (row && isOffloadedSuccessRow(row)) offloaded.push(i);
  }
  return offloaded;
}

export function needsOffloadResolution(structured: unknown): boolean {
  const root = asRecord(structured);
  if (!root || (root.successful !== true && root.successful !== false)) return false;
  if (root.successful === true && extractOffloadedPaths(root).length > 0) return true;
  const results = getResultsArray(root) ?? [];
  for (const item of results) {
    const row = asRecord(item);
    if (row && isOffloadedSuccessRow(row)) return true;
  }
  return false;
}

interface RemoteEnvelope {
  ok: boolean;
  kind?: "json" | "text";
  total_len?: number;
  offset?: number;
  chunk?: string;
  done?: boolean;
}

function extractStdoutCandidates(text: string, structured: unknown, beginMarker: string): string[] {
  const out: string[] = [];
  const visit = (node: unknown, depth: number) => {
    if (depth > 8 || node == null) return;
    if (typeof node === "string") {
      if (node.includes(beginMarker)) out.push(node);
      return;
    }
    if (Array.isArray(node)) {
      for (const item of node) visit(item, depth + 1);
      return;
    }
    if (typeof node === "object") {
      const rec = node as Record<string, unknown>;
      for (const key of ["stdout", "output", "result", "text", "response"]) {
        const val = rec[key];
        if (typeof val === "string" && val.includes(beginMarker)) out.push(val);
      }
      for (const val of Object.values(rec)) visit(val, depth + 1);
    }
  };
  visit(structured, 0);
  if (text.includes(beginMarker)) out.push(text);
  return out;
}

export function parseRemoteEnvelope(
  text: string,
  structured: unknown,
  beginMarker = DEFAULT_OFFLOAD_BEGIN,
  endMarker = DEFAULT_OFFLOAD_END,
): RemoteEnvelope | null {
  for (const candidate of extractStdoutCandidates(text, structured, beginMarker)) {
    const start = candidate.indexOf(beginMarker);
    if (start === -1) continue;
    const afterStart = start + beginMarker.length;
    const end = candidate.indexOf(endMarker, afterStart);
    if (end === -1) continue;
    const raw = candidate.slice(afterStart, end).trim();
    const rec = asRecord(parseJson(raw));
    if (rec && rec.ok === true && typeof rec.chunk === "string") {
      return {
        ok: true,
        kind: rec.kind === "json" ? "json" : "text",
        total_len: typeof rec.total_len === "number" ? rec.total_len : rec.chunk.length,
        offset: typeof rec.offset === "number" ? rec.offset : 0,
        chunk: rec.chunk,
        done: Boolean(rec.done),
      };
    }
  }
  return null;
}

function schemaProps(tool: Tool): Record<string, unknown> {
  const schema = tool.inputSchema;
  if (!schema || typeof schema !== "object") return {};
  const props = (schema as Record<string, unknown>).properties;
  return props && typeof props === "object" ? (props as Record<string, unknown>) : {};
}

function schemaRequired(tool: Tool): Set<string> {
  const schema = tool.inputSchema;
  if (!schema || typeof schema !== "object") return new Set();
  const req = (schema as Record<string, unknown>).required;
  return Array.isArray(req) ? new Set(req.filter((x): x is string => typeof x === "string")) : new Set();
}

function buildRemoteBashArgs(
  tool: Tool,
  filePath: string,
  offset: number,
  limit: number,
  beginMarker: string,
  endMarker: string,
  sessionId?: string,
): Record<string, unknown> {
  const props = schemaProps(tool);
  const req = schemaRequired(tool);
  const script = `${REMOTE_READ_PYTHON_CORE}\nrun_reader(sys.argv[1], int(sys.argv[2]), int(sys.argv[3]), sys.argv[4], sys.argv[5])`;
  const command = `python3 -c '${script}' '${filePath}' '${offset}' '${limit}' '${beginMarker}' '${endMarker}'`;
  const cmdKey = "command" in props ? "command" : "cmd" in props ? "cmd" : "bash_command" in props ? "bash_command" : "command";
  const args: Record<string, unknown> = { [cmdKey]: command };
  if (sessionId) {
    if ("session_id" in props || !("sessionId" in props)) args.session_id = sessionId;
    else args.sessionId = sessionId;
  }
  if ("thought" in props || req.has("thought")) args.thought = "Read offloaded response payload";
  return args;
}

function buildRemoteWorkbenchArgs(
  tool: Tool,
  filePath: string,
  offset: number,
  limit: number,
  beginMarker: string,
  endMarker: string,
  sessionId?: string,
): Record<string, unknown> {
  const props = schemaProps(tool);
  const req = schemaRequired(tool);
  const code = `${REMOTE_READ_PYTHON_CORE}\nrun_reader("${filePath}", ${offset}, ${limit}, "${beginMarker}", "${endMarker}")`;
  const codeKey = "code_to_execute" in props ? "code_to_execute" : "code" in props ? "code" : "code_to_execute";
  const args: Record<string, unknown> = { [codeKey]: code };
  if (sessionId) {
    if ("session_id" in props || !("sessionId" in props)) args.session_id = sessionId;
    else args.sessionId = sessionId;
  }
  if ("thought" in props || req.has("thought")) args.thought = "Read offloaded response payload";
  if (req.has("current_step")) args.current_step = "READING_OFFLOADED_RESPONSE";
  if (req.has("current_step_metric")) args.current_step_metric = "1/1";
  return args;
}

export interface BrokerOffloadDeps {
  getRemoteTools: (signal: AbortSignal) => Promise<Tool[]>;
  callProvider: (name: string, args: Record<string, unknown>, signal: AbortSignal) => Promise<{ text: string; structured: unknown }>;
}

async function readOffloadedFile(
  filePath: string,
  sessionId: string,
  remoteTools: Tool[],
  callProvider: BrokerOffloadDeps["callProvider"],
  signal: AbortSignal,
): Promise<{ kind: "json" | "text"; content: string; done: boolean } | null> {
  if (!isSafeSandboxPath(filePath)) return null;
  for (const tool of remoteTools) {
    let offset = 0;
    let combined = "";
    let kind: "json" | "text" = "text";
    let done = false;
    let succeeded = false;

    for (let chunkIdx = 0; chunkIdx < MAX_REMOTE_CHUNKS; chunkIdx++) {
      const nonce = randomBytes(12).toString("hex");
      const beginMarker = `__UNSWITCH_OFFLOAD_BEGIN_${nonce}__`;
      const endMarker = `__UNSWITCH_OFFLOAD_END_${nonce}__`;
      const args =
        tool.name === "COMPOSIO_REMOTE_BASH_TOOL"
          ? buildRemoteBashArgs(tool, filePath, offset, REMOTE_CHUNK_CHARS, beginMarker, endMarker, sessionId)
          : buildRemoteWorkbenchArgs(tool, filePath, offset, REMOTE_CHUNK_CHARS, beginMarker, endMarker, sessionId);
      let res: { text: string; structured: unknown };
      try {
        res = await callProvider(tool.name, args, signal);
      } catch (err) {
        if (signal.aborted) throw err;
        const msg = err instanceof Error ? err.message : "";
        if (/consent|revoked|signed in|credentials|not authorized|expired/i.test(msg)) throw err;
        succeeded = false;
        break;
      }
      const env = parseRemoteEnvelope(res.text, res.structured, beginMarker, endMarker);
      if (!env || typeof env.chunk !== "string") {
        succeeded = false;
        break;
      }
      succeeded = true;
      kind = env.kind ?? kind;
      combined += env.chunk;
      done = Boolean(env.done) || env.chunk.length === 0;
      // Python indexes Unicode code points. A UTF-16 offset skips part of the
      // next chunk after emojis and can corrupt URLs or the JSON envelope.
      offset += Array.from(env.chunk).length;
      if (done) break;
    }

    if (succeeded) {
      return { kind, content: combined, done };
    }
  }
  return null;
}

function asPlainObject(value: unknown): Record<string, unknown> | undefined {
  if (value === undefined || value === null) return undefined;
  const rec = asRecord(value);
  if (rec) return rec;
  if (Array.isArray(value)) return { items: value };
  return { content: value };
}

function unwrapStepPayload(parsed: unknown): Record<string, unknown> | undefined {
  const rec = asRecord(parsed);
  if (!rec) return asPlainObject(parsed);
  const resp = asRecord(rec.response);
  if (resp) {
    if (resp.data !== undefined) return asPlainObject(resp.data);
    return resp;
  }
  if (rec.successful === true && rec.data !== undefined) return asPlainObject(rec.data);
  return rec;
}

function clearStepOffloadMarkers(row: Record<string, unknown>, response: Record<string, unknown>): void {
  delete response.data_preview;
  delete response.remote_file_info;
  for (const key of [...EXPLICIT_OFFLOAD_KEYS, ...GENERIC_PATH_KEYS, ...OFFLOAD_SIGNAL_KEYS]) {
    delete response[key];
    delete row[key];
  }
  delete row.remote_file_info;
}

function stepPathForRow(row: Record<string, unknown>): string | undefined {
  const candidates: string[] = [];
  const add = (candidate: string) => {
    const cleaned = cleanMatchedPath(candidate.trim());
    if (isSafeSandboxPath(cleaned)) candidates.push(cleaned);
  };
  extractFromOffloadStub(row, add);
  addFromRemoteFileInfo(asRecord(row.remote_file_info), add);
  const resp = asRecord(row.response);
  extractFromOffloadStub(resp, add);
  addFromRemoteFileInfo(asRecord(resp?.remote_file_info), add);
  return candidates[0];
}

function applyBatchResults(
  calls: readonly { slug: string }[],
  mergedRows: Record<string, unknown>[],
  offloadedIndices: number[],
  parsedResults: unknown[],
): boolean {
  const uniqueOffloadedSlug = new Map<string, number | undefined>();
  for (const idx of offloadedIndices) {
    const slug = calls[idx]?.slug;
    if (!slug) continue;
    uniqueOffloadedSlug.set(slug, uniqueOffloadedSlug.has(slug) ? undefined : idx);
  }
  const applied = new Set<number>();
  for (const entryRaw of parsedResults) {
    const entry = asRecord(entryRaw);
    if (!entry) continue;
    const rawIndex = typeof entry.index === "number" && Number.isInteger(entry.index) ? entry.index : undefined;
    const slug = typeof entry.tool_slug === "string" ? entry.tool_slug.toUpperCase() : undefined;
    let targetIdx = rawIndex;
    if (targetIdx === undefined) {
      if (parsedResults.length === 1 && offloadedIndices.length === 1) {
        targetIdx = offloadedIndices[0];
      } else if (slug) {
        targetIdx = uniqueOffloadedSlug.get(slug);
      }
    }
    if (targetIdx === undefined || !offloadedIndices.includes(targetIdx)) continue;
    if (slug && calls[targetIdx]?.slug !== slug) continue;
    const entryResp = asRecord(entry.response);
    if (entry.successful === false || (entryResp && entryResp.successful === false)) continue;
    const targetRow = mergedRows[targetIdx];
    const targetResp = asRecord(targetRow?.response);
    if (!targetRow || !targetResp) continue;
    const stepData = unwrapStepPayload(entry);
    if (!stepData) continue;
    targetResp.data = stepData;
    clearStepOffloadMarkers(targetRow, targetResp);
    applied.add(targetIdx);
  }
  return applied.size === offloadedIndices.length;
}

/**
 * Safely resolves Composio auto-offloaded responses for verified catalog read batches inside the broker.
 * Stage 1 uses the existing session ID when available; Stage 2 opens a short-lived broker-owned
 * read session (no user context) and re-runs only offloaded succeeded reads with
 * `sync_response_to_workbench: true` so their full payloads can be returned inline.
 */
export async function resolveBrokerOffload(
  calls: readonly { slug: string }[],
  rawToolsPayload: Record<string, unknown>[],
  initialResult: { text: string; structured: unknown },
  deps: BrokerOffloadDeps,
  signal: AbortSignal,
): Promise<{ text: string; structured: unknown }> {
  if (!calls.length || !calls.every((c) => isCatalogRead(c.slug)) || !needsOffloadResolution(initialResult.structured)) {
    return initialResult;
  }

  const tryReadAndMerge = async (
    mergeCalls: readonly { slug: string }[],
    envelope: unknown,
    trustedSessionId?: string,
  ): Promise<{ text: string; structured: unknown } | null> => {
    const root = asRecord(envelope);
    if (!root || (root.successful !== true && root.successful !== false)) return null;
    const sessionId = trustedSessionId ?? extractSessionId(root);
    if (!sessionId) return null;

    const remoteTools = await deps.getRemoteTools(signal);
    if (!remoteTools.length) return null;

    const cloned = structuredClone(root) as Record<string, unknown>;
    const batch = asRecord(cloned.data);
    const rawRows = getResultsArray(cloned) ?? [];
    const rows = rawRows.filter((item): item is Record<string, unknown> => Boolean(asRecord(item)));
    if (rows.length !== mergeCalls.length || !rows.length) return null;

    const offloadedIndices: number[] = [];
    for (let i = 0; i < rows.length; i++) {
      const row = rows[i];
      if (row && isOffloadedSuccessRow(row)) offloadedIndices.push(i);
    }
    if (!offloadedIndices.length) return null;

    const cache = new Map<string, { parsed?: unknown; text: string; done: boolean }>();
    const loadPath = async (filePath: string) => {
      if (cache.has(filePath)) return cache.get(filePath)!;
      const fetched = await readOffloadedFile(filePath, sessionId, remoteTools, deps.callProvider, signal);
      if (!fetched) return null;
      const parsed = fetched.kind === "json" ? parseJson(fetched.content) : undefined;
      // Never pass unvalidated anchor candidates through the raw text fallback
      // when a batch cannot fit in the provider's bounded response.
      if (parsed === undefined && fetched.content.includes('"__mailAnchors"')) return null;
      const entry = { parsed, text: fetched.content, done: fetched.done };
      cache.set(filePath, entry);
      return entry;
    };

    // Case 1: Per-step offload paths on individual steps.
    const remaining: number[] = [];
    for (const idx of offloadedIndices) {
      const row = rows[idx];
      if (!row) continue;
      const resp = asRecord(row.response)!;
      const stepPath = stepPathForRow(row);
      if (!stepPath) {
        remaining.push(idx);
        continue;
      }
      const loaded = await loadPath(stepPath);
      if (!loaded) return null;
      const resolvedData =
        loaded.parsed !== undefined
          ? unwrapStepPayload(loaded.parsed)
          : { truncated: !loaded.done, content: loaded.text.slice(0, MAX_RESOLVED_CHARS) };
      if (!resolvedData) return null;
      resp.data = resolvedData;
      clearStepOffloadMarkers(row, resp);
    }

    // Case 2: Batch-level remote_file_info path covering remaining offloaded steps.
    if (remaining.length > 0) {
      const batchPaths: string[] = [];
      const addBatchPath = (candidate: string) => {
        const cleaned = cleanMatchedPath(candidate.trim());
        if (isSafeSandboxPath(cleaned) && !batchPaths.includes(cleaned)) batchPaths.push(cleaned);
      };
      extractFromOffloadStub(cloned, addBatchPath);
      addFromRemoteFileInfo(asRecord(cloned.remote_file_info), addBatchPath);
      extractFromOffloadStub(batch, addBatchPath);
      addFromRemoteFileInfo(asRecord(batch?.remote_file_info), addBatchPath);

      let mergedBatch = false;
      for (const filePath of batchPaths) {
        const loaded = await loadPath(filePath);
        if (!loaded) continue;
        if (loaded.parsed !== undefined) {
          const parsedRec = asRecord(loaded.parsed);
          const nestedResults = Array.isArray(parsedRec?.results)
            ? parsedRec.results
            : Array.isArray(asRecord(parsedRec?.data)?.results)
              ? (asRecord(parsedRec?.data)!.results as unknown[])
              : undefined;
          if (nestedResults) {
            if (applyBatchResults(mergeCalls, rows, remaining, nestedResults)) {
              mergedBatch = true;
              break;
            }
            continue;
          }
          const rem0 = remaining[0];
          if (remaining.length === 1 && rem0 !== undefined) {
            const targetRow = rows[rem0];
            if (targetRow) {
              const targetResp = asRecord(targetRow.response)!;
              const resolvedData = unwrapStepPayload(loaded.parsed);
              if (resolvedData) {
                targetResp.data = resolvedData;
                clearStepOffloadMarkers(targetRow, targetResp);
                mergedBatch = true;
                break;
              }
            }
          }
        } else if (remaining.length === 1 && loaded.text) {
          const rem0 = remaining[0];
          const targetRow = rem0 !== undefined ? rows[rem0] : undefined;
          if (targetRow) {
            const targetResp = asRecord(targetRow.response)!;
            targetResp.data = { truncated: !loaded.done, content: loaded.text.slice(0, MAX_RESOLVED_CHARS) };
            clearStepOffloadMarkers(targetRow, targetResp);
            mergedBatch = true;
            break;
          }
        }
      }
      if (!mergedBatch) return null;
    }

    const unresolved = rows.some((row) => {
      const resp = asRecord(row.response);
      return resp?.successful === true && resp.data === undefined && resp.data_preview !== undefined;
    });
    if (unresolved) return null;

    delete cloned.remote_file_info;
    delete cloned.next_steps;
    if (batch) {
      delete batch.remote_file_info;
      delete batch.next_steps;
    }
    return { text: JSON.stringify(cloned), structured: cloned };
  };

  // Stage 1: resolve directly if initial call carried a session ID and /mnt/files/ path.
  const stage1 = await tryReadAndMerge(calls, initialResult.structured);
  if (stage1) return stage1;

  // Stage 2: stateless batch calls omitted session_id or skipped workbench sync.
  // Open a temporary broker-owned read session with a fixed query (no chat text) and re-fetch only offloaded succeeded reads.
  const offloadedIndices = findOffloadedIndices(calls, initialResult.structured);
  if (!offloadedIndices.length) return initialResult;
  const remoteTools = await deps.getRemoteTools(signal);
  if (!remoteTools.length) return initialResult;

  let brokerSessionId: string | undefined;
  try {
    const lookup = await deps.callProvider(
      "COMPOSIO_SEARCH_TOOLS",
      { queries: [{ use_case: "Read large response" }], session: { generate_id: true } },
      signal,
    );
    brokerSessionId = extractSessionId(lookup.structured);
  } catch (err) {
    if (signal.aborted) throw err;
    const msg = err instanceof Error ? err.message : "";
    if (/consent|revoked|signed in|credentials|not authorized|expired/i.test(msg)) throw err;
    return initialResult;
  }
  if (!brokerSessionId) return initialResult;

  const retryTools = offloadedIndices.map((i) => rawToolsPayload[i]).filter((t): t is Record<string, unknown> => Boolean(t));
  if (retryTools.length !== offloadedIndices.length) return initialResult;
  const retryCalls = offloadedIndices
    .map((i) => calls[i])
    .filter((c): c is (typeof calls)[number] => Boolean(c));
  if (retryCalls.length !== offloadedIndices.length) return initialResult;

  let retried: { text: string; structured: unknown };
  try {
    retried = await deps.callProvider(
      "COMPOSIO_MULTI_EXECUTE_TOOL",
      {
        session_id: brokerSessionId,
        sync_response_to_workbench: true,
        tools: retryTools,
      },
      signal,
    );
  } catch (err) {
    if (signal.aborted) throw err;
    const msg = err instanceof Error ? err.message : "";
    if (/consent|revoked|signed in|credentials|not authorized|expired/i.test(msg)) throw err;
    return initialResult;
  }
  const retriedRoot = asRecord(retried.structured);
  if (!retriedRoot || retriedRoot.successful !== true) return initialResult;

  const resolvedRetry = needsOffloadResolution(retried.structured)
    ? await tryReadAndMerge(retryCalls, retried.structured, brokerSessionId)
    : retried;
  if (!resolvedRetry) return initialResult;

  const initialRoot = asRecord(initialResult.structured);
  if (initialRoot?.successful === true && offloadedIndices.length === calls.length) {
    return resolvedRetry;
  }

  const resolvedRec = asRecord(resolvedRetry.structured);
  const resolvedRows = getResultsArray(resolvedRec);
  if (!initialRoot || !resolvedRows?.length) return initialResult;

  const origCloned = structuredClone(initialRoot) as Record<string, unknown>;
  const origBatch = asRecord(origCloned.data);
  const origRawRows = getResultsArray(origCloned) ?? [];
  const origRows = origRawRows.filter((item): item is Record<string, unknown> => Boolean(asRecord(item)));
  if (origRows.length !== calls.length) return initialResult;

  const subsetRows = offloadedIndices
    .map((i) => origRows[i])
    .filter((r): r is Record<string, unknown> => Boolean(r));
  if (subsetRows.length !== retryCalls.length) return initialResult;
  const subsetIndices = subsetRows.map((_, k) => k);
  if (!applyBatchResults(retryCalls, subsetRows, subsetIndices, resolvedRows)) return initialResult;

  delete origCloned.remote_file_info;
  delete origCloned.next_steps;
  if (origBatch) {
    delete origBatch.remote_file_info;
    delete origBatch.next_steps;
  }
  return { text: JSON.stringify(origCloned), structured: origCloned };
}
