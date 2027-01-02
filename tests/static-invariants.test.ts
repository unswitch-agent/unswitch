import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { runStaticInvariants } from "../scripts/check-invariants.ts";
import { checkConsentRegistryRevokeEndpoints } from "../scripts/open-source-invariants.ts";
import { DISCLOSURE_TRUST_OWNERS, LOOKUP_DISCLOSURE_PLUGINS, isLookupDisclosurePlugin } from "../shared/consent-registry.ts";
import {
  checkForbiddenFilePath,
  scanCommitMessages,
  scanGitPatch,
  scanTextForPii,
  scanTextForSecrets,
} from "../scripts/pii-guard.mjs";

function setupFixtureRepo(files: Record<string, string>, opts?: { gitInit?: boolean; commitFiles?: string[] }): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "unswitch-static-inv-"));
  const baseFiles: Record<string, string> = {
    "package.json": JSON.stringify({ name: "fixture", type: "module" }),
    "tsconfig.server.json": JSON.stringify({
      compilerOptions: { target: "ES2022", module: "NodeNext", moduleResolution: "NodeNext", strict: true, noEmit: true, allowImportingTsExtensions: true },
      include: ["server/**/*.ts", "shared/**/*.ts", "plugins/**/*.ts"],
    }),
    "tsconfig.json": JSON.stringify({
      compilerOptions: { target: "ES2022", module: "ESNext", moduleResolution: "Bundler", jsx: "react-jsx", strict: true, noEmit: true, allowImportingTsExtensions: true },
      include: ["src/**/*.ts", "src/**/*.tsx", "plugins/**/*.tsx"],
    }),
    "scripts/quality-ratchet.json": JSON.stringify({
      asAny: 0,
      asNever: 0,
      asUnknownAs: 0,
      tsDirectives: 0,
      eslintDisable: 0,
      dangerousHtmlOrEval: 0,
      emptyCatches: 0,
      circularDependencySccs: 0,
      brokerToEngineImports: 0,
      leafUseEffects: 0,
      filesOver800Lines: 0,
      allowOutcomeLiterals: 0,
    }),
    "shared/index.ts": "export const SHARED_OK = true;\n",
    "server/index.ts": "import { SHARED_OK } from '../shared/index.ts';\nexport const SERVER_OK = SHARED_OK;\n",
    "src/main.tsx": "export const UI_OK = true;\n",
    ...files,
  };

  for (const [rel, content] of Object.entries(baseFiles)) {
    const abs = path.join(dir, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, "utf8");
  }

  // Share node_modules so TS7 resolves Node builtins cleanly inside the temp workspace.
  const nodeModules = path.join(process.cwd(), "node_modules");
  if (fs.existsSync(nodeModules)) {
    fs.symlinkSync(nodeModules, path.join(dir, "node_modules"), "dir");
  }

  if (opts?.gitInit) {
    execFileSync("git", ["init", "-q"], { cwd: dir });
    execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir });
    execFileSync("git", ["config", "user.name", "Test"], { cwd: dir });
    const toAdd = opts.commitFiles ?? ["package.json", "tsconfig.server.json", "tsconfig.json", "shared/index.ts", "server/index.ts", "src/main.tsx"];
    execFileSync("git", ["add", ...toAdd], { cwd: dir });
    execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: dir });
  }

  return dir;
}

describe("Static architecture, security, and quality-ratchet invariants", () => {
  it("passes with zero violations on the live repository", () => {
    const report = runStaticInvariants({ requireGitTracked: false });
    assert.deepEqual(report.violations, []);
    assert.equal(report.metrics.circularDependencySccs, 0);
    assert.equal(report.metrics.brokerToEngineImports, 0);
    assert.equal(report.metrics.asAny, 0);
    assert.equal(report.metrics.asNever, 0);
    assert.equal(report.metrics.tsDirectives, 0);
    assert.equal(report.metrics.eslintDisable, 0);
    assert.equal(report.metrics.dangerousHtmlOrEval, 0);
    assert.equal(report.metrics.emptyCatches, 0);
    assert.ok(report.reachableFiles > 400, `expected >400 reachable files, got ${report.reachableFiles}`);
  });

  it("requires registered storage writers and prevents device-key replacement outside provisioning", t => {
    const dir = setupFixtureRepo({
      "server/bad-store.ts": 'import {writeFileSync} from "node:fs"; writeFileSync("history", "raw");',
      "server/bad-key.ts": 'declare const driver: {saveKey(): void}; driver.saveKey();',
      "server/bad-worker.mjs": 'import fs from "node:fs"; fs.appendFileSync("notes", "raw");',
    });
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const report = runStaticInvariants({ rootDir: dir, requireGitTracked: false });
    assert.deepEqual(report.violations.filter(v => v.rule === "storage-ownership").map(v => v.file).sort(),
      ["server/bad-key.ts","server/bad-store.ts","server/bad-worker.mjs"]);
  });

  it("rejects unapproved child_process, raw network modules, and global fetch while allowing local fetch helpers", (t) => {
    const dir = setupFixtureRepo({
      "server/bad-spawn.ts": 'import { spawn } from "node:child_process";\nexport const x = spawn;\n',
      "server/bad-net.ts": 'import https from "node:https";\nexport const h = https;\nexport async function ping() { return globalThis.fetch("https://example.com"); }\n',
      "server/good-local-fetch.ts": 'export async function ok() { const client = { fetch: async () => "ok" }; const fetch = async () => "local"; return (await client.fetch()) + (await fetch()); }\n',
    });
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

    const report = runStaticInvariants({ rootDir: dir, requireGitTracked: false });
    const rules = report.violations.map((v) => `${v.rule}:${v.file}`);
    assert.ok(rules.includes("no-unapproved-child-process:server/bad-spawn.ts"), "must flag unapproved node:child_process");
    assert.ok(rules.includes("no-unapproved-network:server/bad-net.ts"), "must flag unapproved node:https and global fetch");
    assert.equal(
      report.violations.some((v) => v.file === "server/good-local-fetch.ts"),
      false,
      "must not flag local fetch() variable or client.fetch() method calls",
    );
  });

  it("rejects dotenv and ambient secret process.env lookups", (t) => {
    const dir = setupFixtureRepo({
      "server/bad-dotenv.ts": 'import "dotenv/config";\nexport const a = 1;\n',
      "server/bad-env.ts": 'export const k1 = process.env.OPENAI_API_KEY;\nexport const k2 = process.env["COMPOSIO_SECRET"];\n',
    });
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

    const report = runStaticInvariants({ rootDir: dir, requireGitTracked: false });
    assert.ok(report.violations.some((v) => v.rule === "no-ambient-secrets" && v.file === "server/bad-dotenv.ts"));
    assert.equal(report.violations.filter((v) => v.rule === "no-ambient-secrets" && v.file === "server/bad-env.ts").length, 2);
  });

  it("rejects raw c.req.json() outside server/routes/validation.ts", (t) => {
    const dir = setupFixtureRepo({
      "server/routes/validation.ts": "export async function parseJsonObject(c: any) { return c.req.json(); }\n",
      "server/routes/unsafe.ts": "export async function bad(c: { req: { json: () => Promise<unknown> } }) { return c.req.json(); }\n",
    });
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

    const report = runStaticInvariants({ rootDir: dir, requireGitTracked: false });
    assert.equal(
      report.violations.some((v) => v.rule === "no-raw-req-json" && v.file === "server/routes/unsafe.ts"),
      true,
    );
  });

  it("enforces ToolSpec review scheduled/unattended bans and server ownership metadata", (t) => {
    const dir = setupFixtureRepo({
      "server/tools/bad-tool.ts": `
        export const badTool = {
          name: "bad_tool",
          parameters: {},
          running: () => "Running",
          review: (_args: unknown, ctx: { scheduled?: boolean; unattended?: boolean }) => {
            if (ctx.scheduled || ctx.unattended) return { outcome: "refuse" };
            return { outcome: "allow" };
          },
          run: async () => ({ text: "ok" }),
        };
      `,
    });
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

    const report = runStaticInvariants({ rootDir: dir, requireGitTracked: false });
    const msgs = report.violations.filter((v) => v.rule === "tool-review-invariants").map((v) => v.message);
    assert.ok(msgs.some((m) => m.includes("must declare scheduledConnector, app, or pluginId")));
    assert.ok(msgs.some((m) => m.includes(".scheduled")));
    assert.ok(msgs.some((m) => m.includes(".unattended")));
  });

  it("enforces layer boundaries and detects circular dependency SCCs", (t) => {
    const dir = setupFixtureRepo({
      "server/broker/leak.ts": 'import { bad } from "../engine/loop.ts";\nexport const x = bad;\n',
      "server/engine/loop.ts": 'import { other } from "./cycle.ts";\nexport const bad = other;\n',
      "server/engine/cycle.ts": 'import { bad } from "./loop.ts";\nexport const other = bad;\n',
      "src/bad-ui.tsx": 'import { SERVER_OK } from "../server/index.ts";\nexport const Bad = () => <div>{String(SERVER_OK)}</div>;\n',
    });
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

    const report = runStaticInvariants({ rootDir: dir, requireGitTracked: false });
    assert.ok(report.violations.some((v) => v.rule === "layer-boundaries" && v.file === "server/broker/leak.ts"));
    assert.ok(report.violations.some((v) => v.rule === "layer-boundaries" && v.file === "src/bad-ui.tsx"));
    assert.ok(report.violations.some((v) => v.rule === "no-circular-dependencies"));
  });

  it("catches escape hatches, directives, eval, and empty catches without catching string literals", (t) => {
    const dir = setupFixtureRepo({
      "server/bad-code.ts": [
        "// @ts-ignore",
        "// eslint-disable-next-line",
        "// oxlint-disable-next-line",
        "export const a = (1 as unknown) as any;",
        "export const b = 1 as never;",
        'export const safeString = "@ts-ignore eslint-disable oxlint-disable as any";',
        'export function boom() { try { return eval("1"); } catch {} }',
        "export function okCatch() { try { return 1; } catch { /* expected */ return 0; } }",
      ].join("\n"),
    });
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

    const report = runStaticInvariants({ rootDir: dir, requireGitTracked: false });
    const ratchetMsgs = report.violations.filter((v) => v.rule === "ratchet-checks").map((v) => v.message);
    assert.ok(ratchetMsgs.some((m) => m.includes("TypeScript directive")));
    assert.equal(ratchetMsgs.filter((m) => m.includes("lint-disable")).length, 2, "must catch both eslint-disable and oxlint-disable");
    assert.ok(ratchetMsgs.some((m) => m.includes("as any")));
    assert.ok(ratchetMsgs.some((m) => m.includes("as never")));
    assert.ok(ratchetMsgs.some((m) => m.includes("eval()")));
    assert.ok(ratchetMsgs.some((m) => m.includes("Empty catch {}")));
    assert.equal(
      report.violations.some((v) => v.file === "server/bad-code.ts" && v.line === 6),
      false,
      "must ignore directive words inside string literals",
    );
    assert.equal(
      report.violations.some((v) => v.file === "server/bad-code.ts" && v.line === 8),
      false,
      "must allow commented catch blocks",
    );
  });

  it("flags untracked reachable modules when requireGitTracked is enabled", (t) => {
    const dir = setupFixtureRepo(
      {
        "server/index.ts": "import { UNTRACKED } from './untracked.ts';\nexport const SERVER_OK = UNTRACKED;\n",
        "server/untracked.ts": "export const UNTRACKED = 42;\n",
      },
      { gitInit: true },
    );
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

    const report = runStaticInvariants({ rootDir: dir, requireGitTracked: true });
    assert.equal(
      report.violations.some((v) => v.rule === "entry-reachability-git-tracked" && v.file === "server/untracked.ts"),
      true,
    );
  });

  it("enforces host-fs write allowlist, single host-write policy, route JSON checks, vault withdrawal, and precheck isolation", (t) => {
    const dir = setupFixtureRepo({
      "server/tools/bad-fs.ts": 'import { writeFileSync } from "node:fs";\nexport function w() { writeFileSync("/tmp/x", "bad"); }\n',
      "server/tools/bad-types.ts": 'export const HOST_WRITE_TYPES = new Set(["md"]);\n',
      "server/files/tools.ts": 'export const readOnly = true;\n',
      "plugins/demo/server.ts": 'export async function handle(c: { req: { json: () => Promise<unknown>; text: () => Promise<string> } }) { const a = await c.req.json(); const b = JSON.parse(await c.req.text()); return { a, b }; }\n',
      "server/connectors/bad-vault.ts": 'export async function wipe(broker: { call: (m: string, p?: unknown) => Promise<void> }) { await broker.call("vault.deleteSecret", { id: "x" }); }\n',
      "server/disclosure/precheck.ts": 'import { user } from "../store/db.ts";\nexport const u = user;\n',
    });
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

    const report = runStaticInvariants({ rootDir: dir, requireGitTracked: false });
    const hasRule = (rule: string, file: string) =>
      report.violations.some((v) => v.rule === rule && v.file === file);
    assert.ok(hasRule("no-unapproved-host-fs-write", "server/tools/bad-fs.ts"), "must flag unapproved node:fs write in server/tools/");
    assert.ok(hasRule("single-host-write-policy", "server/tools/bad-types.ts"), "must forbid re-declaring HOST_WRITE_TYPES");
    assert.ok(hasRule("single-host-write-policy", "server/files/tools.ts"), "must require decideHostWrite import in server/files/tools.ts");
    assert.equal(
      report.violations.filter((v) => v.rule === "no-raw-req-json" && v.file === "plugins/demo/server.ts").length,
      2,
      "must catch both raw req.json() and JSON.parse(req.text()) in plugins/",
    );
    assert.ok(hasRule("vault-withdrawal-contract", "server/connectors/bad-vault.ts"), "must require withdrawCredentialOwner alongside vault.deleteSecret");
    assert.ok(hasRule("disclosure-precheck-isolation", "server/disclosure/precheck.ts"), "must isolate server/disclosure/precheck.ts imports");
  });

  it("rejects competing permission editors and backwards switches, including imported aliases", t => {
    const dir = setupFixtureRepo({
      "src/features/connections/ConnectionDetailsModal.tsx": [
        'import { api as client } from "@/lib/api";',
        'import { Switch as Toggle } from "@/design/ui";',
        'const duplicate = <Toggle checked={!allowed} onChange={v => client.setStanding(app, grant, !v)} />;',
        'const normal = <div data-hands=""><Toggle checked={!!enabled} onChange={v => client.setAccess(app, v)} /></div>;',
        'const oldRow = <Switch checked={row.review} onChange={row.onToggle} />;',
      ].join("\n"),
      "plugins/fixture/client.tsx": [
        'const gate = <Switch checked={settings.fullControlCommitGate} />;',
        'const ask = <Switch checked={rule === "ask"} />;',
        'const { configureWebPermission: duplicate } = api;',
        'api["setScheduledConnector"](app, true);',
      ].join("\n"),
      "src/features/connections/SensitiveChanges.tsx":
        'const ok = <div data-hands=""><Switch checked={allowed} onChange={v => api.setStanding(app, grant, v)} /></div>;',
      "src/features/chat/AudioPlayer.tsx":
        'const audio = <Switch checked={!muted} onChange={v => setMuted(!v)} />;',
    });
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const hits = runStaticInvariants({ rootDir: dir, requireGitTracked: false }).violations
      .filter(v => v.rule === "permission-ui-consistency");
    assert.deepEqual(hits.filter(v => v.file.endsWith("ConnectionDetailsModal.tsx")).map(v => v.line), [3, 3, 3, 5]);
    assert.deepEqual(hits.filter(v => v.file.startsWith("plugins/")).map(v => v.line), [1, 2, 3, 4]);
    assert.equal(hits.length, 8);
  });

  it("keeps permission editors and private settings out of voice mode's reach", t => {
    const section = (name: string) => `src/features/settings/sections/${name}.tsx`;
    const dir = setupFixtureRepo({
      "src/features/connections/SensitiveChanges.tsx": "const open = <Switch checked={allowed} />;",
      "src/features/chat/DispatchPermissions.tsx": 'const marked = <div data-hands=""><Switch checked={allowed} /></div>;',
      "src/features/connections/ConnectDialog.tsx": 'const marked = <Modal voice="hands" title={title} />;',
      [section("PrivacySection")]: 'const opened = <Section title={title} voice="ask" />;',
      [section("AdvancedSection")]: "const closed = <Section title={title} />;",
      [section("AppearanceSection")]: 'const look = <Section title={title} voice="free" />;',
    });
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const hits = runStaticInvariants({ rootDir: dir, requireGitTracked: false }).violations.filter(v => v.rule === "permission-ui-consistency" && v.message.includes("by hand"));
    assert.deepEqual(hits.map(v => v.file).sort(), ["src/features/connections/SensitiveChanges.tsx", section("PrivacySection")]);
  });

  it("rejects internal ids shown as text, hidden model picks and a third way to open a card", t => {
    const dir = setupFixtureRepo({
      "src/features/chat/Fixture.tsx": [
        'const chip = <span>{approval.kind}</span>;',
        'const line = [offer ? undefined : approval.app, approval.account].filter(Boolean).join(" · ");',
        'const guarded = <p>{part.kind && !busy && part.app}</p>;',
        'const fine = <p>{approval.app === "gmail" ? t("a") : name}</p>;',
        'const icon = <AppIcon app={approval.app} />;',
        'const keys = [approval.app, approval.kind];',
      ].join("\n"),
      "server/engine/fixture.ts": 'export const pick = (state: S) => state.settings.backgroundModelTier === "fast" ? "fixture/other" : null;',
      "server/broker/grants.ts": 'class Grants { shortcut() { return this.ask(card); } require() { return this.ask(card); } }',
    });
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const hits = runStaticInvariants({ rootDir: dir, requireGitTracked: false }).violations;
    const at = (file: string, rule: string) => hits.filter(v => v.file === file && v.rule === rule).map(v => v.line);
    assert.deepEqual(at("src/features/chat/Fixture.tsx", "permission-ui-consistency"), [1, 2, 3]);
    assert.deepEqual(at("server/engine/fixture.ts", "permission-ui-consistency"), [1]);
    assert.deepEqual(at("server/broker/grants.ts", "no-permission-popup"), [1]);
  });

  it("rejects bypassing the common permission client or broker from a new connector or plugin", t => {
    const dir = setupFixtureRepo({
      "plugins/fixture/client.tsx": 'import { api as client } from "@/lib/api"; client.decideDispatch(target, "once");',
      "src/features/voice/Other.tsx": 'const { decide } = api; decide(chatId, body);',
      "server/broker/transaction.ts": 'class Review { direct() { return this.prompt(); } }',
      "server/broker/rpc/signed-actions.ts": 'const commit = () => grants.readDecision();',
      "src/lib/disclosureDecision.ts": 'export const sendApproval = () => api.decide(id, {});',
    });
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const hits = runStaticInvariants({ rootDir: dir, requireGitTracked: false }).violations;
    assert.equal(hits.filter(v => v.rule === "permission-ui-consistency").length, 2);
    const messages = hits.filter(v => v.rule === "read-consent-contract").map(v => v.message).join("\n");
    for (const term of ["direct dispatch", "composio dispatch", "health dispatch", "readSettings", "readAccess", "openBudgetRead"]) {
      assert.ok(messages.includes(term), term + " " + messages);
    }
    assert.ok(!messages.includes("through readDecision"));
  });

  it("rejects second reviews after a signed decision and popup paths across connectors, plugins and clients", t => {
    const forbidden = {
      "server/broker/rpc/signed-actions.ts": [
        'await this.deps.transactions.confirm("Save a standing web permission", scope);',
        'await confirmIncrease("trust", scope);',
        'const { confirm: askAgain } = transactions;',
        'this.deps.transactions.grants["reviewOnce"](request);',
        'grants.require(scope);',
      ],
      "server/broker/web-policy-owner.ts": ['transactions["confirm"](request);', 'newReview.prompt();'],
      "server/broker/host-permissions.ts": [
        'class Host { confirmTransaction(msg) { this.requestConfirmation(msg); } }',
        'async function again(msg) { await confirmOnHostPrompt(msg); }',
        'const show = hostConfirmBridge;',
      ],
      "server/connectors/fixture.ts": ['import { confirmOnHostPrompt as show } from "../broker/host-permissions.ts";', 'host.confirmDesktop(msg);', 'host.confirmAutostart();', 'host.confirmUpdate(version);'],
      "plugins/fixture/server.ts": ['spawn("/usr/bin/zenity", args);', 'const ask = host.confirmTransaction;'],
      "plugins/fixture/client.tsx": ['window.confirm("allow?");', 'globalThis["prompt"]("allow?");', 'const { alert: show } = window;'],
      "src/features/chat/Parts.tsx": ['<Modal><ApprovalCardBody part={card} /></Modal>;', 'confirm("allow?");', 'const again = window.confirm;', 'dialog.showModal();'],
    };
    const dir = setupFixtureRepo(Object.fromEntries(Object.entries(forbidden).map(([file, lines]) => [file, lines.join("\n")])));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const hits = runStaticInvariants({ rootDir: dir, requireGitTracked: false }).violations.filter(v => v.rule === "no-permission-popup");
    for (const [file, lines] of Object.entries(forbidden)) {
      const blocked = new Set(hits.filter(v => v.file === file).map(v => v.line));
      lines.forEach((line, i) => assert.ok(blocked.has(i + 1), file + " " + line));
    }
  });

  it("enforces permission ownership, schema discovery, and raw savePermissions bans", (t) => {
    const dir = setupFixtureRepo({
      "shared/types/settings.ts": "export interface Settings { newSecurityPolicy?: boolean; memoryEnabled: boolean; }\n",
      "server/routes/rogue.ts": 'import type { Settings } from "../../shared/types/settings.ts";\nexport function savePermissions() {}\nexport function mutate(s: Settings) { s.memoryEnabled = false; savePermissions(); }\n',
    });
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

    const report = runStaticInvariants({ rootDir: dir, requireGitTracked: false });
    assert.ok(
      report.violations.some((v) => v.rule === "permission-schema-guard" && v.message.includes("Settings.newSecurityPolicy")),
      "must flag unregistered permission-like schema field",
    );
    assert.ok(
      report.violations.some((v) => v.rule === "permission-ownership" && v.file === "server/routes/rogue.ts" && v.message.includes("Settings.memoryEnabled")),
      "must flag unauthorized Settings.memoryEnabled write",
    );
    assert.ok(
      report.violations.some((v) => v.rule === "no-raw-save-permissions" && v.file === "server/routes/rogue.ts"),
      "must flag raw savePermissions() call",
    );
  });

  it("lets only the connection owner replace, add or remove saved connections", (t) => {
    const header = 'import type { Connection, UserState } from "../store/db.ts";\ndeclare const commitPermission: (target: UserState, update: Partial<UserState>) => void;\n';
    const writes = [
      'export function all(state: UserState) { state.connections = state.connections.map(conn => ({ ...conn, access: "write" })); }',
      'export function one(state: UserState, conn: Connection) { state.connections[0] = { ...conn, access: "write" }; }',
      "export function add(state: UserState, conn: Connection) { state.connections.push(conn); }",
      "export function remove(state: UserState) { state.connections.splice(0, 1); }",
      "export function assign(state: UserState, connections: Connection[]) { Object.assign(state, { connections }); }",
      "export function commit(state: UserState, connections: Connection[]) { commitPermission(state, { connections }); }",
    ];
    const reads = [
      'export const writable = (state: UserState) => state.connections.filter(conn => conn.access === "write").map(conn => ({ ...conn }));',
      "export const sorted = (state: UserState) => [...state.connections].sort((a, b) => a.app.localeCompare(b.app));",
    ];
    const dir = setupFixtureRepo({
      "server/store/db.ts": "export interface Connection { app: string; access: string }\nexport interface UserState { connections: Connection[] }\n",
      "server/routes/rogue.ts": header + [...writes, ...reads].join("\n"),
      "server/connectors/connection-permissions.ts": header + writes.join("\n"),
    });
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

    const found = runStaticInvariants({ rootDir: dir, requireGitTracked: false }).violations
      .filter((v) => v.rule === "permission-ownership" && v.message.includes("UserState.connections"));
    assert.deepEqual([...new Set(found.map((v) => `${v.file}:${v.line}`))], writes.map((_, i) => `server/routes/rogue.ts:${i + 3}`));
  });

  it("enforces no-unsafe-review-casts, decision via, approval UI single-source, no hardcoded plugin IDs, and retired ToolSpec.approval", (t) => {
    const dir = setupFixtureRepo({
      "shared/consent-registry.ts": 'export type RememberOffer = { kind: "standing" } | { kind: "sensitive" };\n',
      "shared/types/chat.ts": 'export type ApprovalPart = { type: "approval"; id: string };\n',
      "server/core/tools.ts": 'export type Review = { outcome: "allow" } | { outcome: "refuse" };\n',
      "server/memory/notetaker.ts": "interface Review { ok: boolean }\nexport const note = ({ ok: true }) as Review;\n",
      "server/routes/bad-casts.ts": [
        'import type { RememberOffer } from "../../shared/consent-registry.ts";',
        'import type { ApprovalPart } from "../../shared/types/chat.ts";',
        'import type { Review } from "../core/tools.ts";',
        'export const r1 = ({ outcome: "allow" }) as Review;',
        'export const r2 = ({ type: "approval", id: "1" }) as ApprovalPart;',
        'export const r3 = ({ kind: "standing" }) as RememberOffer;',
      ].join("\n"),
      "server/routes/bad-decision.ts": 'const app = { post: (_p: string, _fn: (c: unknown) => void) => {} };\napp.post("/decision", (_c) => {});\n',
      "server/routes/good-decision.ts":
        'const app = { post: (_p: string, _fn: (c: { via?: string }) => string | void) => {} };\napp.post("/decision", (c) => { const via = c.via === "voice" ? "voice" : "click"; if (via === "click") return "ok"; });\n',
      "src/features/chat/Parts.tsx": "export function readRaw(part: { sensitiveScopes?: string[] }) { return part.sensitiveScopes; }\n",
      "server/engine/bad-plugin.ts": 'export function isPod(id: string) { return id === "podcast"; }\n',
      "server/tools/bad-legacy-tool.ts": [
        "function helper(ctx: { scheduled?: boolean }) {",
        '  return ctx.scheduled ? { outcome: "refuse" } : { outcome: "allow" };',
        "}",
        "export const legacyTool = {",
        '  name: "legacy_tool",',
        '  app: "gmail",',
        "  parameters: {},",
        '  approval: "always",',
        '  running: () => "Running",',
        "  review: (_args: unknown, ctx: { scheduled?: boolean }) => helper(ctx),",
        '  run: async () => ({ text: "ok" }),',
        "};",
      ].join("\n"),
    });
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

    const report = runStaticInvariants({ rootDir: dir, requireGitTracked: false });
    const castViolations = report.violations.filter((v) => v.rule === "no-unsafe-review-casts");
    assert.equal(
      castViolations.filter((v) => v.file === "server/routes/bad-casts.ts").length,
      3,
      `Expected 3 protected cast violations, got: ${JSON.stringify(castViolations)}`,
    );
    assert.equal(
      castViolations.some((v) => v.file === "server/memory/notetaker.ts"),
      false,
      "Local unrelated interface Review in notetaker.ts must be allowed",
    );

    const viaViolations = report.violations.filter((v) => v.rule === "decision-endpoint-via-check");
    assert.ok(viaViolations.some((v) => v.file === "server/routes/bad-decision.ts"));
    assert.equal(viaViolations.some((v) => v.file === "server/routes/good-decision.ts"), false);

    assert.ok(
      report.violations.some((v) => v.rule === "approval-ui-single-source" && v.file === "src/features/chat/Parts.tsx"),
    );
    assert.ok(
      report.violations.some((v) => v.rule === "no-hardcoded-plugin-ids" && v.file === "server/engine/bad-plugin.ts"),
    );

    const toolMsgs = report.violations
      .filter((v) => v.rule === "tool-review-invariants" && v.file === "server/tools/bad-legacy-tool.ts")
      .map((v) => v.message);
    assert.ok(toolMsgs.some((m) => m.includes("ToolSpec.approval is retired")), JSON.stringify(toolMsgs));
    assert.ok(toolMsgs.some((m) => m.includes("must not read or branch on .scheduled")), JSON.stringify(toolMsgs));
  });

  it("enforces approval-onetime-reason and no-partial-remember-suppression AST rules", (t) => {
    const dir = setupFixtureRepo({
      "server/connectors/bad-cards.ts": [
        'export const missingReason = { kind: "write", noAlways: true };',
        'export const invalidReason = { kind: "write", noAlways: true, oneTimeReason: "made-up-reason" };',
        'export const conflicting = { kind: "read", noAlways: true, oneTimeReason: "read-disclosure", disclosureTrustTarget: { kind: "connection" } };',
        'export const dynamicMissing = (grant: boolean) => ({ kind: "write", noAlways: !grant });',
        'export const dynamicValid = (grant: boolean) => ({ kind: "write", noAlways: !grant, ...(!grant ? { oneTimeReason: "ungrantable-action" as const } : {}) });',
        'export const valid = { kind: "delete", noAlways: true, oneTimeReason: "destructive-delete" };',
      ].join("\n"),
      "server/engine/session.ts": [
        "export function offer(request: { partial?: boolean }, grant: boolean) {",
        "  if (!request.partial && grant) return true;",
        "  return false;",
        "}",
      ].join("\n"),
    });
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

    const report = runStaticInvariants({ rootDir: dir, requireGitTracked: false });
    const oneTimeViolations = report.violations.filter((v) => v.rule === "approval-onetime-reason" && v.file === "server/connectors/bad-cards.ts");
    assert.equal(oneTimeViolations.length, 4, `Expected 4 approval-onetime-reason violations, got: ${JSON.stringify(oneTimeViolations)}`);
    assert.ok(oneTimeViolations.some((v) => v.message.includes("cannot appear alongside reusable consent target")));
    assert.ok(oneTimeViolations.some((v) => v.message.includes("Dynamic noAlways must pair with a canonical oneTimeReason")));

    const partialViolations = report.violations.filter((v) => v.rule === "no-partial-remember-suppression" && v.file === "server/engine/session.ts");
    assert.equal(partialViolations.length, 1, `Expected 1 no-partial-remember-suppression violation, got: ${JSON.stringify(partialViolations)}`);
  });

  it("requires classified approvals from plugins and connectors, including helper returns and outbound disclosures", t => {
    const dir = setupFixtureRepo({
      "plugins/fixture/server.ts": [
        'const bare = { kind: "share", app: "web" };',
        'const target = { disclosureTrustTarget: { kind: "plugin" } };',
        'const incomplete = () => ({ outcome: "ask", request: bare });',
        'const request = { ...bare, noAlways: false };',
        'const shorthand = { ["outcome"]: "ask" as const, request };',
        'const mixed = (ok: boolean) => ({ outcome: "ask", request: ok ? { ...bare, ...target } : bare });',
        'const disclosure = { destination: "fixture", outgoing: {}, card: { ...bare, disclosureTrustTarget: undefined } };',
        'const direct = { type: "approval", canAlways: false, status: "pending" };',
        'const wrongSource = { ...bare, app: "web", noAlways: true, oneTimeReason: "schedule-mutation" };',
        'const disabled = { noAlways: false, oneTimeReason: "unverified-tool" };',
        'const conflict = { ["noAlways"]: true, oneTimeReason: "browser-upload", browserSite: {} };',
        'const valid = { outcome: "ask", request: { ...bare, ...target } };',
        'const once = { outcome: "ask", request: { ...bare, noAlways: true, oneTimeReason: "unverified-tool" } };',
        'const wrongOcrSource = { app: "web", kind: "send", noAlways: true, oneTimeReason: "browser-model-switch" };',
        'const wrongOcrAction = { app: "model-provider", kind: "write", noAlways: true, oneTimeReason: "browser-model-switch" };',
      ].join("\n"),
      "server/connectors/fixture.ts": [
        'type RequestShape = { kind: string; disclosureTrustTarget?: object };',
        'const missing = (): RequestShape => ({ kind: "write" });',
        'const bad = { outcome: "ask", request: missing(), grant: undefined, sensitiveGrants: [] };',
        'const direct = { outcome: "ask", request: { kind: "delete" } };',
        'const manual = { ["type"]: "approval", status: "pending", canAlways: true, remember: { kind: "standing" } };',
        'const oneTimePatch = {};',
        'const spoof = (noAlways: boolean) => ({ noAlways, ...oneTimePatch });',
        'const owner = (): RequestShape => ({ kind: "write", disclosureTrustTarget: {} });',
        'const valid = { outcome: "ask", request: owner() };',
        'const standing = { outcome: "ask", grant: { app: "gmail" }, request: { kind: "write" } };',
        'const outcome = "ask" as const;',
        'const masked = { outcome, grant: { app: "gmail" }, request: { kind: "send" } };',
        'const hidden = { outcome, grant: { app: "gmail" }, request: { kind: "write", noAlways: true, oneTimeReason: "ungrantable-action" } };',
      ].join("\n"),
    });
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const { violations } = runStaticInvariants({ rootDir: dir, requireGitTracked: false });
    const lines = (file: string, rule: string) => violations.filter(v => v.file === file && v.rule === rule).map(v => v.line);
    const plugin = "plugins/fixture/server.ts";
    const connector = "server/connectors/fixture.ts";
    assert.deepEqual(lines(plugin, "approval-classification"), [3, 5, 6, 7]);
    assert.deepEqual(lines(connector, "approval-classification"), [3, 4, 12, 13]);
    assert.deepEqual(lines(plugin, "approval-single-producer"), [8]);
    assert.deepEqual(lines(connector, "approval-single-producer"), [5]);
    assert.deepEqual(lines(plugin, "approval-reason-scope"), [9, 10, 14, 15]);
    assert.deepEqual(lines(plugin, "approval-onetime-reason"), [11]);
    assert.deepEqual(lines(connector, "approval-onetime-reason"), [7]);
  });

  it("rejects fabricated lookup reviews, borrowed one-time exceptions and a discarded final consent decision", t => {
    const dir = setupFixtureRepo({
      "plugins/fixture/server.ts": [
        'const reason = "read-disclosure" as const;',
        'const oneOff = { kind: "read", reason, noAlways: true, oneTimeReason: "read-disclosure" };',
        'const fake = { kind: "send", ["reason"]: "read-disclosure" };',
        'const stripped = { ...review.request, noAlways: true, oneTimeReason: "ungrantable-action" };',
        'const fallback = { ...request, noAlways: skip, ...(skip ? { oneTimeReason: "unverified-tool" } : {}) };',
        'const fakeHealth = { kind: "share", healthReadTarget: target };',
        'request.noAlways = true;',
        'request["oneTimeReason"] ??= "unverified-scope";',
        'delete request.disclosureTrustTarget;',
        'request.reason = reason;',
      ].join("\n"),
      "plugins/fixture/override.mjs": 'export const hide = request => ({ ...request, noAlways: true });',
      "server/connectors/rogue.ts": [
        'import { buildReadDisclosure as raw } from "./review-card.ts";',
        'const lookup = raw(opts, "en");',
        'const tag = { reason: ok ? "unverified-tool" : "read-disclosure" };',
        'const suppressed = { ...lookup, ["noAlways"]: true, oneTimeReason: "high-risk-disclosure" };',
        'const hidden = { kind: ok ? "write" : "read", ...fields };',
      ].join("\n"),
      "server/connectors/composio/index.ts": 'const other = { kind: "read", reason: "read-disclosure", noAlways: true, oneTimeReason: "unverified-tool" };',
      "server/connectors/direct/store.ts": 'const unfair = { ...request, noAlways: true, oneTimeReason: "unverified-tool" };',
      "server/engine/session.ts": [
        'import { resolveCardConsent as resolve } from "../security/card-consent.ts";',
        'class RunSession { ask() { const ignored = resolve(request); const card = { type: "approval", ...arbitrary }; } }',
      ].join("\n"),
    });
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const hits = runStaticInvariants({ rootDir: dir, requireGitTracked: false }).violations.filter(v => v.rule === "read-consent-contract");
    const lines = (file: string, message: string) => hits.filter(v => v.file === file && v.message.includes(message)).map(v => v.line);
    assert.deepEqual(lines("plugins/fixture/server.ts", "read-disclosure"), [2, 3]);
    assert.deepEqual(lines("plugins/fixture/server.ts", "one-time exception"), [2, 4, 5, 5]);
    assert.deepEqual(lines("plugins/fixture/server.ts", "one-off account read"), [2, 6]);
    assert.deepEqual(lines("plugins/fixture/server.ts", "mutate consent"), [7, 8, 9, 10]);
    assert.equal(lines("plugins/fixture/override.mjs", "TypeScript module").length, 1);
    assert.equal(lines("server/connectors/rogue.ts", "buildReadDisclosure").length, 1);
    assert.deepEqual(lines("server/connectors/rogue.ts", "read-disclosure"), [3]);
    assert.deepEqual(lines("server/connectors/rogue.ts", "one-time exception"), [4]);
    assert.deepEqual(lines("server/connectors/rogue.ts", "one-off account read"), [5]);
    assert.deepEqual(lines("server/connectors/composio/index.ts", "read-disclosure"), [1]);
    assert.deepEqual(lines("server/connectors/direct/store.ts", "one-time exception"), [1]);
    assert.equal(lines("server/engine/session.ts", "resolveCardConsent").length, 1);
  });

  it("checks each external reader against the scanned lookup registry, capability and its own revoke route", t => {
    const dir = setupFixtureRepo({
      "shared/capabilities.ts": [
        'export const PLUGIN_IDS = ["telegram", "openbudget", "garmin", "oura", "music"] as const;',
        'export const PLUGIN_CAPABILITY_META = { telegram: { externalDestination: false }, openbudget: { externalDestination: true },',
        '  garmin: { externalDestination: true }, oura: { externalDestination: true }, music: { externalDestination: false } };',
      ].join("\n"),
      "shared/consent-registry.ts": [
        'export const PLUGIN_READ_POLICIES = { telegram: ["readPolicy"], openbudget: ["readPolicy", "investmentReadPolicy"] };',
        'export const LOOKUP_DISCLOSURE_PLUGINS = ["telegram", "garmin", "garmin", "oura", "music", "stale"] as const;',
        'export const DISCLOSURE_TRUST_OWNERS = { plugin: { revokeEndpoints: {',
        '  telegram: ["DELETE", "/plugins/telegram/disclosure"], openbudget: ["DELETE", "/plugins/telegram/disclosure"],',
        '  garmin: ["POST", "/plugins/garmin/disclosure"] } } } as const;',
      ].join("\n"),
    });
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const hits = runStaticInvariants({ rootDir: dir, requireGitTracked: false }).violations.filter(v => v.rule === "read-consent-contract");
    const messages = hits.map(v => v.message).join("\n");
    for (const id of ["garmin", "music", "stale"]) assert.match(messages, new RegExp("LOOKUP_DISCLOSURE_PLUGINS.*Check " + id));
    assert.match(messages, /Register openbudget in LOOKUP_DISCLOSURE_PLUGINS/);
    assert.match(messages, /externalDestination for telegram/);
    for (const id of ["garmin", "oura", "openbudget"]) assert.ok(messages.includes("DELETE disclosure revocation route for " + id));
    assert.ok(!messages.includes("DELETE disclosure revocation route for telegram"));
  });

  it("rejects private read cards and bypasses in every plugin family, even when a planner import or a sibling tool is valid", t => {
    const tool = (fields: string, name = "fixture") => `{ name: "${name}", parameters: {}, running: () => "", run() {}, ${fields} }`;
    const dir = setupFixtureRepo({
      "shared/capabilities.ts": 'export const PLUGIN_IDS = ["telegram", "openbudget", "garmin", "music", "browser", "fastforward", "future"] as const;',
      "shared/consent-registry.ts": 'export const PLUGIN_READ_POLICIES = { openbudget: ["readPolicy", "investmentReadPolicy"] } as const;',
      "server/engine/remember.ts": 'export const SAVED_CONSENTS = { "plugin-read-auto": { commit: () => true }, other: { commit: () => setPluginReadPolicy() } };',
      "plugins/telegram/reads.ts": [
        'import { reviewPluginRead as plan } from "../../server/connectors/plugin-consent.ts";',
        'const validReview = () => plan(ctx, "telegram", request);',
        'export const tools = [',
        tool('readsPrivateData: true, targetIdentity: identity, review: () => validReview(), app: "telegram"') + ',',
        tool('readsPrivateData: true, targetIdentity: identity, review: () => { plan(ctx, "telegram", request); return { outcome: "allow" }; }') + ',',
        tool('readsPrivateData: true, targetIdentity: identity, review: () => plan(ctx, "openbudget", request)') + ',',
        tool('readsPrivateData: false, review: () => plan(ctx, "telegram", request)') + ',',
        '];',
      ].join("\n"),
      "plugins/telegram/server.ts": [
        'const card = { ["readDuration"]: "once", noAlways: true, oneTimeReason: "account-read-policy", pluginReadTarget: {} };',
        'export const tools = [...[' + tool('readsPrivateData: true, targetIdentity: identity, review: () => ({ outcome: "ask", request: card })') + ']];',
        'router.patch("/permissions", () => "ok");',
      ].join("\n"),
      "plugins/telegram/client.tsx": [
        'import { PluginReadPermissionsControl } from "@/features/connections/PluginReadPermissionsControl";',
        'export const Settings = () => <PluginReadPermissionsControl value={status.readPolicy} onChange={change} />;',
      ].join("\n"),
      "plugins/openbudget/server.ts": [
        'import { reviewPluginRead } from "../../server/connectors/plugin-consent.ts";',
        'export const spec = ' + tool('app: "openbudget", readsPrivateData: true, targetIdentity: identity, review: () => reviewPluginRead(ctx, "openbudget", request)'),
      ].join("\n"),
      "plugins/openbudget/client.tsx": [
        'import { PluginReadPermissionsControl } from "@/features/connections/PluginReadPermissionsControl";',
        'export const Settings = () => <PluginReadPermissionsControl value={status.readPolicy} onChange={change} />;',
      ].join("\n"),
      "src/features/connections/PluginReadPermissionsControl.tsx": [
        'export const PluginReadPermissionsControl = () => <Choices data-consent-control={consentControlId("plugin-read-auto")}',
        '  options={[{ value: "each" }]} />;',
      ].join("\n"),
      "plugins/garmin/server.ts": 'export const tools = withHealthGate("oura", [' + tool("") + ']);',
      "plugins/music/server.ts": 'export const spec = ' + tool("readsPrivateData: true, live: true"),
      "plugins/shop/server.ts": 'export const spec = ' + tool("readsPrivateData: true, live: true"),
      "plugins/visuals/server.ts": 'export const spec = ' + tool("readsPrivateData: false, outboundDisclosure: send"),
      "plugins/browser/tools.ts": 'export const spec = ' + tool('readsPrivateData: true, review: () => ({ outcome: "allow" })'),
      "plugins/fastforward/tools/read-tools.ts": 'export const spec = ' + tool('review: () => ({ outcome: "allow" })'),
    });
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const { violations } = runStaticInvariants({ rootDir: dir, requireGitTracked: false });
    const hits = violations.filter(v => v.rule === "read-consent-contract");
    const has = (file: string, reason: string) => hits.some(v => v.file === file && v.message.includes(reason));
    assert.ok(has("shared/capabilities.ts", "future"));
    assert.ok(has("shared/consent-registry.ts", "telegram"));
    assert.deepEqual(hits.filter(v => v.file === "plugins/telegram/reads.ts" && v.message.includes("return reviewPluginRead")).map(v => v.line), [5, 6]);
    assert.ok(has("plugins/telegram/reads.ts", "targetIdentity"));
    assert.ok(has("plugins/telegram/server.ts", "one-off account read"));
    assert.ok(has("plugins/telegram/server.ts", "PATCH /permissions"));
    assert.ok(has("plugins/telegram/server.ts", "readVersion"));
    assert.ok(has("plugins/telegram/client.tsx", "readVersion"));
    assert.ok(has("plugins/telegram/server.ts", "return reviewPluginRead"));
    assert.ok(violations.some(v => v.rule === "approval-onetime-reason" && v.message.includes("pluginReadTarget")));
    assert.ok(has("plugins/telegram/client.tsx", "Render PluginReadPermissionsControl"));
    assert.ok(has("plugins/openbudget/server.ts", "return reviewPluginRead"));
    assert.ok(has("plugins/openbudget/client.tsx", "Render PluginReadPermissionsControl"));
    assert.ok(has("src/features/connections/PluginReadPermissionsControl.tsx", "each, chat and allow"));
    assert.ok(has("server/engine/remember.ts", "setPluginReadPolicy"));
    assert.ok(has("plugins/garmin/server.ts", "withHealthGate"));
    assert.ok(has("plugins/music/server.ts", "readsPrivateData"));
    assert.ok(has("plugins/music/server.ts", "outboundDisclosure"));
    assert.ok(has("plugins/shop/server.ts", "readsPrivateData: false"));
    assert.ok(has("plugins/visuals/server.ts", "disclosure revocation"));
    assert.ok(has("plugins/browser/tools.ts", "unclassified private read"));
    assert.ok(has("plugins/fastforward/tools/read-tools.ts", "reviewRead"));
  });

  it("checks every hosted browser tool against its policy and rejects a second session allowlist", t => {
    const tool = (name: string, fields = "") => `{ name: "${name}", app: "browser", pluginId: "browser", readsPrivateData: false,
      parameters: {}, running: () => "", run() {}, review, ${fields} }`;
    const binding = "recheckBeforeRun: true, dispatchPolicyKey, targetIdentity";
    const dir = setupFixtureRepo({
      "shared/browser-navigation.ts": [
        'export const BROWSER_TOOL_POLICIES = { browser_click: "action", browser_pointer: "action", browser_press: "key",',
        '  browser_type: "typing", browser_open: "open", browser_snapshot: "control", browser_stale: "payload" } as const;',
        'export const browserToolPolicy = name => BROWSER_TOOL_POLICIES[name];',
      ].join("\n"),
      "plugins/browser/tools.ts": "export const tools = [" + [
        tool("browser_click", "recheckBeforeRun: true, dispatchPolicyKey"),
        tool("browser_pointer", binding),
        tool("browser_press", "recheckBeforeRun: false, targetIdentity"),
        tool("browser_type", binding + ", outboundDisclosure: undefined"),
        tool("browser_open", "recheckBeforeRun: true, dispatchPolicyKey"),
        tool("browser_snapshot"),
        tool("browser_new", binding),
      ].join(",\n") + "];",
      "plugins/browser/review.ts": [
        'export function reviewBrowserPointer() {',
        '  return { outcome: "ask", request: { app: "browser", kind: "send", noAlways: true, oneTimeReason: "browser-committing-action" } };',
        '}',
      ].join("\n"),
      "server/engine/session.ts": [
        'import { browserToolPolicy } from "../../shared/browser-navigation.ts";',
        'class Session { ask(spec, request) {',
        '  const policy = browserToolPolicy(spec.name);',
        '  const browserSession = policy && ["browser_click", "browser_type", "browser_press"].includes(spec.name) ? request.browserSession : undefined;',
        '  const card = { type: "approval", ...(browserSession ? { browserSession } : {}) };',
        '} }',
      ].join("\n"),
    });
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const hits = runStaticInvariants({ rootDir: dir, requireGitTracked: false }).violations.filter(v => v.rule === "read-consent-contract");
    const messages = hits.map(v => v.message).join("\n");
    assert.match(messages, /browser_click.*targetIdentity/);
    assert.match(messages, /browser_press.*recheckBeforeRun.*dispatchPolicyKey/);
    for (const name of ["browser_type", "browser_open"]) assert.match(messages, new RegExp(name + ".*outboundDisclosure"));
    assert.match(messages, /browser_new.*BROWSER_TOOL_POLICIES/);
    assert.match(messages, /Missing reviewed browser tool.*browser_stale/);
    assert.match(messages, /browserSession.*browserToolPolicy/);
    assert.match(messages, /actionOffer.*session and site choices/);
    assert.doesNotMatch(messages, /browser_pointer|browser_snapshot/);
  });

  it("requires direct, hosted, MCP and web tools to use their own review and Settings paths", t => {
    const tool = 'export const spec = { name: "fixture", app: "mcp", parameters: {}, running: () => "", run() {}, accountReads: () => [], review: () => ({ outcome: "allow" }) };';
    const dir = setupFixtureRepo({
      "shared/types/policy-primitives.ts": 'export const DIRECT_APP_IDS = ["new-direct"] as const; export const APP_IDS = ["new-direct", "new-hosted"] as const;',
      "shared/types/settings.ts": 'export const BUILT_IN_CONNECTORS = { new_web: ["page"] } as const;',
      "server/connectors/direct/index.ts": 'const DIRECT_TOOL_PROVIDERS = { "new-direct": () => [] };',
      "server/connectors/composio/toolkits.ts": 'const TOOLKIT_BY_COMPOSIO_APP = { "new-hosted": "hosted" };',
      "server/connectors/composio/index.ts": tool,
      "server/connectors/direct/mail.ts": tool,
      "server/connectors/mcp.ts": tool,
      "server/tools/rogue.ts": tool.replace('"mcp"', '"gmail"'),
      "server/tools/web.ts": tool,
      "server/engine/session.ts": "export const plan = () => planAccountReads([]);",
      "src/features/connections/ConnectionDetailsModal.tsx": [
        'import { ReadPolicyChoices } from "./PluginReadPermissionsControl";',
        'export const Settings = () => <ReadPolicyChoices value={conn.readPolicy} onChange={v => api.setReadPolicy(conn.app, v)} />;',
      ].join("\n"),
      "src/features/connections/ConnectionsPage.tsx": 'export const page = () => consentControlId("account-read-chat");',
    });
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const hits = runStaticInvariants({ rootDir: dir, requireGitTracked: false }).violations.filter(v => v.rule === "read-consent-contract");
    for (const expected of ["new-direct", "new-hosted", "new_web", "reviewMcpCall", "missing connector read planner", "planAccountReads", "account-read-chat", "account read policy in Settings"]) {
      assert.ok(hits.some(v => v.message.toLowerCase().includes(expected.toLowerCase())), expected);
    }
    assert.ok(hits.some(v => v.file === "server/connectors/direct/mail.ts"));
    assert.ok(hits.some(v => v.file === "server/tools/rogue.ts"));
    assert.ok(hits.some(v => v.file === "server/tools/web.ts"));
  });

  it("checks both scopes on every web review and outbound card, including when an unused correct factory exists", t => {
    const file = "server/tools/web.ts";
    const dir = setupFixtureRepo({ [file]: "" });
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const check = (tool: string, factory: string, review = "factory(input)", outbound = "factory(input)") => {
      fs.writeFileSync(path.join(dir, file), [
        'import { exactWebPermission as exact } from "../security/web-policy-ops.ts";',
        'function factory(input) { const origin = { kind: "domain", value: input.origin };',
        '  return { kind: "send", app: "web", ' + factory + ' }; }',
        'const spec = { name: "' + tool + '", app: "web", scheduledConnector: "' + tool + '",',
        '  parameters: {}, running: () => "", run() {},',
        '  review(input) { if (evaluateRuntimeWebAction(input)) return { outcome: "allow" };',
        '    return { outcome: "ask", request: ' + review + ' }; },',
        '  outboundDisclosure: input => ({ card: ' + outbound + ' }) };',
      ].join("\n"));
      return runStaticInvariants({ rootDir: dir, requireGitTracked: false }).violations
        .filter(v => v.rule === "read-consent-contract" && v.file === file);
    };
    for (const [tool, exact, wider] of [
      ["web_fetch", 'webPermission: exact("page", input.href)', "webPermissionAlternatives: [origin]"],
      ["web_search", 'webPermission: exact("query", input)', 'webPermissionAlternatives: [{ kind: "searches" }]'],
    ] as const) {
      const complete = exact + ", " + wider;
      assert.deepEqual(check(tool, complete), []);
      for (const invalid of [exact, wider, "", exact + ", webPermissionAlternatives: []",
        exact + ', webPermissionAlternatives: [{ kind: "domain", value: unrelated.origin }]',
        complete + ", ...patch", complete.replace("exact(", "unverified(")]) {
        assert.ok(check(tool, invalid).some(v => v.message.includes(tool + " must offer both")), tool + " " + invalid);
      }
      const bypass = '{ ...factory(input), webPermission: undefined }';
      for (const hits of [check(tool, complete, bypass), check(tool, complete, undefined, bypass)]) {
        assert.ok(hits.some(v => v.message.includes(tool + " must offer both")), tool);
      }
    }
  });

  it("rejects scope stripping from plugins, connectors and unguarded central patches", t => {
    const dir = setupFixtureRepo({
      "plugins/fixture/server.ts": [
        'const patch = { ...card, webPermission: undefined };',
        'const partial = { ...card, ["webPermissionAlternatives"]: [] };',
        'const key = "webPermission" as const;',
        'const computed = { ...card, [key]: undefined };',
        'delete card[key];',
        'card.webPermissionAlternatives.length = 0;',
        'card.webPermissionAlternatives.splice(0);',
      ].join("\n"),
      "server/connectors/mock.ts": [
        'card.webPermission = undefined;',
        'delete card["webPermissionAlternatives"];',
        'const missing = { ...card, webPermissionAlternatives: [] };',
        'card["webPermissionAlternatives"]?.pop();',
      ].join("\n"),
      "server/disclosure/policy.ts": [
        'function applyDisclosureReview() {',
        '  const destination = request.webPermissionAlternatives?.find(p => p.kind === staged.destinationOnly);',
        '  return { ...request, webPermission: destination, webPermissionAlternatives: [] };',
        '}',
        'function buildDisclosedRequest() { return { webPermission: undefined, webPermissionAlternatives: undefined }; }',
      ].join("\n"),
      "server/engine/session.ts": [
        'const webTrustEffect = !wasAllowedByScope && !staged?.verifiedRead ? { card: { ...card, webPermission: undefined, webPermissionAlternatives: undefined,',
        '  disclosureTrustTarget: { kind: "web" } } } : effect;',
      ].join("\n"),
      "shared/types/settings.ts": 'export const BUILT_IN_CONNECTORS = { web_fetch: ["page"], web_search: ["searches"] } as const;',
    });
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const hits = runStaticInvariants({ rootDir: dir, requireGitTracked: false }).violations.filter(v => v.rule === "read-consent-contract");
    const lines = (file: string) => hits.filter(v => v.file === file && v.message.includes("web scope choices")).map(v => v.line);
    assert.deepEqual(lines("plugins/fixture/server.ts"), [1, 2, 4, 5, 6, 7]);
    assert.deepEqual(lines("server/connectors/mock.ts"), [1, 2, 3, 4]);
    assert.deepEqual(lines("server/disclosure/policy.ts"), [3, 5]);
    assert.deepEqual(lines("server/engine/session.ts"), [1]);
    assert.equal(hits.filter(v => v.message.includes("both exact and wider web scopes")).length, 2);
  });

  it("enforces no-raw-other-source-equality so account-qualified Other-app destinations cannot break trust resolution", (t) => {
    const dir = setupFixtureRepo({
      "server/engine/bad-other.ts": [
        "export function match(entry: { id: string }, destinations: string[], transfer: { destination: string }) {",
        "  const bad1 = `other:${entry.id}` === destinations[0];",
        '  const bad2 = transfer.destination === "other:" + entry.id;',
        "  return bad1 || bad2;",
        "}",
      ].join("\n"),
      "server/engine/good-other.ts": [
        "function otherAppIdFromSource(s: string) { return s.startsWith('other:') ? s.slice(6).split(':')[0] : undefined; }",
        "export function match(entry: { id: string }, destinations: string[]) {",
        "  return otherAppIdFromSource(destinations[0] ?? '') === entry.id;",
        "}",
      ].join("\n"),
    });
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

    const report = runStaticInvariants({ rootDir: dir, requireGitTracked: false });
    const badHits = report.violations.filter((v) => v.rule === "no-raw-other-source-equality" && v.file === "server/engine/bad-other.ts");
    assert.equal(badHits.length, 2, `Expected 2 no-raw-other-source-equality violations, got: ${JSON.stringify(badHits)}`);
    assert.equal(
      report.violations.some((v) => v.rule === "no-raw-other-source-equality" && v.file === "server/engine/good-other.ts"),
      false,
    );
  });

  it("enforces no-pii-in-repo across emails, Composio IDs/aliases, Gmail IDs, home paths, tailnets, .github/, and forbidden assets", (t) => {
    const dir = setupFixtureRepo({
      "tests/bad-pii.test.ts": [
        `export const badEmail = "${"personal"}@${"realdomain.org"}";`,
        `export const badId1 = "${"ca_" + "Ab3xY9zK1mQp"}";`,
        `export const badId2 = "${"ca__" + "RandomToken1"}";`,
        `export const badAlias = "${"gmail_" + "qwer" + "-" + "zxcv"}";`,
        `export const badMsgId = "${"1a2b3c4d" + "5e6f7a8b"}";`,
        `export const badMacPath = "${"/Users/" + "jsmith"}/Documents/notes.md";`,
        `export const badLinuxPath = "${"/home/" + "jsmith"}/.config/app";`,
        `export const badWinPath = "${"C:\\\\Users\\\\" + "jsmith"}\\\\AppData";`,
        `export const badTailnet = "https://${"laptop"}.${"taila1b2c"}.ts.net:8788";`,
      ].join("\n"),
      ".github/workflows/bad-workflow.yml": `env:\n  CONTACT: "${"owner"}@${"privatecorp.io"}"\n`,
      "docs/personal-shot.png": "fake-png",
      ".env.local": "API_KEY=demo\n",
      "broker-private/signing/unswitch.keychain-db": "fake-keychain",
      "tests/good-fixture.test.ts": [
        'export const okEmail = "alice@example.test";',
        'export const okNoreply = "devuser@users.noreply.github.com";',
        'export const okId = "ca_gmail_primary";',
        'export const okAlias = "gmail_work-handle";',
        'export const okMsgId = "msg_fixture_0001";',
        'export const okMacPath = "/Users/alice/Documents";',
        'export const okLinuxPath = "/home/user/work";',
        'export const okWinPath = "C:\\\\Users\\\\alex\\\\AppData";',
        'export const okUrlHome = "https://caldav.icloud.com/home/personal/cal.ics";',
        'export const okTailnet = "https://my-mac.tail1234.ts.net:8788";',
      ].join("\n"),
      "public/brand.png": "ok-brand-png",
      ".env.example": "UNSWITCH_PORT=8787\n",
    });
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

    const report = runStaticInvariants({ rootDir: dir, requireGitTracked: false });
    const badHits = report.violations.filter((v) => v.rule === "no-pii-in-repo" && v.file === "tests/bad-pii.test.ts");
    assert.equal(badHits.length, 9, `Expected 9 no-pii-in-repo violations, got: ${JSON.stringify(badHits)}`);
    assert.ok(
      report.violations.some((v) => v.rule === "no-pii-in-repo" && v.file === ".github/workflows/bad-workflow.yml"),
      "must scan .github/ workflow files for PII",
    );
    assert.ok(
      report.violations.some((v) => v.rule === "no-forbidden-files" && v.file === "docs/personal-shot.png"),
      "must block screenshots/images outside public/ and packaging/",
    );
    assert.ok(
      report.violations.some((v) => v.rule === "no-forbidden-files" && v.file === ".env.local"),
      "must block .env.* files other than .env.example",
    );
    assert.ok(
      report.violations.some((v) => v.rule === "no-forbidden-files" && v.file === "broker-private/signing/unswitch.keychain-db"),
      "must block broker-private/ and keychain files",
    );
    assert.equal(
      report.violations.some((v) => v.file === "tests/good-fixture.test.ts" || v.file === "public/brand.png" || v.file === ".env.example"),
      false,
      `Expected zero violations for synthetic fixtures and allowed assets, got: ${JSON.stringify(report.violations)}`,
    );
  });

  it("checks embedded WASM home paths in the working tree, staged bytes and intermediate commits", (t) => {
    for (const prefix of ["/Users/", "/home/", "D:\\Users\\"]) {
      const embedded = "x" + prefix + "7fixturebuilder" + prefix.slice(-1) + "lib.rs\0";
      assert.equal(scanTextForPii(embedded, "kernel.wasm").length, 1);
    }
    const dir = setupFixtureRepo({}, { gitInit: true });
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const git = (...args: string[]) => execFileSync("git", args, { cwd: dir });
    const script = path.resolve("scripts/pii-guard.mjs");
    const check = (leaked: boolean, ...args: string[]) => {
      const result = spawnSync(process.execPath, [script, ...args], { cwd: dir, encoding: "utf8" });
      assert.equal(result.status, leaked ? 1 : 0, `${args.join(" ")}: ${result.stderr}`);
      if (leaked) {
        assert.match(result.stderr, /no-pii-in-repo.*kernel\.wasm/);
        assert.ok(!(result.stdout + result.stderr).includes("fixturebuilder"));
      }
    };
    const writeWasm = (source: string) => {
      // WASM header followed by an unnamed custom section containing an ASCII source path.
      const header = Buffer.from("\0asm\x01\0\0\0");
      const section = Buffer.from([0, source.length + 1, 0]);
      fs.writeFileSync(path.join(dir, "kernel.wasm"), Buffer.concat([header, section, Buffer.from(source)]));
    };

    writeWasm("/Users/" + "fixturebuilder/.cargo/registry/lib.rs");
    git("add", "kernel.wasm");
    check(true, "--repo");
    writeWasm("/cargo/registry/lib.rs");
    check(true, "--staged"); // The index still contains the original bytes.
    git("commit", "-q", "-m", "Add binary fixture");
    git("add", "kernel.wasm");
    check(false, "--staged");
    git("commit", "-q", "-m", "Remap build paths");
    check(false, "--repo");
    check(false, "--range", "HEAD~1..HEAD");
    check(true, "--range", "HEAD~2..HEAD");
  });

  it("catches intermediate PR commit PII, commit-message leaks, fallback secrets, and non-noreply author emails", (t) => {
    // 1. Unit checks on diff, commit message, secret fallback, and path guards.
    const fakeKey = "sk-" + "proj-" + "Xy9Kp2Mn4Qr7St1Uv8Wx3Yz5";
    const fakePem = ["-----BEGIN", "PRIVATE KEY-----\n" + "MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcw"].join(" ");
    const fakeEmail = "leaked@" + "personalcorp.org";
    const fakePath = "/Users/" + "jsmith" + "/secrets.txt";

    assert.equal(scanTextForPii(`path: ${fakePath}`, "src/demo.ts").length, 1);
    assert.equal(scanTextForSecrets(`const k = "${fakeKey}";`, "server/demo.ts").length, 1);
    assert.equal(scanTextForSecrets(fakePem, "server/demo.ts").length, 1);
    assert.equal(scanTextForSecrets(`const k = "${"sk-proj-" + "1234567890abcdefghijklmnop"}";`, "tests/demo.test.ts").length, 0);
    assert.equal(checkForbiddenFilePath("screenshot.jpg")?.rule, "no-forbidden-files");
    assert.equal(checkForbiddenFilePath("public/logo-symbol.png"), null);

    const patchHits = scanGitPatch(
      [
        "+++ b/src/tmp.ts",
        "@@ -0,0 +1,2 @@",
        `+export const owner = "${fakeEmail}";`,
        `+export const key = "${fakeKey}";`,
      ].join("\n"),
      { checkSecrets: true },
    );
    assert.equal(patchHits.length, 2, `Expected PII + secret hits in patch, got: ${JSON.stringify(patchHits)}`);

    for (const hit of patchHits) {
      assert.ok(!hit.message.includes(fakeEmail) && !hit.message.includes(fakeKey.slice(0, 8)));
    }
    const msgHits = scanCommitMessages(`abc123456789\x1fFix bug for ${fakeEmail} with ${fakeKey}\x1e`);
    assert.equal(msgHits.length, 2, `Expected PII + secret hits in commit message, got: ${JSON.stringify(msgHits)}`);

    // 2. End-to-end temp git repo: commit 1 leaks PII, commit 2 deletes it — --range base..head MUST still fail!
    const tmpRepo = fs.mkdtempSync(path.join(os.tmpdir(), "unswitch-pii-history-"));
    t.after(() => fs.rmSync(tmpRepo, { recursive: true, force: true }));
    const git = (args: string[], envExtra?: Record<string, string>) =>
      execFileSync("git", args, {
        cwd: tmpRepo,
        encoding: "utf8",
        env: {
          ...process.env,
          GIT_AUTHOR_NAME: "Test Dev",
          GIT_AUTHOR_EMAIL: "dev@users.noreply.github.com",
          GIT_COMMITTER_NAME: "Test Dev",
          GIT_COMMITTER_EMAIL: "dev@users.noreply.github.com",
          ...envExtra,
        },
      });
    const piiGuardScript = path.resolve(process.cwd(), "scripts", "pii-guard.mjs");

    git(["init", "-q"]);
    fs.writeFileSync(path.join(tmpRepo, "README.md"), "# Clean base\n", "utf8");
    git(["add", "README.md"]);
    git(["commit", "-q", "-m", "Initial clean commit"]);
    const baseSha = git(["rev-parse", "HEAD"]).trim();

    // Commit 1 adds personal email; Commit 2 removes it so HEAD is clean again.
    fs.writeFileSync(path.join(tmpRepo, "notes.md"), `Contact: ${fakeEmail}\n`, "utf8");
    git(["add", "notes.md"]);
    git(["commit", "-q", "-m", "Add note"]);
    fs.writeFileSync(path.join(tmpRepo, "notes.md"), "Contact: alice@example.test\n", "utf8");
    git(["add", "notes.md"]);
    git(["commit", "-q", "-m", "Scrub note"]);
    const headSha = git(["rev-parse", "HEAD"]).trim();

    // --repo passes at HEAD, but --range base..head MUST fail and catch commit 1's leaked PII.
    const repoCheck = spawnSync(process.execPath, [piiGuardScript, "--repo"], { cwd: tmpRepo, encoding: "utf8" });
    assert.equal(repoCheck.status, 0, `Expected clean HEAD --repo check, got: ${repoCheck.stderr}`);
    const rangeCheck = spawnSync(process.execPath, [piiGuardScript, "--range", `${baseSha}..${headSha}`], {
      cwd: tmpRepo,
      encoding: "utf8",
    });
    assert.notEqual(rangeCheck.status, 0, "Expected --range base..head to fail on intermediate commit PII leak");
    assert.match(rangeCheck.stderr, /no-pii-in-repo/);
    assert.ok(!(rangeCheck.stdout + rangeCheck.stderr).includes(fakeEmail));

    // --staged --check-author rejects personal git user.email and accepts @users.noreply.github.com.
    fs.writeFileSync(path.join(tmpRepo, "notes.md"), "Updated clean note\n", "utf8");
    git(["add", "notes.md"]);
    git(["config", "user.email", fakeEmail]);
    const badAuthor = spawnSync(process.execPath, [piiGuardScript, "--staged", "--check-author"], {
      cwd: tmpRepo,
      encoding: "utf8",
    });
    assert.notEqual(badAuthor.status, 0, "Expected --check-author to reject non-noreply email");
    assert.match(badAuthor.stderr, /require-noreply-email/);
    assert.ok(!(badAuthor.stdout + badAuthor.stderr).includes(fakeEmail));

    git(["config", "user.email", "dev@users.noreply.github.com"]);
    const okAuthor = spawnSync(process.execPath, [piiGuardScript, "--staged", "--check-author"], {
      cwd: tmpRepo,
      encoding: "utf8",
    });
    assert.equal(okAuthor.status, 0, `Expected noreply author to pass, got: ${okAuthor.stderr}`);

    // GitHub's own squash/merge committer `noreply@github.com` must pass --range --check-author.
    git(["commit", "-q", "-m", "Squash merge simulation"], { GIT_COMMITTER_EMAIL: "noreply@github.com" });
    const ghCommitterRange = spawnSync(process.execPath, [piiGuardScript, "--range", `${headSha}..HEAD`, "--check-author"], {
      cwd: tmpRepo,
      encoding: "utf8",
    });
    assert.equal(ghCommitterRange.status, 0, `Expected GitHub noreply@github.com committer to pass, got: ${ghCommitterRange.stderr}`);

    // 3. Repo safeguard wiring invariants.
    const root = process.cwd();
    assert.ok(fs.existsSync(path.join(root, ".githooks/pre-commit")), ".githooks/pre-commit must exist");
    assert.ok(fs.existsSync(path.join(root, ".githooks/pre-push")), ".githooks/pre-push must exist");
    assert.ok(fs.existsSync(path.join(root, ".github/CODEOWNERS")), ".github/CODEOWNERS must exist");
    const ciYml = fs.readFileSync(path.join(root, ".github/workflows/ci.yml"), "utf8");
    assert.ok(ciYml.includes("scripts/pii-guard.mjs --range"), "CI secrets job must run scripts/pii-guard.mjs --range on PR commits");
    const gitleaksToml = fs.readFileSync(path.join(root, ".gitleaks.toml"), "utf8");
    assert.ok(gitleaksToml.includes("composio-live-connected-account-id"), ".gitleaks.toml must define custom Composio ID rule");
  });

  it("rejects missing or wrong-method plugin revocations even when sibling disclosure routes exist", t => {
    const core = "server/core/plugins.ts";
    const mount = [
      'import { isLookupDisclosurePlugin } from "../../shared/consent-registry.ts";',
      'export function mountPluginRoutes(app) {',
      '  const prefix = `/api/plugins/${id}`;',
      '  if (isLookupDisclosurePlugin(id)) {',
      '    app.delete(prefix + "/disclosure", c => { setLookupDisclosure(LOCAL_USER, id); });',
      '  }',
      '}',
    ].join("\n");
    const plugin = 'export const fixture = { manifest: {}, routes: () => router };';
    const routes = Object.entries(DISCLOSURE_TRUST_OWNERS.plugin.revokeEndpoints).map(([id, [, endpoint]]) =>
      ["plugins/" + id + "/server.ts", isLookupDisclosurePlugin(id) ? plugin :
        'router.delete("' + endpoint.slice(("/plugins/" + id).length) + '", revoke);']);
    const dir = setupFixtureRepo({
      "shared/consent-registry.ts": "",
      "server/routes/index.ts": "",
      [core]: mount,
      ...Object.fromEntries(routes),
      "plugins/music/server.ts": 'router.post("/disclosure", update);',
      "plugins/openbudget/server.ts": 'router.patch("/permissions", update);',
    });
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const missing = () => checkConsentRegistryRevokeEndpoints(dir).filter(v => v.message.includes("DISCLOSURE_TRUST_OWNERS.plugin"));
    const problems = missing();
    assert.equal(problems.length, 2);
    for (const id of ["music", "openbudget"]) assert.ok(problems.some(p => p.message.includes("DELETE /api/plugins/" + id + "/disclosure")));
    fs.writeFileSync(path.join(dir, "plugins/openbudget/server.ts"), plugin);
    assert.equal(missing().length, 1);
    for (const broken of [mount.replace("app.delete", "app.post"), mount.replace("if (isLookup", "if (!isLookup"),
      mount.replace("LOCAL_USER, id", "LOCAL_USER, id, target"), mount.replace('"/disclosure"', '"/other"')]) {
      fs.writeFileSync(path.join(dir, core), broken);
      assert.equal(missing().length, 1 + LOOKUP_DISCLOSURE_PLUGINS.length, broken);
    }
    fs.writeFileSync(path.join(dir, core), mount);
    fs.writeFileSync(path.join(dir, "plugins/openbudget/server.ts"), plugin + '\nrouter.delete("/disclosure", noop);');
    assert.ok(checkConsentRegistryRevokeEndpoints(dir).some(v => v.message.includes("shadow") && v.file === "plugins/openbudget/server.ts"));
  });

  it("enforces broker->plugins boundary, CLI empty-catch/network guards, desktop redaction fail-closed, and installer/workflow security", (t) => {
    const dir = setupFixtureRepo({
      "plugins/demo/helper.ts": "export const demo = 1;\n",
      "server/broker/bad-plugin-import.ts": 'import { demo } from "../../plugins/demo/helper.ts";\nexport const x = demo;\n',
      "cli/rogue.mjs": 'import https from "node:https";\nexport function f() { try { return https; } catch {} }\n',
      "plugins/fastforward/tools/read-tools.ts": [
        'export async function run(plan: { mode: string }) {',
        '  if (plan.mode === "redacted") {',
        "    try { return 'ok'; } catch { return await captureUnredactedScreenshot(); }",
        "  }",
        "  return await captureUnredactedScreenshot();",
        "}",
        "async function captureUnredactedScreenshot() { return 'raw'; }",
      ].join("\n"),
      "server/local-llm/local-model-pins.json": JSON.stringify({ models: [{ id: "gemma-3-12b-it" }] }),
      "install.sh": '#!/bin/sh\ncurl -fsSL https://example.test/install.sh | sh\n',
      ".github/workflows/release.yml": [
        "jobs:",
        "  release:",
        "    steps:",
        "      - run: |",
        '          echo "${{ github.event.inputs.tag }}"',
      ].join("\n"),
    });
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

    const report = runStaticInvariants({ rootDir: dir, requireGitTracked: false });
    const has = (rule: string, file: string) => report.violations.some((v) => v.rule === rule && v.file === file);
    assert.ok(has("layer-boundaries", "server/broker/bad-plugin-import.ts"), "must block server/broker -> plugins import");
    assert.ok(has("no-unapproved-network", "cli/rogue.mjs"), "must enforce network allowlist in cli/");
    assert.ok(has("ratchet-checks", "cli/rogue.mjs"), "must enforce non-empty catch in cli/");
    assert.ok(has("desktop-security-invariants", "plugins/fastforward/tools/read-tools.ts"), "must block silent unredacted screenshot fallback");
    assert.ok(has("licensing-invariants", "server/local-llm/local-model-pins.json"), "must block non-OSI Gemma models");
    assert.ok(has("installer-security-invariants", "install.sh"), "must block curl|sh and missing SemVer validation");
    assert.ok(has("workflow-security-invariants", ".github/workflows/release.yml"), "must block ${{}} in run: blocks and missing THIRD_PARTY_NOTICES.md");
  });

  it("forbids new WebSocket outside server/broker/gemini-live.ts", (t) => {
    const dir = setupFixtureRepo({
      "server/routes/bad-ws.ts": 'export function open() { return new WebSocket("wss://evil.example.test"); }\n',
      "server/broker/gemini-live.ts": 'export function open() { return new WebSocket("wss://generativelanguage.googleapis.com"); }\n',
    });
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

    const report = runStaticInvariants({ rootDir: dir, requireGitTracked: false });
    assert.equal(
      report.violations.some((v) => v.rule === "no-unapproved-network" && v.file === "server/routes/bad-ws.ts"),
      true,
      "must block new WebSocket outside server/broker/gemini-live.ts",
    );
    assert.equal(
      report.violations.some((v) => v.rule === "no-unapproved-network" && v.file === "server/broker/gemini-live.ts"),
      false,
      "must allow new WebSocket inside server/broker/gemini-live.ts",
    );
  });

  it("requires every permission check before a provider send to be awaited", (t) => {
    const dir = setupFixtureRepo({
      "server/broker/late.ts": "declare const authorizeProviderSend: () => Promise<void>;\nexport async function send() { authorizeProviderSend(); }\n",
      "server/broker/first.ts": "declare const authorizeProviderSend: () => Promise<void>;\nexport async function send() { await authorizeProviderSend(); }\n",
    });
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const found = runStaticInvariants({ rootDir: dir, requireGitTracked: false }).violations.filter((v) => v.rule === "awaited-authority");
    assert.deepEqual(found.map((v) => v.file), ["server/broker/late.ts"]);
  });

  it("ratchets runtime outcome: \"allow\" literals while ignoring type literals", (t) => {
    const dir = setupFixtureRepo({
      "server/sample-review.ts": [
        'export type Decision = { outcome: "allow" } | { outcome: "refuse" };',
        'export function a(): Decision { return { outcome: "allow" }; }',
        'export function b(): Decision { return { outcome: "allow" as const }; }',
      ].join("\n"),
    });
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

    const report = runStaticInvariants({ rootDir: dir, requireGitTracked: false, ratchetOverride: { allowOutcomeLiterals: 1 } });
    assert.equal(report.metrics.allowOutcomeLiterals, 2);
    assert.ok(report.violations.some((v) => v.rule === "ratchet-checks" && v.message.includes('outcome: "allow"')));
  });
});
