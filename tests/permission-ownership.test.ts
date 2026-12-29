// Runs the shared TS7 AST permission-ownership, schema-guard, invalidation, and raw-save check.
import assert from "node:assert/strict";
import { relative, resolve } from "node:path";
import { test } from "node:test";
import { API } from "typescript/sync";
import { checkPermissionOwnershipInProgram } from "../scripts/permission-ownership-check.ts";

test("only the registered owners can modify live permission fields", (t) => {
  const api = new API();
  t.after(() => api.close());
  const config = resolve("tsconfig.server.json");
  const project = api.createSnapshot({ openProjects: [config] }).getConfiguredProject(config)!;
  const { program, checker } = project;
  const { violations, resolvedFields } = checkPermissionOwnershipInProgram(program, checker, (filename) =>
    relative(process.cwd(), filename).replaceAll("\\", "/"),
  );
  assert.ok(
    resolvedFields.has("Connection.readPolicyRevision") &&
      resolvedFields.has("FolderGrant.writePolicy") &&
      resolvedFields.has("Settings.webPermissions") &&
      resolvedFields.has("Settings.memoryEnabled") &&
      resolvedFields.has("Memory.pinned") &&
      resolvedFields.has("Memory.always") &&
      resolvedFields.has("UserState.pluginSettings") &&
      resolvedFields.has("UserState.connections") &&
      resolvedFields.has("CustomMcpServer.enabled"),
    "the compiler resolved live permission records",
  );
  assert.deepEqual(
    violations.map((v) => `${v.rule}:${v.file}:${v.line ?? 0}:${v.message}`),
    [],
  );
});
