import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { JSDOM } from "jsdom";
import { act, createElement as el } from "react";
import { assessLocalModelFit, LOCAL_LLM_CATALOG } from "../shared/local-llm.ts";

const GiB = 1024 ** 3;

function setupDom() {
  const { window } = new JSDOM('<div id="root"></div>', { url: "http://localhost", pretendToBeVisual: true });
  for (const key of [
    "window", "document", "Element", "DocumentFragment", "HTMLElement", "Node", "NodeFilter",
    "MutationObserver", "CustomEvent", "Event", "getComputedStyle",
    "requestAnimationFrame", "cancelAnimationFrame", "localStorage",
  ]) {
    Object.defineProperty(globalThis, key, { configurable: true, value: window[key] });
  }
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  return window;
}

function makeHw(ramGb, accelerator = "metal", freeDiskGb = 200) {
  return {
    platform: "darwin",
    arch: "arm64",
    cpuModel: accelerator === "metal" ? "Apple M5" : "Intel x64",
    cpuCores: 10,
    totalRamBytes: ramGb * GiB,
    freeRamBytes: Math.floor(ramGb * 0.6 * GiB),
    freeDiskBytes: freeDiskGb * GiB,
    accelerator,
    gpuName: accelerator === "metal" ? "Apple M5" : undefined,
    unifiedMemory: accelerator === "metal",
  };
}

function makeStatus(hw, downloadedIds = []) {
  return {
    binaryAvailable: true,
    binaryPath: "/usr/local/bin/llama-server",
    hardware: hw,
    models: LOCAL_LLM_CATALOG.map((spec) => {
      const downloaded = downloadedIds.includes(spec.id);
      return {
        spec,
        downloaded,
        downloading: false,
        downloadedBytes: downloaded ? spec.size : 0,
        active: false,
        fit: assessLocalModelFit(spec, hw, { downloaded }),
      };
    }),
  };
}

describe("LocalModelSetup hardware recommendations UI", () => {
  it("orders realistic matches first, avoids duplicate pills, localizes EN/pt-BR, and works across desktop & mobile widths", async (t) => {
    const window = setupDom();
    const { createRoot } = await import("react-dom/client");
    const { api } = await import("../src/lib/api.ts");
    const { useApp } = await import("../src/lib/store.ts");
    const { LocalModelSetup } = await import("../src/features/models/LocalModelSetup.tsx");

    const prevSettings = useApp.getState().settings;
    let currentStatus = makeStatus(makeHw(32, "metal"));
    const downloadedCalls = [];

    const statusSpy = t.mock.method(api, "localLlmStatus", async () => currentStatus);
    const dlSpy = t.mock.method(api, "localLlmDownload", async (modelId) => {
      downloadedCalls.push(modelId);
      return currentStatus;
    });

    const root = createRoot(document.querySelector("#root"));
    t.after(async () => {
      await act(async () => root.unmount());
      useApp.setState({ settings: prevSettings });
      statusSpy.mock.restore();
      dlSpy.mock.restore();
      window.close();
    });

    const renderScenario = async (hw, locale = "en", width = 1280) => {
      currentStatus = makeStatus(hw);
      window.innerWidth = width;
      await act(async () => {
        useApp.setState((s) => ({ settings: { ...s.settings, locale, defaultModel: null } }));
        root.render(el(LocalModelSetup, { key: `${locale}-${width}-${hw.totalRamBytes}-${hw.accelerator}-${hw.unusedGpu?.reason}`, onDone: () => {} }));
        await Promise.resolve();
        await Promise.resolve();
      });
      return [...document.querySelectorAll("li[data-model-id]")];
    };

    // 1. 32 GB Metal (EN) at desktop & mobile: 30B-A3B is first, Best for this device pill without duplicate Fits well
    for (const width of [1280, 375]) {
      const items32 = await renderScenario(makeHw(32, "metal"), "en", width);
      assert.equal(items32[0]?.getAttribute("data-model-id"), "qwen3-30b-a3b", `30B must appear first at width ${width}`);
      assert.match(document.body.textContent ?? "", /Best match: Qwen 3 30B-A3B MoE \(Q4_K_M\)\. Handles multi-step apps and tools locally\./);
      const firstText = items32[0].textContent ?? "";
      assert.ok(firstText.includes("Best for this device"));
      assert.equal(firstText.includes("Fits well"), false, "Best match card with recommended fit must not show duplicate Fits well badge");
      assert.equal(items32.slice(1).some((li) => (li.textContent ?? "").includes("Fits well")), true);
    }

    const firstDownloadBtn = [...document.querySelectorAll("li[data-model-id='qwen3-30b-a3b'] button")].find((b) =>
      b.textContent?.includes("Download"),
    );
    assert.ok(firstDownloadBtn);
    await act(async () => {
      firstDownloadBtn.click();
      await Promise.resolve();
    });
    assert.deepEqual(downloadedCalls, ["qwen3-30b-a3b"]);

    // 2. 8 GB Metal (EN): 4B is first with light guidance; 30B sits at bottom with disabled button
    const items8 = await renderScenario(makeHw(8, "metal"), "en", 375);
    assert.equal(items8[0]?.getAttribute("data-model-id"), "qwen3.5-4b");
    assert.match(document.body.textContent ?? "", /Best match: Qwen 3\.5 4B \(Q4_K_M\)\. Best for simple offline chat; use a cloud model for complex tasks\./);
    assert.deepEqual(
      items8.slice(-1).map((li) => li.getAttribute("data-model-id")),
      ["qwen3-30b-a3b"],
    );
    for (const oversizedLi of items8.slice(-1)) {
      const btn = oversizedLi.querySelector("button");
      assert.equal(btn?.disabled, true);
    }

    // 3. 16 GB CPU-only (pt-BR): 4B is first with both "Melhor para este dispositivo" and "Ajustado"
    const itemsCpu = await renderScenario(makeHw(16, "cpu"), "pt-BR", 375);
    assert.equal(itemsCpu[0]?.getAttribute("data-model-id"), "qwen3.5-4b");
    assert.match(document.body.textContent ?? "", /rodam no processador\. Qwen 3\.5 4B \(Q4_K_M\) é a opção mais prática/);
    assert.match(document.body.textContent ?? "", /Somente CPU/);
    assert.ok((itemsCpu[0].textContent ?? "").includes("Melhor para este dispositivo"));
    assert.ok((itemsCpu[0].textContent ?? "").includes("Ajustado"));

    // A card the runner cannot use is still named, so nobody thinks it was missed.
    const name = "NVIDIA GeForce RTX 4070 Laptop GPU";
    for (const [reason, locale, message] of [
      ["setup", "en", /\(not used\).*run Unswitch setup again/],
      ["old", "en", /\(not used\).*need a GTX 16, RTX 20 or newer card and NVIDIA driver 580/],
      ["failed", "en", /\(not used\).*did not start, so local models use the processor/],
      ["unsupported", "en", /\(not used\).*cannot use this graphics card yet/],
      ["setup", "pt-BR", /\(não usada\).*execute a instalação do Unswitch novamente/],
      ["failed", "bg", /\(не се използва\).*не стартира, затова локалните модели използват процесора/],
    ]) {
      await renderScenario({ ...makeHw(24, "cpu"), unusedGpu: { name, reason } }, locale, 375);
      const shown = document.body.textContent ?? "";
      assert.ok(shown.includes(name), reason);
      assert.match(shown, message);
    }
    // In use, it is named with its memory, and nothing explains it away.
    await renderScenario({ ...makeHw(32, "cuda"), gpuName: name, gpuDevice: "CUDA0", vramBytes: 8 * GiB }, "en", 375);
    assert.match(document.body.textContent ?? "", /CUDA · NVIDIA GeForce RTX 4070 Laptop GPU \(8\.0 GB VRAM\)/);
    assert.doesNotMatch(document.body.textContent ?? "", /not used|graphics card/);

    // 4. 4 GB RAM (EN): shows unsupported warning and disables all download buttons
    const items4 = await renderScenario(makeHw(4, "metal"), "en", 375);
    assert.match(document.body.textContent ?? "", /Not enough memory or free disk space for local models\. Use a cloud provider like OpenRouter instead\./);
    for (const li of items4) {
      const btn = li.querySelector("button");
      assert.equal(btn?.disabled, true);
    }
  });

  it("ignores a status that was asked for before a cancel, and does nothing after the person went back", async (t) => {
    const window = setupDom();
    const { createRoot } = await import("react-dom/client");
    const { api } = await import("../src/lib/api.ts");
    const { useApp } = await import("../src/lib/store.ts");
    const { LocalModelSetup } = await import("../src/features/models/LocalModelSetup.tsx");
    const root = createRoot(document.querySelector("#root"));
    t.after(async () => {
      await act(async () => root.unmount());
      window.close();
    });
    const id = "qwen3.5-4b", hw = makeHw(32);
    const downloading = makeStatus(hw);
    downloading.models = downloading.models.map((m) => (m.spec.id === id ? { ...m, downloading: true, downloadedBytes: 1_000 } : m));
    const answers = [];
    t.mock.method(api, "localLlmStatus", () => {
      const answer = Promise.withResolvers();
      answers.push(answer);
      return answer.promise;
    });
    t.mock.method(api, "providers", async () => []);
    t.mock.method(api, "localLlmCancel", async () => makeStatus(hw));
    const done = [];
    useApp.setState((s) => ({ settings: { ...s.settings, locale: "en", defaultModel: null } }));
    await act(async () => root.render(el(LocalModelSetup, { onDone: (model) => done.push(model) })));
    await act(async () => answers[0].resolve(downloading));
    const button = (name) => [...document.querySelectorAll(`li[data-model-id="${id}"] button`)].find((b) => b.textContent.trim().startsWith(name));
    await act(async () => [...document.querySelectorAll("button")].find((b) => b.textContent === "Re-check").click());
    const late = answers.at(-1);
    await act(async () => button("Cancel").click());
    assert.ok(button("Download"));
    await act(async () => late.resolve(downloading));
    assert.ok(button("Download"), "the cancel stays on screen");
    assert.equal(button("Cancel"), undefined);
    // A status asked for afterwards counts again.
    await act(async () => [...document.querySelectorAll("button")].find((b) => b.textContent === "Re-check").click());
    await act(async () => answers.at(-1).resolve(makeStatus(hw, [id])));
    assert.equal(button("Download"), undefined);

    const verified = Promise.withResolvers();
    t.mock.method(api, "verify", () => verified.promise);
    await act(async () => button("Use").click());
    await act(async () => root.render(null));
    await act(async () => verified.resolve({ result: { ok: true, model: { provider: "local", id, name: "Local" } }, providers: [] }));
    assert.deepEqual(done, []);
  });
});
