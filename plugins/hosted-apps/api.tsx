import type { AppInput, AppView } from "./types";
import type { TileRefresh } from "@unswitch/cards/tiles";
import type { TileId } from "@shared/tiles";
import { apiRequest } from "@/lib/api";

export interface ListedApp { id: TileId; about: string; failed: boolean; paused: boolean }

const at = (id: TileId) => `/plugins/hosted-apps/apps/${encodeURIComponent(id)}`;
export const appsApi = {
  list: () => apiRequest<{ apps: ListedApp[] }>("GET", "/plugins/hosted-apps/apps"),
  read: (id: TileId) => apiRequest<AppView>("GET", at(id)),
  press: (id: TileId, action?: string, input?: AppInput) => apiRequest<AppView>("POST", `${at(id)}/press`, { action, input }),
  refresh: (id: TileId, byItself?: boolean) => apiRequest<AppView>("POST", `${at(id)}/refresh`, { byItself }),
  back: (id: TileId, version: number) => apiRequest<AppView>("POST", `${at(id)}/back`, { at: version }),
  schedule: (id: TileId, refresh: TileRefresh) => apiRequest<AppView>("PUT", `${at(id)}/schedule`, { refresh }),
  pause: (id: TileId, paused: boolean) => apiRequest<AppView>("PUT", `${at(id)}/paused`, { paused }),
};
