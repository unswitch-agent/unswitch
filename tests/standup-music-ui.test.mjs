// Desktop (1280px) & narrow mobile (360px), en & pt-BR UI tests for Standup Comedy,
// Music Generator shared ElevenLabs settings panels, and multi-format audio ArtifactPanel transcripts.

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { JSDOM } from "jsdom";
import { act, createElement as el } from "react";
import { Hono } from "hono";
import { registerBuiltInPlugins } from "../plugins/index.ts";
import { musicPlugin } from "../plugins/music/server.ts";
import { standupPlugin } from "../plugins/standup/server.ts";
import { listExtensions, pluginContextFor, setExtensionEnabledAsync } from "../server/core/plugins.ts";
import { LOCAL_USER, resetUser, user } from "../server/store/db.ts";
import { DISCLOSURE_TRUST_OWNERS } from "../shared/consent-registry.ts";
import { clearElevenLabsCache, deleteElevenLabsKey } from "../server/voice/elevenlabs.ts";
import { voiceRoutes } from "../server/voice/index.ts";
import { startTestBroker } from "./helpers/broker-harness.ts";

const KEY_UI = "demo-eleven-ui-key-0001";

function setupDom() {
  const { window } = new JSDOM('<div id="root"></div>', { url: "http://localhost/skills", pretendToBeVisual: true });
  for (const key of [
    "window", "document", "Element", "DocumentFragment", "HTMLElement", "HTMLFormElement", "HTMLInputElement",
    "HTMLSelectElement", "HTMLButtonElement", "Node", "NodeFilter", "MutationObserver", "CustomEvent", "Event",
    "getComputedStyle", "requestAnimationFrame", "cancelAnimationFrame", "localStorage",
  ]) {
    if (window[key] !== undefined) {
      Object.defineProperty(globalThis, key, { configurable: true, value: window[key] });
    }
  }
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  return window;
}

describe("Standup Comedy & Music Generator shared ElevenLabs UI and ArtifactPanel rendering", () => {
  it("shows missing-key setup with Voice link, then immediately reflects shared Voice key across both panels (en/pt-BR, desktop/mobile)", async (t) => {
    const window = setupDom();
    const { createRoot } = await import("react-dom/client");
    const { MemoryRouter, useLocation } = await import("react-router");
    const { Tooltip } = await import("radix-ui");
    const { useApp } = await import("../src/lib/store.ts");
    const { PluginSettingsSlot } = await import("../src/lib/pluginUi.tsx");
    const { ArtifactPanel } = await import("../src/features/chat/ArtifactPanel.tsx");
    await import("../plugins/standup/client.tsx");
    await import("../plugins/music/client.tsx");

    registerBuiltInPlugins();
    resetUser(LOCAL_USER);
    clearElevenLabsCache({ forgetKey: true });

    const broker = startTestBroker({
      providerFetch: async (input) => {
        const url = String(input);
        if (url.endsWith("/voices")) {
          return new Response(
            JSON.stringify({
              voices: [
                { voice_id: "g7LVvkPWALzPxOQbF6OE", name: "Jade", category: "premade" },
                { voice_id: "6WwXjDDEMyNmFG95zycZ", name: "Eldrin", category: "premade" },
              ],
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        return new Response("ok", { status: 200 });
      },
    });
    t.after(async () => {
      await deleteElevenLabsKey(LOCAL_USER).catch(() => undefined);
      broker.close();
    });

    await setExtensionEnabledAsync(LOCAL_USER, "standup", true);
    await setExtensionEnabledAsync(LOCAL_USER, "music", true);

    const apiApp = new Hono();
    apiApp.route("/api/voice", voiceRoutes);
    apiApp.route("/api/plugins/standup", standupPlugin.routes({ contextFor: (u) => pluginContextFor(u, "standup") }));
    apiApp.route("/api/plugins/music", musicPlugin.routes({ contextFor: (u) => pluginContextFor(u, "music") }));

    const origFetch = globalThis.fetch;
    globalThis.fetch = async (input, init) => {
      const rawUrl = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      const u = new URL(rawUrl, "http://localhost");
      return apiApp.request(u.pathname + u.search, init);
    };
    t.after(() => {
      globalThis.fetch = origFetch;
    });

    const syncStore = (locale = "en") => {
      useApp.setState({
        plugins: listExtensions(LOCAL_USER),
        settings: { ...useApp.getState().settings, locale },
      });
    };
    syncStore("en");

    let currentPath = "";
    function LocationProbe() {
      const loc = useLocation();
      currentPath = `${loc.pathname}${loc.search}`;
      return null;
    }

    const container = window.document.getElementById("root");
    const root = createRoot(container);
    const flush = async () => {
      for (let i = 0; i < 6; i++) {
        await act(async () => {
          await new Promise((r) => setTimeout(r, 15));
        });
      }
    };

    const renderPanels = async (width, locale) => {
      Object.defineProperty(window, "innerWidth", { configurable: true, value: width });
      await act(async () => {
        syncStore(locale);
        root.render(
          el(
            MemoryRouter,
            { initialEntries: ["/skills"] },
            el(LocationProbe),
            el(PluginSettingsSlot, { pluginId: "standup" }),
            el(PluginSettingsSlot, { pluginId: "music" }),
          ),
        );
      });
      await flush();
    };

    // 1. Before saving a key: both panels show missing-key banner + Voice shortcut + paid plan note for Music
    await renderPanels(360, "en");
    assert.match(container.textContent ?? "", /Uses the shared ElevenLabs key from Settings → Voice/);
    assert.match(container.textContent ?? "", /Requires a paid ElevenLabs plan/);
    const openVoiceBtn = [...container.querySelectorAll("button")].find((b) => /Open Voice settings/.test(b.textContent ?? ""));
    assert.ok(openVoiceBtn, "expected Open Voice settings shortcut button");
    await act(async () => {
      openVoiceBtn.click();
    });
    assert.equal(currentPath, "/settings?section=voice");

    // 2. Save ElevenLabs key ONCE via Voice settings -> both panels immediately show connected (no key form!)
    const voiceRes = await voiceRoutes.request("/settings", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ provider: "elevenlabs", apiKey: KEY_UI }),
    });
    assert.equal(voiceRes.status, 200);

    await renderPanels(1280, "en");
    assert.equal(container.querySelectorAll('input[placeholder="sk_…"]').length, 0, "connected panels must not ask for key again");
    assert.match(container.textContent ?? "", /ElevenLabs is connected, key ending/);
    assert.match(container.textContent ?? "", /Comedian voice/);
    assert.match(container.textContent ?? "", /Manage in Voice/);

    // 3. Portuguese locale renders cleanly on narrow phone width (360px)
    await renderPanels(360, "pt-BR");
    assert.match(container.textContent ?? "", /ElevenLabs conectada/);
    assert.match(container.textContent ?? "", /Voz do comediante/);
    assert.match(container.textContent ?? "", /Gerenciar em Voz/);
    assert.match(container.textContent ?? "", /Requer um plano pago da ElevenLabs/);

    const controls = container.querySelectorAll(`[data-consent-control="${DISCLOSURE_TRUST_OWNERS.plugin.settingsUiControlId}"]`);
    assert.equal(controls.length, 2);
    for (const [index, id] of ["standup", "music"].entries()) {
      const control = controls[index];
      await act(async () => control.querySelector('[role="radio"][value="trust"]').click());
      assert.equal(user(LOCAL_USER).pluginSettings[id]?.disclosurePolicy, "trust");
      await act(async () => control.querySelector('[role="radio"][value="ask"]').click());
      assert.equal(user(LOCAL_USER).pluginSettings[id]?.disclosurePolicy, undefined);
    }

    // 4. ArtifactPanel renders speakerless standup paragraphs AND section-labeled music lyrics cleanly
    await act(async () => {
      useApp.setState({
        artifactId: "art_music_ui",
        artifacts: [
          {
            id: "art_music_ui",
            chatId: "c1",
            kind: "audio",
            title: "Study Bossa",
            createdAt: Date.now(),
            audio: {
              seconds: 120,
              bytes: 1_920_000,
              format: "mp3",
              voice: "elevenlabs",
              transcript: [
                { speaker: "Style", text: "Warm bossa nova with nylon guitar." },
                { speaker: "Pre-Chorus", text: "Hold the rhythm\nKeep it clear" },
                { speaker: "", text: "Unlabeled standup line." },
              ],
            },
          },
        ],
      });
      root.render(el(Tooltip.Provider, null, el(MemoryRouter, null, el(ArtifactPanel))));
    });
    await flush();
    assert.match(container.textContent ?? "", /Study Bossa/);
    assert.match(container.textContent ?? "", /Pre-Chorus/);
    assert.match(container.textContent ?? "", /Hold the rhythm/);
    assert.match(container.textContent ?? "", /Unlabeled standup line\./);

    await act(async () => {
      root.unmount();
    });
  });
});
