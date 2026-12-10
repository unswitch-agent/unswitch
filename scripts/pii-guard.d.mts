export interface PiiGuardViolation {
  rule: string;
  file: string;
  line?: number;
  message: string;
}

export function checkForbiddenFilePath(relPath: string): PiiGuardViolation | null;
export function scanTextForPii(
  text: string,
  relPath: string,
  opts?: { lineOffset?: number; alwaysScanGmailIds?: boolean },
): PiiGuardViolation[];
export function scanTextForSecrets(
  text: string,
  relPath: string,
  opts?: { lineOffset?: number },
): PiiGuardViolation[];
export function scanGitPatch(
  patchText: string,
  opts?: { checkSecrets?: boolean },
): PiiGuardViolation[];
export function scanCommitMessages(formattedLog: string): PiiGuardViolation[];
export function checkNoPiiInRepo(rootDir: string): PiiGuardViolation[];
