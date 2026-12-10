import type { HealthReadPolicy, ScheduledHealthPolicy } from "../../shared/types.ts";

export type OuraAuthMode = "oauth" | "token";

export interface OuraStatus {
  connected: boolean;
  authMode?: OuraAuthMode;
  hasClientCredentials: boolean;
  clientId?: string;
  email?: string;
  tokenHint?: string;
  expiresAt?: number;
  hasRefreshToken: boolean;
  redirectUri: string;
  developerPortalUrl: string;
  lastCheckedAt?: number;
  readPolicy: HealthReadPolicy;
  scheduledReadPolicy: ScheduledHealthPolicy;
}
