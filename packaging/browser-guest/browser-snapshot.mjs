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
    if (typeof el.checkVisibility === "function") {
      if (!el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) return false;
    } else {
      for (let cur = el; cur && cur.nodeType === 1; cur = cur.parentElement) {
        if (cur.hasAttribute?.("hidden")) return false;
        const cs = getComputedStyle(cur);
        if (cs.display === "none" || cs.visibility === "hidden" || cs.visibility === "collapse" || cs.opacity === "0") return false;
      }
    }
    const rect = el.getBoundingClientRect();
    return rect.width >= 1 && rect.height >= 1;
  };
  const closestDeep = (el, sel) => {
    for (let cur = el; cur;) {
      if (cur.nodeType === 1 && cur.matches?.(sel)) return cur;
      const hit = cur.nodeType === 1 ? cur.closest?.(sel) : null;
      if (hit) return hit;
      const root = cur.getRootNode?.();
      cur = root && root.host ? root.host : null;
    }
    return null;
  };
  const containsDeep = (container, node) => {
    if (!container || !node) return false;
    if (container === node || container.contains?.(node)) return true;
    let cur = node;
    for (let depth = 0; cur && depth < 12; depth++) {
      const root = cur.getRootNode?.();
      if (!root || !root.host) return false;
      cur = root.host;
      if (container === cur || container.contains?.(cur)) return true;
    }
    return false;
  };
  const collectRoots = () => {
    const roots = [document];
    const seen = new Set([document]);
    const walk = (root, depth) => {
      if (depth > 6 || roots.length >= 64) return;
      const nodes = root.querySelectorAll ? root.querySelectorAll("*") : [];
      const limit = Math.min(nodes.length, 4000);
      for (let i = 0; i < limit && roots.length < 64; i++) {
        const sr = nodes[i].shadowRoot;
        if (sr && sr.mode === "open" && !seen.has(sr)) {
          seen.add(sr);
          roots.push(sr);
          walk(sr, depth + 1);
        }
      }
    };
    walk(document, 0);
    return roots;
  };
  const roots = collectRoots();
  const queryAll = sel => {
    const out = [];
    for (const root of roots) {
      if (typeof root.querySelectorAll !== "function") continue;
      for (const el of root.querySelectorAll(sel)) out.push(el);
    }
    return out;
  };
  const getById = id => {
    if (!id) return null;
    for (const root of roots) {
      if (typeof root.getElementById === "function") {
        const el = root.getElementById(id);
        if (el) return el;
      }
    }
    return null;
  };
  const deepActiveElement = () => {
    let active = document.activeElement;
    for (let depth = 0; active?.shadowRoot?.activeElement && depth < 8; depth++) {
      active = active.shadowRoot.activeElement;
    }
    return active;
  };
  const hitAt = (x, y) => {
    if (typeof document.elementFromPoint !== "function") return null;
    let cur = document.elementFromPoint(x, y);
    for (let depth = 0; cur?.shadowRoot && typeof cur.shadowRoot.elementFromPoint === "function" && depth < 8; depth++) {
      const next = cur.shadowRoot.elementFromPoint(x, y);
      if (!next || next === cur) break;
      cur = next;
    }
    return cur;
  };
  const isOverlaySelect = el => {
    if (el.tagName.toLowerCase() !== "select") return false;
    if (closestDeep(el, '[hidden], [inert], [aria-hidden="true"]')) return false;
    if (el.getAttribute("tabindex") === "-1") return false;
    if (typeof el.checkVisibility === "function") {
      if (!el.checkVisibility({ checkOpacity: false, checkVisibilityCSS: true })) return false;
    } else {
      for (let cur = el; cur && cur.nodeType === 1; cur = cur.parentElement) {
        if (cur.hasAttribute?.("hidden")) return false;
        const cs = getComputedStyle(cur);
        if (cs.display === "none" || cs.visibility === "hidden" || cs.visibility === "collapse") return false;
      }
    }
    if (getComputedStyle(el).pointerEvents === "none") return false;
    const rect = el.getBoundingClientRect();
    return rect.width >= 16 && rect.height >= 16;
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
    if (left >= right || top >= bottom) return false;
    if (typeof document.elementFromPoint !== "function") return true;
    const hit = hitAt((left + right) / 2, (top + bottom) / 2);
    return !hit ? false : containsDeep(el, hit);
  };
  const optLabel = opt => (opt.label || opt.textContent || "").replace(/\s+/g, " ").trim();
  const selectInfo = el => {
    const enabled = Array.from(el.options || []).filter(o => !o.disabled);
    const selectedOpts = Array.from(el.selectedOptions || []);
    const selectedValue = selectedOpts.map(optLabel).filter(Boolean).join(", ").slice(0, 80);
    const optionCount = enabled.length;
    let options;
    if (search) {
      const matching = [];
      for (const o of enabled) {
        const lbl = optLabel(o);
        if (lbl.toLowerCase().includes(search) || String(o.value || "").toLowerCase().includes(search)) {
          matching.push(lbl.slice(0, 60));
          if (matching.length >= 20) break;
        }
      }
      if (matching.length) options = matching;
    }
    if (!options) {
      if (enabled.length <= 24) {
        options = enabled.map(o => optLabel(o).slice(0, 60));
      } else {
        const selIdx = enabled.findIndex(o => o.selected);
        const keep = new Set();
        for (let i = 0; i < 6; i++) keep.add(i);
        if (selIdx >= 0) {
          for (let i = Math.max(0, selIdx - 2); i <= Math.min(enabled.length - 1, selIdx + 2); i++) keep.add(i);
        }
        for (let i = Math.max(0, enabled.length - 4); i < enabled.length; i++) keep.add(i);
        const indices = Array.from(keep).sort((a, b) => a - b);
        options = [];
        for (let i = 0; i < indices.length && options.length < 24; i++) {
          if (i > 0 && indices[i] > indices[i - 1] + 1) options.push("…");
          if (options.length < 24) options.push(optLabel(enabled[indices[i]]).slice(0, 60));
        }
      }
    }
    return { selectedValue, optionCount, options, enabled };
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
      .map(id => id ? getById(id)?.textContent : "").join(" ").trim();
    if (el.tagName.toLowerCase() === "select") {
      // Never fall back to el.innerText for <select>, which concatenates every <option>.
      const selText = Array.from(el.selectedOptions || []).map(optLabel).filter(Boolean).join(", ");
      const text = labelledBy || el.getAttribute("aria-label") || el.labels?.[0]?.textContent ||
        el.getAttribute("title") || selText || el.getAttribute("name") || "";
      return (text || "").replace(/\s+/g, " ").trim().slice(0, 120);
    }
    const text = labelledBy || el.getAttribute("aria-label") || el.labels?.[0]?.textContent ||
      el.innerText || el.getAttribute("placeholder") || el.getAttribute("title") ||
      (el.matches("input:is([type=button],[type=reset],[type=submit])") ? el.getAttribute("value") : "");
    return (text || "").replace(/\s+/g, " ").trim().slice(0, 120);
  };

  // Clear previous transient ref markers before stamping fresh ones.
  for (const prev of queryAll("[data-unswitch-ref]")) {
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
    "[role='menuitemradio']",
    "[role='menuitemcheckbox']",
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
  const selector = `${semanticSelector},[tabindex]:not([tabindex='-1']),[aria-haspopup]:not([aria-haspopup='false'])`;

  const isDialogLike = el => el.matches?.('dialog[open], [role="dialog"], [role="alertdialog"], [aria-modal="true"]');
  const isListboxOrMenu = el => el.matches?.('[role="listbox"], [role="menu"]');
  const isScrollableOverflow = val => val === "auto" || val === "scroll" || val === "overlay";
  const hasPopupSemanticItem = root => {
    const itemSel = "button,a[href],[role='option'],[role='menuitem'],[role='menuitemradio'],[role='menuitemcheckbox'],[role='radio'],[role='checkbox']";
    return Boolean(root.querySelector?.(itemSel));
  };
  const isInteractivePopupRow = el => {
    const tag = el.tagName.toLowerCase();
    if (tag === "li") return true;
    if (el.getAttribute("tabindex") === "-1") return true;
    if (el.hasAttribute("data-value") || el.hasAttribute("data-option") || el.hasAttribute("aria-selected")) return true;
    return getComputedStyle(el).cursor === "pointer";
  };
  const collectNonSemanticRows = (root) => {
    const rows = [];
    const candidates = root.querySelectorAll ? root.querySelectorAll("li, div, span") : [];
    const limit = Math.min(candidates.length, 600);
    for (let i = 0; i < limit; i++) {
      const el = candidates[i];
      if (el === root || closestDeep(el, '[hidden], [inert], [aria-hidden="true"]')) continue;
      if (el.matches(semanticSelector)) continue;
      if (!isVisible(el)) continue;
      const r = el.getBoundingClientRect();
      if (r.height < 14 || r.height > 64) continue;
      let hasChildText = false;
      for (const child of el.children) {
        if ((child.textContent || "").trim()) { hasChildText = true; break; }
      }
      if (hasChildText) continue;
      if (el.querySelector?.(semanticSelector)) continue;
      const text = (el.textContent || "").replace(/\s+/g, " ").trim();
      if (!text || text.length > 80) continue;
      if (!isInteractivePopupRow(el)) continue;
      rows.push({ el, h: r.height });
    }
    return rows;
  };
  const findScrollableInPopup = root => {
    if (!root) return null;
    const list = [root];
    const desc = root.querySelectorAll ? root.querySelectorAll("div, ul, ol, section") : [];
    for (let i = 0; i < desc.length && list.length <= 80; i++) list.push(desc[i]);
    for (const el of list) {
      if (!isVisible(el)) continue;
      const cs = getComputedStyle(el);
      const yScroll = isScrollableOverflow(cs.overflowY) && el.scrollHeight > el.clientHeight + 4;
      const xScroll = isScrollableOverflow(cs.overflowX) && el.scrollWidth > el.clientWidth + 4;
      if (yScroll || xScroll) return el;
    }
    return null;
  };

  // Rank the foreground dialog before scanning the controls. Its text and
  // buttons may be far beyond both the page text excerpt and the first page.
  const dialogSelector = 'dialog[open], [role="dialog"], [role="alertdialog"], [aria-modal="true"], :popover-open, .modal, .ui-dialog, .popup';
  let rawDialogs = [];
  try { rawDialogs = queryAll(dialogSelector); } catch { rawDialogs = queryAll('dialog[open], [role="dialog"], [role="alertdialog"], [aria-modal="true"], .modal, .ui-dialog, .popup'); }
  const dialogs = rawDialogs.filter(el => !closestDeep(el, '[hidden], [inert], [aria-hidden="true"]') && isVisible(el));
  const activeEl = deepActiveElement();
  const focused = dialogs.findLast(el => containsDeep(el, activeEl));
  const isModalMatch = el => { try { return el.matches(":modal"); } catch { return false; } };
  const dialog = dialogs.findLast(isModalMatch) ?? focused ?? dialogs.findLast(onScreen) ?? dialogs.at(-1);

  // Detect topmost visible non-modal popup (open dropdown/listbox/menu/popover or floating menu).
  const isEligiblePopup = el => {
    if (!el || el.nodeType !== 1) return false;
    if (closestDeep(el, '[hidden], [inert], [aria-hidden="true"]')) return false;
    if (!isVisible(el)) return false;
    if (isDialogLike(el) && !isListboxOrMenu(el)) return false;
    const r = el.getBoundingClientRect();
    if (!isListboxOrMenu(el) && r.width > innerWidth * 0.9 && r.height > innerHeight * 0.7) return false;
    return true;
  };
  let popup = null;
  // 1. aria-controls / aria-owns from visible [aria-expanded="true"] or active element.
  const controlled = [];
  const controllers = queryAll('[aria-expanded="true"]');
  if (activeEl && activeEl.nodeType === 1 && !controllers.includes(activeEl)) controllers.push(activeEl);
  for (const ctrl of controllers) {
    if (ctrl !== activeEl && !isVisible(ctrl)) continue;
    const ids = `${ctrl.getAttribute("aria-controls") || ""} ${ctrl.getAttribute("aria-owns") || ""}`.trim().split(/\s+/).filter(Boolean).slice(0, 8);
    for (const id of ids) {
      const target = getById(id);
      if (target && isEligiblePopup(target) && !controlled.includes(target)) controlled.push(target);
    }
  }
  if (controlled.length) {
    popup = controlled.findLast(onScreen) ?? controlled.at(-1);
  }
  // 2. Visible [role="listbox"], [role="menu"].
  if (!popup) {
    const menus = queryAll('[role="listbox"], [role="menu"]').filter(isEligiblePopup);
    if (menus.length) {
      const floating = menus.filter(el => {
        const pos = getComputedStyle(el).position;
        return pos === "fixed" || pos === "absolute";
      });
      popup = floating.findLast(onScreen) ?? menus.findLast(onScreen) ?? floating.at(-1) ?? menus.at(-1);
    }
  }
  // 3. Visible :popover-open not already chosen as dialog.
  if (!popup) {
    let popovers = [];
    try { popovers = queryAll(":popover-open"); } catch { popovers = []; }
    const valid = popovers.filter(el => el !== dialog && isEligiblePopup(el));
    if (valid.length) popup = valid.findLast(onScreen) ?? valid.at(-1);
  }
  // 4. Heuristic floating non-ARIA dropdown menu.
  if (!popup) {
    const candidates = queryAll("div, ul, ol, section");
    const limit = Math.min(candidates.length, 1500);
    const matches = [];
    for (let i = 0; i < limit; i++) {
      const el = candidates[i];
      if (el === dialog || closestDeep(el, '[hidden], [inert], [aria-hidden="true"]')) continue;
      if (isDialogLike(el)) continue;
      if (!isVisible(el)) continue;
      const r = el.getBoundingClientRect();
      if (r.width < 60 || r.width > 520 || r.height < 48 || r.height > innerHeight * 0.85) continue;
      const cs = getComputedStyle(el);
      const isFloating = (node) => {
        if (!node || node.nodeType !== 1) return false;
        const p = getComputedStyle(node).position;
        return p === "fixed" || p === "absolute";
      };
      if (!isFloating(el) && !isFloating(el.parentElement) && !isFloating(el.parentElement?.parentElement)) continue;
      if (!onScreen(el)) continue;
      const scrollable = isScrollableOverflow(cs.overflowY) && el.scrollHeight > el.clientHeight + 8;
      const zVal = parseFloat(cs.zIndex);
      const elevated = (Number.isFinite(zVal) && zVal > 0) || (cs.boxShadow && cs.boxShadow !== "none");
      if (!scrollable && !elevated) continue;
      if (hasPopupSemanticItem(el)) continue;
      const rows = collectNonSemanticRows(el);
      if (rows.length < 3) continue;
      const sortedH = rows.map(row => row.h).sort((a, b) => a - b);
      const medianH = sortedH[Math.floor(sortedH.length / 2)];
      const uniformCount = sortedH.filter(h => Math.abs(h - medianH) <= 8).length;
      if (uniformCount < 3) continue;
      matches.push(el);
    }
    if (matches.length) popup = matches.at(-1);
  }

  const inPopupVisible = [], inPopupHidden = [], inDialog = [], viewport = [], files = [], rest = [];
  const fallbackRoles = new WeakMap();
  const seenCandidates = new Set();
  let hasPasswordField = false;
  for (const el of queryAll(selector)) {
    // Many sites hide the native file field behind a styled button.
    const file = el.matches("input[type=file]");
    const overlaySelect = !file && isOverlaySelect(el);
    if (!file && !overlaySelect && !isVisible(el)) continue;
    // Skip generic container elements that only have tabindex/aria-haspopup for focus management.
    if (!el.matches(semanticSelector)) {
      if (el.matches('body,main,section,article,nav,aside,header,footer,dialog,[role="dialog"],[role="alertdialog"],[role="document"],[role="application"],[role="region"]')) continue;
      if (el.querySelector(semanticSelector)) continue;
      const r = el.getBoundingClientRect();
      if (r.width > innerWidth * 0.9 && r.height > innerHeight * 0.7) continue;
    }
    if (isPasswordInput(el)) hasPasswordField = true;
    seenCandidates.add(el);
    if (popup && containsDeep(popup, el)) {
      if (onScreen(el)) inPopupVisible.push(el);
      else inPopupHidden.push(el);
    } else if (dialog && containsDeep(dialog, el)) inDialog.push(el);
    else if (file) files.push(el);
    else if (onScreen(el)) viewport.push(el);
    else rest.push(el);
  }

  // Add non-semantic interactive rows inside an open popup when it lacks standard option/action elements.
  if (popup && !hasPopupSemanticItem(popup)) {
    const rowRole = popup.getAttribute("role") === "menu" ? "menuitem" : "option";
    for (const { el } of collectNonSemanticRows(popup)) {
      if (seenCandidates.has(el)) continue;
      seenCandidates.add(el);
      fallbackRoles.set(el, rowRole);
      if (onScreen(el)) inPopupVisible.push(el);
      else inPopupHidden.push(el);
    }
  }

  const scrollContainer = popup ? findScrollableInPopup(popup) : null;
  if (scrollContainer && !inPopupVisible.some(el => containsDeep(scrollContainer, el)) && !inPopupHidden.some(el => containsDeep(scrollContainer, el))) {
    fallbackRoles.set(scrollContainer, popup.getAttribute("role") === "menu" ? "menu" : "listbox");
    inPopupVisible.unshift(scrollContainer);
  }

  const safeValueTypes = new Set(["time", "date", "datetime-local", "month", "week", "range", "color"]);
  const elements = [];
  const emittedNodes = [];
  let matched = 0;
  let nextOffset;
  for (const el of inPopupVisible.concat(inPopupHidden, inDialog, files, viewport, rest)) {
    const tag = el.tagName.toLowerCase();
    const isSelect = tag === "select";
    const selInfo = isSelect ? selectInfo(el) : null;
    const name = labelFor(el);
    if (search) {
      const nameHit = name.toLowerCase().includes(search);
      const selectHit = selInfo && (
        selInfo.selectedValue.toLowerCase().includes(search) ||
        selInfo.enabled.some(o => optLabel(o).toLowerCase().includes(search) || String(o.value || "").toLowerCase().includes(search))
      );
      if (!nameHit && !selectHit) continue;
    }
    if (matched++ < offset) continue;
    if (elements.length >= pageSize) {
      if (offset + pageSize <= maxOffset) nextOffset = offset + pageSize;
      break;
    }
    const inputType = tag === "input" ? (el.getAttribute("type") || "text").toLowerCase() : "";
    const ref = `@e${firstRef + elements.length}`;
    el.setAttribute("data-unswitch-ref", ref);
    const pwd = isPasswordInput(el);
    const fallbackRole = fallbackRoles.get(el);
    const role = (el.getAttribute("role") || fallbackRole || (tag === "a" ? "link" : tag === "button" ? "button" : tag === "select" ? "select" : tag === "textarea" ? "textbox" : inputType || tag)).toLowerCase();
    const form = closestDeep(el, "form");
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
    const inPopup = Boolean(popup && containsDeep(popup, el));
    let value = "";
    if (selInfo) {
      value = selInfo.selectedValue;
    } else if (tag === "input" && safeValueTypes.has(inputType)) {
      value = String(el.value || "").slice(0, 80);
    } else if (tag === "input" && readonly && !pwd && (role === "combobox" || el.hasAttribute("aria-haspopup"))) {
      value = String(el.value || "").slice(0, 80);
    }
    const checked = (tag === "input" && (inputType === "checkbox" || inputType === "radio") && el.checked === true) ||
      el.getAttribute("aria-checked") === "true";
    const selected = el.getAttribute("aria-selected") === "true" ||
      ((role === "option" || role === "tab" || role === "treeitem") &&
        (el.getAttribute("data-selected") === "true" || el.getAttribute("data-state") === "checked"));
    const expanded = el.getAttribute("aria-expanded") === "true";
    emittedNodes.push({ el, ref });
    elements.push({
      ref,
      ...(inPopup ? { inPopup: true } : {}),
      ...(dialog && containsDeep(dialog, el) ? { inDialog: true } : {}),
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
      ...(value ? { value } : {}),
      ...(selInfo ? { optionCount: selInfo.optionCount, options: selInfo.options } : {}),
      ...(checked ? { checked: true } : {}),
      ...(selected ? { selected: true } : {}),
      ...(expanded ? { expanded: true } : {}),
      ...(bounds ? { bounds } : {}),
    });
  }

  let popupScroll;
  if (scrollContainer) {
    const canScrollUp = scrollContainer.scrollTop > 2;
    const canScrollDown = scrollContainer.scrollTop + scrollContainer.clientHeight < scrollContainer.scrollHeight - 2;
    const canScrollLeft = scrollContainer.scrollLeft > 2;
    const canScrollRight = scrollContainer.scrollLeft + scrollContainer.clientWidth < scrollContainer.scrollWidth - 2;
    if (canScrollUp || canScrollDown || canScrollLeft || canScrollRight) {
      const targetItem = emittedNodes.find(item => containsDeep(scrollContainer, item.el));
      const bounds = rectOf(scrollContainer);
      if (targetItem || bounds) {
        popupScroll = {
          ...(targetItem ? { ref: targetItem.ref } : {}),
          canScrollUp,
          canScrollDown,
          canScrollLeft,
          canScrollRight,
          ...(bounds ? { bounds } : {}),
        };
      }
    }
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
    ...(popupScroll ? { popupScroll } : {}),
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
  const standardSelector = "a[href],button,input,textarea,select,summary,[role='button'],[role='link'],[role='tab'],[role='menuitem'],[role='menuitemradio'],[role='menuitemcheckbox'],[role='checkbox'],[role='radio'],[role='switch'],[role='combobox'],[role='textbox']";
  const captchaRe = /recaptcha|hcaptcha|turnstile|arkoselabs|captcha/i;

  const deepElementsFromPoint = (x, y) => {
    const out = [];
    const seen = new Set();
    const seenRoots = new Set();
    const visit = (root, depth) => {
      if (!root || seenRoots.has(root) || depth > 6 || out.length >= 10) return;
      seenRoots.add(root);
      if (typeof root.elementsFromPoint !== "function") return;
      for (const el of root.elementsFromPoint(x, y)) {
        if (out.length >= 10) break;
        if (el?.shadowRoot && el.shadowRoot.mode === "open") {
          visit(el.shadowRoot, depth + 1);
        }
        if (!seen.has(el) && out.length < 10) {
          seen.add(el);
          out.push(el);
        }
      }
    };
    visit(document, 0);
    return out;
  };

  return points.map(({ x, y }) => {
    const stack = deepElementsFromPoint(x, y).slice(0, 10);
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
