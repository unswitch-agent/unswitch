import { mkdirSync, renameSync, rmdirSync } from "node:fs";

// The atomic rename fails if its destination is a directory, even for a privileged CI process.
export function rejectReplacement(file: string) {
  const saved = file + ".fixture-backup";
  let hadFile = false;
  try {
    renameSync(file, saved);
    hadFile = true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
  }
  mkdirSync(file);
  return () => {
    rmdirSync(file);
    if (hadFile) renameSync(saved, file);
  };
}
