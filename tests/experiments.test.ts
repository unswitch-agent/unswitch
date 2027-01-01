import assert from "node:assert/strict";
import { beforeEach, describe, it } from "node:test";
import { Hono } from "hono";
import {
  activePluginInstructions, availablePluginSummary, getExtensionDetail, hasActiveExtension, listExtensions, mountPluginRoutes, notifyPluginsStart,
  registerPlugin, setExperimentalAsync, setExtensionEnabledAsync,
} from "../server/core/plugins.ts";
import { collectTools } from "../server/core/tools.ts";
import { LOCAL_USER, resetUser, user } from "../server/store/db.ts";

const uid = LOCAL_USER, calls: string[] = [], broken = new Set<string>();
for (const id of ["lab-one", "lab-two"]) {
  registerPlugin({
    manifest: {
      id, name: `Lab ${id}`, description: "An idea.", category: "Lab", version: "0.0.1", publisher: "unswitch", requires: [],
      experimental: true, defaultEnabled: true, hasSettings: true,
    },
    instructions: () => `Instructions of ${id}`,
    tools: () => [{ name: `${id.replace("-", "_")}_tool` } as never],
    routes: () => new Hono().get("/page", c => c.text("page")).post("/act", c => c.text("act")).post("/stop", c => c.text("stop")).delete("/data", c => c.text("gone")),
    allowDisabledPostPaths: ["/stop"],
    onStart: () => { calls.push(`${id} start`); },
    onToggle: (_ctx, on) => {
      calls.push(`${id} ${on ? "on" : "off"}${hasActiveExtension(uid, id) ? " while active" : ""}`);
      if (broken.has(id)) throw new Error("It broke.");
    },
  });
}
const tools = async () => (await collectTools({ userId: uid } as Parameters<typeof collectTools>[0])).map(tool => tool.name).filter(name => name.startsWith("lab_"));
const listed = () => listExtensions(uid).filter(p => p.experimental).map(p => `${p.id} ${p.state}`);

describe("experiments", () => {
  beforeEach(() => { resetUser(uid); calls.length = 0; broken.clear(); });

  it("do not exist until the switch is on, and then start out off", async () => {
    assert.notEqual(user(uid).settings.experimental, true);
    assert.deepEqual(listed(), []);
    assert.equal(getExtensionDetail(uid, "lab-one"), null);
    assert.equal(await setExtensionEnabledAsync(uid, "lab-one", true), null);
    assert.doesNotMatch(availablePluginSummary(uid).join("\n"), /Lab/);

    assert.deepEqual(await setExperimentalAsync(uid, true), []);
    assert.deepEqual(listed(), ["lab-one available", "lab-two available"]);
    assert.equal(hasActiveExtension(uid, "lab-one"), false);
    assert.deepEqual(calls, []);
  });

  it("stop with the switch, and only the chosen ones start again with it", async () => {
    await setExperimentalAsync(uid, true);
    await setExtensionEnabledAsync(uid, "lab-one", true);
    assert.equal(hasActiveExtension(uid, "lab-one"), true);
    assert.match(activePluginInstructions(uid).join(), /lab-one/);
    assert.deepEqual(await tools(), ["lab_one_tool"]);

    await setExperimentalAsync(uid, false);
    assert.equal(hasActiveExtension(uid, "lab-one"), false);
    assert.doesNotMatch(activePluginInstructions(uid).join(), /lab-one/);
    assert.deepEqual(await tools(), []);
    notifyPluginsStart(uid);
    assert.deepEqual(listed(), []);

    await setExperimentalAsync(uid, true);
    assert.deepEqual(listed(), ["lab-one ready", "lab-two available"]);
    assert.deepEqual(calls, ["lab-one on", "lab-one off", "lab-one on"]);
  });

  it("one that breaks does not hold up the others", async () => {
    await setExperimentalAsync(uid, true);
    await setExtensionEnabledAsync(uid, "lab-one", true);
    await setExtensionEnabledAsync(uid, "lab-two", true);
    broken.add("lab-one");
    assert.deepEqual(await setExperimentalAsync(uid, false), ["Lab lab-one"]);
    assert.equal(hasActiveExtension(uid, "lab-one"), false);
    assert.deepEqual(await setExperimentalAsync(uid, true), ["Lab lab-one"]);
    assert.deepEqual(listed(), ["lab-one available", "lab-two ready"]);
  });

  it("serve nothing while off, except cleaning up", async () => {
    const app = new Hono();
    mountPluginRoutes(app);
    const status = async (method: string, path: string) => (await app.request(`/api/plugins/lab-one${path}`, { method })).status;
    const all = async () => [await status("GET", "/page"), await status("POST", "/act"), await status("POST", "/stop"), await status("DELETE", "/data")];
    assert.deepEqual(await all(), [403, 403, 200, 200]);
    await setExperimentalAsync(uid, true);
    await setExtensionEnabledAsync(uid, "lab-one", true);
    assert.deepEqual(await all(), [200, 200, 200, 200]);
    await setExperimentalAsync(uid, false);
    assert.deepEqual(await all(), [403, 403, 200, 200]);
  });
});
