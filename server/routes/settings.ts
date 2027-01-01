import { compareLocalDrafts } from "../engine/local-comparison.ts";
import { isScheduledCapabilityLocked } from "../../shared/capabilities.ts";
import { commitPermission } from "../store/permission-commit.ts";
import { invalidatePendingSends } from "../security/permission-revision.ts";
import { clearPairingTokens, commitSignedBrokerAction, discardSignedBrokerAction, hasPendingSignedBrokerAction, revokeOtherSessionsAsync, SignedActionExpired, verifiedBody } from "../security/gate.ts";
import type { UserState } from "../store/db.ts";
import { SCHEDULED_READ_CHOICES } from "../../shared/scheduled-connectors.ts";
import { connectionIsOff, namesConnectedAccounts } from "../connectors/connection-permissions.ts";
import { canScheduleConnector, scheduledReadChoice, setScheduledAccess, setScheduledReadChoice, validScheduledConnector } from "../schedules/connectors.ts";
import { scheduledComposioDisclosurePolicy, setComposioDisclosurePolicies } from "../connectors/composio/policy.ts";
import { scheduledHealthReadPolicy, setHealthReadPolicies } from "../connectors/health-consent.ts";
import { refreshAccountLabels } from "../connectors/composio/account-labels.ts";
import { isSealed } from "../store/sealed.ts";
import { removeChatFiles } from "../store/chat-files.ts";
import { forgetMail } from "../pages/mail-store.ts";
import { removeAllDocks } from "../docks/store.ts";
import { browserSiteGrants, changeBrowserChatTyping, changeBrowserSite } from "../store/browser-sites.ts";
import { isBrowserSitePermissionKind } from "../../shared/browser-navigation.ts";
import { applyWebCommit } from "../store/web-permissions.ts";
import type { WebPolicyState } from "../security/web-policy-ops.ts";
import { readStart, writeStart } from "../../shared/start-layout.ts";
import { installedWebConnectors } from "../../shared/web-policy.ts";
// Setup wizard, user settings, personality, data export, and full reset routes.

import { existsSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { Hono, type Context } from "hono";
import { BRAND, SUPPORTED_LOCALES, type Locale } from "../../shared/brand.ts";
import {
  BACKGROUND_MODEL_TIERS,
  MAX_IMPORT_ZIP_BYTES,
  PROMPT_CACHE_RETENTIONS,
  SETUP_STARTER_JOB_IDS,
  START_THEMES,
  THEME_COLORS,
  THINKING_EFFORTS,
  type DataImportResponse,
  type ResetWarning,
  type RoutingPreference,
} from "../../shared/types.ts";
import { readBoundedStream } from "../connectors/bounded-http.ts";
import { DataTransferError, exportUserDataZip, importUserDataZip } from "../store/data-transfer.ts";
import { clearConnections, signOutConnect } from "../connectors/composio/index.ts";
import { clearAllDirectSecretsAsync, clearCalDavCaches, clearDropboxCaches, clearMacCalendarCaches } from "../connectors/direct/index.ts";
import { disconnectAllMcp } from "../connectors/mcp.ts";
import { hasActiveExtension, notifyPluginsLocaleChanged, notifyPluginsReset, publishExtensions, setExperimentalAsync } from "../core/plugins.ts";
import { knownModel, providerIds } from "../core/providers.ts";
import { clearRunFiles, forgetAllClaudeSessions, unlinkClaudeCode } from "../engine/claude-code/index.ts";
import { clearContextArchive } from "../engine/context-archive.ts";
import { tryWarmupLocalModel } from "../engine/local-models.ts";
import { stopAllRuns } from "../engine/run.ts";
import { cancelAllSignIns } from "../engine/signin.ts";
import { clearArtifactSearchCache, scheduleArtifactIndexSync } from "../files/artifact-search.ts";
import { clearNotesSearchCache, scheduleNotesIndexSync } from "../notes/search.ts";
import { reconcileFoldersWithBroker } from "../files/grants.ts";
import { notesFileRequest, resetFileHelper, sandboxAllowsFiles } from "../files/sandbox/index.ts";
import { dropMemoryIndex, notesChanged } from "../memory/search.ts";
import { clearScheduledRunTimers } from "../schedules/runner.ts";
import { getBrokerClient } from "../broker/client.ts";
import { sweepChats } from "../store/chat-logs.ts";
import { DATA_DIR, emit, flush, isResetting, LOCAL_USER, removeStateBackups, resetUser, save, setResetting, user } from "../store/db.ts";
import { clearElevenLabsCache } from "../voice/elevenlabs.ts";
import { bootstrap } from "./session.ts";
import { cleanProfileName, oneOf, optionalJsonObject, parseJsonObject, personalityFields, plainError, PRESETS, SETUP_STEPS } from "./validation.ts";

const uid = LOCAL_USER;
const LOCALE_CODES = SUPPORTED_LOCALES.map((l) => l.code) as readonly Locale[];
let pendingResetBroadcast: ReturnType<typeof setTimeout> | null = null;
// An export must never snapshot Notes midway through a restore or its rollback.
let transferInFlight = false;
const transferBusy = "Another import or export is already in progress. Try again when it finishes.";

export const settingsRoutes = new Hono();

settingsRoutes.post("/settings/compare-local-drafts", async c => {
  const signal = AbortSignal.any([c.req.raw.signal, AbortSignal.timeout(180_000)]);
  const results = await compareLocalDrafts(uid, signal).catch(() => undefined);
  return results ? c.json(results) : c.json({error:"Local comparison unavailable."},409);
});

settingsRoutes.patch("/settings/browser-chat-typing", async c => {
  const body = await parseJsonObject(c);
  if (!body || typeof body.chatId !== "string" || !body.chatId || typeof body.enabled !== "boolean") {
    return c.json({ error: "Invalid browser chat permission." }, 400);
  }
  try {
    if (!body.enabled) await commitSignedBrokerAction(c);
    changeBrowserChatTyping(uid, body.chatId, body.enabled);
    if (body.enabled) await commitSignedBrokerAction(c);
    return c.json({ ok: true });
  } catch {
    return c.json({ error: "Could not change typing permission for this chat." }, 400);
  }
});

settingsRoutes.patch("/settings/browser-sites", async c => {
  const body = await parseJsonObject(c);
  if (!body || typeof body.origin !== "string" || typeof body.enabled !== "boolean" ||
      !isBrowserSitePermissionKind(body.permission)) return c.json({ error: "Invalid site permission." }, 400);
  try {
    if (!body.enabled) await commitSignedBrokerAction(c);
    await changeBrowserSite(uid, { origin: body.origin, permission: body.permission }, body.enabled);
    if (body.enabled) await commitSignedBrokerAction(c);
    return c.json({ sites: browserSiteGrants(uid) });
  } catch {
    return c.json({ error: "Could not change this site permission. Check the address and Web Policies." }, 400);
  }
});

settingsRoutes.get("/settings/browser-cookies", async c => {
  c.header("Cache-Control", "no-store");
  return c.json(await getBrokerClient().call("browser.cookieSettings"));
});

settingsRoutes.post("/settings/browser-cookies", async c => {
  try {
    await commitSignedBrokerAction(c, true);
    return c.json({ ok: true });
  } catch {
    return c.json({ error: "Refresh browser settings and try again." }, 400);
  }
});

settingsRoutes.get("/settings/browser-logins", async c => {
  c.header("Cache-Control", "no-store");
  return c.json({ logins: await getBrokerClient().call("browser.logins") });
});

settingsRoutes.post("/settings/browser-logins", async c => {
  try {
    await commitSignedBrokerAction(c, true);
    return c.json({ ok: true });
  } catch {
    return c.json({ error: "Could not update the saved login." }, 400);
  }
});

// The broker consumes the signed, single-use POST before beginning a download.
settingsRoutes.on(["GET", "POST"], "/settings/disclosure-model", async c => {
  if (c.req.method === "POST" && (await c.req.text()).length > 0) {
    return c.json({ error: "Expected an empty request body." }, 400);
  }
  return c.json(await getBrokerClient().call("disclosure.status"));
});

settingsRoutes.patch("/setup", async (c) => {
  const input = await parseJsonObject(c);
  if (!input) return c.json({ error: "Expected a JSON object body." }, 400);
  const body = input;
  const state = user(uid);
  if (typeof body.completed === "boolean") state.setup.completed = body.completed;
  if (typeof body.modelReady === "boolean") state.setup.modelReady = body.modelReady;
  const step = oneOf(body.step, SETUP_STEPS);
  if (step) state.setup.step = step;
  if (typeof body.providerId === "string" && providerIds().includes(body.providerId)) {
    state.setup.providerId = body.providerId;
  }
  if ("starterJob" in body) {
    if (body.starterJob === null) {
      delete state.setup.starterJob;
    } else {
      const starter = oneOf(body.starterJob, SETUP_STARTER_JOB_IDS);
      if (starter) state.setup.starterJob = starter;
    }
  }
  if (typeof body.sampleMode === "boolean") state.setup.sampleMode = body.sampleMode;
  save();
  return c.json(state.setup);
});

/** Ask first and Always allow differ from chat only in scheduled runs. The broker saves the signed choice first. */
async function setScheduledReads(c: Context, state: UserState, { id, policy: value, readAccounts }: Record<string, unknown>) {
  const policy = SCHEDULED_READ_CHOICES.find(choice => choice === value);
  const conn = state.connections.find(row => row.app === id);
  const ready = () => conn ? conn.state === "ready" && !connectionIsOff(conn)
    : hasActiveExtension(uid, "openbudget", { scheduled: true }) && Boolean(state.pluginSettings.openbudget?.enrollment);
  if (typeof id !== "string" || !policy || (!conn && id !== "openbudget")) return c.json({ error: "This scheduled permission cannot be changed." }, 400);
  // Following chat can also widen access, when chat already allows these reads.
  const widens = policy === "allow" || (policy === "inherit" && scheduledReadChoice(state, id) === "ask");
  const allowed = () => !widens || (canScheduleConnector(state, id) && ready());
  const named = () => policy !== "allow" || !conn || namesConnectedAccounts(conn, readAccounts);
  if (!allowed()) return c.json({ error: "Connect this app and turn on its scheduled access first." }, 409);
  // The vault would save the accounts that are named. Another one would stop every run, although Settings says Always allow.
  if (!named()) return c.json({ error: "The accounts changed. Refresh Connections." }, 409);
  await commitSignedBrokerAction(c);
  if (!allowed() || !named()) return c.json({ error: "The connection changed. Check it and try again." }, 409);
  setScheduledReadChoice(state, id, policy);
  emit(uid, { type: "settings", settings: state.settings });
  return c.json(state.settings);
}

settingsRoutes.patch("/settings/scheduled-connectors", async c => {
  const input = await parseJsonObject(c);
  if (!input) return c.json({ error: "Expected a JSON object body." }, 400);
  const { id, enabled } = input;
  const state = user(uid);
  if (input.policy !== undefined) return setScheduledReads(c, state, input);
  if (typeof id !== "string" || typeof enabled !== "boolean" || !validScheduledConnector(state, id) || isScheduledCapabilityLocked(id)) {
    return c.json({ error: "This scheduled connector setting cannot be changed." }, 400);
  }
  if (!enabled) await commitSignedBrokerAction(c);
  try {
    setScheduledAccess(state, id, enabled);
  } finally {
    // These keep their wider choice in a place of their own. It goes too, even if turning them off could not be saved.
    if (!enabled && (id === "garmin" || id === "oura") && scheduledHealthReadPolicy(uid, id) === "allow") {
      setHealthReadPolicies(uid, id, { scheduledReadPolicy: "inherit" });
    }
    if (!enabled && id === "composio" && scheduledComposioDisclosurePolicy(uid) === "trust") {
      setComposioDisclosurePolicies(uid, { scheduledPolicy: "inherit" });
    }
  }
  emit(uid, { type: "settings", settings: state.settings });
  return c.json(state.settings);
});

settingsRoutes.patch("/settings", async (c) => {
  const input = await parseJsonObject(c);
  if (!input) return c.json({ error: "Expected a JSON object body." }, 400);
  const body = input;
  const state = user(uid);
  const { profileName, defaultModel, defaultThinkingEffort, promptCacheRetention, backgroundModelTier, backgroundModel, theme, themeColor, textSize, locale, memoryEnabled, showTechnicalDetails, canvas, skillsInFileMenus, alerts, alertReplies, start, startTheme, tilesTurn, startLayout, startUndo, routing, automationBudget } = state.settings;
  const settings = { profileName, defaultModel, defaultThinkingEffort, promptCacheRetention, backgroundModelTier, backgroundModel, theme, themeColor, textSize, locale, memoryEnabled, showTechnicalDetails, canvas, skillsInFileMenus, alerts, alertReplies, start, startTheme, tilesTurn, startLayout, startUndo, routing, automationBudget };
  const previousLocale = locale;

  if (typeof body.profileName === "string") {
    settings.profileName = cleanProfileName(body.profileName);
  }
  if ("defaultModel" in body) {
    const model = body.defaultModel === null ? null : knownModel(body.defaultModel);
    if (model === undefined) return c.json({ error: "That model is not one this app offers." }, 400);
    settings.defaultModel = model;
  }
  if ("defaultThinkingEffort" in body) {
    const effort = oneOf(body.defaultThinkingEffort, THINKING_EFFORTS);
    if (!effort) return c.json({ error: "Choose off, low, medium, high, or max for thinking effort." }, 400);
    settings.defaultThinkingEffort = effort;
  }
  if ("promptCacheRetention" in body) {
    const retention = oneOf(body.promptCacheRetention, PROMPT_CACHE_RETENTIONS);
    if (!retention) return c.json({ error: 'Choose "short" or "long" for prompt cache retention.' }, 400);
    settings.promptCacheRetention = retention;
  }
  if ("backgroundModelTier" in body) {
    const tier = oneOf(body.backgroundModelTier, BACKGROUND_MODEL_TIERS);
    if (!tier) return c.json({ error: 'Choose "same" or "fast" for background tasks.' }, 400);
    settings.backgroundModelTier = tier;
  }
  if ("backgroundModel" in body) {
    const model = body.backgroundModel === null ? null : knownModel(body.backgroundModel);
    if (model === undefined) return c.json({ error: "That model is not one this app offers." }, 400);
    settings.backgroundModel = model;
  }
  settings.theme = oneOf(body.theme, ["system", "light", "dark"] as const) ?? settings.theme;
  settings.themeColor = oneOf(body.themeColor, THEME_COLORS) ?? settings.themeColor;
  settings.textSize = oneOf(body.textSize, ["small", "default", "large"] as const) ?? settings.textSize;
  const nextLocale = oneOf(body.locale, LOCALE_CODES);
  if (nextLocale) settings.locale = nextLocale;
  if (typeof body.memoryEnabled === "boolean") settings.memoryEnabled = body.memoryEnabled;
  if (typeof body.showTechnicalDetails === "boolean") settings.showTechnicalDetails = body.showTechnicalDetails;
  if (typeof body.canvas === "boolean") settings.canvas = body.canvas;
  if (typeof body.skillsInFileMenus === "boolean") settings.skillsInFileMenus = body.skillsInFileMenus;
  if (typeof body.alerts === "boolean") settings.alerts = body.alerts;
  if (typeof body.alertReplies === "boolean") settings.alertReplies = body.alertReplies;
  if (typeof body.start === "boolean") settings.start = body.start;
  settings.startTheme = oneOf(body.startTheme, START_THEMES) ?? settings.startTheme;
  if (typeof body.tilesTurn === "boolean") settings.tilesTurn = body.tilesTurn;
  if ("startLayout" in body) {
    const tiles = typeof body.startLayout === "string" ? readStart(body.startLayout) : null;
    if (body.startLayout !== null && !tiles) return c.json({ error: "Those tiles could not be saved." }, 400);
    settings.startLayout = tiles && writeStart(tiles);
    settings.startUndo = null;
  }
  if (body.startUndo === null) settings.startUndo = null;
  if (body.routing && typeof body.routing === "object" && !Array.isArray(body.routing)) {
    const r = body.routing as Record<string, unknown>;
    const pref = oneOf(r.preference, ["private", "balanced", "best-quality"] as readonly RoutingPreference[]);
    const prevRouting = state.settings.routing ?? { autoRoutingEnabled: false, preference: "balanced" as const };
    settings.routing = {
      autoRoutingEnabled: typeof r.autoRoutingEnabled === "boolean" ? r.autoRoutingEnabled : prevRouting.autoRoutingEnabled,
      preference: pref ?? prevRouting.preference,
      ...(typeof r.localOnlyScope === "boolean" ? { localOnlyScope: r.localOnlyScope } : prevRouting.localOnlyScope !== undefined ? { localOnlyScope: prevRouting.localOnlyScope } : {}),
    };
  }
  if (body.automationBudget && typeof body.automationBudget === "object" && !Array.isArray(body.automationBudget)) {
    const b = body.automationBudget as Record<string, unknown>;
    const prevBudget = state.settings.automationBudget ?? {
      resetHour: 0,
      timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      usedTodayCostMicros: 0,
      usedTodayRuns: 0,
      dayKey: new Date().toISOString().slice(0, 10),
    };
    settings.automationBudget = {
      ...prevBudget,
      ...(typeof b.maxCostMicros === "number" && Number.isInteger(b.maxCostMicros) && b.maxCostMicros >= 0 ? { maxCostMicros: b.maxCostMicros } : {}),
      ...(typeof b.maxRunsPerDay === "number" && Number.isInteger(b.maxRunsPerDay) && b.maxRunsPerDay >= 0 ? { maxRunsPerDay: b.maxRunsPerDay } : {}),
      ...(typeof b.resetHour === "number" && Number.isInteger(b.resetHour) && b.resetHour >= 0 && b.resetHour <= 23 ? { resetHour: b.resetHour } : {}),
      ...(typeof b.timezone === "string" && b.timezone.trim() ? { timezone: b.timezone.trim().slice(0, 64) } : {}),
    };
  }

  if ("defaultModel" in body || "backgroundModel" in body || "routing" in body) invalidatePendingSends(state.settings);
  commitPermission(state.settings, settings, settings.memoryEnabled ? {} : { memoryEnabled: false });
  if ("defaultModel" in body && settings.defaultModel?.provider === "local") {
    tryWarmupLocalModel(settings.defaultModel);
  }
  if (settings.locale !== previousLocale) {
    const { connections } = user(uid);
    for (const conn of connections) refreshAccountLabels(conn, settings.locale);
    emit(uid, { type: "connections", connections });
    publishExtensions(uid);
    void notifyPluginsLocaleChanged(uid);
  }
  return c.json(state.settings);
});

/** Not part of PATCH /settings, because experiments start and stop with it. `failed` lists the ones that had a problem. */
settingsRoutes.put("/settings/experimental", async (c) => {
  const body = await parseJsonObject(c);
  if (typeof body?.enabled !== "boolean") return c.json({ error: "Expected enabled to be true or false." }, 400);
  try {
    const failed = await setExperimentalAsync(uid, body.enabled);
    return c.json({ settings: user(uid).settings, failed });
  } catch (error) {
    return c.json({ error: plainError(error, "The change could not be completed.") }, 409);
  }
});

settingsRoutes.put("/personality", async (c) => {
  const input = await parseJsonObject(c);
  if (!input) return c.json({ error: "Expected a JSON object body." }, 400);
  const body = input;
  const state = user(uid);
  state.personality = {
    ...state.personality,
    ...personalityFields(body),
    preset: oneOf(body.preset, PRESETS) ?? state.personality.preset,
    instructions: typeof body.instructions === "string" ? body.instructions.slice(0, 4000) : state.personality.instructions,
  };
  save();
  return c.json(state.personality);
});

// POST, so it requires a signed v2 proof header and cannot be reached by following a link (a reply can contain one).
settingsRoutes.post("/export", async (c) => {
  if (transferInFlight) return c.json({ error: transferBusy }, 409);
  transferInFlight = true;
  let zip: Buffer;
  try {
    ({ zip } = await exportUserDataZip(uid));
  } catch (err) {
    if (err instanceof DataTransferError) return c.json({ error: err.message }, err.status);
    throw err;
  } finally {
    transferInFlight = false;
  }
  return c.body(new Uint8Array(zip), 200, {
    "Content-Type": "application/zip",
    "Content-Disposition": `attachment; filename="${BRAND.id}-export.zip"`,
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
  });
});

settingsRoutes.post("/import", async (c) => {
  if (isResetting()) return c.json({ error: "Reset is in progress. Try again when it finishes." }, 409);
  if (transferInFlight) return c.json({ error: transferBusy }, 409);
  const declared = Number(c.req.header("content-length") ?? "");
  if (Number.isFinite(declared) && declared > MAX_IMPORT_ZIP_BYTES) {
    return c.json({ error: "Import archive exceeds the 512 MiB limit." }, 413);
  }
  transferInFlight = true;
  try {
    const data = await readBoundedStream(c.req.raw.body, MAX_IMPORT_ZIP_BYTES, {
      idleTimeoutMs: 30_000,
      totalTimeoutMs: 120_000,
    });
    if (!data) return c.json({ error: "Import archive exceeds the 512 MiB limit." }, 413);
    if (!verifiedBody(c, data)) return c.json({ error: "The authenticated request body changed." }, 401);
    if (data.length === 0) return c.json({ error: "Choose a ZIP export file to import." }, 400);
    if (isResetting()) return c.json({ error: "Reset is in progress. Try again when it finishes." }, 409);
    const imported = await importUserDataZip(uid, data);
    if (imported.notes > 0) scheduleNotesIndexSync(uid);
    if (imported.files > 0) scheduleArtifactIndexSync(uid);
    if (imported.memories > 0) notesChanged(uid);
    const response: DataImportResponse = { imported, bootstrap: await bootstrap() };
    return c.json(response);
  } catch (err) {
    if (err instanceof DataTransferError) {
      return c.json({ error: err.message }, err.status);
    }
    throw err;
  } finally {
    transferInFlight = false;
  }
});

/** Clears built-in notes via the confined built-in Notes worker (since runtime denies direct writes to `DATA_DIR/notes`). */
export async function clearBuiltInNotesDirAsync(dir: string = join(DATA_DIR, "notes")): Promise<boolean> {
  if (sandboxAllowsFiles()) {
    try {
      const res = await notesFileRequest<{ allRemoved: boolean }>(dir, "clearBuiltinNotes", {});
      return res.allRemoved === true;
    } catch {
      return false;
    }
  }
  return !isSealed() && clearBuiltInNotesDir(dir);
}
export function clearBuiltInNotesDir(dir: string = join(DATA_DIR, "notes")): boolean {
  if (!existsSync(dir)) return true;
  let allRemoved = true;
  for (const name of readdirSync(dir)) {
    try {
      rmSync(join(dir, name), { recursive: true, force: true });
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === "EPERM" || code === "EACCES") {
        allRemoved = false;
        continue;
      }
      throw err;
    }
  }
  return allRemoved;
}

settingsRoutes.post("/reset", async (c) => {
  if (!hasPendingSignedBrokerAction(c)) return c.json({ error: new SignedActionExpired().message }, 409);
  const body = await optionalJsonObject(c);
  if (!body) return c.json({ error: "Expected a JSON object body." }, 400);
  const forgetKeys = body.forgetKeys === true;

  if (pendingResetBroadcast) {
    clearTimeout(pendingResetBroadcast);
    pendingResetBroadcast = null;
  }
  const ownResetFlag = !isResetting();
  if (ownResetFlag) setResetting(true);
  try {
    stopAllRuns(uid);
    clearScheduledRunTimers();
    cancelAllSignIns();
    clearCalDavCaches();
    clearMacCalendarCaches();
    clearDropboxCaches();
    let clearedHostPermissions = false;
    try {
      clearedHostPermissions = true;
      await getBrokerClient().call("permissions.clear");
      await signOutConnect();
      clearConnections(uid);
      await clearAllDirectSecretsAsync();
      // state.mcpServers is wiped by resetUser below, so remove saved MCP endpoint/token secrets consistently.
      await disconnectAllMcp(uid, true);
      clearElevenLabsCache({ forgetKey: forgetKeys });

      if (forgetKeys) {
        await getBrokerClient().call("vault.clearAll", {});
      }

      // Keep the current web restrictions until all host and credential withdrawals have succeeded.
      await commitSignedBrokerAction(c, true);
    } catch (err) {
      if (clearedHostPermissions) {
        const approved = await getBrokerClient().call<{ path: string; mode: string }[]>("permissions.folders").catch(() => undefined);
        if (approved) {
          try { reconcileFoldersWithBroker(uid, approved); } catch { /* Best-effort runtime UI sync after partial reset failure. */ }
        }
      }
      await discardSignedBrokerAction(c);
      if (err instanceof SignedActionExpired) return c.json({ error: err.message }, 409);
      throw err;
    }

    const warnings = new Set<ResetWarning>();
    // Credential and permission withdrawal above must succeed. For local stores, continue
    // independent cleanup even if one fails and retain the affected categories for recovery.
    const clean = async (area: ResetWarning, remove: () => unknown) => {
      try {
        if (await remove() === false) warnings.add(area);
      } catch {
        warnings.add(area);
      }
    };
    await clean("plugins", () => notifyPluginsReset({ forgetKeys }));
    await forgetAllClaudeSessions(forgetKeys);
    await clean("notes", clearBuiltInNotesDirAsync);
    await clean("files", removeChatFiles);
    await clean("files", removeAllDocks);
    await clean("files", () => forgetMail(uid));
    const fresh = resetUser(uid);
    const authoritativeWeb = await getBrokerClient().call<WebPolicyState>("web.initialize", {
      apps: installedWebConnectors(user(uid).connections).map(c => c.app),
    }).catch(() => undefined);
    if (authoritativeWeb) applyWebCommit(uid, { revision: 0, state: authoritativeWeb });
    await unlinkClaudeCode();
    // Stop any run that could have raced right before resetUser incremented the generation.
    stopAllRuns(uid);
    resetFileHelper();
    await clean("sessions", clearRunFiles);
    await clean("files", sweepChats);
    await clean("backups", removeStateBackups);
    await clean("device", () => getBrokerClient().call("vault.resetDeviceId", {}));
    await clean("logs", () => getBrokerClient().call("logs.clear", {}));
    await clean("device", () => rmSync(join(DATA_DIR, "device-id"), { force: true }));
    await clean("archive", clearContextArchive);
    await clean("index", () => dropMemoryIndex(uid));
    clearArtifactSearchCache();
    clearNotesSearchCache();
    if (warnings.size) fresh.resetWarnings = [...warnings];
    flush();
    // Starting over signs out every other browser; the one that asked stays signed in.
    await clearPairingTokens();
    await revokeOtherSessionsAsync(c);

    const data = await bootstrap();
    // Broadcast after the HTTP response returns and `isResetting()` clears so other tabs
    // reload cleanly without racing into 409 or aborting this request.
    pendingResetBroadcast = setTimeout(() => {
      pendingResetBroadcast = null;
      if (!isResetting() && user(uid).installId === data.installId) {
        emit(uid, { type: "reset", installId: data.installId });
      }
    }, 50);
    pendingResetBroadcast.unref();
    return c.json(data);
  } finally {
    if (ownResetFlag) setResetting(false);
  }
});
