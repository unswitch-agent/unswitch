import type { HealthReadPolicy, ScheduledHealthPolicy } from "../../shared/types.ts";

export type GarminRegion = "global" | "cn";

export interface GarminStatus {
  connected: boolean;
  region: GarminRegion;
  keyHint?: string;
  tokenExpiresAt?: number;
  lastCheckedAt?: number;
  readPolicy: HealthReadPolicy;
  scheduledReadPolicy: ScheduledHealthPolicy;
}
