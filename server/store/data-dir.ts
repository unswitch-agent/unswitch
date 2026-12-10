// Pure data-directory resolution shared by both the broker and runtime without pulling in `server/store/db.ts`.
import { mkdtempSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { BRAND, brandCopy, envName } from "../../shared/brand.ts";
import { defaultDataDirForBrand } from "../../shared/paths.mjs";

/**
 * Standard OS-native user application data directory (outside the code repository):
 * - macOS:   ~/Library/Application Support/<BrandName>
 * - Windows: %LOCALAPPDATA%\<BrandName> (fallback: ~/AppData/Local/<BrandName>)
 * - Linux:   $XDG_DATA_HOME/<brandId> (fallback: ~/.local/share/<brandId>)
 */
export function defaultDataDir(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
  home = homedir(),
): string {
  return defaultDataDirForBrand({ id: BRAND.id, name: brandCopy().name }, platform, env, home);
}

/**
 * Where this run keeps its data: the folder named in the environment, else the default above.
 * Under Node's test runner, with no folder named, a throwaway one is used instead of the default.
 */
function resolveDataDir(): string {
  const named = process.env[envName("DATA_DIR")]?.trim();
  if (named) return resolve(named);
  if (process.env.NODE_TEST_CONTEXT) return mkdtempSync(join(tmpdir(), `${BRAND.id}-test-data-`));
  return resolve(defaultDataDir());
}

export const DATA_DIR = resolveDataDir();
