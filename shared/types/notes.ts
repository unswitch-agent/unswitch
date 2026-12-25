// Built-in hierarchical Markdown notes & to-do workspace types.

export type NotesProvider = "builtin" | "obsidian";

export interface NotesConfig {
  provider: NotesProvider;
  /** Filesystem folder path for Built-in Notes (<DATA_DIR>/notes) or an Obsidian vault. */
  path?: string;
  /** ID of the automatically managed always-in-mind memory describing where notes & to-dos live. */
  memoryId?: string;
  /** They were kept in Notion before that stopped being a choice, and the person has not been told yet. */
  fromNotion?: true;
}

export type NoteNodeKind = "folder" | "note";

export interface NoteTreeNode {
  /** POSIX-style relative path inside the notes root (e.g. "To-Do.md" or "Work/Projects.md"). */
  path: string;
  name: string;
  kind: NoteNodeKind;
  updatedAt?: number;
  size?: number;
  children?: NoteTreeNode[];
}

export interface NoteDocument {
  path: string;
  name: string;
  content: string;
  updatedAt: number;
  /** Changes whenever the text does. An editor sends back the one it started from. */
  version: string;
}

export interface NotesWorkspace {
  provider: NotesProvider;
  rootPath: string;
  tree: NoteTreeNode[];
  vaultIssue?: "permission" | "unavailable" | "timeout" | "sandbox";
}
