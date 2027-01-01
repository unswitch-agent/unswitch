// Audit direct writers in the server, including non-TypeScript worker entry
// points. Adding a path here requires classifying its data and recovery owner.
const writers = new Set([
  // Ciphertext, headers, checkpoints and provisioning.
  "store/private.ts",
  "store/db.ts",
  "store/credentials.ts",
  "store/broker-records.ts",
  "store/keyring/index.ts",
  "store/keyring/windows.ts",
  "store/profile.ts",
  "store/profile-setup.ts",
  "store/profile-files.ts",
  "store/profile-restore.ts",
  "store/profile-backup.ts",
  "store/sealed-archive.ts",
  "store/sealed-blobs.ts",
  "store/sealed-vector-cache.ts",
  "store/sealed-mail-cache.ts",
  "store/next-clicks.ts", // Recorded clicks of an experiment: kept 30 days, and not in backups.
  "broker/child-volumes.ts",
  "broker/child-volume-import.ts",
  // Encrypted child scratch, sandboxed Notes objects and explicit external writes.
  "broker/claude-egress.ts",
  "broker/spawner.ts",
  "files/target.mjs",
  "files/worker.mjs",
  // Public packages, model/version stamps, isolation probes and in-memory WASM.
  "broker/main.ts", // Launcher readiness metadata, replaced on each authenticated startup.
  "broker/browser-guest-installer.ts",
  // The names of the person's skills in the menus of the Linux file managers, which read them as plain text. Rebuilt at
  // every start, off with the setting "Skills in file menus", and removed on uninstall by shared/file-menus.mjs.
  "broker/file-menu.ts",
  "desktop/mac-helper-binary.ts",
  "documents/recognize.mjs",
  "files/sandbox/self-test.ts",
  "guest/browser-alpine-cache.ts",
  "guest/browser-image-assembler.mjs",
  "models/pinned.mjs",
  "security/process-sandbox.ts",
  "workers/host.ts",
]);

export function inspectStorageWriter(file: string, operation: string) {
  if (!file.startsWith("server/") && !file.startsWith("plugins/")) return;
  if (file.startsWith("server/") && (operation === "saveKey" || operation === "deleteKey")) {
    if (operation === "saveKey" && ["server/store/profile-keys.ts", "server/store/keyring/index.ts"].includes(file))
      return;
    return "Key changes belong to create-only provisioning. Never delete or overwrite an enrolled key.";
  }
  if (
    /^(?:writeFile(?:Sync)?|appendFile(?:Sync)?|createWriteStream|writePrivate(?:Exclusive|Chunks)?|stagePermissionFile)$/.test(
      operation,
    ) &&
    !writers.has(file.slice("server/".length))
  ) {
    return "Register and classify this disk writer in scripts/storage-ownership.ts. Use the encrypted profile APIs for private data.";
  }
}
