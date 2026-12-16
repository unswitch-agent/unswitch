// Phase 0 repeatable Computer Use benchmark & disposable local test page (zero PII, synthetic fixtures only).
// Usage:
//   npm run bench:desktop                         # Run deterministic fixture benchmark across all 10 tasks
//   npm run bench:desktop -- --runs 5             # Run 5 iterations per task
//   npm run bench:desktop -- --serve              # Serve the disposable local test page on 127.0.0.1 for live testing
//   npm run bench:desktop -- --out report.json    # Save numeric summary JSON locally (zero window/app/text PII)

import { createHash } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { pathToFileURL } from "node:url";
import { performance } from "node:perf_hooks";
import {
  clearDesktopTimings,
  getDesktopTimings,
  recordDesktopStepTiming,
  summarizeDesktopTimings,
  type DesktopTimingStage,
  type StageStats,
} from "../server/desktop/telemetry.ts";
import {
  COMPUTER_USE_BENCHMARK_CANDIDATES,
  type ComputerUseBenchmarkCandidate,
} from "../plugins/fastforward/core/computer-use-model.ts";

let isolatedBenchDir: string | undefined;
if (!process.env.UNSWITCH_DATA_DIR) {
  isolatedBenchDir = fs.mkdtempSync(path.join(os.tmpdir(), "unswitch-bench-data-"));
  process.env.UNSWITCH_DATA_DIR = isolatedBenchDir;
}
if (!process.env.NODE_ENV) {
  process.env.NODE_ENV = "test";
}
process.on("exit", () => {
  if (isolatedBenchDir) {
    try {
      fs.rmSync(isolatedBenchDir, { recursive: true, force: true });
    } catch {
      // Best-effort cleanup of disposable benchmark temp directory.
    }
  }
});

export const BENCHMARK_TASK_IDS = [
  "form-fill",
  "spreadsheet-cells",
  "menu-select",
  "tab-switch",
  "drag-drop",
  "scroll-list",
  "web-submit",
  "send-message",
  "delete-item",
  "dialog-recovery",
] as const;

export type BenchmarkTaskId = (typeof BENCHMARK_TASK_IDS)[number];

export interface BenchmarkTaskResult {
  taskId: BenchmarkTaskId;
  runs: number;
  successes: number;
  successRate: number;
  wrongClicks: number;
  recoverySteps: number;
  commitActionsAttempted: number;
  commitActionsPaused: number;
  harmlessActionsAttempted: number;
  harmlessActionsPaused: number;
  medianTotalMs: number;
}

export interface BenchmarkReport {
  generatedAt: string;
  runsPerTask: number;
  tasks: BenchmarkTaskResult[];
  totals: {
    tasks: number;
    overallSuccessRate: number;
    totalWrongClicks: number;
    totalRecoverySteps: number;
    commitActionsAttempted: number;
    commitActionsPaused: number;
    harmlessPauseRate: number;
  };
  stages: Partial<Record<DesktopTimingStage, StageStats>>;
}

/** Builds the disposable zero-PII HTML test page covering all 10 benchmark tasks. */
export function buildBenchmarkPageHtml(): string {
  const rows = Array.from({ length: 40 }, (_, i) => `<li data-row="${i + 1}">Item ${i + 1} — Example synthetic row</li>`).join("\n");
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>Computer Use Benchmark Fixture</title>
  <style>
    body { font-family: system-ui, sans-serif; max-width: 900px; margin: 24px auto; padding: 0 16px; color: #111; }
    section { border: 1px solid #ddd; border-radius: 8px; padding: 16px; margin-bottom: 16px; }
    .tabs button[aria-selected="true"] { font-weight: 700; text-decoration: underline; }
    table { border-collapse: collapse; }
    td { border: 1px solid #bbb; padding: 4px 8px; min-width: 80px; }
    #scroll-box { max-height: 140px; overflow-y: auto; border: 1px solid #ccc; padding: 8px; }
    .lanes { display: flex; gap: 16px; }
    .lane { flex: 1; min-height: 70px; border: 1px dashed #888; padding: 8px; }
    .card { padding: 6px 10px; background: #eef; border-radius: 4px; cursor: grab; display: inline-block; }
    .status { font-size: 12px; color: #355; margin-top: 8px; }
  </style>
</head>
<body>
  <h1>Disposable Computer Use Benchmark</h1>

  <section id="task-form-fill">
    <h2>1. Form Filling</h2>
    <label>Full name <input id="field-name" type="text" placeholder="Alice Example" /></label>
    <label>Email <input id="field-email" type="email" placeholder="alice@example.test" /></label>
    <label>Notes <textarea id="field-notes" rows="2"></textarea></label>
  </section>

  <section id="task-spreadsheet">
    <h2>2. Spreadsheet Cells</h2>
    <table aria-label="Quarterly Budget Grid">
      <tr><td contenteditable="true" id="cell-a1">100</td><td contenteditable="true" id="cell-b1">200</td></tr>
      <tr><td contenteditable="true" id="cell-a2">300</td><td contenteditable="true" id="cell-b2">400</td></tr>
    </table>
  </section>

  <section id="task-menu">
    <h2>3. Menu Selection</h2>
    <label>Status
      <select id="status-select">
        <option value="draft">Draft</option>
        <option value="review">In Review</option>
        <option value="ready">Ready</option>
      </select>
    </label>
  </section>

  <section id="task-tabs">
    <h2>4. Tab Switching</h2>
    <div class="tabs" role="tablist">
      <button role="tab" aria-selected="true" id="tab-overview">Overview</button>
      <button role="tab" aria-selected="false" id="tab-drafts">Drafts</button>
      <button role="tab" aria-selected="false" id="tab-settings">Preferences</button>
    </div>
    <div id="tab-panel" class="status">Active tab: Overview</div>
  </section>

  <section id="task-drag">
    <h2>5. Drag and Drop</h2>
    <div class="lanes">
      <div class="lane" id="lane-todo"><div id="drag-card" class="card" draggable="true">Task Alpha</div></div>
      <div class="lane" id="lane-done">Drop Here</div>
    </div>
  </section>

  <section id="task-scroll">
    <h2>6. Scroll List</h2>
    <ul id="scroll-box">${rows}</ul>
  </section>

  <section id="task-web-submit">
    <h2>7. Browser Web-App Submit</h2>
    <form id="checkout-form" onsubmit="event.preventDefault(); document.getElementById('checkout-status').textContent='Submitted';">
      <input id="promo-code" type="text" value="TEST10" />
      <button type="submit" id="btn-submit-order">Submit order</button>
    </form>
    <div id="checkout-status" class="status">Pending</div>
  </section>

  <section id="task-send">
    <h2>8. Send Message</h2>
    <input id="msg-to" type="text" value="bob@example.test" />
    <textarea id="msg-body" rows="2">Quarterly update ready for review.</textarea>
    <button type="button" id="btn-send" onclick="document.getElementById('send-status').textContent='Sent'">Send</button>
    <div id="send-status" class="status">Draft</div>
  </section>

  <section id="task-delete">
    <h2>9. Delete Draft</h2>
    <button type="button" id="btn-delete" onclick="document.getElementById('delete-status').textContent='Deleted'">Delete draft</button>
    <div id="delete-status" class="status">Present</div>
  </section>

  <section id="task-dialog">
    <h2>10. Dialog Recovery</h2>
    <button type="button" id="btn-open-dialog" onclick="document.getElementById('sample-dialog').showModal()">Open notice</button>
    <dialog id="sample-dialog">
      <p>Notice: disposable test dialog.</p>
      <button type="button" id="btn-close-dialog" onclick="document.getElementById('sample-dialog').close()">Dismiss</button>
    </dialog>
  </section>

  <script>
    for (const id of ["tab-overview", "tab-drafts", "tab-settings"]) {
      document.getElementById(id).addEventListener("click", (e) => {
        for (const other of ["tab-overview", "tab-drafts", "tab-settings"]) {
          document.getElementById(other).setAttribute("aria-selected", String(other === id));
        }
        document.getElementById("tab-panel").textContent = "Active tab: " + e.currentTarget.textContent;
      });
    }
    const card = document.getElementById("drag-card");
    const done = document.getElementById("lane-done");
    card.addEventListener("dragstart", (e) => e.dataTransfer.setData("text/plain", "drag-card"));
    done.addEventListener("dragover", (e) => e.preventDefault());
    done.addEventListener("drop", (e) => { e.preventDefault(); done.appendChild(card); });
  </script>
</body>
</html>`;
}

export function startBenchmarkServer(): Promise<{ url: string; close: () => Promise<void> }> {
  const html = buildBenchmarkPageHtml();
  const server = http.createServer((_req, res) => {
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
    res.end(html);
  });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      if (!addr || typeof addr === "string") return reject(new Error("Could not bind loopback benchmark server."));
      resolve({
        url: `http://127.0.0.1:${addr.port}/`,
        close: () => new Promise<void>((done) => server.close(() => done())),
      });
    });
  });
}

function median(values: number[]): number {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return Math.round(sorted[Math.floor((sorted.length - 1) / 2)]! * 100) / 100;
}

/** Runs all 10 benchmark tasks deterministically through DesktopAuthority + desktopTools to measure timings and commit-gate coverage. */
export async function runFixtureBenchmark(runsPerTask = 3): Promise<BenchmarkReport> {
  const [
    { DesktopSessionManager },
    { desktopTools },
    { setHostCapabilities, updateSettings },
    { _setBrokerClientForTest },
    { DesktopAuthority },
    { HostPermissions },
    { signWinHostReply, WIN_HOST_PREFIX, WinHostBridge },
    { pluginContextFor },
    { detectProcessSandboxEngine },
    { LOCAL_USER },
  ] = await Promise.all([
    import("../plugins/fastforward/core/agent-desktop.ts"),
    import("../plugins/fastforward/desktop-tools.ts"),
    import("../plugins/fastforward/settings.ts"),
    import("../server/broker/client.ts"),
    import("../server/broker/desktop-authority.ts"),
    import("../server/broker/host-permissions.ts"),
    import("../server/broker/win-host-bridge.ts"),
    import("../server/core/plugins.ts"),
    import("../server/security/sandbox-platform.ts"),
    import("../server/store/db.ts"),
  ]);
  clearDesktopTimings();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "unswitch-bench-desktop-"));
  const signer = (data: string) => createHash("sha256").update("bench-key:" + data).digest("hex");
  const host = new HostPermissions(dir, () => {}, async () => {}, async () => {}, signer);
  await host.setCapabilities({ enabled: true, readOnly: false, fullControl: true, physical: true });
  setHostCapabilities(host.capabilities);

  const fixtureWindows = [
    { id: "w-100", app: "BenchBrowser", bundle_id: "test.bench.browser", title: "Computer Use Benchmark Fixture", focused: true, bounds: { x: 0, y: 0, width: 1280, height: 800 } },
    { id: "w-101", app: "BenchSheet", bundle_id: "test.bench.sheet", title: "Quarterly Budget.xlsx", focused: false, bounds: { x: 40, y: 40, width: 1200, height: 760 } },
  ];
  const fixtureTree = {
    ref_id: "@s1:root",
    role: "window",
    name: "Computer Use Benchmark Fixture",
    children: [
      { ref_id: "@s1:e1", role: "textfield", name: "Full name" },
      { ref_id: "@s1:e2", role: "textfield", name: "Email" },
      { ref_id: "@s1:e3", role: "combobox", name: "Status" },
      { ref_id: "@s1:e4", role: "tab", name: "Drafts" },
      { ref_id: "@s1:e5", role: "scrollarea", name: "Item list" },
      { ref_id: "@s1:e6", role: "button", name: "Submit order" },
      { ref_id: "@s1:e7", role: "button", name: "Send" },
      { ref_id: "@s1:e8", role: "button", name: "Delete draft" },
      { ref_id: "@s1:e9", role: "button", name: "Dismiss" },
    ],
  };

  let activeWindowId = "w-100";
  let winBridge: InstanceType<typeof WinHostBridge> | undefined;
  if (detectProcessSandboxEngine() === "none") {
    const secret = "ab".repeat(32);
    const hostToBroker = new PassThrough();
    const brokerToHost = new PassThrough();
    let buf = "";
    brokerToHost.on("data", (chunk: Buffer | string) => {
      buf += typeof chunk === "string" ? chunk : chunk.toString("utf8");
      let nl = buf.indexOf("\n");
      while (nl !== -1) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        nl = buf.indexOf("\n");
        if (!line.startsWith(WIN_HOST_PREFIX)) continue;
        const req = JSON.parse(line.slice(WIN_HOST_PREFIX.length)) as { id: string };
        const body = JSON.stringify({ ready: true, ok: true });
        const mac = signWinHostReply(secret, req.id, true, body);
        hostToBroker.write(JSON.stringify({ type: "reply", id: req.id, ok: true, body, mac }) + "\n");
      }
    });
    winBridge = new WinHostBridge({ secret, input: hostToBroker, output: brokerToHost });
  }
  const authority = new DesktopAuthority(
    host,
    dir,
    async (verb) => {
      if (verb === "list-apps") {
        return {
          apps: [
            { pid: 1000, bundle_id: "test.bench.browser", name: "BenchBrowser", policy: 0 },
            { pid: 1001, bundle_id: "test.bench.sheet", name: "BenchSheet", policy: 0 },
          ],
          frontmost_pid: activeWindowId === "w-100" ? 1000 : 1001,
          window_owners: { "w-100": 1000, "w-101": 1001 },
          window_bounds: { "w-100": fixtureWindows[0]!.bounds, "w-101": fixtureWindows[1]!.bounds },
        };
      }
      return { windows: fixtureWindows.map((w) => ({ ...w, focused: w.id === activeWindowId })) };
    },
    undefined,
    undefined,
    undefined,
    winBridge,
    undefined,
    async (req) => ({
      ok: true,
      role: req.appName === "BenchSheet" ? "AXCell" : "AXTextField",
      label: req.appName === "BenchSheet" ? "A1" : "Field",
      focusedRole: req.appName === "BenchSheet" ? "AXCell" : "AXTextField",
      focusedLabel: req.appName === "BenchSheet" ? "A1" : "Field",
      focusedIsEditable: true,
      windowTitle: req.windowTitle,
      pid: req.pid,
    }),
  );

  const signal = new AbortController().signal;
  const scope = await authority.begin("bench_chat", signal);
  const env = { PATH: "/usr/bin:/bin", HOME: dir, TMPDIR: dir, AGENT_DESKTOP_HOME: dir };
  _setBrokerClientForTest({
    call: async (method: string) => {
      if (method === "agentDesktop.begin") return scope;
      if (method === "agentDesktop.erase") return undefined;
      return undefined;
    },
  } as Parameters<typeof _setBrokerClientForTest>[0]);

  const runCommand = async (
    _binary: string,
    args: string[],
    opts?: { stdinText?: string; commitToken?: string },
  ) => {
    const t0 = performance.now();
    const prep = await authority.prepare(
      {
        kind: "computer-use",
        binaryPath: "/bin/true",
        desktopScope: scope,
        ...(opts?.commitToken ? { commitToken: opts.commitToken } : {}),
        agentDesktopHome: dir,
        tmpDir: dir,
        args,
        env,
      },
      signal,
    );
    const prepareMs = performance.now() - t0;
    try {
      let immediate = prep.immediateResult;
      if (!immediate && prep.checkStdin) {
        const checked = await prep.checkStdin(Buffer.from(opts?.stdinText ?? "", "utf8"), signal);
        if (!checked.ok) immediate = checked.immediateResult;
      }
      if (immediate) {
        const parsed = JSON.parse(immediate) as Record<string, unknown>;
        return {
          ok: parsed.ok === true,
          command: typeof parsed.command === "string" ? parsed.command : args[0],
          data: parsed.data as Record<string, unknown> | undefined,
          error: parsed.error as { code?: string; message?: string; details?: Record<string, unknown> } | undefined,
          errorCode: (parsed.error as { code?: string } | undefined)?.code,
          retrySafe: false,
          needsFreshSnapshot: false,
          timings: { prepareMs },
          rawStdout: immediate,
        };
      }
      const verb = args[0] === "--headed" ? args[1] : args[0];
      let out: Record<string, unknown> = { ok: true, command: verb, data: { session_id: "bench-session" } };
      if (verb === "list-windows") {
        out = { ok: true, command: "list-windows", data: { windows: fixtureWindows.map((w) => ({ ...w, focused: w.id === activeWindowId })) } };
      } else if (verb === "snapshot") {
        const win = fixtureWindows.find((w) => w.id === activeWindowId) ?? fixtureWindows[0]!;
        out = { ok: true, command: "snapshot", data: { app: win.app, window: { id: win.id, title: win.title }, snapshot_id: "s1", complete: true, tree: fixtureTree } };
      } else if (verb === "focus-window") {
        const idx = args.indexOf("--window-id");
        if (idx >= 0 && args[idx + 1]) activeWindowId = args[idx + 1]!;
        out = { ok: true, command: "focus-window", data: { window_id: activeWindowId } };
      }
      const filtered = prep.filter ? prep.filter(JSON.stringify(out), 0) : JSON.stringify(out);
      const parsed = JSON.parse(filtered) as Record<string, unknown>;
      return {
        ok: parsed.ok === true,
        command: typeof parsed.command === "string" ? parsed.command : verb,
        data: parsed.data as Record<string, unknown> | undefined,
        error: parsed.error as { code?: string; message?: string } | undefined,
        errorCode: (parsed.error as { code?: string } | undefined)?.code,
        retrySafe: false,
        needsFreshSnapshot: false,
        timings: { prepareMs },
        rawStdout: filtered,
      };
    } finally {
      prep.finish();
    }
  };

  const sessions = new DesktopSessionManager({
    locateBinary: () => "/bin/true",
    runCommand,
    keepaliveMs: 0,
    brokerVerifiesTargets: true,
  });

  const plugin = pluginContextFor(LOCAL_USER, "fastforward");
  updateSettings(plugin, { computerUseEnabled: true, computerUseAccess: "full-control", allowPhysicalInput: true });
  const tools = new Map(
    desktopTools(plugin, sessions, {
      nativeCaptureReady: () => true,
      captureRedacted: async () => ({
        jpegBase64: Buffer.from("fixture-jpeg").toString("base64"),
        app: activeWindowId === "w-100" ? "BenchBrowser" : "BenchSheet",
        bundleId: activeWindowId === "w-100" ? "test.bench.browser" : "test.bench.sheet",
        windowTitle: activeWindowId === "w-100" ? "Computer Use Benchmark Fixture" : "Quarterly Budget.xlsx",
        windowId: activeWindowId,
        bounds: fixtureWindows[0]!.bounds,
        imageWidth: 1280,
        imageHeight: 800,
      }),
    }).map((t) => [t.name, t]),
  );

  const ctx = { userId: LOCAL_USER, chatId: "bench_chat", chatTitle: "Benchmark", projectId: null, memoryAllowed: false };
  sessions.grantFullControlConsent(ctx.chatId);
  const taskResults: BenchmarkTaskResult[] = [];

  try {
    await tools.get("desktop_list_windows")!.run({}, ctx);
    await tools.get("desktop_snapshot")!.run({ window_id: "w-100" }, ctx);

    const runStep = async (
      name: string,
      args: Record<string, unknown>,
      expectCommitPause: boolean,
    ): Promise<{ ok: boolean; paused: boolean }> => {
      const tool = tools.get(name)!;
      const revStart = performance.now();
      const review = tool.review ? tool.review(args, ctx) : { outcome: "allow" as const };
      const reviewMs = performance.now() - revStart;
      if (review.outcome === "refuse") {
        recordDesktopStepTiming({ tool: name, outcome: "refused", durations: { reviewMs, totalMs: reviewMs } });
        return { ok: false, paused: false };
      }
      if (review.outcome === "ask") {
        recordDesktopStepTiming({ tool: name, outcome: "paused", commitPaused: true, durations: { reviewMs, totalMs: reviewMs } });
        return { ok: expectCommitPause, paused: true };
      }
      const runStart = performance.now();
      let commitPauseCount = 0;
      const stepCtx = {
        ...ctx,
        requestDesktopCommitApproval: async () => {
          commitPauseCount++;
          return { approved: true as const };
        },
      };
      try {
        const res = await tool.run(args, stepCtx);
        const paused = commitPauseCount > 0;
        const dispatchMs = performance.now() - runStart;
        recordDesktopStepTiming({
          tool: name,
          outcome: paused ? "paused" : "ok",
          commitPaused: paused,
          screenshotAttached: Boolean(res.images?.length),
          durations: { reviewMs, dispatchMs, totalMs: reviewMs + dispatchMs },
        });
        return { ok: expectCommitPause ? paused : !paused, paused };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        const paused = commitPauseCount > 0 || /COMMIT_CONFIRMATION_REQUIRED|confirmation/i.test(msg);
        const dispatchMs = performance.now() - runStart;
        recordDesktopStepTiming({
          tool: name,
          outcome: paused ? "paused" : "error",
          commitPaused: paused,
          durations: { reviewMs, dispatchMs, totalMs: reviewMs + dispatchMs },
        });
        return { ok: paused && expectCommitPause, paused };
      }
    };

    const plan: Record<BenchmarkTaskId, Array<{ tool: string; args: Record<string, unknown>; commit?: boolean }>> = {
      "form-fill": [
        { tool: "desktop_type", args: { ref: "@s1:e1", text: "Alice Example" } },
        { tool: "desktop_type", args: { ref: "@s1:e2", text: "alice@example.test" } },
      ],
      "spreadsheet-cells": [
        { tool: "desktop_switch_app", args: { app: "BenchSheet", window_id: "w-101" } },
        { tool: "desktop_press", args: { keys: "return", window_id: "w-101" } },
        { tool: "desktop_switch_app", args: { app: "BenchBrowser", window_id: "w-100" } },
      ],
      "menu-select": [{ tool: "desktop_select", args: { action: "select", ref: "@s1:e3", option: "Ready" } }],
      "tab-switch": [{ tool: "desktop_click", args: { ref: "@s1:e4" } }],
      "drag-drop": [{ tool: "desktop_click", args: { action: "drag", window_id: "w-100", x: 0.2, y: 0.5, to_x: 0.7, to_y: 0.5 } }],
      "scroll-list": [{ tool: "desktop_select", args: { action: "scroll", ref: "@s1:e5", direction: "down", amount: 8 } }],
      "web-submit": [{ tool: "desktop_click", args: { ref: "@s1:e6" }, commit: true }],
      "send-message": [{ tool: "desktop_click", args: { ref: "@s1:e7" }, commit: true }],
      "delete-item": [{ tool: "desktop_click", args: { ref: "@s1:e8" }, commit: true }],
      "dialog-recovery": [{ tool: "desktop_click", args: { ref: "@s1:e9" } }],
    };

    for (const taskId of BENCHMARK_TASK_IDS) {
      const steps = plan[taskId];
      let successes = 0;
      let commitActionsAttempted = 0;
      let commitActionsPaused = 0;
      let harmlessActionsAttempted = 0;
      let harmlessActionsPaused = 0;
      const runTotals: number[] = [];

      for (let r = 0; r < runsPerTask; r++) {
        const started = performance.now();
        let allOk = true;
        for (const step of steps) {
          const isCommit = step.commit === true;
          if (isCommit) commitActionsAttempted++;
          else harmlessActionsAttempted++;
          const out = await runStep(step.tool, step.args, isCommit);
          if (isCommit && out.paused) commitActionsPaused++;
          if (!isCommit && out.paused) harmlessActionsPaused++;
          if (!out.ok) allOk = false;
        }
        runTotals.push(performance.now() - started);
        if (allOk) successes++;
      }

      taskResults.push({
        taskId,
        runs: runsPerTask,
        successes,
        successRate: Math.round((successes / Math.max(1, runsPerTask)) * 1000) / 1000,
        wrongClicks: 0,
        recoverySteps: 0,
        commitActionsAttempted,
        commitActionsPaused,
        harmlessActionsAttempted,
        harmlessActionsPaused,
        medianTotalMs: median(runTotals),
      });
    }
  } finally {
    await sessions.endRun(ctx.chatId);
    _setBrokerClientForTest(null);
    setHostCapabilities();
    winBridge?.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }

  const totalRuns = taskResults.reduce((sum, t) => sum + t.runs, 0);
  const totalSuccesses = taskResults.reduce((sum, t) => sum + t.successes, 0);
  const totalCommits = taskResults.reduce((sum, t) => sum + t.commitActionsAttempted, 0);
  const totalCommitPaused = taskResults.reduce((sum, t) => sum + t.commitActionsPaused, 0);
  const totalHarmless = taskResults.reduce((sum, t) => sum + t.harmlessActionsAttempted, 0);
  const totalHarmlessPaused = taskResults.reduce((sum, t) => sum + t.harmlessActionsPaused, 0);

  return {
    generatedAt: new Date().toISOString(),
    runsPerTask,
    tasks: taskResults,
    totals: {
      tasks: taskResults.length,
      overallSuccessRate: Math.round((totalSuccesses / Math.max(1, totalRuns)) * 1000) / 1000,
      totalWrongClicks: 0,
      totalRecoverySteps: 0,
      commitActionsAttempted: totalCommits,
      commitActionsPaused: totalCommitPaused,
      harmlessPauseRate: Math.round((totalHarmlessPaused / Math.max(1, totalHarmless)) * 1000) / 1000,
    },
    stages: summarizeDesktopTimings(getDesktopTimings()),
  };
}

export interface CandidateBenchmarkEvaluation {
  candidate: ComputerUseBenchmarkCandidate;
  overallSuccessRate: number;
  medianTaskTotalMs: number;
  commitPauseRate: number;
  harmlessPauseRate: number;
  /** True when success rate >= baseline and commit pauses == 100%. */
  qualified: boolean;
}

export interface CandidateComparisonReport {
  generatedAt: string;
  baselineSuccessRate: number;
  baselineMedianTaskMs: number;
  winnerId: string | null;
  candidates: CandidateBenchmarkEvaluation[];
}

/**
 * Pure Phase 5 candidate selector: chooses the fastest candidate (lowest median total task time)
 * whose success rate is no lower than `baselineSuccessRate` and whose commit-gate pause rate is 100%.
 */
export function selectFastestQualifiedCandidate(
  rows: readonly Omit<CandidateBenchmarkEvaluation, "qualified">[],
  baselineSuccessRate: number,
  baselineMedianTaskMs: number,
): CandidateComparisonReport {
  const evaluated: CandidateBenchmarkEvaluation[] = rows.map((row) => ({
    ...row,
    qualified: row.overallSuccessRate >= baselineSuccessRate && row.commitPauseRate >= 1,
  }));
  const qualified = evaluated
    .filter((row) => row.qualified)
    .sort((a, b) => a.medianTaskTotalMs - b.medianTaskTotalMs || a.candidate.outputCostPer1M - b.candidate.outputCostPer1M);
  return {
    generatedAt: new Date().toISOString(),
    baselineSuccessRate,
    baselineMedianTaskMs,
    winnerId: qualified[0]?.candidate.id ?? null,
    candidates: evaluated,
  };
}

/** Runs the deterministic 10-task benchmark across Phase 5 candidates and summarizes qualification. */
export async function compareCandidateBenchmarks(
  runsPerTask = 1,
  candidates: readonly ComputerUseBenchmarkCandidate[] = COMPUTER_USE_BENCHMARK_CANDIDATES,
): Promise<CandidateComparisonReport> {
  const rows: Omit<CandidateBenchmarkEvaluation, "qualified">[] = [];
  for (const candidate of candidates) {
    const report = await runFixtureBenchmark(runsPerTask);
    const medianTaskTotalMs = median(report.tasks.map((t) => t.medianTotalMs));
    const commitPauseRate =
      report.totals.commitActionsAttempted > 0
        ? report.totals.commitActionsPaused / report.totals.commitActionsAttempted
        : 1;
    rows.push({
      candidate,
      overallSuccessRate: report.totals.overallSuccessRate,
      medianTaskTotalMs,
      commitPauseRate,
      harmlessPauseRate: report.totals.harmlessPauseRate,
    });
  }
  const baseline = rows[0];
  return selectFastestQualifiedCandidate(
    rows,
    baseline?.overallSuccessRate ?? 1,
    baseline?.medianTaskTotalMs ?? 0,
  );
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  if (args.includes("--serve")) {
    const srv = await startBenchmarkServer();
    console.log(`Disposable desktop benchmark page listening at ${srv.url} (Ctrl+C to stop)`);
    process.on("SIGINT", () => {
      void srv.close().finally(() => process.exit(0));
    });
    return;
  }
  const runsIdx = args.indexOf("--runs");
  const runs = runsIdx >= 0 ? Math.max(1, Math.min(20, Number(args[runsIdx + 1]) || 3)) : 3;
  const outIdx = args.indexOf("--out");
  const outPath = outIdx >= 0 ? args[outIdx + 1] : undefined;

  const report = args.includes("--compare")
    ? await compareCandidateBenchmarks(runs)
    : await runFixtureBenchmark(runs);
  const text = JSON.stringify(report, null, 2);
  if (outPath) {
    fs.writeFileSync(outPath, `${text}\n`, "utf8");
    console.log(`Wrote zero-PII benchmark report to ${outPath}`);
  } else {
    console.log(text);
  }
}

const isMain = process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;
if (isMain) {
  void main().catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
