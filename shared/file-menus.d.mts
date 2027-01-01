export const PICTURES_FOLDER: string;
export const MADE_HERE: string;
export function linuxDataHome(env: NodeJS.ProcessEnv, home: string): string;
export function fileMenuPlaces(dataHome: string): { kde: string; extension: string; scripts: string };
export function removeMadeHere(file: string): void;
export function clearMenuScripts(folder: string, keep?: readonly string[]): void;
export function removeFileMenus(dataHome: string): void;
