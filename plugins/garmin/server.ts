// Garmin Connect plugin entrypoint: registers six read-only Garmin Personal API tools,
// `/api/plugins/garmin/*` settings/verification routes, dynamic setup instructions, and cleanup hooks.

import { int, obj, oneOf, opt, str } from "@earendil-works/pi-schema";
import { Hono } from "hono";
import type { BuiltInHarnessPlugin, PluginContext } from "../../server/core/plugins.ts";
import { optionalJsonObject } from "../../server/routes/validation.ts";
import {
  capHealthJson,
  registerHealthConnectionProbe,
  revokeHealthAccess,
  settleHealthEndpoints,
  withHealthGate,
} from "../../server/connectors/health-consent.ts";
import { LOCAL_USER } from "../../server/store/db.ts";
import { withdrawCredentialOwner } from "../../server/store/permission-commit.ts";
import { GARMIN_DAILY_STAT_METRICS, GarminApiError, garminDailyStatsPath, garminGet, resolveDateRange, todayIsoDate, validateIsoDate } from "./api.ts";
import { GARMIN_MANIFEST, garminInstructions } from "./manifest.ts";
import {
  clearGarminStatus,
  currentGarminRegion,
  garminStatus,
  hasGarminKey,
  removeGarminKey,
  saveGarminSettings,
  syncGarminStatusFromBroker,
  testGarminConnection,
} from "./settings.ts";
import type { GarminRegion } from "./types.ts";

const ACTIVITY_ID_RE = /^\d{1,20}$/;

registerHealthConnectionProbe("garmin", async () => {
  await syncGarminStatusFromBroker();
  return hasGarminKey();
});

function missingKeyError(): Error {
  return new Error(
    "Garmin Connect is not connected yet. Open Skills & Plugins → Garmin Connect, generate a Personal API Key at https://connect.garmin.com/app/settings/personalApiToken, paste it there, and click Verify & connect.",
  );
}

function requireGarminRegion(ctx: PluginContext): GarminRegion {
  if (!hasGarminKey()) throw missingKeyError();
  return currentGarminRegion(ctx);
}

const capJson = (data: unknown) => capHealthJson("Garmin", data);

function pickActivitySummary(raw: unknown): unknown {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return raw;
  const a = raw as Record<string, unknown>;
  const typeObj = a.activityType && typeof a.activityType === "object" ? (a.activityType as Record<string, unknown>) : undefined;
  const summary: Record<string, unknown> = {
    activityId: a.activityId,
    activityName: a.activityName,
    activityType: typeObj?.typeKey ?? a.activityType,
    startTimeLocal: a.startTimeLocal,
    startTimeGMT: a.startTimeGMT,
    distanceMeters: a.distance,
    durationSeconds: a.duration,
    movingDurationSeconds: a.movingDuration,
    elapsedDurationSeconds: a.elapsedDuration,
    elevationGainMeters: a.elevationGain,
    elevationLossMeters: a.elevationLoss,
    averageSpeedMps: a.averageSpeed,
    maxSpeedMps: a.maxSpeed,
    calories: a.calories,
    averageHR: a.averageHR,
    maxHR: a.maxHR,
    averageRunningCadenceSpm: a.averageRunningCadenceInStepsPerMinute,
    averageBikeCadenceRpm: a.averageBikingCadenceInRevPerMinute,
    avgPowerWatts: a.avgPower,
    normPowerWatts: a.normPower,
    aerobicTrainingEffect: a.aerobicTrainingEffect,
    anaerobicTrainingEffect: a.anaerobicTrainingEffect,
    trainingLoad: a.activityTrainingLoad,
    vO2MaxValue: a.vO2MaxValue,
    locationName: a.locationName,
    description: a.description,
  };
  return Object.fromEntries(Object.entries(summary).filter(([, v]) => v !== undefined && v !== null));
}

function garminSoftErrorNote(err: unknown): string | undefined {
  if (err instanceof GarminApiError && err.status === 404) return "No data recorded for this date range.";
  return undefined;
}

export const garminPlugin: BuiltInHarnessPlugin = {
  manifest: GARMIN_MANIFEST,
  onBrokerReady: syncGarminStatusFromBroker,
  needsSetup: () => !hasGarminKey(),

  instructions: () => garminInstructions(hasGarminKey()),

  tools: (pluginCtx) => withHealthGate("garmin", [
    {
      name: "garmin_get_activities",
      label: "Garmin activities",
      live: true,
      description:
        "Search and list recent Garmin Connect workouts/activities with distance, duration, heart rate, speed, elevation, calories, and training effect. All dates use YYYY-MM-DD.",
      parameters: obj({
        limit: opt(int({ description: "Number of activities to return (1-50, default 15)." })),
        start: opt(int({ description: "Pagination offset (default 0)." })),
        startDate: opt(str({ description: "Optional start date filter (YYYY-MM-DD)." })),
        endDate: opt(str({ description: "Optional end date filter (YYYY-MM-DD)." })),
        activityType: opt(str({ description: 'Optional Garmin activity type key (e.g. "running", "cycling", "swimming", "walking", "hiking", "strength_training").' })),
      }),
      running: () => "Checking Garmin activities",
      run: async (a, _ctx, signal) => {
        const region = requireGarminRegion(pluginCtx);
        const limit = a.limit ?? 15, start = a.start ?? 0;
        if (!Number.isSafeInteger(limit) || limit < 1 || limit > 50 || !Number.isSafeInteger(start) || start < 0) throw new Error("Choose a limit from 1 to 50 and a non-negative integer offset.");
        if (a.activityType !== undefined && (typeof a.activityType !== "string" || !/^[a-z][a-z0-9_]{0,63}$/.test(a.activityType))) throw new Error("Choose a Garmin activity type key.");
        const startDate = a.startDate ? validateIsoDate(a.startDate, "startDate") : undefined;
        const endDate = a.endDate ? validateIsoDate(a.endDate, "endDate") : undefined;
        const activityType = typeof a.activityType === "string" && a.activityType.trim() ? a.activityType.trim() : undefined;

        const raw = await garminGet<unknown>(
          region,
          "/activitylist-service/activities/search/activities",
          { start, limit, startDate, endDate, activityType },
          signal,
        );
        const list = Array.isArray(raw) ? raw.map(pickActivitySummary) : raw;
        const count = Array.isArray(list) ? list.length : 0;
        return {
          text: capJson({ count, start, limit, filters: { startDate, endDate, activityType }, activities: list }),
          summary: count ? `Loaded ${count} Garmin ${count === 1 ? "activity" : "activities"}` : "No Garmin activities found",
        };
      },
    },
    {
      name: "garmin_get_activity_details",
      label: "Garmin activity details",
      live: true,
      description: "Fetch detailed metrics, metadata, and summary splits for a single Garmin activity by its numeric activityId.",
      parameters: obj({
        activityId: str({ description: "Numeric Garmin activityId from garmin_get_activities." }),
      }),
      running: () => "Loading Garmin activity details",
      run: async (a, _ctx, signal) => {
        const region = requireGarminRegion(pluginCtx);
        const id = String(a.activityId ?? "").trim();
        if (!ACTIVITY_ID_RE.test(id)) {
          throw new Error("activityId must be a numeric Garmin activity ID.");
        }
        const detail = await garminGet<unknown>(region, `/activity-service/activity/${id}`, {}, signal);
        return {
          text: capJson(detail),
          summary: `Loaded Garmin activity ${id}`,
        };
      },
    },
    {
      name: "garmin_get_daily_summary",
      label: "Garmin daily summary",
      live: true,
      description:
        "Fetch Garmin daily wellness summaries (steps, resting heart rate, calories, stress, hydration) for a single date or YYYY-MM-DD date range (default: last 7 days, max 90 days).",
      parameters: obj({
        date: opt(str({ description: "Single calendar date (YYYY-MM-DD). Overrides startDate/endDate." })),
        startDate: opt(str({ description: "Range start date (YYYY-MM-DD). Defaults to 6 days before endDate." })),
        endDate: opt(str({ description: "Range end date (YYYY-MM-DD). Defaults to today." })),
        includeStats: opt(
          oneOf(["none", "steps", "stress", "hydration", "all"], {
            description: 'Optional extra daily stat breakdowns to fetch alongside summaries (default "none").',
          }),
        ),
      }),
      running: () => "Checking Garmin daily summary",
      run: async (a, _ctx, signal) => {
        const region = requireGarminRegion(pluginCtx);
        const range = resolveDateRange(a, 7, 90);
        const rawInclude = a.includeStats === undefined ? "none" : a.includeStats;
        if (
          rawInclude !== "none" &&
          rawInclude !== "all" &&
          !GARMIN_DAILY_STAT_METRICS.includes(rawInclude as (typeof GARMIN_DAILY_STAT_METRICS)[number])
        ) {
          throw new GarminApiError(`Unsupported Garmin daily stat. Use one of: none, all, ${GARMIN_DAILY_STAT_METRICS.join(", ")}.`);
        }
        const wanted = rawInclude === "all" ? [...GARMIN_DAILY_STAT_METRICS] : rawInclude !== "none" ? [rawInclude] : [];
        // Built by the API layer, which refuses any metric outside its fixed set before a request is sent.
        const statPaths = wanted.map((metric) => garminDailyStatsPath(metric, range.startDate, range.endDate));

        let summaries: unknown;
        try {
          summaries = await garminGet<unknown>(
            region,
            "/usersummary-service/v2/dailysummaries",
            { startDate: range.startDate, endDate: range.endDate },
            signal,
          );
        } catch (err) {
          if (range.singleDate && err instanceof GarminApiError && err.status === 404) {
            summaries = await garminGet<unknown>(
              region,
              "/usersummary-service/usersummary/daily",
              { calendarDate: range.singleDate },
              signal,
            );
          } else {
            throw err;
          }
        }

        const extra: Record<string, unknown> = {};
        if (wanted.length) {
          const settled = await settleHealthEndpoints(
            wanted.map((metric, idx) => [metric, garminGet<unknown>(region, statPaths[idx], {}, signal)] as const),
            { signal, softErrorNote: garminSoftErrorNote, requireAnySuccess: false },
          );
          for (const metric of wanted) {
            const res = settled[metric];
            extra[metric] = res.data ?? { note: res.note };
          }
        }

        return {
          text: capJson({ range: { startDate: range.startDate, endDate: range.endDate }, dailySummaries: summaries, ...(wanted.length ? { stats: extra } : {}) }),
          summary: `Garmin summary (${range.startDate} to ${range.endDate})`,
        };
      },
    },
    {
      name: "garmin_get_sleep",
      label: "Garmin sleep",
      live: true,
      description:
        "Fetch Garmin sleep data: detailed single-night sleep stages and scores when `date` is given (or by default for today), or multi-day sleep summaries for `startDate`..`endDate`.",
      parameters: obj({
        date: opt(str({ description: "Single night date (YYYY-MM-DD) for detailed sleep stages, scores, and timestamps." })),
        startDate: opt(str({ description: "Range start date (YYYY-MM-DD) for multi-day sleep summaries." })),
        endDate: opt(str({ description: "Range end date (YYYY-MM-DD) for multi-day sleep summaries." })),
      }),
      running: () => "Checking Garmin sleep",
      run: async (a, _ctx, signal) => {
        const region = requireGarminRegion(pluginCtx);
        const wantsRange = Boolean(!a.date && (a.startDate || a.endDate));
        if (wantsRange) {
          const range = resolveDateRange(a, 7, 90);
          const summaries = await garminGet<unknown>(
            region,
            "/sleep-service/sleep/dailySleepSummariesByDate",
            { startDate: range.startDate, endDate: range.endDate },
            signal,
          );
          return {
            text: capJson({ range: { startDate: range.startDate, endDate: range.endDate }, sleepSummaries: summaries }),
            summary: `Garmin sleep (${range.startDate} to ${range.endDate})`,
          };
        }
        const date = a.date ? validateIsoDate(a.date, "date") : todayIsoDate();
        const sleep = await garminGet<unknown>(region, "/sleep-service/sleep/dailySleep", { date }, signal);
        return {
          text: capJson({ date, sleep }),
          summary: `Garmin sleep for ${date}`,
        };
      },
    },
    {
      name: "garmin_get_recovery",
      label: "Garmin recovery (HRV & Body Battery)",
      live: true,
      description:
        "Fetch Garmin HRV (Heart Rate Variability) and Body Battery daily reports for a single date or YYYY-MM-DD range (default: last 7 days, max 90 days).",
      parameters: obj({
        date: opt(str({ description: "Single calendar date (YYYY-MM-DD)." })),
        startDate: opt(str({ description: "Range start date (YYYY-MM-DD). Defaults to 6 days before endDate." })),
        endDate: opt(str({ description: "Range end date (YYYY-MM-DD). Defaults to today." })),
      }),
      running: () => "Checking Garmin HRV & Body Battery",
      run: async (a, _ctx, signal) => {
        const region = requireGarminRegion(pluginCtx);
        const range = resolveDateRange(a, 7, 90);
        const hrvPath = range.singleDate
          ? `/hrv-service/hrv/${range.singleDate}`
          : `/hrv-service/hrv/daily/${range.startDate}/${range.endDate}`;

        const { hrv, bodyBattery } = await settleHealthEndpoints(
          [
            ["hrv", garminGet<unknown>(region, hrvPath, {}, signal)],
            [
              "bodyBattery",
              garminGet<unknown>(
                region,
                "/wellness-service/wellness/bodyBattery/reports/daily",
                { startDate: range.startDate, endDate: range.endDate },
                signal,
              ),
            ],
          ] as const,
          { signal, softErrorNote: garminSoftErrorNote },
        );
        return {
          text: capJson({
            range: { startDate: range.startDate, endDate: range.endDate },
            hrv: hrv.data ?? { note: hrv.note },
            bodyBattery: bodyBattery.data ?? { note: bodyBattery.note },
          }),
          summary: `Garmin recovery (${range.startDate} to ${range.endDate})`,
        };
      },
    },
    {
      name: "garmin_get_metrics",
      label: "Garmin VO2 max & weight",
      live: true,
      description:
        "Fetch Garmin physiological metrics (VO2 max / Max MET) and weight / body composition over a YYYY-MM-DD date range (default: last 30 days, max 90 days).",
      parameters: obj({
        startDate: opt(str({ description: "Range start date (YYYY-MM-DD). Defaults to 29 days before endDate." })),
        endDate: opt(str({ description: "Range end date (YYYY-MM-DD). Defaults to today." })),
        metric: opt(oneOf(["all", "vo2max", "weight"], { description: 'Which metrics to fetch: "all" (default), "vo2max", or "weight".' })),
      }),
      running: () => "Checking Garmin VO2 max & weight",
      run: async (a, _ctx, signal) => {
        const region = requireGarminRegion(pluginCtx);
        const range = resolveDateRange(a, 30, 90);
        const metric = a.metric === undefined ? "all" : a.metric;
        if (metric !== "all" && metric !== "vo2max" && metric !== "weight") {
          throw new Error('Choose "all", "vo2max", or "weight" for metric.');
        }

        const fetchWeight = async (): Promise<unknown> => {
          try {
            return await garminGet<unknown>(region, `/weight-service/weight/range/${range.startDate}/${range.endDate}`, {}, signal);
          } catch (err) {
            if (err instanceof GarminApiError && err.status === 404) {
              return garminGet<unknown>(region, `/weight-service/weight/all/${range.startDate}/${range.endDate}`, {}, signal);
            }
            throw err;
          }
        };

        const wantVo2 = metric === "all" || metric === "vo2max";
        const wantWeight = metric === "all" || metric === "weight";
        const tasks: (readonly ["vo2" | "weight", Promise<unknown>])[] = [];
        if (wantVo2) tasks.push(["vo2", garminGet<unknown>(region, `/metrics-service/metrics/maxmet/daily/${range.startDate}/${range.endDate}`, {}, signal)]);
        if (wantWeight) tasks.push(["weight", fetchWeight()]);
        const settled = await settleHealthEndpoints(tasks, { signal, softErrorNote: garminSoftErrorNote });

        const out: Record<string, unknown> = { range: { startDate: range.startDate, endDate: range.endDate } };
        if (wantVo2) {
          out.maxMetVo2 = settled.vo2.data ?? { note: settled.vo2.note };
        }
        if (wantWeight) {
          out.weight = settled.weight.data ?? { note: settled.weight.note };
        }

        return {
          text: capJson(out),
          summary: `Garmin metrics (${range.startDate} to ${range.endDate})`,
        };
      },
    },
  ]),

  routes: (runtime) => {
    const router = new Hono();
    router.get("/status", async (c) => c.json(await garminStatus(runtime.contextFor(LOCAL_USER))));
    router.post("/config", async (c) => {
      const body = await optionalJsonObject(c);
      if (!body) return c.json({ error: "Expected a JSON object body." }, 400);
      if (body.region !== undefined && body.region !== "cn" && body.region !== "global") {
        return c.json({ error: 'Choose "global" or "cn" for Garmin region.' }, 400);
      }
      if (body.key !== undefined && typeof body.key !== "string") {
        return c.json({ error: "Expected a string Garmin Personal API Key." }, 400);
      }
      const region: GarminRegion | undefined = body.region;
      const key = typeof body.key === "string" ? body.key : undefined;
      if (key?.trim()) revokeHealthAccess(LOCAL_USER, "garmin");
      const result = await saveGarminSettings(runtime.contextFor(LOCAL_USER), { region, key });
      if (!result.ok) return c.json({ error: result.problem }, 400);
      revokeHealthAccess(LOCAL_USER, "garmin");
      return c.json(await garminStatus(runtime.contextFor(LOCAL_USER)));
    });
    router.post("/test", async (c) => {
      const result = await testGarminConnection(runtime.contextFor(LOCAL_USER));
      if (!result.ok) return c.json({ error: result.problem }, 400);
      return c.json(result.status);
    });
    router.delete("/key", async (c) => {
      const status = await withdrawCredentialOwner({
        revokeRuntime: () => revokeHealthAccess(LOCAL_USER, "garmin"),
        eraseVault: () => removeGarminKey(runtime.contextFor(LOCAL_USER)),
      });
      return c.json(status);
    });
    return router;
  },

  onToggle: (_ctx, enabled) => {
    if (!enabled) revokeHealthAccess(LOCAL_USER, "garmin", undefined, { resetPolicy: false });
  },

  onReset: ({ forgetKeys }) => {
    if (forgetKeys) clearGarminStatus();
    revokeHealthAccess(LOCAL_USER, "garmin");
  },
};
