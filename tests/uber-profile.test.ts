import assert from "node:assert/strict";
import { chmodSync, linkSync, mkdirSync, mkdtempSync, rmSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { uberHost } from "../server/broker/uber-profile.ts";
import { isAlwaysDenied } from "../server/files/paths.ts";

test("only the private CLI profile can be linked and shared folders never expose its files", {
  skip: process.platform !== "darwin" && process.platform !== "linux",
}, t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "unswitch-uber-profile-")));
  const keys = ["HOME", "UBER_HOME", "UBER_SESSION_KEY", "XDG_STATE_HOME"];
  const original = keys.map(key => [key, process.env[key]] as const);
  t.after(() => {
    for (const [key, value] of original) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(root, { recursive: true, force: true });
  });
  for (const key of keys) delete process.env[key];
  process.env.HOME = root;
  assert.equal(homedir(), root);
  const base = join(root, process.platform === "darwin" ? "Library/Application Support/uber" : ".local/state/uber");
  const profile = join(base, "profiles/unswitch");
  const session = join(profile, "session.enc");
  const denied = { code: "auth" };
  mkdirSync(profile, { recursive: true, mode: 0o700 });
  writeFileSync(session, "fixture-session", { mode: 0o600 });
  assert.equal(uberHost.session("unswitch"), "fixture-session");
  assert.ok(isAlwaysDenied(session));
  assert.ok(isAlwaysDenied(join(profile, "browser")));
  assert.equal(uberHost.frozen(), false);
  writeFileSync(join(base, "KILLSWITCH"), "fixture");
  assert.equal(uberHost.frozen(), true);
  process.env.UBER_HOME = join(root, "other");
  assert.throws(() => uberHost.session("unswitch"), denied);
  assert.equal(uberHost.frozen(), true);
  rmSync(join(base, "KILLSWITCH"));
  assert.equal(uberHost.frozen(), false);
  delete process.env.UBER_HOME;
  assert.throws(() => uberHost.session("../unswitch"), denied);
  chmodSync(session, 0o640);
  assert.throws(() => uberHost.session("unswitch"), denied);
  chmodSync(session, 0o600);
  symlinkSync(profile, join(base, "profiles/alias"));
  assert.throws(() => uberHost.session("alias"), denied);
  linkSync(session, join(root, "alias.enc"));
  assert.throws(() => uberHost.session("unswitch"), denied);
});
