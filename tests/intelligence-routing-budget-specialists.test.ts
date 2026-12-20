import "./setup-env.mjs";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import JSZip from "jszip";
import { BudgetTracker, checkDailyAutomationCap, usdToMicros } from "../server/engine/budget.ts";
import {
  recordRouteTrialOutcome,
  resetRouteOutcomeLedgerForTest,
  selectPermittedRoute,
  type RouteCandidate,
} from "../server/engine/routing.ts";
import {
  intersectChildCapabilities,
  isReviewReceiptValid,
  joinChildResults,
  runIsolatedReviewer,
  runParallelReadOnlyChildren,
} from "../server/engine/specialists.ts";
import { ToolCatalog } from "../server/engine/tool-catalog.ts";
import { validateArtifactStructure, validateDraftSections, validateWorkbookArtifact } from "../server/engine/validators.ts";
import { LOCAL_USER, user } from "../server/store/db.ts";
import { emptyJobBudgetUsage } from "../shared/types/jobs.ts";

describe("Phase 4 intelligence: catalog, routing, budget, validators, specialists (R1-R5)", () => {
  it("R1: defers heavy memory/today/archive groups on cloud chat while keeping reachability via load_tools", () => {
    const catalog = new ToolCatalog("Hello");
    assert.equal(catalog.visible("remember"), false);
    assert.equal(catalog.visible("suggest_memory"), false);
    assert.equal(catalog.visible("today_list"), false);
    assert.equal(catalog.visible("search_chats"), false);
    assert.equal(catalog.visible("recall"), true);
    assert.equal(catalog.visible("search_skills"), true);

    const stats = catalog.stats(["remember", "suggest_memory", "today_list", "search_chats", "recall"]);
    assert.equal(stats.deferredSpecs, 4);
    assert.equal(stats.visibleSpecs, 1);

    const memCatalog = new ToolCatalog("Please remember my preference");
    assert.equal(memCatalog.visible("remember"), true);
    assert.equal(memCatalog.visible("suggest_memory"), true);
  });

  it("R2: respects explicit default, private local-only scope, sparse-evidence fallback, and 2pp balanced rule", () => {
    resetRouteOutcomeLedgerForTest();
    const state = user(LOCAL_USER);
    const localCand: RouteCandidate = {
      ref: { provider: "local", id: "qwen-local" },
      localOnly: true,
      approvedDestination: "local/qwen-local",
      costTierMicrosPer1k: 0,
      latencyTier: 2,
      qualityScore: 0.78,
    };
    const fastCloud: RouteCandidate = {
      ref: { provider: "google", id: "gemini-4-hydrogen" },
      localOnly: false,
      approvedDestination: "google/gemini-4-hydrogen",
      costTierMicrosPer1k: 100,
      latencyTier: 1,
      qualityScore: 0.85,
    };
    const strongCloud: RouteCandidate = {
      ref: { provider: "google", id: "gemini-4-carbon" },
      localOnly: false,
      approvedDestination: "google/gemini-4-carbon",
      costTierMicrosPer1k: 900,
      latencyTier: 3,
      qualityScore: 0.92,
    };

    // Auto-routing off by default keeps explicit fallback model.
    state.settings.routing = { autoRoutingEnabled: false, preference: "balanced" };
    const off = selectPermittedRoute(state, { model: null }, {
      request: "Write a short memo",
      candidates: [localCand, fastCloud, strongCloud],
      fallbackModel: strongCloud.ref,
    });
    assert.equal(off.explicit, true);
    assert.equal(off.selected.id, strongCloud.ref.id);

    // Private mode keeps work local.
    state.settings.routing = { autoRoutingEnabled: true, preference: "private", localOnlyScope: true };
    const priv = selectPermittedRoute(state, { model: null }, {
      request: "Summarize private notes",
      candidates: [localCand, fastCloud, strongCloud],
      fallbackModel: strongCloud.ref,
    });
    assert.equal(priv.localOnly, true);
    assert.equal(priv.selected.provider, "local");

    // Sparse evidence in balanced mode keeps explicitly selected model.
    state.settings.routing = { autoRoutingEnabled: true, preference: "balanced" };
    state.settings.modelDisclosure = { memory: "allow", tools: "allow", files: "allow", sensitive: "ask" };
    const sparse = selectPermittedRoute(state, { model: null }, {
      request: "Write a draft reply",
      candidates: [fastCloud, strongCloud],
      fallbackModel: strongCloud.ref,
    });
    assert.equal(sparse.reasonCode, "sparse-evidence-keep-explicit");

    // With >= 3 trials per candidate within 2pp, balanced selects cheaper/faster route.
    for (let i = 0; i < 5; i++) {
      recordRouteTrialOutcome("writing-draft", "en", fastCloud.ref, true);
      recordRouteTrialOutcome("writing-draft", "en", strongCloud.ref, true);
    }
    const balanced = selectPermittedRoute(state, { model: null }, {
      request: "Write a draft reply",
      candidates: [fastCloud, strongCloud],
      fallbackModel: strongCloud.ref,
    });
    assert.equal(balanced.selected.id, fastCloud.ref.id);

    // Unapproved memory category removes cloud routes.
    state.settings.modelDisclosure = { memory: "ask", tools: "allow", files: "allow", sensitive: "ask" };
    const blocked = selectPermittedRoute(state, { model: null }, {
      request: "Write a draft reply",
      candidates: [fastCloud, strongCloud],
      fallbackModel: strongCloud.ref,
      dataCategories: ["memory"],
    });
    assert.equal(blocked.candidatesConsidered, 0);
  });

  it("R3: tracks integer microdollars, blocks unknown prices under hard cap, detects loops, and slices child budget", () => {
    const tracker = new BudgetTracker({
      maxCostMicros: usdToMicros(0.05),
      warningCostMicros: usdToMicros(0.03),
      maxRequests: 10,
      hardCap: true,
    });

    // Unknown price blocked under hard cap!
    const unk = tracker.reserveForCall({ maxCostMicros: null });
    assert.equal(unk.ok, false);
    if (!unk.ok) assert.equal(unk.code, "unknown-price-under-hard-cap");

    const r1 = tracker.reserveForCall({ maxCostMicros: usdToMicros(0.02) });
    assert.equal(r1.ok, true);
    if (r1.ok) {
      tracker.settleCall(r1.reservation.id, {
        costMicros: usdToMicros(0.01),
        precision: "measured",
        inputTokens: 500,
        outputTokens: 200,
      });
    }
    assert.equal(tracker.usage.measuredCostMicros, usdToMicros(0.01));
    assert.equal(tracker.usage.reservedCostMicros, 0);

    // Child budget reserve + atomic unused release.
    const childSlice = tracker.reserveChildBudget("c1", { maxCostMicros: usdToMicros(0.02), hardCap: true });
    assert.equal(childSlice.ok, true);
    if (childSlice.ok) {
      assert.equal(tracker.usage.reservedCostMicros, usdToMicros(0.02));
      const cr = childSlice.child.reserveForCall({ maxCostMicros: usdToMicros(0.005) });
      if (cr.ok) {
        childSlice.child.settleCall(cr.reservation.id, {
          costMicros: usdToMicros(0.004),
          precision: "estimated",
          inputTokens: 100,
          outputTokens: 50,
        });
      }
      tracker.releaseChildBudget("c1", childSlice.child.snapshot());
    }
    assert.equal(tracker.usage.reservedCostMicros, 0);
    assert.equal(tracker.usage.estimatedCostMicros, usdToMicros(0.004));

    // Loop detector trips on 3 identical no-progress calls.
    assert.equal(tracker.checkNoProgressLoop("web_search", "a1", "r1"), false);
    assert.equal(tracker.checkNoProgressLoop("web_search", "a1", "r1"), false);
    assert.equal(tracker.checkNoProgressLoop("web_search", "a1", "r1"), true);

    const daily = checkDailyAutomationCap(
      { maxRunsPerDay: 2, resetHour: 0, timezone: "UTC", usedTodayCostMicros: 0, usedTodayRuns: 2, dayKey: new Date().toISOString().slice(0, 10) },
    );
    assert.equal(daily.ok, false);
  });

  it("R4 & R5: validates workbooks/sections, enforces depth=1 read-only reviewer, max-2 parallel join, and stale rejection", async () => {
    // Deterministic draft section validator.
    const goodDraft = "## Open decisions\nShip Friday.\n\n## Highlights\nDone.\n\n## Next steps\nReview.";
    assert.equal(validateDraftSections(goodDraft, ["Open decisions", "Highlights", "Next steps"]).ok, true);
    assert.equal(validateDraftSections(goodDraft, ["Highlights", "Open decisions"]).ok, false);

    // Deterministic workbook reopen validator via JSZip.
    const zip = new JSZip();
    zip.file("xl/workbook.xml", "<workbook/>");
    zip.file("xl/worksheets/sheet1.xml", "<worksheet><sheetData><c><f>SUM(A1:A2)</f><v>42</v></c></sheetData></worksheet>");
    const goodXlsx = await zip.generateAsync({ type: "uint8array" });
    assert.equal((await validateWorkbookArtifact(goodXlsx, { expectedTotals: [42] })).ok, true);

    const badZip = new JSZip();
    badZip.file("xl/workbook.xml", "<workbook/>");
    badZip.file("xl/worksheets/sheet1.xml", "<worksheet><sheetData><c><v>#REF!</v></c></sheetData></worksheet>");
    const badXlsx = await badZip.generateAsync({ type: "uint8array" });
    assert.equal((await validateWorkbookArtifact(badXlsx)).ok, false);
    assert.equal(validateArtifactStructure("xlsx", goodXlsx).ok, true);
    assert.equal(validateArtifactStructure("pdf", Buffer.from("%PDF-1.7")).ok, true);

    // Capability intersection strictly strips write/desktop/schedule tools.
    const caps = intersectChildCapabilities(new Set(["recall", "notes_read", "gmail_send", "desktop_click", "schedules_create"]));
    assert.deepEqual(caps, ["notes_read", "recall"]);

    const parentBudget = new BudgetTracker({ maxCostMicros: usdToMicros(0.1), hardCap: true });
    const ac = new AbortController();

    // Depth > 1 refused!
    const deep = await runIsolatedReviewer({
      subjectContent: goodDraft,
      spec: {
        childId: "rev_deep", role: "reviewer", depth: 2, parentRunId: "p1", parentLeaseGeneration: 1,
        question: "Check draft", allowedEvidenceRefs: [], outputSchema: "review-findings",
        deadlineAt: Date.now() + 60_000, budgetSlice: { maxCostMicros: usdToMicros(0.01), hardCap: true },
        approvedModel: { provider: "google", id: "gemini-4-hydrogen" },
      },
      parentBudget, parentCapabilities: new Set(["notes_read"]), parentSignal: ac.signal,
      getCurrentLeaseGeneration: () => 1,
      runDeterministic: () => validateDraftSections(goodDraft, ["Open decisions"]),
    });
    assert.equal(deep.ok, false);

    // Valid depth=1 reviewer produces receipt invalidated by any subsequent edit.
    const rev = await runIsolatedReviewer({
      subjectContent: goodDraft,
      spec: {
        childId: "rev_ok", role: "reviewer", depth: 1, parentRunId: "p1", parentLeaseGeneration: 1,
        question: "Check draft", allowedEvidenceRefs: [{ id: "e1", label: "Note", text: "Ship Friday", source: "notes" }],
        outputSchema: "review-findings", deadlineAt: Date.now() + 60_000,
        budgetSlice: { maxCostMicros: usdToMicros(0.01), hardCap: true },
        approvedModel: { provider: "google", id: "gemini-4-hydrogen" },
      },
      parentBudget, parentCapabilities: new Set(["notes_read"]), parentSignal: ac.signal,
      getCurrentLeaseGeneration: () => 1,
      runDeterministic: () => validateDraftSections(goodDraft, ["Open decisions", "Highlights", "Next steps"]),
      invokeModelReviewer: async () => [{ assertion: "Ship Friday", evidenceRef: "e1", status: "supported" }],
    });
    assert.equal(rev.ok, true);
    if (rev.ok) {
      assert.equal(rev.receipt.overallOk, true);
      assert.equal(isReviewReceiptValid(rev.receipt, goodDraft), true);
      assert.equal(isReviewReceiptValid(rev.receipt, goodDraft + " edited"), false);
    }

    // Parallel read-only children refuse greetings and cap at 2!
    const refused = await runParallelReadOnlyChildren({
      taskFamily: "greeting",
      specs: [],
      parentBudget, parentCapabilities: new Set(["notes_read"]), parentSignal: ac.signal,
      getCurrentLeaseGeneration: () => 1,
      executeChild: async () => "ok",
    });
    assert.equal(refused.ok, false);

    const par = await runParallelReadOnlyChildren({
      taskFamily: "analysis-synthesis",
      specs: [
        {
          childId: "ch1", role: "researcher", depth: 1, parentRunId: "p1", parentLeaseGeneration: 1,
          question: "Q1", allowedEvidenceRefs: [], outputSchema: "research-brief", deadlineAt: Date.now() + 60_000,
          budgetSlice: { maxCostMicros: usdToMicros(0.01), hardCap: true },
          approvedModel: { provider: "google", id: "gemini-4-hydrogen" },
        },
        {
          childId: "ch2", role: "researcher", depth: 1, parentRunId: "p1", parentLeaseGeneration: 1,
          question: "Q2", allowedEvidenceRefs: [], outputSchema: "research-brief", deadlineAt: Date.now() + 60_000,
          budgetSlice: { maxCostMicros: usdToMicros(0.01), hardCap: true },
          approvedModel: { provider: "google", id: "gemini-4-hydrogen" },
        },
      ],
      parentBudget, parentCapabilities: new Set(["notes_read"]), parentSignal: ac.signal,
      getCurrentLeaseGeneration: () => 1,
      executeChild: async (spec) => `Result for ${spec.childId}`,
    });
    assert.equal(par.ok, true);
    if (par.ok) assert.equal(par.joined.completed.length, 2);

    // Join rejects duplicate IDs and stale lease generations.
    const joined = joinChildResults(
      [
        { childId: "x", leaseGeneration: 1, status: "done", text: "ok", usage: emptyJobBudgetUsage() },
        { childId: "x", leaseGeneration: 1, status: "done", text: "dup", usage: emptyJobBudgetUsage() },
        { childId: "y", leaseGeneration: 0, status: "done", text: "stale", usage: emptyJobBudgetUsage() },
      ],
      1,
    );
    assert.equal(joined.completed.length, 1);
    assert.equal(joined.rejectedStale.length, 1);
  });
});
