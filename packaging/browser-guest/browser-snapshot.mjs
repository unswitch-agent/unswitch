// Serialized by Playwright into the page. Keep helpers inside this function.
export const collectBrowserSnapshot = ({ offset = 0, query = "", firstRef = 1 }) => {
  const pageSize = 120;
  const maxOffset = 100_000;
  if (!Number.isInteger(offset) || offset < 0 || offset > maxOffset || typeof query !== "string" || query.length > 128) {
    throw new Error("Invalid snapshot filter or offset.");
  }
  if (firstRef + pageSize - 1 > 999_999_999) throw new Error("Restart the browser to refresh element references.");
  const search = query.trim().toLowerCase();
  const isVisible = el => {
    if (!el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) return false;
    const rect = el.getBoundingClientRect();
    return rect.width >= 1 && rect.height >= 1;
  };
  const onScreen = el => {
    const rect = el.getBoundingClientRect();
    const left = Math.max(0, rect.left), right = Math.min(innerWidth, rect.right);
    const top = Math.max(0, rect.top), bottom = Math.min(innerHeight, rect.bottom);
    return left < right && top < bottom && el.contains(document.elementFromPoint((left + right) / 2, (top + bottom) / 2));
  };
  const isPasswordInput = (el) => {
    const tag = el.tagName.toLowerCase();
    if (tag !== "input") return false;
    const type = (el.getAttribute("type") || "text").toLowerCase();
    if (type === "password") return true;
    const ac = (el.getAttribute("autocomplete") || "").toLowerCase();
    return /\b(current-password|new-password|one-time-code)\b/.test(ac);
  };
  const labelFor = el => {
    // Do not read editable values as control labels, including when filtering.
    if (isPasswordInput(el)) return (el.getAttribute("aria-label") || el.getAttribute("placeholder") || "Password").slice(0, 120);
    const labelledBy = (el.getAttribute("aria-labelledby") || "").trim().split(/\s+/).slice(0, 8)
      .map(id => id ? document.getElementById(id)?.textContent : "").join(" ").trim();
    const text = labelledBy || el.getAttribute("aria-label") || el.labels?.[0]?.textContent ||
      el.innerText || el.getAttribute("placeholder") || el.getAttribute("title") ||
      (el.matches("input:is([type=button],[type=reset],[type=submit])") ? el.getAttribute("value") : "");
    return (text || "").replace(/\s+/g, " ").trim().slice(0, 120);
  };

  // Clear previous transient ref markers before stamping fresh ones.
  for (const prev of document.querySelectorAll("[data-unswitch-ref]")) {
    prev.removeAttribute("data-unswitch-ref");
  }

  const selector = [
    "a[href]",
    "button",
    "input",
    "textarea",
    "select",
    "summary",
    "[role='button']",
    "[role='link']",
    "[role='tab']",
    "[role='menuitem']",
    "[role='checkbox']",
    "[role='radio']",
    "[role='switch']",
    "[role='combobox']",
    "[role='textbox']",
    "[contenteditable='true']",
  ].join(",");

  // Rank the foreground dialog before scanning the controls. Its text and
  // buttons may be far beyond both the page text excerpt and the first page.
  const dialogSelector = 'dialog[open], [role="dialog"], [role="alertdialog"], [aria-modal="true"], :popover-open, .modal, .ui-dialog, .popup';
  const dialogs = Array.from(document.querySelectorAll(dialogSelector))
    .filter(el => !el.closest('[hidden], [inert], [aria-hidden="true"]') && isVisible(el));
  const focused = dialogs.findLast(el => el.contains(document.activeElement));
  const dialog = dialogs.findLast(el => el.matches(":modal")) ?? focused ?? dialogs.findLast(onScreen) ?? dialogs.at(-1);
  const inDialog = [], viewport = [], files = [], rest = [];
  let hasPasswordField = false;
  for (const el of document.querySelectorAll(selector)) {
    // Many sites hide the native file field behind a styled button.
    const file = el.matches("input[type=file]");
    if (!file && !isVisible(el)) continue;
    if (isPasswordInput(el)) hasPasswordField = true;
    if (dialog?.contains(el)) inDialog.push(el);
    else if (file) files.push(el);
    else if (onScreen(el)) viewport.push(el);
    else rest.push(el);
  }

  const elements = [];
  let matched = 0;
  let nextOffset;
  for (const el of inDialog.concat(files, viewport, rest)) {
    const name = labelFor(el);
    if (search && !name.toLowerCase().includes(search)) continue;
    if (matched++ < offset) continue;
    if (elements.length >= pageSize) {
      if (offset + pageSize <= maxOffset) nextOffset = offset + pageSize;
      break;
    }
    const tag = el.tagName.toLowerCase();
    const inputType = tag === "input" ? (el.getAttribute("type") || "text").toLowerCase() : "";
    const ref = `@e${firstRef + elements.length}`;
    el.setAttribute("data-unswitch-ref", ref);
    const pwd = isPasswordInput(el);
    const role = (el.getAttribute("role") || (tag === "a" ? "link" : tag === "button" ? "button" : tag === "select" ? "combobox" : tag === "textarea" ? "textbox" : inputType || tag)).toLowerCase();
    const form = el.closest("form");
    let formActionOrigin = "";
    if (form) {
      const actionAttr = el.getAttribute("formaction") || form.getAttribute("action") || window.location.href;
      try {
        formActionOrigin = new URL(actionAttr, window.location.href).origin;
      } catch {
        formActionOrigin = "";
      }
    }
    const isSubmit =
      (tag === "button" && ((el.getAttribute("type") || "submit").toLowerCase() === "submit")) ||
      (tag === "input" && (inputType === "submit" || inputType === "image"));
    const isFileInput = tag === "input" && inputType === "file";
    const isDownloadLink = tag === "a" && el.hasAttribute("download");
    const disabled = Boolean(el.disabled || el.getAttribute("aria-disabled") === "true");
    const readonly = Boolean(el.readOnly || el.getAttribute("aria-readonly") === "true");
    const href = tag === "a" ? (() => {
      try {
        return new URL(el.getAttribute("href") || "", window.location.href).href.slice(0, 300);
      } catch {
        return "";
      }
    })() : "";
    elements.push({
      ref,
      ...(dialog?.contains(el) ? { inDialog: true } : {}),
      tag,
      role,
      name,
      inputType,
      isPassword: pwd,
      isSubmit,
      isFileInput,
      isDownloadLink,
      formActionOrigin,
      disabled,
      readonly,
      href,
    });
  }

  const bodyText = (document.body?.innerText || "").replace(/\s+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
  const htmlProbe = document.documentElement?.innerHTML?.slice(0, 40_000) || "";
  const hasCaptchaSignal =
    /g-recaptcha|h-captcha|cf-turnstile|arkoselabs|captcha|verify you are human/i.test(htmlProbe) ||
    Boolean(document.querySelector("iframe[src*='recaptcha'], iframe[src*='hcaptcha'], iframe[src*='turnstile']"));
  return {
    url: window.location.href,
    title: document.title || "",
    readyState: document.readyState,
    hasPasswordField,
    hasCaptchaSignal,
    ...(dialog ? { dialogText: (dialog.innerText || "").trim().slice(0, 4000) } : {}),
    ...(nextOffset === undefined ? {} : { nextOffset }),
    elements,
    text: bodyText,
  };
};
