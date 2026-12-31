export interface LinuxAutostart {
  file: string;
  /** The installed `~/.local/bin/unswitch` command can run, and its path can be written in a startup entry. */
  available(): boolean;
  enabled(): boolean;
  set(enabled: boolean): void;
}

export function linuxAutostart(options: { dataRoot: string; env?: NodeJS.ProcessEnv; home?: string }): LinuxAutostart;
