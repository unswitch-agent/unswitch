import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { JSDOM } from "jsdom";
import { act, createElement } from "react";
import { SUPPORTED_LOCALES } from "../shared/brand.ts";
import { CONSENT_REGISTRY } from "../shared/consent-registry.ts";
import { approvalServiceName } from "../src/features/chat/approvalCopy.ts";
import { resolveApprovalPresentation } from "../src/features/chat/approvalPresentation.ts";
import { CONSENT_UI_OWNERS } from "../src/features/connections/consentControls.ts";
import { t } from "../src/lib/i18n.ts";

describe("Frontend consent UI owners and localized approval presentation parity", () => {
  it("keeps CONSENT_UI_OWNERS in exact 1:1 parity with CONSENT_REGISTRY", () => {
    const serverKinds = Object.keys(CONSENT_REGISTRY).sort();
    const uiKinds = Object.keys(CONSENT_UI_OWNERS).sort();
    assert.deepEqual(uiKinds, serverKinds);

    for (const kind of serverKinds) {
      assert.equal(
        CONSENT_UI_OWNERS[kind].controlId,
        CONSENT_REGISTRY[kind].settingsUiControlId,
        `UI controlId mismatch for ${kind}`,
      );
    }
  });

  it("renders all provided RememberOffer variants via resolveApprovalPresentation across en and pt-BR", () => {
    const samples = {
      standing: {
        type: "approval",
        id: "p-standing",
        app: "gmail",
        kind: "send",
        title: "Send email",
        fields: [],
        canAlways: true,
        status: "pending",
        remember: { kind: "standing", app: "gmail" },
      },
      sensitive: {
        type: "approval",
        id: "p-sensitive",
        app: "gmail",
        kind: "send",
        title: "Send sensitive email",
        fields: [],
        canAlways: true,
        status: "pending",
        remember: {
          kind: "sensitive",
          app: "gmail",
          scopes: [{ effect: "sendMail", target: "alice@example.test" }],
        },
      },
      "disclosure-trust": {
        type: "approval",
        id: "p-disclosure",
        app: "gmail",
        kind: "read",
        reason: "read-disclosure",
        title: "Trust disclosure",
        fields: [],
        canAlways: true,
        status: "pending",
        remember: {
          kind: "disclosure-trust",
          target: { kind: "connection", app: "gmail", label: "Gmail" },
        },
      },
      "browser-site": {
        type: "approval", id: "p-site", app: "browser", kind: "send", title: "Enter text",
        fields: [], canAlways: true, status: "pending",
        remember: { kind: "browser-site", site: { origin: "https://portal.example.test", permission: "typing" } },
      },
      "web-scope": {
        type: "approval",
        id: "p-web",
        app: "web",
        kind: "read",
        title: "Open page",
        fields: [],
        canAlways: true,
        status: "pending",
        remember: {
          kind: "web-scope",
          primary: { kind: "page", value: "https://example.com/a" },
          alternatives: [{ kind: "domain", value: "https://example.com" }],
        },
      },
      "folder-write": {
        type: "approval",
        id: "p-folder",
        app: "local-files",
        kind: "write",
        title: "Update folder",
        fields: [],
        canAlways: true,
        status: "pending",
        remember: { kind: "folder-write", path: "/tmp/docs", scheduled: false },
      },
      "other-app-chat": {
        type: "approval",
        id: "p-other",
        app: "composio",
        kind: "read",
        title: "Use custom app",
        fields: [],
        canAlways: true,
        status: "pending",
        remember: {
          kind: "other-app-chat",
          target: { kind: "other-app", id: "linear", label: "Linear" },
        },
      },
      "model-disclosure": {
        type: "approval",
        id: "p-model",
        app: "model-provider",
        kind: "share",
        title: "Send private context to model",
        fields: [],
        canAlways: true,
        status: "pending",
        remember: { kind: "model-disclosure", scope: "sensitive" },
      },
    };

    for (const loc of SUPPORTED_LOCALES) {
      const translate = (key, vars) => t(key, vars, loc.code);
      for (const [expectedKind, part] of Object.entries(samples)) {
        const pres = resolveApprovalPresentation(part, undefined, translate);
        assert.equal(pres.hasRememberOption, true, `${expectedKind} in ${loc.code}`);
        assert.equal(pres.rememberOffer?.kind, expectedKind, `${expectedKind} in ${loc.code}`);
        assert.ok(pres.yesLabel.trim().length > 0, `Empty yesLabel for ${expectedKind} in ${loc.code}`);
        assert.ok(pres.noLabel.trim().length > 0, `Empty noLabel for ${expectedKind} in ${loc.code}`);
        assert.ok(pres.serviceName.trim().length > 0, `Empty serviceName for ${expectedKind} in ${loc.code}`);
        assert.ok(
          pres.showPermissionChoice || Boolean(pres.secondaryAlwaysButtonLabel?.trim()),
          `Expected permission control or secondary always button for ${expectedKind} in ${loc.code}`,
        );
      }
    }
  });

  it("provides localized non-empty service names for every non-connection SourceId", () => {
    const nonConnectionSources = [
      "model-provider",
      "local-files",
      "notes",
      "schedules",
      "desktop",
      "web",
      "mcp",
      "memory",
      "garmin",
      "oura",
      "podcast",
      "composio",
    ];

    for (const loc of SUPPORTED_LOCALES) {
      const translate = (key, vars) => t(key, vars, loc.code);
      for (const source of nonConnectionSources) {
        const part = {
          type: "approval",
          id: `svc-${source}`,
          app: source,
          kind: "read",
          title: "Test service",
          fields: [],
          status: "pending",
        };
        const label = approvalServiceName(part, undefined, translate).trim();
        assert.ok(label.length > 0, `Empty service label for ${source} in ${loc.code}`);
        assert.equal(label.includes("parts.approval."), false, `Raw key leaked for ${source} in ${loc.code}`);
      }
    }
  });
});

describe("a permission card that takes the place of another", () => {
  it("does not take the second half of a double click as its answer", async t => {
    const { window } = new JSDOM('<main id="root"></main>', { url: "http://localhost/", pretendToBeVisual: true });
    const keys = ["window", "document", "EventTarget", "Element", "HTMLElement", "HTMLInputElement", "Node", "Event", "localStorage", "IS_REACT_ACT_ENVIRONMENT"];
    const before = keys.map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]);
    for (const key of keys) Object.defineProperty(globalThis, key, { configurable: true, value: window[key] ?? true });
    const { createRoot } = await import("react-dom/client");
    const { PendingPermission } = await import("../src/features/chat/DispatchPermissions.tsx");
    const { api } = await import("../src/lib/api.ts");
    const { useApp } = await import("../src/lib/store.ts");
    const root = createRoot(window.document.getElementById("root"));
    t.after(async () => {
      await act(async () => root.unmount());
      useApp.setState({ pendingPermission: null });
      window.close();
      for (const [key, was] of before) if (was) Object.defineProperty(globalThis, key, was); else delete globalThis[key];
    });
    let now = 10_000;
    t.mock.method(performance, "now", () => now);
    const permission = id => ({ id, provider: "fixture", purpose: "Conversation", category: "conversation text", model: "fixture/" + id });
    const decided = [];
    t.mock.method(api, "decideDispatch", async ({ id }, choice) => {
      decided.push([id, choice]);
      useApp.setState({ pendingPermission: id === "first" ? permission("second") : null });
      return { ok: true };
    });
    useApp.setState({ pendingPermission: permission("first") });
    await act(async () => root.render(createElement(PendingPermission)));
    const press = name => act(async () => [...window.document.querySelectorAll("button")].find(b => b.textContent === name).click());
    await press("Allow just this once");
    assert.match(window.document.body.textContent, /fixture\/second/);
    now += 300;
    await press("Allow just this once");
    await press("Deny");
    assert.deepEqual(decided, [["first", "once"]]);
    now += 700;
    await press("Deny");
    assert.deepEqual(decided, [["first", "once"], ["second", "deny"]]);
  });
});
