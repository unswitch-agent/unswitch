import assert from "node:assert/strict";
import { it } from "node:test";
import { JSDOM } from "jsdom";
import { collectBrowserSnapshot, inspectBrowserPoints } from "../packaging/browser-guest/browser-snapshot.mjs";

function withDom(html, fn, { width = 1280, height = 800 } = {}) {
  const dom = new JSDOM(`<!doctype html><html><body>${html}</body></html>`, { url: "https://portal.example.test/schedule" });
  Object.defineProperty(dom.window.HTMLElement.prototype, "innerText", {
    configurable: true,
    get() { return this.textContent ?? ""; },
  });
  const prev = {
    window: globalThis.window,
    document: globalThis.document,
    getComputedStyle: globalThis.getComputedStyle,
    innerWidth: globalThis.innerWidth,
    innerHeight: globalThis.innerHeight,
  };
  Object.assign(globalThis, {
    window: dom.window,
    document: dom.window.document,
    getComputedStyle: dom.window.getComputedStyle.bind(dom.window),
    innerWidth: width,
    innerHeight: height,
  });
  const rect = (x, y, w, h) => ({
    x, y, left: x, top: y, right: x + w, bottom: y + h, width: w, height: h, toJSON() { return this; },
  });
  const setRect = (el, x, y, w, h) => {
    el.getBoundingClientRect = () => rect(x, y, w, h);
  };
  try {
    return fn({ dom, document: dom.window.document, setRect });
  } finally {
    Object.assign(globalThis, prev);
    dom.window.close();
  }
}

it("exposes native <select> role, selected value, bounded preview, and option query matching without innerText dumps", () => {
  const opts = [];
  for (let i = 0; i < 96; i++) {
    const hh24 = Math.floor(i / 4);
    const mm = String((i % 4) * 15).padStart(2, "0");
    const mer = hh24 >= 12 ? "pm" : "am";
    const hh12 = hh24 % 12 || 12;
    const label = `${hh12}:${mm}${mer}`;
    const selected = label === "9:00am" ? " selected" : "";
    opts.push(`<option value="${String(hh24).padStart(2, "0")}:${mm}"${selected}>${label}</option>`);
  }
  withDom(
    `<label for="start">Start time</label><select id="start">${opts.join("")}</select>
     <select id="unlabeled" name="tz"><option>Eastern Time</option><option selected>Pacific Time</option></select>`,
    ({ document, setRect }) => {
      setRect(document.getElementById("start"), 100, 100, 160, 36);
      setRect(document.getElementById("unlabeled"), 100, 160, 220, 36);
      const snap = collectBrowserSnapshot({});
      const start = snap.elements.find(e => e.name === "Start time");
      assert.ok(start);
      assert.equal(start.tag, "select");
      assert.equal(start.role, "select");
      assert.equal(start.value, "9:00am");
      assert.equal(start.optionCount, 96);
      assert.ok(start.options.length <= 24);
      assert.ok(start.options.includes("9:00am"));
      assert.ok(start.options.includes("…"));

      const unl = snap.elements.find(e => e.tag === "select" && e.name !== "Start time");
      assert.ok(unl);
      assert.equal(unl.name, "Pacific Time");
      assert.doesNotMatch(unl.name, /Eastern Time/);

      const qSnap = collectBrowserSnapshot({ query: "5:00pm" });
      assert.equal(qSnap.elements.length, 1);
      assert.equal(qSnap.elements[0].name, "Start time");
      assert.ok(qSnap.elements[0].options.includes("5:00pm"));
      assert.ok(qSnap.elements[0].options.length <= 20);
    },
  );
});

it("includes opacity:0 overlaid <select> facades and ignores 1x1 aria-hidden sync selects", () => {
  withDom(
    `<div style="position:relative">
       <span>Time zone</span>
       <select id="overlay" aria-label="Time zone" style="opacity:0;position:absolute;inset:0">
         <option selected>Pacific Time</option><option>Eastern Time</option>
       </select>
     </div>
     <select id="radix-sync" aria-hidden="true" tabindex="-1" style="opacity:0"><option>Hidden</option></select>`,
    ({ document, setRect }) => {
      setRect(document.getElementById("overlay"), 100, 100, 200, 40);
      setRect(document.getElementById("radix-sync"), 100, 100, 1, 1);
      const snap = collectBrowserSnapshot({});
      assert.ok(snap.elements.some(e => e.tag === "select" && e.name === "Time zone"));
      assert.ok(!snap.elements.some(e => e.value === "Hidden" || e.options?.includes("Hidden")));
    },
  );
});

it("prioritizes open ARIA menus/listboxes and discovers menuitemradio/menuitemcheckbox/tabindex=-1 items", () => {
  withDom(
    `<button id="bg">Background Button</button>
     <button id="trig" aria-haspopup="menu" aria-expanded="true" aria-controls="menu-pop">Options</button>
     <div id="menu-pop" role="menu">
       <div role="menuitemradio" aria-checked="true" tabindex="-1">Pacific</div>
       <div role="menuitemcheckbox" aria-checked="false" tabindex="-1">Weekdays</div>
     </div>`,
    ({ document, setRect }) => {
      setRect(document.getElementById("bg"), 10, 10, 120, 32);
      setRect(document.getElementById("trig"), 10, 60, 120, 32);
      setRect(document.getElementById("menu-pop"), 10, 100, 180, 96);
      const [r1, r2] = document.querySelectorAll("#menu-pop > div");
      setRect(r1, 12, 102, 176, 36);
      setRect(r2, 12, 140, 176, 36);
      const snap = collectBrowserSnapshot({});
      assert.equal(snap.elements[0].name, "Pacific");
      assert.equal(snap.elements[0].role, "menuitemradio");
      assert.equal(snap.elements[0].inPopup, true);
      assert.equal(snap.elements[0].checked, true);
      assert.equal(snap.elements[1].name, "Weekdays");
      assert.equal(snap.elements[1].role, "menuitemcheckbox");
      assert.equal(snap.elements[1].inPopup, true);
      const trig = snap.elements.find(e => e.name === "Options");
      assert.equal(trig.expanded, true);
    },
  );
});

it("detects floating non-ARIA scrollable dropdown menus and emits popupScroll metadata", () => {
  withDom(
    `<button id="bg">Behind</button>
     <div id="drop" style="position:fixed;overflow-y:auto;z-index:20;box-shadow:0 4px 12px rgba(0,0,0,0.2)">
       <div style="cursor:pointer">9:00am</div>
       <div style="cursor:pointer">9:15am</div>
       <div style="cursor:pointer">9:30am</div>
       <div style="cursor:pointer">9:45am</div>
     </div>`,
    ({ document, setRect }) => {
      setRect(document.getElementById("bg"), 10, 10, 100, 32);
      const drop = document.getElementById("drop");
      setRect(drop, 200, 120, 160, 180);
      Object.defineProperty(drop, "scrollHeight", { value: 800, configurable: true });
      Object.defineProperty(drop, "clientHeight", { value: 180, configurable: true });
      Object.defineProperty(drop, "scrollTop", { value: 0, configurable: true });
      const rows = drop.querySelectorAll("div");
      rows.forEach((row, i) => setRect(row, 202, 122 + i * 32, 156, 32));
      const snap = collectBrowserSnapshot({});
      assert.equal(snap.elements[0].name, "9:00am");
      assert.equal(snap.elements[0].role, "option");
      assert.equal(snap.elements[0].inPopup, true);
      assert.ok(snap.popupScroll);
      assert.equal(snap.popupScroll.ref, snap.elements[0].ref);
      assert.equal(snap.popupScroll.canScrollUp, false);
      assert.equal(snap.popupScroll.canScrollDown, true);
    },
  );
});

it("exposes values only for safe picker inputs and readonly comboboxes, never editable text or passwords", () => {
  withDom(
    `<input id="t" type="time" aria-label="Meeting time" value="14:30">
     <input id="cb" type="text" role="combobox" readonly aria-label="Zone" value="Pacific Time">
     <input id="txt" type="text" aria-label="Secret note" value="super-secret-value">
     <input id="pw" type="password" aria-label="Account password" value="hunter2">`,
    ({ document, setRect }) => {
      ["t", "cb", "txt", "pw"].forEach((id, i) => setRect(document.getElementById(id), 10, 20 + i * 40, 160, 32));
      const snap = collectBrowserSnapshot({});
      assert.equal(snap.elements.find(e => e.name === "Meeting time")?.value, "14:30");
      assert.equal(snap.elements.find(e => e.name === "Zone")?.value, "Pacific Time");
      assert.equal(snap.elements.find(e => e.name === "Secret note")?.value, undefined);
      assert.equal(snap.elements.find(e => e.name === "Account password")?.value, undefined);

      const secretSearch = collectBrowserSnapshot({ query: "super-secret" });
      assert.equal(secretSearch.elements.length, 0);
      const pwSearch = collectBrowserSnapshot({ query: "hunter2" });
      assert.equal(pwSearch.elements.length, 0);
    },
  );
});

it("discovers controls inside open shadow roots in collectBrowserSnapshot and inspectBrowserPoints", () => {
  withDom(`<div id="host"></div>`, ({ document, setRect }) => {
    const host = document.getElementById("host");
    setRect(host, 50, 50, 200, 60);
    const sr = host.attachShadow({ mode: "open" });
    sr.innerHTML = `<div role="menuitemradio" aria-checked="true">Shadow Choice</div>`;
    const item = sr.querySelector("div");
    setRect(item, 60, 60, 160, 36);
    const snap = collectBrowserSnapshot({});
    assert.ok(snap.elements.some(e => e.name === "Shadow Choice" && e.role === "menuitemradio" && e.checked === true));

    document.elementsFromPoint = () => [host];
    sr.elementsFromPoint = () => [item];
    const [hit] = inspectBrowserPoints({ points: [{ x: 80, y: 70 }] });
    assert.equal(hit.role, "menuitemradio");
    assert.equal(hit.name, "Shadow Choice");
    assert.equal(hit.isStandardControl, true);
  });
});
