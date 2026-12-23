// Pure date-range chunking and response compaction helpers for Garmin Connect Personal API payloads.

import { GARMIN_MAX_RANGE_CHUNK_DAYS, GarminApiError, splitIsoDateRange } from "./api.ts";

export function asPlainObject(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function stripNullish(obj: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(obj).filter(([, v]) => v !== undefined && v !== null));
}

export function extractList(raw: unknown, keys: readonly string[]): unknown[] | null {
  if (Array.isArray(raw)) return raw;
  const rec = asPlainObject(raw);
  if (!rec) return null;
  for (const key of keys) {
    if (Array.isArray(rec[key])) return rec[key] as unknown[];
  }
  return null;
}

export function dedupeByDate(items: unknown[], dateKeys: readonly string[]): unknown[] {
  const seen = new Set<string>();
  const out: unknown[] = [];
  for (const item of items) {
    const rec = asPlainObject(item);
    let keyVal: string | undefined;
    if (rec) {
      for (const k of dateKeys) {
        if (typeof rec[k] === "string" && rec[k]) {
          keyVal = rec[k];
          break;
        }
      }
    }
    if (keyVal !== undefined) {
      if (seen.has(keyVal)) continue;
      seen.add(keyVal);
    }
    out.push(item);
  }
  return out;
}

export function mergeGarminChunkedList(
  chunks: unknown[],
  listKeys: readonly string[],
  dateKeys: readonly string[],
  compactItem: (item: unknown) => unknown,
): unknown {
  const merged: unknown[] = [];
  let allLists = chunks.length > 0;
  for (const chunk of chunks) {
    const list = extractList(chunk, listKeys);
    if (list) merged.push(...list);
    else allLists = false;
  }
  if (allLists) {
    return dedupeByDate(merged, dateKeys).map(compactItem);
  }
  return chunks.length === 1 ? compactItem(chunks[0]) : chunks.map(compactItem);
}

function summarizeNumberValues(values: number[]): { samples: number; min: number; max: number; avg: number } | undefined {
  if (!values.length) return undefined;
  let min = values[0];
  let max = values[0];
  let sum = 0;
  for (const v of values) {
    if (v < min) min = v;
    if (v > max) max = v;
    sum += v;
  }
  return { samples: values.length, min, max, avg: Math.round((sum / values.length) * 10) / 10 };
}

function summarizeGarminSeries(
  series: unknown,
  valueKey?: string,
  includeEndpoints = false,
): Record<string, unknown> | undefined {
  if (!Array.isArray(series) || !series.length) return undefined;
  const values: number[] = [];
  for (const entry of series) {
    if (typeof entry === "number" && Number.isFinite(entry)) {
      values.push(entry);
    } else if (Array.isArray(entry)) {
      // Supports [timestamp, value] and [timestamp, status, value, ...] tuples.
      const candidate = typeof entry[1] === "number" ? entry[1] : typeof entry[2] === "number" ? entry[2] : undefined;
      if (candidate !== undefined && Number.isFinite(candidate)) values.push(candidate);
    } else {
      const rec = asPlainObject(entry);
      if (rec && valueKey && typeof rec[valueKey] === "number" && Number.isFinite(rec[valueKey])) {
        values.push(rec[valueKey] as number);
      }
    }
  }
  const summary = summarizeNumberValues(values);
  if (!summary) return undefined;
  if (!includeEndpoints) return summary;
  return {
    samples: summary.samples,
    min: summary.min,
    max: summary.max,
    start: values[0],
    end: values[values.length - 1],
  };
}

export async function fetchGarminDateChunks<T>(
  startDate: string,
  endDate: string,
  fetcher: (chunk: { startDate: string; endDate: string }) => Promise<T>,
  signal?: AbortSignal,
  maxChunkDays = GARMIN_MAX_RANGE_CHUNK_DAYS,
): Promise<T[]> {
  const chunks = splitIsoDateRange(startDate, endDate, maxChunkDays);
  const results: T[] = [];
  let succeeded = 0;
  let last404: GarminApiError | undefined;
  for (const chunk of chunks) {
    if (signal?.aborted) {
      throw signal.reason ?? new Error("Request aborted.");
    }
    try {
      const value = await fetcher(chunk);
      succeeded++;
      if (value !== null && value !== undefined) results.push(value);
    } catch (err) {
      if (err instanceof GarminApiError && err.status === 404) {
        last404 = err;
        continue;
      }
      throw err;
    }
  }
  if (succeeded === 0 && last404) throw last404;
  return results;
}

export function pickActivitySummary(raw: unknown): unknown {
  const a = asPlainObject(raw);
  if (!a) return raw;
  const typeObj = asPlainObject(a.activityType);
  return stripNullish({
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
  });
}

const DAILY_SUMMARY_NOISE_KEYS = new Set([
  "userProfileId",
  "userProfilePK",
  "displayName",
  "userDailySummaryId",
  "uuid",
  "rule",
  "source",
  "privacyProtected",
  "wellnessDescription",
  "includesWellnessData",
  "includesActivityData",
  "includesCalorieConsumedData",
  "includesSingleMeasurement",
  "includesContinuousMeasurement",
  "wellnessStartTimeGmt",
  "wellnessStartTimeLocal",
  "wellnessEndTimeGmt",
  "wellnessEndTimeLocal",
  "durationInMilliseconds",
  "lastSyncTimestampGMT",
  "startTimeInSeconds",
  "startTimeOffsetInSeconds",
]);

export function compactGarminDailySummary(raw: unknown): unknown {
  const s = asPlainObject(raw);
  if (!s) return raw;
  const movement = asPlainObject(s.movement);
  const calories = asPlainObject(s.calories);
  const heartRate = asPlainObject(s.heartRate);
  const stress = asPlainObject(s.stress);
  const bodyBattery = asPlainObject(s.bodyBattery);
  const spo2 = asPlainObject(s.spo2);
  const intensityMinutes = asPlainObject(s.intensityMinutes);
  const respiration = asPlainObject(s.respiration);
  const hydration = asPlainObject(s.hydration);

  const cleaned = stripNullish({
    date: s.calendarDate,
    steps: s.totalSteps ?? movement?.steps,
    stepGoal: s.dailyStepGoal ?? movement?.stepGoal,
    distanceMeters: s.totalDistanceMeters ?? movement?.totalDistance ?? movement?.distance,
    activeKcal: s.activeKilocalories ?? calories?.activeKilocalories ?? calories?.activeCalories,
    bmrKcal: s.bmrKilocalories ?? calories?.bmrKilocalories ?? calories?.bmrCalories,
    totalKcal: s.totalKilocalories ?? calories?.totalKilocalories ?? calories?.totalCalories,
    burnedKcal: s.burnedKilocalories ?? calories?.burnedKilocalories,
    consumedKcal: s.consumedKilocalories ?? calories?.consumedKilocalories,
    restingHR: s.restingHeartRate ?? heartRate?.restingValue ?? heartRate?.restingHeartRate,
    minHR: s.minHeartRate ?? heartRate?.minValue ?? heartRate?.minHeartRate,
    maxHR: s.maxHeartRate ?? heartRate?.maxValue ?? heartRate?.maxHeartRate,
    avgRestingHR7d: s.lastSevenDaysAvgRestingHeartRate ?? heartRate?.lastSevenDaysAvgRestingHeartRate,
    avgStress: s.averageStressLevel ?? stress?.avgLevel ?? stress?.averageStressLevel,
    maxStress: s.maxStressLevel ?? stress?.maxLevel ?? stress?.maxStressLevel,
    stressSec: s.stressDuration ?? stress?.stressDuration,
    restStressSec: s.restStressDuration ?? stress?.restStressDuration,
    lowStressSec: s.lowStressDuration ?? stress?.lowStressDuration,
    medStressSec: s.mediumStressDuration ?? stress?.mediumStressDuration,
    highStressSec: s.highStressDuration ?? stress?.highStressDuration,
    bbCharged: s.bodyBatteryChargedValue ?? bodyBattery?.chargedValue,
    bbDrained: s.bodyBatteryDrainedValue ?? bodyBattery?.drainedValue,
    bbHigh: s.bodyBatteryHighestValue ?? bodyBattery?.highestValue ?? bodyBattery?.maxValue,
    bbLow: s.bodyBatteryLowestValue ?? bodyBattery?.lowestValue ?? bodyBattery?.minValue,
    bbRecent: s.bodyBatteryMostRecentValue ?? bodyBattery?.mostRecentValue,
    moderateMin: s.moderateIntensityMinutes ?? intensityMinutes?.moderate,
    vigorousMin: s.vigorousIntensityMinutes ?? intensityMinutes?.vigorous,
    intensityGoalMin: s.intensityMinutesGoal ?? intensityMinutes?.goal,
    highlyActiveSec: s.highlyActiveSeconds,
    activeSec: s.activeSeconds,
    sedentarySec: s.sedentarySeconds,
    sleepSec: s.sleepingSeconds,
    floorsUp: s.floorsAscended,
    floorsDown: s.floorsDescended,
    avgSpo2: s.averageSpo2 ?? spo2?.averageValue,
    minSpo2: s.lowestSpo2 ?? spo2?.lowestValue,
    latestSpo2: s.latestSpo2 ?? spo2?.latestValue,
    avgResp: s.avgWakingRespirationValue ?? respiration?.avgValue ?? respiration?.averageRespiration,
    maxResp: s.highestRespirationValue ?? respiration?.highestValue,
    minResp: s.lowestRespirationValue ?? respiration?.lowestValue,
    hydrationMl: s.hydrationIntakeInML ?? hydration?.intake,
    hydrationGoalMl: s.hydrationGoalInML ?? hydration?.goal,
  });
  if (Object.keys(cleaned).length > 0) return cleaned;
  return stripNullish(Object.fromEntries(Object.entries(s).filter(([k]) => !DAILY_SUMMARY_NOISE_KEYS.has(k))));
}

export function compactGarminDailyStat(raw: unknown): unknown {
  const s = asPlainObject(raw);
  if (!s) return raw;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(s)) {
    if (k === "userProfileId" || k === "userProfilePK" || k === "uuid" || k === "source") continue;
    if (v === undefined || v === null) continue;
    const nested = asPlainObject(v);
    out[k] = nested ? stripNullish(nested) : v;
  }
  return out;
}

function compactSleepScores(rawScores: unknown): {
  sleepScore?: unknown;
  sleepScoreQualifier?: unknown;
  sleepScoreDetails?: Record<string, unknown>;
} {
  const scores = asPlainObject(rawScores);
  if (!scores) return {};
  const overall = asPlainObject(scores.overall);
  const details: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(scores)) {
    if (k === "overall") continue;
    const sub = asPlainObject(v);
    if (typeof sub?.value === "number") details[k] = sub.value;
    else if (typeof v === "number") details[k] = v;
  }
  return {
    sleepScore: overall?.value,
    sleepScoreQualifier: overall?.qualifierKey,
    ...(Object.keys(details).length ? { sleepScoreDetails: details } : {}),
  };
}

export function compactGarminSleepSummary(raw: unknown): unknown {
  const s = asPlainObject(raw);
  if (!s) return raw;
  const scoreInfo = compactSleepScores(s.sleepScores);
  const need = asPlainObject(s.sleepNeed);
  const compactNeed = need
    ? stripNullish({ baseline: need.baseline, actual: need.actual, feedback: need.feedback })
    : undefined;
  return stripNullish({
    calendarDate: s.calendarDate,
    sleepTimeSeconds: s.sleepTimeSeconds,
    napTimeSeconds: s.napTimeSeconds,
    deepSleepSeconds: s.deepSleepSeconds,
    lightSleepSeconds: s.lightSleepSeconds,
    remSleepSeconds: s.remSleepSeconds,
    awakeSleepSeconds: s.awakeSleepSeconds,
    unmeasurableSleepSeconds: s.unmeasurableSleepSeconds,
    startTimeInSeconds: s.startTimeInSeconds,
    sleepStartTimestampLocal: s.sleepStartTimestampLocal,
    sleepEndTimestampLocal: s.sleepEndTimestampLocal,
    sleepScore: s.sleepScore ?? scoreInfo.sleepScore,
    sleepScoreQualifier: scoreInfo.sleepScoreQualifier,
    sleepScoreDetails: scoreInfo.sleepScoreDetails,
    averageHeartRate: s.averageHeartRate,
    lowestHeartRate: s.lowestHeartRate,
    avgSleepStress: s.avgSleepStress,
    averageRespiration: s.averageRespiration,
    averageSpO2Value: s.averageSpO2Value,
    lowestSpO2Value: s.lowestSpO2Value,
    avgOvernightHrv: s.avgOvernightHrv,
    hrvStatus: s.hrvStatus,
    bodyBatteryChange: s.bodyBatteryChange,
    sleepNeed: compactNeed && Object.keys(compactNeed).length ? compactNeed : undefined,
  });
}

const SLEEP_SERIES_KEYS = [
  "sleepHeartRate",
  "sleepStress",
  "sleepBodyBattery",
  "hrvData",
  "wellnessEpochRespirationDataDTOList",
  "wellnessEpochSPO2DataDTOList",
  "sleepMovement",
  "sleepLevels",
  "sleepRestlessMoments",
] as const;

export function compactGarminDailySleep(raw: unknown, includeSeries: boolean): unknown {
  const s = asPlainObject(raw);
  if (!s) return raw;
  const out: Record<string, unknown> = {
    dailySleepDTO: s.dailySleepDTO ? compactGarminSleepSummary(s.dailySleepDTO) : undefined,
    avgOvernightHrv: s.avgOvernightHrv,
    hrvStatus: s.hrvStatus,
    bodyBatteryChange: s.bodyBatteryChange,
    restingHeartRate: s.restingHeartRate,
    restlessMomentsCount: s.restlessMomentsCount,
    remSleepData: s.remSleepData,
    heartRateSummary: summarizeGarminSeries(s.sleepHeartRate, "value"),
    stressSummary: summarizeGarminSeries(s.sleepStress, "value"),
    bodyBatterySummary: summarizeGarminSeries(s.sleepBodyBattery, "value", true),
    hrvSummary: summarizeGarminSeries(s.hrvData, "value"),
    respirationSummary: summarizeGarminSeries(s.wellnessEpochRespirationDataDTOList, "respirationValue"),
    spo2Summary: summarizeGarminSeries(s.wellnessEpochSPO2DataDTOList, "spo2Reading"),
    sleepLevelsCount: Array.isArray(s.sleepLevels) ? s.sleepLevels.length : undefined,
    sleepMovementCount: Array.isArray(s.sleepMovement) ? s.sleepMovement.length : undefined,
  };
  if (includeSeries) {
    for (const key of SLEEP_SERIES_KEYS) {
      if (s[key] !== undefined) out[key] = s[key];
    }
  }
  return stripNullish(out);
}

export function compactGarminBodyBattery(raw: unknown, includeSeries: boolean): unknown {
  const b = asPlainObject(raw);
  if (!b) return raw;
  const valuesSummary = summarizeGarminSeries(b.bodyBatteryValuesArray, undefined, true);
  const fb = asPlainObject(b.bodyBatteryDynamicFeedbackEvent);
  const events = Array.isArray(b.bodyBatteryActivityEvents)
    ? b.bodyBatteryActivityEvents
        .map((ev) => {
          const rec = asPlainObject(ev);
          return rec
            ? stripNullish({
                type: rec.eventType,
                impact: rec.bodyBatteryImpact,
                durationSec: rec.durationInSeconds,
              })
            : undefined;
        })
        .filter((ev): ev is Record<string, unknown> => Boolean(ev && Object.keys(ev).length))
    : undefined;
  return stripNullish({
    date: b.date ?? b.calendarDate,
    charged: b.charged,
    drained: b.drained,
    ...(valuesSummary
      ? {
          min: valuesSummary.min,
          max: valuesSummary.max,
          start: valuesSummary.start,
          end: valuesSummary.end,
          samples: valuesSummary.samples,
        }
      : {}),
    level: fb?.bodyBatteryLevel,
    feedback: fb?.feedbackShortType,
    events: events?.length ? events : undefined,
    ...(includeSeries && b.bodyBatteryValuesArray !== undefined ? { bodyBatteryValuesArray: b.bodyBatteryValuesArray } : {}),
  });
}

export function compactGarminHrvItem(raw: unknown): unknown {
  const h = asPlainObject(raw);
  if (!h) return raw;
  const baseline = asPlainObject(h.baseline);
  const compactBaseline = baseline
    ? stripNullish({
        low: baseline.balancedLow,
        high: baseline.balancedUpper,
        lowUpper: baseline.lowUpper,
      })
    : undefined;
  return stripNullish({
    date: h.calendarDate,
    weeklyAvg: h.weeklyAvg,
    lastNightAvg: h.lastNightAvg,
    high5Min: h.lastNight5MinHigh,
    status: h.status,
    feedback: h.feedbackPhrase,
    baseline: compactBaseline && Object.keys(compactBaseline).length ? compactBaseline : undefined,
  });
}

export function compactGarminSingleHrv(raw: unknown, includeSeries: boolean): unknown {
  const h = asPlainObject(raw);
  if (!h) return raw;
  return stripNullish({
    hrvSummary: h.hrvSummary ? compactGarminHrvItem(h.hrvSummary) : undefined,
    hrvReadingsSummary: summarizeGarminSeries(h.hrvReadings, "hrvValue"),
    ...(includeSeries && h.hrvReadings !== undefined ? { hrvReadings: h.hrvReadings } : {}),
  });
}

function compactGarminMaxMetSport(raw: unknown): Record<string, unknown> | undefined {
  const s = asPlainObject(raw);
  if (!s) return undefined;
  const out = stripNullish({
    vo2MaxValue: s.vo2MaxValue,
    vo2MaxPreciseValue: s.vo2MaxPreciseValue,
    fitnessAge: s.fitnessAge,
    maxMetCategory: s.maxMetCategory,
  });
  return Object.keys(out).length ? out : undefined;
}

export function compactGarminMaxMet(raw: unknown): unknown {
  const m = asPlainObject(raw);
  if (!m) return raw;
  return stripNullish({
    calendarDate: m.calendarDate,
    generic: compactGarminMaxMetSport(m.generic),
    cycling: compactGarminMaxMetSport(m.cycling),
  });
}

function compactWeightEntry(raw: unknown): unknown {
  const w = asPlainObject(raw);
  if (!w) return raw;
  const latest = asPlainObject(w.latestWeight);
  const allMetrics = Array.isArray(w.allWeightMetrics) ? w.allWeightMetrics : undefined;
  return stripNullish({
    summaryDate: w.summaryDate ?? w.calendarDate ?? latest?.calendarDate,
    weight: latest?.weight ?? w.weight,
    bmi: latest?.bmi ?? w.bmi,
    bodyFat: latest?.bodyFat ?? w.bodyFat,
    bodyWater: latest?.bodyWater ?? w.bodyWater,
    boneMass: latest?.boneMass ?? w.boneMass,
    muscleMass: latest?.muscleMass ?? w.muscleMass,
    visceralFat: latest?.visceralFat ?? w.visceralFat,
    metabolicAge: latest?.metabolicAge ?? w.metabolicAge,
    measurementCount: allMetrics ? allMetrics.length : undefined,
  });
}

export function compactGarminWeightPayload(chunks: unknown[]): unknown {
  const dailyRows: unknown[] = [];
  const dateWeightRows: unknown[] = [];
  let sawDaily = false;
  let sawDateWeight = false;
  for (const chunk of chunks) {
    const rec = asPlainObject(chunk);
    if (rec && Array.isArray(rec.dailyWeightSummaries)) {
      sawDaily = true;
      dailyRows.push(...rec.dailyWeightSummaries);
    } else if (rec && Array.isArray(rec.dateWeightList)) {
      sawDateWeight = true;
      dateWeightRows.push(...rec.dateWeightList);
    } else if (Array.isArray(chunk)) {
      sawDateWeight = true;
      dateWeightRows.push(...chunk);
    }
  }
  if (sawDaily) {
    return { dailyWeightSummaries: dedupeByDate(dailyRows, ["summaryDate", "calendarDate"]).map(compactWeightEntry) };
  }
  if (sawDateWeight) {
    return { dateWeightList: dedupeByDate(dateWeightRows, ["calendarDate", "summaryDate"]).map(compactWeightEntry) };
  }
  return chunks.length === 1 ? chunks[0] : chunks;
}

export function compactGarminActivityDetail(raw: unknown): unknown {
  const a = asPlainObject(raw);
  if (!a) return raw;
  const knownKeys = ["activityId", "activityName", "summaryDTO", "metadataDTO", "splitSummaries", "geoPolylineDTO"];
  if (!knownKeys.some((k) => k in a)) return stripNullish(a);
  const typeDto = asPlainObject(a.activityTypeDTO) ?? asPlainObject(a.activityType);
  const eventDto = asPlainObject(a.eventTypeDTO) ?? asPlainObject(a.eventType);
  const summaryDto = asPlainObject(a.summaryDTO);
  const metaDto = asPlainObject(a.metadataDTO);
  const compactMeta = metaDto
    ? stripNullish(
        Object.fromEntries(
          Object.entries(metaDto).filter(([k]) => k !== "deviceSettings" && k !== "geoPolylineDTO" && k !== "polyline"),
        ),
      )
    : undefined;
  const splits = Array.isArray(a.splitSummaries)
    ? a.splitSummaries.map((s) => {
        const rec = asPlainObject(s);
        return rec ? stripNullish(rec) : s;
      })
    : undefined;
  return stripNullish({
    activityId: a.activityId,
    activityName: a.activityName,
    activityType: typeDto?.typeKey ?? a.activityType,
    eventType: eventDto?.typeKey ?? a.eventType,
    description: a.description,
    locationName: a.locationName,
    summaryDTO: summaryDto ? stripNullish(summaryDto) : undefined,
    metadataDTO: compactMeta && Object.keys(compactMeta).length ? compactMeta : undefined,
    splitSummaries: splits,
  });
}
