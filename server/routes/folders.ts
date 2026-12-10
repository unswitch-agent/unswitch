// Shared local folders routes (OS-sandboxed file access, broker-enforced host confirmation).

import { Hono } from "hono";
import { SCHEDULED_FOLDER_POLICIES, type FolderGrant, type FolderListing, type ScheduledFolderPolicy } from "../../shared/types.ts";
import { createAsyncQueue } from "../core/async-lock.ts";
import { getBrokerClient } from "../broker/client.ts";
import { addVerifiedFolder, patchFolder, removeFolder } from "../files/grants.ts";
import { inside } from "../files/paths.ts";
import { LOCAL_USER, user } from "../store/db.ts";
import { commitWithHostApproval, enrollHostFolder } from "../store/permission-commit.ts";
import { parseJsonObject, plainError } from "./validation.ts";

const uid = LOCAL_USER;

export const folderRoutes = new Hono();

// Serialize mutating folder operations so PATCH and DELETE on the same folder cannot interleave
// around asynchronous host permission confirmations and leave behind orphaned broker write grants.
const withFolderLock = createAsyncQueue();

folderRoutes.get("/folders/browse", async (c) => {
  const path = c.req.query("path");
  try {
    const listing = await getBrokerClient().call<FolderListing>("folders.browse", { path });
    return c.json(listing);
  } catch (err) { return c.json({ error: plainError(err) }, 400); }
});

folderRoutes.post("/folders", async (c) => {
  const body = await parseJsonObject(c);
  if (!body || typeof body.path !== "string" || !body.path.trim()) {
    return c.json({ error: "Choose a folder path to share." }, 400);
  }
  const writePolicy = body.writePolicy === "never" ? "never" : "ask";
  const mode: FolderGrant["mode"] = body.mode === "write" ? "write" : "read";
  return withFolderLock(async () => {
    try {
      const verified = await getBrokerClient().call<string>("folders.verify", { path: body.path });
      if (user(uid).folders.some((g) => inside(g.path, verified) && inside(verified, g.path))) {
        throw new Error("Remove the existing folder in Settings before adding it again.");
      }
      const approvedBefore = await getBrokerClient().call<{ path: string; mode: FolderGrant["mode"] }[]>("permissions.folders").catch(() => []);
      const priorHostMode = approvedBefore.find((g) => g.path === verified)?.mode ?? null;
      const { result } = await enrollHostFolder({
        commitHost: () => getBrokerClient().call<string>("permissions.folder", { path: verified, mode }),
        rollbackHost: async (resolved) => {
          if (priorHostMode !== mode) {
            await getBrokerClient().call("permissions.folder", { path: resolved, mode: priorHostMode });
          }
        },
        commitRuntime: (resolved) => addVerifiedFolder(uid, resolved, mode, writePolicy),
      });
      return c.json(result);
    } catch (err) {
      return c.json({ error: plainError(err) }, 400);
    }
  });
});

folderRoutes.patch("/folders/:id", async (c) => {
  const body = await parseJsonObject(c);
  if (!body) return c.json({ error: "Expected a JSON object body." }, 400);
  const id = c.req.param("id");
  return withFolderLock(async () => {
    const grant = user(uid).folders.find((g) => g.id === id);
    if (!grant) return c.json({ error: "That folder is no longer shared." }, 404);
    const previousMode = grant.mode;
    const folderPath = grant.path;
    try {
      if (grant.requiresReauthorization) throw new Error("Remove this folder and add it again to authorize access.");
      const nextMode: FolderGrant["mode"] | undefined =
        body.mode === "write" || body.mode === "read" ? body.mode : undefined;
      const nextWritePolicy: FolderGrant["writePolicy"] | undefined =
        body.writePolicy === "ask" || body.writePolicy === "never" ? body.writePolicy : undefined;
      let nextScheduledPolicy: ScheduledFolderPolicy | undefined;
      if ("scheduledPolicy" in body) {
        const raw = body.scheduledPolicy === null ? "inherit" : body.scheduledPolicy;
        if (typeof raw !== "string" || !(SCHEDULED_FOLDER_POLICIES as readonly string[]).includes(raw)) {
          return c.json({ error: "Choose a valid scheduled folder permission." }, 400);
        }
        nextScheduledPolicy = raw as ScheduledFolderPolicy;
      }
      const effectiveMode = nextMode ?? previousMode;
      if ((nextScheduledPolicy === "ask" || nextScheduledPolicy === "never") && effectiveMode !== "write") {
        return c.json({ error: "Allow changes to this folder in Settings before allowing scheduled changes." }, 400);
      }
      const patch = {
        ...(nextMode ? { mode: nextMode } : {}),
        ...(nextWritePolicy ? { writePolicy: nextWritePolicy } : {}),
        ...(nextScheduledPolicy !== undefined ? { scheduledPolicy: nextScheduledPolicy } : {}),
      };
      if (nextMode && nextMode !== previousMode) {
        const updated = await commitWithHostApproval({
          isIncrease: nextMode === "write",
          applyBroker: async () => {
            await getBrokerClient().call("permissions.folder", { path: folderPath, mode: nextMode });
          },
          rollbackBroker: async () => {
            const stillExists = user(uid).folders.some((g) => g.id === id);
            await getBrokerClient().call("permissions.folder", { path: folderPath, mode: stillExists ? previousMode : null });
          },
          commitRuntime: () => patchFolder(uid, id, patch),
        });
        return c.json(updated);
      }
      return c.json(patchFolder(uid, id, patch));
    } catch (err) {
      return c.json({ error: plainError(err) }, 400);
    }
  });
});

folderRoutes.delete("/folders/:id", async (c) => {
  const id = c.req.param("id");
  return withFolderLock(async () => {
    const grant = user(uid).folders.find((g) => g.id === id);
    try {
      if (grant) await getBrokerClient().call("permissions.folder", { path: grant.path, mode: null });
      return c.json(removeFolder(uid, id));
    } catch (error) {
      return c.json({ error: plainError(error) }, 400);
    }
  });
});
