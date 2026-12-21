// The chat card and the broker classify a page action from the same facts and kernel rules, so a
// saved site choice accepted by one can never be asked about again by the other.
import { BROWSER_SITE_USES, type BrowserSiteUse } from "../../shared/browser-navigation.ts";
import { matchConsentPhrase, matchDestructivePhrase, matchRiskyTypedText, parseKeyCombo } from "../desktop/guardrails.ts";
import { wasmEvaluateBrowserReview } from "./policy-kernel.mjs";

export interface BrowserElementRef {
  ref: string;
  inPopup?: true;
  inDialog?: true;
  tag: string;
  role: string;
  name: string;
  inputType: string;
  isPassword: boolean;
  isSubmit: boolean;
  isFileInput: boolean;
  isDownloadLink: boolean;
  formActionOrigin: string;
  disabled: boolean;
  readonly: boolean;
  href: string;
  value?: string;
  optionCount?: number;
  options?: string[];
  checked?: true;
  selected?: true;
  expanded?: true;
  bounds?: { x: number; y: number; w: number; h: number };
}

/** Raster image content, whatever the file claims to be. SVG can carry scripts and stays a document. */
export function isWebImage(bytes: Uint8Array): boolean {
  const at = (offset: number, text: string) => Buffer.from(bytes.subarray(offset, offset + text.length)).toString("latin1") === text;
  return at(0, "\xff\xd8\xff") || at(0, "\x89PNG\r\n\x1a\n") || at(0, "GIF87a") || at(0, "GIF89a") || (at(0, "RIFF") && at(8, "WEBP")) ||
    (at(4, "ftyp") && ["heic", "heix", "mif1", "msf1", "avif"].some(brand => at(8, brand)));
}

export function browserClickFacts(ref: BrowserElementRef | undefined, origin: string) {
  let crossOriginHref = "";
  if (ref?.href) {
    try {
      const target = new URL(ref.href);
      if (origin && target.origin !== origin) crossOriginHref = target.href;
    } catch { /* Not an address: the page handles this control itself. */ }
  }
  const label = ref ? ref.name || ref.role || ref.tag : "";
  return {
    label, crossOriginHref,
    destructive: ref ? matchDestructivePhrase(label) : null,
    consent: ref ? matchConsentPhrase(label) : null,
    crossOriginForm: Boolean(ref?.formActionOrigin && origin && ref.formActionOrigin !== origin),
    routineSubmit: Boolean(ref?.isSubmit && /^submit(?: form)?$/i.test(label.trim())),
  };
}

export function browserRiskyText(ref: BrowserElementRef | undefined, text: string) {
  const multiline = ref?.tag === "textarea" || (ref?.tag !== "input" && ref?.role === "textbox");
  return ref ? matchRiskyTypedText(multiline ? text.replace(/[\r\n]+/g, " ") : text) : null;
}

// An approved page in the current session, with nothing granted beyond the choice being tested.
const page = {
  scheduled: false, has_snapshot: true, snapshot_chat_matches: true, snapshot_is_agent_mode: true, snapshot_session_actions: false,
  origin_in_approved_origins: true, current_url_origin_matches: true, current_url_exact_matches_snapshot: true,
  origin_in_resource_origins: false, site_resources_granted: false,
};

/** `savable` is false for a standalone key press: it lands on whatever has focus, so only a session choice covers it. */
export type BrowserUse = { use: BrowserSiteUse; savable: boolean };

/** Undefined means this exact action always needs its own review. */
export function browserUse(action: Record<string, unknown>, origin: string, refs: ReadonlyMap<string, BrowserElementRef>): BrowserUse | undefined {
  const id = typeof action.ref === "string" ? action.ref : "";
  const ref = refs.get(id);
  const routine: BrowserUse = { use: "actions", savable: true };
  if (action.op === "pointer") return routine;
  if (action.op === "select") return ref ? routine : undefined;
  if (action.op === "click") {
    if (!ref) return;
    const facts = browserClickFacts(ref, origin);
    const verdict = wasmEvaluateBrowserReview({
      op: "click", ref_format_valid: true, has_ref_meta: true, disabled: ref.disabled, is_file_input: ref.isFileInput,
      is_download_link: ref.isDownloadLink, is_password: ref.isPassword, has_destructive: Boolean(facts.destructive),
      has_consent: Boolean(facts.consent), is_submit: ref.isSubmit, routine_submit: facts.routineSubmit,
      cross_origin_form: facts.crossOriginForm, cross_origin_href: Boolean(facts.crossOriginHref), site_actions_granted: true, session: page,
    });
    return verdict.outcome === "allow" ? routine : undefined;
  }
  if (action.op === "type") {
    if (!ref || typeof action.text !== "string") return;
    const enter = action.pressEnter === true;
    const verdict = wasmEvaluateBrowserReview({
      op: "type", ref_format_valid: true, has_ref_meta: true, is_password: ref.isPassword, is_file_input: ref.isFileInput,
      disabled_or_readonly: ref.disabled || ref.readonly, text_empty: !action.text, text_too_long: action.text.length > 4000, url_valid: true,
      is_submit: ref.isSubmit, has_risky_text: Boolean(browserRiskyText(ref, action.text)),
      cross_origin_form: Boolean(ref.formActionOrigin && ref.formActionOrigin !== origin), press_enter: enter,
      private_data_read: true, text_over_200: true, site_actions_granted: enter, site_typing_granted: true, chat_typing_allowed: false, session: page,
    });
    return verdict.outcome === "allow" ? { use: enter ? "actions" : "typing", savable: true } : undefined;
  }
  if (action.op === "press") {
    if (typeof action.key !== "string" || !action.key.trim()) return;
    try {
      const key = parseKeyCombo(action.key.trim(), "linux");
      return key.blocked ? undefined : { use: "actions", savable: !key.risky && !key.submits };
    } catch { return undefined; /* An unknown key gets its own review. */ }
  }
  if (action.op === "upload") {
    const images = Array.isArray(action.files) && action.files.length > 0 && action.files.every(file =>
      file && typeof file === "object" && typeof file.data === "string" && isWebImage(Buffer.from(file.data.slice(0, 64), "base64")));
    const verdict = wasmEvaluateBrowserReview({ op: "upload", images_only: images,
      cross_origin_form: Boolean(ref?.formActionOrigin && ref.formActionOrigin !== origin), site_uploads_granted: true, session: page });
    return verdict.outcome === "allow" ? { use: "uploads", savable: true } : undefined;
  }
}

export function isBrowserSiteUse(value: unknown): value is BrowserSiteUse {
  return BROWSER_SITE_USES.some(use => use === value);
}
