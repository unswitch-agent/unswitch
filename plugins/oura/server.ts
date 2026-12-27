// Oura Ring plugin entrypoint: registers six read-only Oura Cloud API v2 tools,
// protected `/api/plugins/oura/*` settings routes, browser `/oauth/oura/callback` handler,
// dynamic setup instructions, and encrypted vault cleanup hooks.

import { bool, obj, oneOf, opt, str } from "@earendil-works/pi-schema";
import { Hono } from "hono";
import { brandCopy } from "../../shared/brand.ts";
import { escapeHtml } from "../../shared/format.ts";
import type { BuiltInHarnessPlugin } from "../../server/core/plugins.ts";
import { optionalJsonObject } from "../../server/routes/validation.ts";
import { signInOnHostOnly } from "../../server/security/gate.ts";
import {
  capHealthJson,
  registerHealthConnectionProbe,
  revokeHealthAccess,
  settleHealthEndpoints,
  withHealthGate,
} from "../../server/connectors/health-consent.ts";
import { LOCAL_USER } from "../../server/store/db.ts";
import { withdrawCredentialOwner } from "../../server/store/permission-commit.ts";
import { OuraApiError, resolveOuraDateRange, resolveOuraDatetimeRange } from "./api.ts";
import { OURA_MANIFEST, ouraInstructions } from "./manifest.ts";
import {
  clearOuraVault,
  completeOuraOAuthCallback,
  disconnectOura,
  hasOuraConnection,
  ouraGet,
  ouraGetAllPages,
  ouraRedirectUri,
  ouraStatusAsync,
  saveOuraManualToken,
  startOuraOAuthFlowAsync,
  syncOuraStatusFromBroker,
  testOuraConnection,
} from "./settings.ts";

function requireOuraConnection(): void {
  if (!hasOuraConnection()) {
    throw new Error(
      "Oura Ring is not connected yet. Open Skills & Plugins → Oura Ring to create an OAuth app at https://developer.ouraring.com/applications and connect your account.",
    );
  }
}

registerHealthConnectionProbe("oura", async () => {
  await syncOuraStatusFromBroker();
  return hasOuraConnection();
});

const capJson = (data: unknown) => capHealthJson("Oura", data);

function oauthCallbackPage(ok: boolean, title: string, message: string): string {
  const appName = escapeHtml(brandCopy().name);
  return `<!doctype html><meta charset="utf-8"><title>${appName} — Oura Ring</title>
<body style="margin:0;display:grid;place-items:center;min-height:100vh;background:#eef3fb;color:#10213c;font-family:Inter,-apple-system,Segoe UI,sans-serif">
<div style="max-width:24rem;padding:2rem;text-align:center;background:#fff;border:1px solid #d8e1ee;border-radius:24px;box-shadow:0 12px 30px -18px rgba(15,23,42,.18)">
<h1 style="font-size:1.35rem;letter-spacing:-.02em;margin:0 0 .5rem;color:${ok ? "#0f5132" : "#991b1b"}">${escapeHtml(title)}</h1>
<p style="margin:0;color:#5c6a82;line-height:1.5;font-size:.9375rem">${escapeHtml(message)}</p></div></body>`;
}

function ouraSoftErrorNote(err: unknown): string | undefined {
  if (err instanceof OuraApiError && err.status === 400) {
    return err.message;
  }
  if (err instanceof OuraApiError && err.status === 403) {
    return "Not authorized for this scope (or requires an active Oura membership).";
  }
  if (err instanceof OuraApiError && err.status === 404) {
    return "No data recorded for this date range.";
  }
  return undefined;
}

function minMaxAvg(values: number[]): { min: number; max: number; avg: number } {
  let min = values[0];
  let max = values[0];
  let sum = 0;
  for (const v of values) {
    if (v < min) min = v;
    if (v > max) max = v;
    sum += v;
  }
  return { min, max, avg: Math.round((sum / values.length) * 10) / 10 };
}

function summarizeNumericSeries(series: unknown): Record<string, unknown> | undefined {
  if (!series || typeof series !== "object" || Array.isArray(series)) return undefined;
  const rec = series as Record<string, unknown>;
  const items = Array.isArray(rec.items) ? rec.items.filter((x): x is number => typeof x === "number" && Number.isFinite(x)) : [];
  if (!items.length) return undefined;
  const { min, max, avg } = minMaxAvg(items);
  return { intervalSeconds: rec.interval, samples: items.length, min, max, avg };
}

function stripOuraNoise(raw: unknown, extraOmit: readonly string[] = []): unknown {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return raw;
  const omit = new Set(["id", "timestamp", ...extraOmit]);
  return Object.fromEntries(
    Object.entries(raw as Record<string, unknown>).filter(([k, v]) => !omit.has(k) && v !== undefined && v !== null),
  );
}

function compactOuraDailyRecord(raw: unknown): unknown {
  return stripOuraNoise(raw);
}

function compactOuraDailyActivity(raw: unknown): unknown {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return raw;
  const rec = raw as Record<string, unknown>;
  const out = stripOuraNoise(raw, ["class_5_min", "met"]) as Record<string, unknown>;
  const metSummary = summarizeNumericSeries(rec.met);
  if (metSummary) out.met_summary = metSummary;
  return out;
}

function compactOuraSession(raw: unknown): unknown {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return raw;
  const rec = raw as Record<string, unknown>;
  const out = stripOuraNoise(raw, ["heart_rate", "heart_rate_variability", "motion_count"]) as Record<string, unknown>;
  const hrSummary = summarizeNumericSeries(rec.heart_rate);
  const hrvSummary = summarizeNumericSeries(rec.heart_rate_variability);
  const motionSummary = summarizeNumericSeries(rec.motion_count);
  if (hrSummary) out.heart_rate_summary = hrSummary;
  if (hrvSummary) out.hrv_summary = hrvSummary;
  if (motionSummary) out.motion_summary = motionSummary;
  return out;
}

function compactOuraWorkout(raw: unknown): unknown {
  return stripOuraNoise(raw);
}

function compactOuraTag(raw: unknown): unknown {
  return stripOuraNoise(raw);
}

function compactSleepPeriod(raw: unknown, includeSeries: boolean): unknown {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return raw;
  const s = raw as Record<string, unknown>;
  const out: Record<string, unknown> = {
    day: s.day,
    type: s.type,
    bedtime_start: s.bedtime_start,
    bedtime_end: s.bedtime_end,
    total_sleep_duration: s.total_sleep_duration,
    time_in_bed: s.time_in_bed,
    deep_sleep_duration: s.deep_sleep_duration,
    light_sleep_duration: s.light_sleep_duration,
    rem_sleep_duration: s.rem_sleep_duration,
    awake_time: s.awake_time,
    efficiency: s.efficiency,
    latency: s.latency,
    average_heart_rate: s.average_heart_rate,
    lowest_heart_rate: s.lowest_heart_rate,
    average_hrv: s.average_hrv,
    average_breath: s.average_breath,
    restless_periods: s.restless_periods,
    readiness_score_delta: s.readiness_score_delta,
    readiness: s.readiness,
    heart_rate_summary: summarizeNumericSeries(s.heart_rate),
    hrv_summary: summarizeNumericSeries(s.hrv),
    ...(includeSeries ? { heart_rate: s.heart_rate, hrv: s.hrv, sleep_phase_5_min: s.sleep_phase_5_min } : {}),
  };
  return Object.fromEntries(Object.entries(out).filter(([, v]) => v !== undefined && v !== null));
}

function summarizeHeartRatePoints(points: unknown[]): Record<string, unknown> {
  const bySource = new Map<string, { count: number; min: number; max: number; sum: number }>();
  const sources = new Set(["awake", "rest", "sleep", "workout", "live", "session"]);
  const valid: { bpm: number; source: string; timestamp: string }[] = [];
  for (const item of points) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    if (typeof rec.bpm !== "number" || !Number.isFinite(rec.bpm)) continue;
    const source = typeof rec.source === "string" && sources.has(rec.source) ? rec.source : "unknown";
    const timestamp = typeof rec.timestamp === "string" ? rec.timestamp : "";
    valid.push({ bpm: rec.bpm, source, timestamp });
    const bucket = bySource.get(source) ?? { count: 0, min: rec.bpm, max: rec.bpm, sum: 0 };
    bySource.set(source, bucket);
    bucket.count++;
    bucket.min = Math.min(bucket.min, rec.bpm);
    bucket.max = Math.max(bucket.max, rec.bpm);
    bucket.sum += rec.bpm;
  }

  const summaryBySource = Object.fromEntries(
    [...bySource].map(([k, v]) => [k, { count: v.count, minBpm: v.min, maxBpm: v.max, avgBpm: Math.round((v.sum / v.count) * 10) / 10 }]),
  );

  // Downsample long timelines cleanly to <= 120 evenly spaced points so charts remain crisp without flooding context.
  const maxPoints = 120;
  const stride = valid.length > maxPoints ? Math.ceil(valid.length / maxPoints) : 1;
  const timeline = stride === 1 ? valid : valid.filter((_, idx) => idx % stride === 0 || idx === valid.length - 1);

  const overallStats = valid.length ? minMaxAvg(valid.map((v) => v.bpm)) : null;
  return {
    totalReadings: valid.length,
    overall: overallStats
      ? {
          minBpm: overallStats.min,
          maxBpm: overallStats.max,
          avgBpm: overallStats.avg,
        }
      : null,
    bySource: summaryBySource,
    sampledStride: stride,
    timeline,
  };
}

export const ouraPlugin: BuiltInHarnessPlugin = {
  manifest: OURA_MANIFEST,
  needsSetup: () => !hasOuraConnection(),

  instructions: () => ouraInstructions(hasOuraConnection(), ouraRedirectUri()),

  tools: () => withHealthGate("oura", [
    {
      name: "oura_get_daily_summary",
      label: "Oura daily summary",
      live: true,
      description:
        "Fetch Oura daily Readiness, Sleep, and Activity scores and contributor breakdowns for a single YYYY-MM-DD date or date range (default: last 7 days, max 90 days).",
      parameters: obj({
        date: opt(str({ description: "Single calendar date (YYYY-MM-DD). Overrides startDate/endDate." })),
        startDate: opt(str({ description: "Range start date (YYYY-MM-DD). Defaults to 6 days before endDate." })),
        endDate: opt(str({ description: "Range end date (YYYY-MM-DD). Defaults to today." })),
        include: opt(
          oneOf(["all", "readiness", "sleep", "activity"], {
            description: 'Which daily summaries to fetch: "all" (default), "readiness", "sleep", or "activity".',
          }),
        ),
      }),
      running: () => "Checking Oura daily summary",
      run: async (a, _ctx, signal) => {
        requireOuraConnection();
        const range = resolveOuraDateRange(a, 7, 90);
        const include = a.include === undefined ? "all" : a.include;
        if (include !== "all" && include !== "readiness" && include !== "sleep" && include !== "activity") {
          throw new Error('Choose "all", "readiness", "sleep", or "activity" for include.');
        }
        const query = { start_date: range.startDate, end_date: range.endDate };

        const wantReadiness = include === "all" || include === "readiness";
        const wantSleep = include === "all" || include === "sleep";
        const wantActivity = include === "all" || include === "activity";
        const tasks: (readonly ["readiness" | "sleep" | "activity", Promise<{ data: unknown[]; truncated?: boolean }>])[] = [];
        if (wantReadiness) tasks.push(["readiness", ouraGetAllPages("/v2/usercollection/daily_readiness", query, signal)]);
        if (wantSleep) tasks.push(["sleep", ouraGetAllPages("/v2/usercollection/daily_sleep", query, signal)]);
        if (wantActivity) tasks.push(["activity", ouraGetAllPages("/v2/usercollection/daily_activity", query, signal)]);
        const settled = await settleHealthEndpoints(tasks, {
          signal,
          softErrorNote: ouraSoftErrorNote,
        });

        const readPage = (entry: { data?: unknown; truncated?: boolean; note?: string }) => {
          const page = entry.data as { data: unknown[]; truncated?: boolean } | undefined;
          return page;
        };
        const out: Record<string, unknown> = { range };
        let truncated = false;
        if (wantReadiness) {
          const page = readPage(settled.readiness);
          if (page?.truncated) truncated = true;
          out.dailyReadiness = page ? page.data.map(compactOuraDailyRecord) : { note: settled.readiness.note };
        }
        if (wantSleep) {
          const page = readPage(settled.sleep);
          if (page?.truncated) truncated = true;
          out.dailySleep = page ? page.data.map(compactOuraDailyRecord) : { note: settled.sleep.note };
        }
        if (wantActivity) {
          const page = readPage(settled.activity);
          if (page?.truncated) truncated = true;
          out.dailyActivity = page ? page.data.map(compactOuraDailyActivity) : { note: settled.activity.note };
        }
        if (truncated) out.truncated = true;

        return {
          text: capJson(out),
          summary: `Oura daily summary (${range.startDate} to ${range.endDate})`,
        };
      },
    },
    {
      name: "oura_get_sleep_periods",
      label: "Oura sleep periods",
      live: true,
      description:
        "Fetch detailed Oura sleep periods (deep/light/REM durations, efficiency, latency, lowest heart rate, average HRV, bedtime timestamps) over a YYYY-MM-DD date or range (default: last 7 days, max 90 days).",
      parameters: obj({
        date: opt(str({ description: "Single calendar date (YYYY-MM-DD)." })),
        startDate: opt(str({ description: "Range start date (YYYY-MM-DD). Defaults to 6 days before endDate." })),
        endDate: opt(str({ description: "Range end date (YYYY-MM-DD). Defaults to today." })),
        includeSeries: opt(bool({ description: "Set true to include raw 5-minute HR/HRV/sleep-stage sample arrays (default false for compact summaries)." })),
      }),
      running: () => "Checking Oura sleep periods",
      run: async (a, _ctx, signal) => {
        requireOuraConnection();
        const range = resolveOuraDateRange(a, 7, 90);
        const includeSeries = a.includeSeries === true;
        const page = await ouraGetAllPages(
          "/v2/usercollection/sleep",
          { start_date: range.startDate, end_date: range.endDate },
          signal,
        );
        const periods = page.data.map((item) => compactSleepPeriod(item, includeSeries));
        return {
          text: capJson({ range, count: periods.length, sleepPeriods: periods, ...(page.truncated ? { truncated: true } : {}) }),
          summary: `Loaded ${periods.length} Oura sleep ${periods.length === 1 ? "period" : "periods"}`,
        };
      },
    },
    {
      name: "oura_get_workouts",
      label: "Oura workouts & sessions",
      live: true,
      description:
        "Fetch Oura auto-detected or logged workouts (and optionally guided/unguided relaxation/breathing sessions) over a YYYY-MM-DD range (default: last 14 days, max 90 days).",
      parameters: obj({
        startDate: opt(str({ description: "Range start date (YYYY-MM-DD). Defaults to 13 days before endDate." })),
        endDate: opt(str({ description: "Range end date (YYYY-MM-DD). Defaults to today." })),
        includeSessions: opt(bool({ description: "Set true to also fetch Oura guided/unguided sessions." })),
      }),
      running: () => "Checking Oura workouts",
      run: async (a, _ctx, signal) => {
        requireOuraConnection();
        const range = resolveOuraDateRange(a, 14, 90);
        const includeSessions = a.includeSessions === true;
        const query = { start_date: range.startDate, end_date: range.endDate };

        const tasks: (readonly ["workouts" | "sessions", Promise<{ data: unknown[]; truncated?: boolean }>])[] = [
          ["workouts", ouraGetAllPages("/v2/usercollection/workout", query, signal)],
        ];
        if (includeSessions) tasks.push(["sessions", ouraGetAllPages("/v2/usercollection/session", query, signal)]);
        const settled = await settleHealthEndpoints(tasks, {
          signal,
          softErrorNote: ouraSoftErrorNote,
        });

        const workoutPage = settled.workouts.data as { data: unknown[]; truncated?: boolean } | undefined;
        let truncated = Boolean(workoutPage?.truncated);
        const out: Record<string, unknown> = {
          range,
          workouts: workoutPage ? workoutPage.data.map(compactOuraWorkout) : { note: settled.workouts.note },
        };
        if (includeSessions) {
          const sessionPage = settled.sessions.data as { data: unknown[]; truncated?: boolean } | undefined;
          if (sessionPage?.truncated) truncated = true;
          out.sessions = sessionPage ? sessionPage.data.map(compactOuraSession) : { note: settled.sessions.note };
        }
        if (truncated) out.truncated = true;
        const count = workoutPage ? workoutPage.data.length : 0;
        return {
          text: capJson(out),
          summary: count ? `Loaded ${count} Oura ${count === 1 ? "workout" : "workouts"}` : `Oura workouts (${range.startDate} to ${range.endDate})`,
        };
      },
    },
    {
      name: "oura_get_heart_rate",
      label: "Oura heart rate",
      live: true,
      description:
        "Fetch Oura continuous heart rate time-series summarized by source (awake, rest, sleep, workout) with a clean timeline. Pass `date` (YYYY-MM-DD) or ISO-8601 `startDatetime`..`endDatetime` (default: last 24 hours, max 7 days).",
      parameters: obj({
        date: opt(str({ description: "Single calendar date (YYYY-MM-DD) in UTC." })),
        startDatetime: opt(str({ description: "ISO-8601 start timestamp (e.g. 2026-11-23T00:00:00Z)." })),
        endDatetime: opt(str({ description: "ISO-8601 end timestamp (e.g. 2026-11-24T23:59:59Z)." })),
      }),
      running: () => "Checking Oura heart rate",
      run: async (a, _ctx, signal) => {
        requireOuraConnection();
        const range = resolveOuraDatetimeRange(a, 7);
        const page = await ouraGetAllPages(
          "/v2/usercollection/heartrate",
          { start_datetime: range.startDatetime, end_datetime: range.endDatetime },
          signal,
        );
        const points = page.data;
        return {
          text: capJson({ range, ...summarizeHeartRatePoints(points), ...(page.truncated ? { truncated: true } : {}) }),
          summary: `Loaded ${points.length} Oura heart rate readings`,
        };
      },
    },
    {
      name: "oura_get_stress_and_resilience",
      label: "Oura stress, resilience & cardio",
      live: true,
      description:
        "Fetch Oura daytime stress, resilience, nightly SpO2, cardiovascular age, and VO2 max over a YYYY-MM-DD range (default: last 14 days, max 90 days).",
      parameters: obj({
        startDate: opt(str({ description: "Range start date (YYYY-MM-DD). Defaults to 13 days before endDate." })),
        endDate: opt(str({ description: "Range end date (YYYY-MM-DD). Defaults to today." })),
        include: opt(
          oneOf(["all", "stress", "resilience", "spo2", "cardiovascular_age", "vo2_max"], {
            description: 'Which metrics to fetch: "all" (default), "stress", "resilience", "spo2", "cardiovascular_age", or "vo2_max".',
          }),
        ),
      }),
      running: () => "Checking Oura stress, resilience & cardio health",
      run: async (a, _ctx, signal) => {
        requireOuraConnection();
        const range = resolveOuraDateRange(a, 14, 90);
        const include = a.include === undefined ? "all" : a.include;
        if (
          include !== "all" &&
          include !== "stress" &&
          include !== "resilience" &&
          include !== "spo2" &&
          include !== "cardiovascular_age" &&
          include !== "vo2_max"
        ) {
          throw new Error('Choose "all", "stress", "resilience", "spo2", "cardiovascular_age", or "vo2_max" for include.');
        }
        const query = { start_date: range.startDate, end_date: range.endDate };

        const wantStress = include === "all" || include === "stress";
        const wantResilience = include === "all" || include === "resilience";
        const wantSpo2 = include === "all" || include === "spo2";
        const wantCardio = include === "all" || include === "cardiovascular_age";
        const wantVo2 = include === "all" || include === "vo2_max";

        const tasks: (readonly [
          "stress" | "resilience" | "spo2" | "cardiovascularAge" | "vo2Max",
          Promise<{ data: unknown[]; truncated?: boolean }>,
        ])[] = [];
        if (wantStress) tasks.push(["stress", ouraGetAllPages("/v2/usercollection/daily_stress", query, signal)]);
        if (wantResilience) tasks.push(["resilience", ouraGetAllPages("/v2/usercollection/daily_resilience", query, signal)]);
        if (wantSpo2) tasks.push(["spo2", ouraGetAllPages("/v2/usercollection/daily_spo2", query, signal)]);
        if (wantCardio) tasks.push(["cardiovascularAge", ouraGetAllPages("/v2/usercollection/daily_cardiovascular_age", query, signal)]);
        if (wantVo2) tasks.push(["vo2Max", ouraGetAllPages("/v2/usercollection/vO2_max", query, signal)]);

        const settled = await settleHealthEndpoints(tasks, { signal, softErrorNote: ouraSoftErrorNote });

        const out: Record<string, unknown> = { range };
        let truncated = false;
        const assignSection = (
          outKey: string,
          entry: { data?: unknown; note?: string },
        ) => {
          const page = entry.data as { data: unknown[]; truncated?: boolean } | undefined;
          if (page?.truncated) truncated = true;
          out[outKey] = page ? page.data.map(compactOuraDailyRecord) : { note: entry.note };
        };
        if (wantStress) assignSection("dailyStress", settled.stress);
        if (wantResilience) assignSection("dailyResilience", settled.resilience);
        if (wantSpo2) assignSection("dailySpo2", settled.spo2);
        if (wantCardio) assignSection("cardiovascularAge", settled.cardiovascularAge);
        if (wantVo2) assignSection("vo2Max", settled.vo2Max);
        if (truncated) out.truncated = true;

        return {
          text: capJson(out),
          summary: `Oura stress & cardio (${range.startDate} to ${range.endDate})`,
        };
      },
    },
    {
      name: "oura_get_profile_and_tags",
      label: "Oura profile & tags",
      live: true,
      description:
        "Fetch Oura personal profile info (age, weight, height, biological sex) and recent user-entered enhanced tags over a YYYY-MM-DD range (default: last 14 days).",
      parameters: obj({
        startDate: opt(str({ description: "Tag range start date (YYYY-MM-DD). Defaults to 13 days before endDate." })),
        endDate: opt(str({ description: "Tag range end date (YYYY-MM-DD). Defaults to today." })),
      }),
      running: () => "Checking Oura profile & tags",
      run: async (a, _ctx, signal) => {
        requireOuraConnection();
        const range = resolveOuraDateRange(a, 14, 90);
        const { profile, tags } = await settleHealthEndpoints(
          [
            ["profile", ouraGet("/v2/usercollection/personal_info", {}, signal)],
            ["tags", ouraGetAllPages("/v2/usercollection/enhanced_tag", { start_date: range.startDate, end_date: range.endDate }, signal)],
          ] as const,
          { signal, softErrorNote: ouraSoftErrorNote },
        );
        const tagPage = tags.data as { data: unknown[]; truncated?: boolean } | undefined;
        return {
          text: capJson({
            profile: profile.data ?? { note: profile.note },
            tagRange: range,
            tags: tagPage ? tagPage.data.map(compactOuraTag) : { note: tags.note },
            ...(tagPage?.truncated ? { truncated: true } : {}),
          }),
          summary: "Loaded Oura profile & tags",
        };
      },
    },
  ]),

  routes: (runtime) => {
    const router = new Hono();
    router.get("/status", async (c) => c.json(await ouraStatusAsync(runtime.contextFor(LOCAL_USER))));
    router.post("/oauth/start", signInOnHostOnly("Oura"), async (c) => {
      const body = await optionalJsonObject(c);
      if (!body) return c.json({ error: "Send a JSON object." }, 400);
      revokeHealthAccess(LOCAL_USER, "oura");
      const result = await startOuraOAuthFlowAsync(runtime.contextFor(LOCAL_USER), {
        clientId: typeof body.clientId === "string" ? body.clientId : undefined,
        clientSecret: typeof body.clientSecret === "string" ? body.clientSecret : undefined,
      });
      if (!result.ok) return c.json({ error: result.problem }, 400);
      return c.json({ authorizeUrl: result.authorizeUrl, redirectUri: result.redirectUri, status: result.status });
    });
    router.post("/token", async (c) => {
      const body = await optionalJsonObject(c);
      if (!body) return c.json({ error: "Send a JSON object." }, 400);
      if (typeof body.token !== "string") return c.json({ error: "Provide an Oura access token string." }, 400);
      revokeHealthAccess(LOCAL_USER, "oura");
      const result = await saveOuraManualToken(runtime.contextFor(LOCAL_USER), body.token);
      if (!result.ok) return c.json({ error: result.problem }, 400);
      revokeHealthAccess(LOCAL_USER, "oura");
      return c.json(await ouraStatusAsync(runtime.contextFor(LOCAL_USER)));
    });
    router.post("/test", async (c) => {
      const result = await testOuraConnection(runtime.contextFor(LOCAL_USER));
      if (!result.ok) return c.json({ error: result.problem }, 400);
      return c.json(result.status);
    });
    router.delete("/connection", async (c) => {
      const clearClient = c.req.query("clearClient") === "1";
      const status = await withdrawCredentialOwner({
        revokeRuntime: () => revokeHealthAccess(LOCAL_USER, "oura"),
        eraseVault: () => disconnectOura(runtime.contextFor(LOCAL_USER), clearClient),
      });
      return c.json(status);
    });
    return router;
  },

  publicRoutes: (runtime) => {
    const router = new Hono();
    router.get("/callback", async (c) => {
      c.header("Cache-Control", "no-store");
      c.header("Referrer-Policy", "no-referrer");
      const result = await completeOuraOAuthCallback(runtime.contextFor(LOCAL_USER), {
        code: c.req.query("code"),
        state: c.req.query("state"),
        error: c.req.query("error"),
        errorDescription: c.req.query("error_description"),
      }).catch(() => ({ ok: false as const, problem: "Oura sign-in could not be completed. Start sign-in again." }));
      if (!result.ok) {
        return c.html(oauthCallbackPage(false, "Oura sign-in did not finish", result.problem), 400);
      }
      revokeHealthAccess(LOCAL_USER, "oura");
      const note = result.email
        ? `Signed in as ${result.email}. You can close this tab and return to ${brandCopy().name}.`
        : `You can close this tab and return to ${brandCopy().name}.`;
      return c.html(oauthCallbackPage(true, "Oura Ring is connected", note), 200);
    });
    return router;
  },

  onBrokerReady: syncOuraStatusFromBroker,

  onToggle: (_ctx, enabled) => {
    if (!enabled) revokeHealthAccess(LOCAL_USER, "oura", undefined, { resetPolicy: false });
  },

  onReset: async ({ forgetKeys }) => {
    revokeHealthAccess(LOCAL_USER, "oura");
    if (forgetKeys) await clearOuraVault();
  },
};
