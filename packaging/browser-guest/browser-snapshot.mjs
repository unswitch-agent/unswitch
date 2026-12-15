// Serialized by Playwright into the page. Keep helpers inside each exported function.
export const collectBrowserSnapshot = ({ offset = 0, query = "", firstRef = 1, includeLayout = false }) => {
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
  const rectOf = el => {
    const r = el.getBoundingClientRect();
    if (r.width < 1 || r.height < 1) return undefined;
    return { x: Math.round(r.left), y: Math.round(r.top), w: Math.round(r.width), h: Math.round(r.height) };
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

  const semanticSelector = [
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
    "[role='option']",
    "[role='gridcell']",
    "[role='slider']",
    "[role='spinbutton']",
    "[role='treeitem']",
    "[contenteditable='true']",
  ].join(",");
  const selector = `${semanticSelector},[tabindex]:not([tabindex='-1'])`;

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
    // Skip generic container elements that only have tabindex for focus management.
    if (!el.matches(semanticSelector)) {
      if (el.matches('body,main,section,article,nav,aside,header,footer,dialog,[role="dialog"],[role="alertdialog"],[role="document"],[role="application"],[role="region"]')) continue;
      if (el.querySelector(semanticSelector)) continue;
      const r = el.getBoundingClientRect();
      if (r.width > innerWidth * 0.9 && r.height > innerHeight * 0.7) continue;
    }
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
    const bounds = rectOf(el);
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
      ...(bounds ? { bounds } : {}),
    });
  }

  let layout;
  if (includeLayout === true) {
    const root = dialog ?? document.body;
    const widgets = [];
    const labels = [];
    const inViewRect = (r) => r.width >= 1 && r.height >= 1 && r.right > 0 && r.bottom > 0 && r.left < innerWidth && r.top < innerHeight;
    if (root) {
      // 1. Detect explicit canvas/grid/slider widgets and custom repetitive <div>/<td> grids.
      const seenBoxes = new Set();
      const pushWidget = (item) => {
        const key = `${item.kind}:${Math.round(item.x / 8)}:${Math.round(item.y / 8)}:${Math.round(item.w / 8)}:${Math.round(item.h / 8)}`;
        if (seenBoxes.has(key) || widgets.length >= 24) return;
        seenBoxes.add(key);
        widgets.push(item);
      };
      for (const el of root.querySelectorAll("canvas, svg, [role='grid'], [role='slider'], table")) {
        if (!isVisible(el)) continue;
        const r = el.getBoundingClientRect();
        if (!inViewRect(r)) continue;
        const tag = el.tagName.toLowerCase();
        if (tag === "svg" && (r.width < 40 || r.height < 40)) continue;
        const kind = tag === "canvas" ? "canvas" : tag === "table" || el.getAttribute("role") === "grid" ? "grid" : "widget";
        const text = (el.getAttribute("aria-label") || el.getAttribute("title") || "").replace(/\s+/g, " ").trim().slice(0, 80);
        pushWidget({ kind, text, x: Math.round(r.left), y: Math.round(r.top), w: Math.round(r.width), h: Math.round(r.height) });
      }
      // Scan containers for repetitive custom cell grids (e.g. drag-to-paint availability calendars).
      const candidates = root.querySelectorAll("div, section, tbody, ul, ol");
      let scanned = 0;
      for (const container of candidates) {
        if (++scanned > 600 || widgets.length >= 24) break;
        if (!isVisible(container)) continue;
        const cr = container.getBoundingClientRect();
        if (!inViewRect(cr) || cr.width < 80 || cr.height < 60) continue;
        const cellRects = [];
        let interactiveHint = false;
        const children = container.children;
        const checkNodes = children.length >= 8 ? children : container.querySelectorAll(":scope > * > *");
        if (checkNodes.length < 8 || checkNodes.length > 2000) continue;
        for (let i = 0; i < checkNodes.length && cellRects.length < 600; i++) {
          const cell = checkNodes[i];
          if (cell.matches("script,style,thead,th")) continue;
          const r = cell.getBoundingClientRect();
          if (r.width < 10 || r.height < 8 || r.width > 340 || r.height > 120) continue;
          if (!inViewRect(r)) continue;
          if (!interactiveHint && cellRects.length < 4) {
            const cs = getComputedStyle(cell);
            if (cs.cursor === "pointer" || cs.cursor === "crosshair" || cs.userSelect === "none" || cell.hasAttribute("data-time") || cell.hasAttribute("data-date") || cell.hasAttribute("data-slot")) {
              interactiveHint = true;
            }
          }
          cellRects.push(r);
        }
        if (cellRects.length < 8) continue;
        const xs = new Set(cellRects.map(r => Math.round(r.left / 8)));
        const ys = new Set(cellRects.map(r => Math.round(r.top / 8)));
        const is2d = xs.size >= 2 && ys.size >= 2;
        if (!is2d && !interactiveHint) continue;
        let minL = Infinity, minT = Infinity, maxR = -Infinity, maxB = -Infinity, sumW = 0, sumH = 0;
        for (const r of cellRects) {
          if (r.left < minL) minL = r.left;
          if (r.top < minT) minT = r.top;
          if (r.right > maxR) maxR = r.right;
          if (r.bottom > maxB) maxB = r.bottom;
          sumW += r.width;
          sumH += r.height;
        }
        const text = (container.getAttribute("aria-label") || container.getAttribute("data-testid") || "").replace(/\s+/g, " ").trim().slice(0, 80);
        pushWidget({
          kind: "grid",
          text,
          x: Math.round(minL),
          y: Math.round(minT),
          w: Math.round(maxR - minL),
          h: Math.round(maxB - minT),
          cols: xs.size,
          rows: ys.size,
          cellW: Math.round(sumW / cellRects.length),
          cellH: Math.round(sumH / cellRects.length),
        });
      }

      // 2. Collect visible leaf text labels (day headers, time labels, headings) with viewport bounds.
      const seenLabels = new Set();
      const labelNodes = root.querySelectorAll("h1,h2,h3,h4,h5,h6,th,td,label,dt,time,span,div,p,li");
      let labelScanned = 0;
      for (const el of labelNodes) {
        if (++labelScanned > 2500 || labels.length >= 136) break;
        if (el.closest("input,textarea,select,[contenteditable='true'],button,a[href]")) continue;
        let hasChildText = false;
        for (const child of el.children) {
          if ((child.textContent || "").trim()) { hasChildText = true; break; }
        }
        if (hasChildText) continue;
        const text = (el.textContent || "").replace(/\s+/g, " ").trim();
        if (!text || text.length > 80) continue;
        if (!isVisible(el)) continue;
        const r = el.getBoundingClientRect();
        if (!inViewRect(r) || r.width > innerWidth * 0.9 || r.height > 120) continue;
        const key = `${text}:${Math.round(r.left / 4)}:${Math.round(r.top / 4)}`;
        if (seenLabels.has(key)) continue;
        seenLabels.add(key);
        labels.push({ kind: "label", text, x: Math.round(r.left), y: Math.round(r.top), w: Math.round(r.width), h: Math.round(r.height) });
      }
      labels.sort((a, b) => (a.y - b.y) || (a.x - b.x));
    }
    layout = widgets.concat(labels).slice(0, 160);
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
    viewport: { width: Math.round(innerWidth), height: Math.round(innerHeight) },
    hasPasswordField,
    hasCaptchaSignal,
    ...(dialog ? { dialogText: (dialog.innerText || "").trim().slice(0, 4000) } : {}),
    ...(nextOffset === undefined ? {} : { nextOffset }),
    elements,
    ...(layout ? { layout } : {}),
    text: bodyText,
  };
};

// Serialized by Playwright into the page to inspect every element under candidate pointer coordinates.
export const inspectBrowserPoints = ({ points }) => {
  const isPasswordInput = (el) => {
    if (!el || el.tagName?.toLowerCase() !== "input") return false;
    const type = (el.getAttribute("type") || "text").toLowerCase();
    if (type === "password") return true;
    const ac = (el.getAttribute("autocomplete") || "").toLowerCase();
    return /\b(current-password|new-password|one-time-code)\b/.test(ac);
  };
  const labelFor = (el) => {
    if (!el) return "";
    if (isPasswordInput(el)) return (el.getAttribute("aria-label") || el.getAttribute("placeholder") || "Password").slice(0, 120);
    if (el.matches?.("input,textarea,select")) {
      const labelledBy = (el.getAttribute("aria-labelledby") || "").trim().split(/\s+/).slice(0, 8)
        .map(id => id ? document.getElementById(id)?.textContent : "").join(" ").trim();
      const text = labelledBy || el.getAttribute("aria-label") || el.labels?.[0]?.textContent ||
        el.getAttribute("placeholder") || el.getAttribute("title") ||
        (el.matches("input:is([type=button],[type=reset],[type=submit])") ? el.getAttribute("value") : "");
      return (text || "").replace(/\s+/g, " ").trim().slice(0, 120);
    }
    const labelledBy = (el.getAttribute("aria-labelledby") || "").trim().split(/\s+/).slice(0, 8)
      .map(id => id ? document.getElementById(id)?.textContent : "").join(" ").trim();
    const text = labelledBy || el.getAttribute("aria-label") || el.getAttribute("title") || el.innerText || "";
    return text.replace(/\s+/g, " ").trim().slice(0, 120);
  };
  const standardSelector = "a[href],button,input,textarea,select,summary,[role='button'],[role='link'],[role='tab'],[role='menuitem'],[role='checkbox'],[role='radio'],[role='switch'],[role='combobox'],[role='textbox']";
  const captchaRe = /recaptcha|hcaptcha|turnstile|arkoselabs|captcha/i;

  return points.map(({ x, y }) => {
    const stack = document.elementsFromPoint(x, y).slice(0, 6);
    const top = stack[0] || null;
    const interactive = top?.closest?.(standardSelector) || null;
    const primary = interactive || top;
    const candidates = new Set([...stack, ...(interactive ? [interactive] : [])]);
    // Include nearest link/button/label/form ancestors of every stacked element to catch overlays.
    for (const el of stack) {
      for (const anc of [el.closest?.("a[href]"), el.closest?.("button"), el.closest?.("label"), el.closest?.("iframe")]) {
        if (anc) candidates.add(anc);
      }
    }
    let isPassword = false;
    let isFileInput = false;
    let isDownloadLink = false;
    let isCrossOriginFrame = false;
    let isCaptchaFrame = false;
    let isSubmit = false;
    let disabled = false;
    let href = "";
    let formActionOrigin = "";

    for (const el of candidates) {
      const tag = el.tagName?.toLowerCase() || "";
      const inputType = tag === "input" ? (el.getAttribute("type") || "text").toLowerCase() : "";
      if (isPasswordInput(el)) isPassword = true;
      if (tag === "input" && inputType === "file") isFileInput = true;
      if (tag === "label") {
        const target = el.control || (el.htmlFor ? document.getElementById(el.htmlFor) : null);
        if (target?.matches?.("input[type=file]")) isFileInput = true;
        if (isPasswordInput(target)) isPassword = true;
      }
      if (tag === "a" && el.hasAttribute("download")) isDownloadLink = true;
      if (tag === "a" && !href) {
        try { href = new URL(el.getAttribute("href") || "", window.location.href).href.slice(0, 300); } catch { /* ignore */ }
      }
      if (tag === "iframe") {
        const src = el.getAttribute("src") || "";
        if (captchaRe.test(src) || captchaRe.test(el.getAttribute("title") || "") || captchaRe.test(el.name || "")) {
          isCaptchaFrame = true;
        }
        try {
          if (src && new URL(src, window.location.href).origin !== window.location.origin) isCrossOriginFrame = true;
          else if (!el.contentDocument) isCrossOriginFrame = true;
        } catch {
          isCrossOriginFrame = true;
        }
      }
      if ((tag === "button" && ((el.getAttribute("type") || "submit").toLowerCase() === "submit")) ||
          (tag === "input" && (inputType === "submit" || inputType === "image"))) {
        isSubmit = true;
      }
      if (el.disabled || el.getAttribute("aria-disabled") === "true") disabled = true;
      if (!formActionOrigin) {
        const form = el.closest?.("form");
        if (form) {
          const actionAttr = el.getAttribute("formaction") || form.getAttribute("action") || window.location.href;
          try { formActionOrigin = new URL(actionAttr, window.location.href).origin; } catch { /* ignore */ }
        }
      }
    }
    const tag = primary?.tagName?.toLowerCase() || "";
    const role = (primary?.getAttribute?.("role") || tag).toLowerCase();
    const name = labelFor(primary);
    return {
      x,
      y,
      tag,
      role,
      name,
      isPassword,
      isFileInput,
      isDownloadLink,
      isCrossOriginFrame,
      isCaptchaFrame,
      isSubmit,
      isStandardControl: Boolean(interactive),
      formActionOrigin,
      href,
      disabled,
    };
  });
};
