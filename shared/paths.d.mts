export interface BrandPathSpec {
  id: string;
  name: string;
  envPrefix?: string;
}

export function defaultDataDirForBrand(
  brand?: BrandPathSpec,
  platform?: NodeJS.Platform | string,
  env?: NodeJS.ProcessEnv,
  home?: string,
): string;

export function defaultRuntimeLogDirForBrand(
  brand?: BrandPathSpec,
  platform?: NodeJS.Platform | string,
  env?: NodeJS.ProcessEnv,
  home?: string,
): string;
