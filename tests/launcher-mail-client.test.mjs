import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { it } from "node:test";
import { pathToFileURL } from "node:url";

const client = "00000000-0000-4000-8000-0000000000AB";
const option = "UNSWITCH_MICROSOFT_MAIL_CLIENT_ID";

it("packages only a Google desktop registration and never a web client or user token", { skip: process.platform === "win32" }, t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "unswitch-calendar-release-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, "package.json"), "{}");
  const file = path.join(dir, "google-calendar-desktop.json");
  const installed = { client_id: "123-fixture.apps.googleusercontent.com", client_secret: "synthetic-desktop-client" };
  const stage = config => spawnSync("bash", ["packaging/stage-mail-client.sh", dir], {
    encoding: "utf8", env: { PATH: process.env.PATH, UNSWITCH_GOOGLE_CALENDAR_DESKTOP: JSON.stringify(config) },
  });
  for (const input of [{ web: installed }, { installed, web: installed }, { installed: { ...installed, client_id: "invalid" } }]) {
    const result = stage(input);
    assert.equal(result.status, 1);
    assert.ok(!result.stderr.includes(installed.client_secret));
    assert.ok(!fs.existsSync(file));
  }
  assert.equal(stage({ installed, refresh_token: "unexpected" }).status, 0);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), { clientId: installed.client_id, clientSecret: installed.client_secret });
  assert.equal(stage({ installed }).status, 1);
  const entry = path.join(dir, "server", "env.ts");
  fs.mkdirSync(path.dirname(entry));
  fs.copyFileSync("server/env.ts", entry);
  const loaded = role => execFileSync(process.execPath, ["--import", "tsx", "--input-type=module", "--eval",
    'const env = await import(process.argv[1]); process.stdout.write(String(Boolean(env.googleCalendarRegistration())));',
    pathToFileURL(entry).href,
  ], { encoding: "utf8", env: { PATH: process.env.PATH, UNSWITCH_ROLE: role, TSX_DISABLE_CACHE: "1" } });
  assert.equal(loaded("broker"), "true");
  assert.equal(loaded("runtime"), "false");
});

it("stages only a publisher's optional public mail UUID for desktop releases", { skip: process.platform === "win32" }, t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "unswitch mail release "));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "microsoft-mail-client-id");
  fs.writeFileSync(path.join(dir, "package.json"), "{}");
  const stage = id => spawnSync("bash", ["packaging/stage-mail-client.sh", dir], {
    encoding: "utf8", env: { PATH: process.env.PATH, ...(id === undefined ? {} : { [option]: id }) },
  });

  for (const id of [undefined, ""]) {
    assert.equal(stage(id).status, 0);
    assert.equal(fs.existsSync(file), false);
  }
  for (const id of ["invalid-value", client.slice(1), client.replaceAll("-", ""), client + "\n", client + "/extra", "g" + client.slice(1)]) {
    const result = stage(id);
    assert.equal(result.status, 1);
    assert.ok(result.stderr.includes(option));
    assert.ok(!result.stderr.includes(id));
    assert.equal(fs.existsSync(file), false);
  }
  fs.symlinkSync("package.json", file);
  assert.equal(stage(client).status, 1);
  assert.equal(fs.readFileSync(file, "utf8"), "{}");
  fs.unlinkSync(file);
  assert.equal(stage(client).status, 0);
  assert.equal(fs.readFileSync(file, "utf8"), client);
  assert.deepEqual(fs.readdirSync(dir).sort(), ["microsoft-mail-client-id", "package.json"]);
  assert.equal(stage(undefined).status, 1, "a stale registration cannot silently enter an unconfigured release");
  assert.equal(fs.readFileSync(file, "utf8"), client);

  // Exercise the broker bootstrap against the release layout even when the install path has spaces.
  const entry = path.join(dir, "server", "env.ts");
  fs.mkdirSync(path.dirname(entry));
  fs.copyFileSync("server/env.ts", entry);
  const fromLauncher = role => execFileSync(process.execPath, ["--import", "tsx", "--input-type=module", "--eval",
    'await import(process.argv[1]); process.stdout.write(process.env.UNSWITCH_MICROSOFT_MAIL_CLIENT_ID || "");',
    pathToFileURL(entry).href,
  ], { encoding: "utf8", env: { PATH: process.env.PATH, UNSWITCH_ROLE: role, TSX_DISABLE_CACHE: "1" } });
  assert.equal(fromLauncher("broker"), client);
  assert.equal(fromLauncher("runtime"), "");
  fs.writeFileSync(file, client + "\nunsupported");
  assert.equal(fromLauncher("broker"), "");
});

it("packages only a public Dropbox app key, alongside or without the Microsoft one", { skip: process.platform === "win32" }, t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "unswitch-dropbox-release-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, "package.json"), "{}");
  const file = path.join(dir, "dropbox-client-id");
  const key = "fixturedropbox1";
  const stage = env => spawnSync("bash", ["packaging/stage-mail-client.sh", dir], {
    encoding: "utf8", env: { PATH: process.env.PATH, ...env },
  });
  // The last two are the shapes of an app key with its secret, and of an access token.
  for (const id of ["invalid", key.slice(1), key.toUpperCase(), key + "\n", key + ":" + key, "sl.u." + key]) {
    const result = stage({ UNSWITCH_DROPBOX_CLIENT_ID: id });
    assert.equal(result.status, 1);
    assert.ok(result.stderr.includes("UNSWITCH_DROPBOX_CLIENT_ID"));
    assert.ok(!result.stderr.includes(id));
    assert.ok(!fs.existsSync(file));
  }
  assert.equal(stage({ UNSWITCH_DROPBOX_CLIENT_ID: key, [option]: client }).status, 0);
  assert.equal(fs.readFileSync(file, "utf8"), key);
  assert.equal(fs.readFileSync(path.join(dir, "microsoft-mail-client-id"), "utf8"), client);
  fs.unlinkSync(path.join(dir, "microsoft-mail-client-id"));
  assert.equal(stage({}).status, 1, "a stale app key cannot silently enter an unconfigured release");

  const entry = path.join(dir, "server", "env.ts");
  fs.mkdirSync(path.dirname(entry));
  fs.copyFileSync("server/env.ts", entry);
  const loaded = role => execFileSync(process.execPath, ["--import", "tsx", "--input-type=module", "--eval",
    'await import(process.argv[1]); process.stdout.write(process.env.UNSWITCH_DROPBOX_CLIENT_ID || "");', pathToFileURL(entry).href,
  ], { encoding: "utf8", env: { PATH: process.env.PATH, UNSWITCH_ROLE: role, TSX_DISABLE_CACHE: "1" } });
  assert.equal(loaded("broker"), key);
  assert.equal(loaded("runtime"), "");
  fs.writeFileSync(file, key + "\nunsupported");
  assert.equal(loaded("broker"), "");
});
