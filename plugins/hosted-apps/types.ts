// Apps that people make by describing them (an experiment, see server/apps/README.md).
// An app is a tile that can do more: it has the tile's ID, and its code says what the tile and its page show.
import type { TileContent } from "@unswitch/cards/tiles";
import type { TileId } from "../../shared/tiles.ts";

export const MAX_APPS = 20;
export const MAX_APP_CODE = 60_000;
export const MAX_APP_ABOUT = 2_000;
/** As JSON. All of it goes to the app and back with every press. */
export const MAX_APP_DATA = 512 * 1024;
export const MAX_APP_SCREEN = 512 * 1024;
export const MAX_APP_VERSIONS = 20;

export type AppInput = Record<string, unknown>;

export interface AppField {
  name: string;
  label: string;
  kind: "text" | "long" | "number" | "date" | "time" | "choice" | "switch" | "slider";
  value?: string | number | boolean;
  options?: { value: string; label: string }[];
  min?: number;
  max?: number;
  step?: number;
  required?: boolean;
}

/** What an app's page is made of. The app says what there is, and Unswitch draws it, so no part takes a color, a font or a link. */
export type AppPart =
  | { type: "text"; text: string; look?: "title" | "muted" | "good" | "warning" }
  /** Anything a tile can show. `check` and `pick` name the actions for ticking a row and choosing one. */
  | { type: "show"; content: TileContent; check?: string; pick?: string }
  | { type: "table"; columns: string[]; rows: string[][] }
  | { type: "button"; label: string; do: string; input?: AppInput; look?: "main" | "danger"; ask?: string }
  | { type: "form"; do: string; submit: string; fields: AppField[]; input?: AppInput }
  | { type: "row"; parts: AppPart[] }
  | { type: "section"; title: string; parts: AppPart[] }
  | { type: "tabs"; tabs: { label: string; parts: AppPart[] }[] };

export interface AppVersion { at: number; words: string }

/** What a window gets to see of an app. Its code and data stay on the computer. */
export interface AppView {
  id: TileId;
  about: string;
  screen: AppPart[];
  /** The tile's revision this screen belongs to. */
  revision: number;
  /** The screen is the last one that worked, and this is what went wrong since. */
  error?: string;
  paused?: true;
  /** Only for an app that reads from connections: when it last got something, and what it could not read then. */
  refresh?: {
    at?: number;
    missing: string[];
    /** The conversation of the last refresh. */
    chatId?: string;
    /** What it reads that is turned off for scheduled tasks. */
    off: string[];
  };
  /** Newest first. The first one is in use. */
  versions: AppVersion[];
}
