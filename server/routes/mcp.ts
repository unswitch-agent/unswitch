// Advanced Custom MCP server CRUD and connectivity testing routes.

import { Hono } from "hono";
import type { CustomMcpServerInput } from "../../shared/types.ts";
import { addMcpServer, removeMcpServer, testMcpServer, updateMcpServer } from "../connectors/mcp.ts";
import { commitSignedBrokerAction } from "../security/gate.ts";
import { LOCAL_USER } from "../store/db.ts";
import { parseJsonObject, plainError } from "./validation.ts";

const uid = LOCAL_USER;

export const mcpRoutes = new Hono();

function parseMcpServerInput(input: Record<string, unknown>): CustomMcpServerInput | null {
  if ("env" in input && input.env !== undefined) return null;
  const transport = input.transport === "http" || input.transport === "stdio" ? input.transport : undefined;
  if (typeof input.name !== "string" || !transport) return null;
  return {
    name: input.name,
    transport,
    ...(typeof input.enabled === "boolean" ? { enabled: input.enabled } : {}),
    ...(typeof input.url === "string" ? { url: input.url } : {}),
    ...(typeof input.authToken === "string" ? { authToken: input.authToken } : {}),
    ...(typeof input.command === "string" ? { command: input.command } : {}),
    ...(Array.isArray(input.args) && input.args.every((a): a is string => typeof a === "string") ? { args: input.args } : {}),
    ...(input.access === "read" || input.access === "ask" ? { access: input.access } : {}),
    ...(input.disclosurePolicy === "ask" || input.disclosurePolicy === "trust" ? { disclosurePolicy: input.disclosurePolicy } : {}),
  };
}

mcpRoutes.post("/mcp/servers", async (c) => {
  const input = await parseJsonObject(c);
  if (!input) return c.json({ error: "Expected a JSON object body." }, 400);
  if ("env" in input && input.env !== undefined) {
    return c.json({ error: "Offline stdio MCP servers do not accept environment variables." }, 400);
  }
  const body = parseMcpServerInput(input);
  if (!body) return c.json({ error: "Provide a valid MCP server name and transport (http or stdio)." }, 400);
  await commitSignedBrokerAction(c);
  try {
    const server = await addMcpServer(uid, body, c.get("mcpEnrollToken"));
    return c.json(server, 201);
  } catch (err) {
    return c.json({ error: plainError(err) }, 400);
  }
});

mcpRoutes.patch("/mcp/servers/:id", async (c) => {
  const input = await parseJsonObject(c);
  if (!input) return c.json({ error: "Expected a JSON object body." }, 400);
  const body = input as Partial<CustomMcpServerInput>;
  await commitSignedBrokerAction(c);
  try {
    const server = await updateMcpServer(uid, c.req.param("id"), body, c.get("mcpEnrollToken"));
    if (!server) return c.json({ error: "That MCP server no longer exists." }, 404);
    return c.json(server);
  } catch (err) {
    return c.json({ error: plainError(err) }, 400);
  }
});

mcpRoutes.delete("/mcp/servers/:id", async (c) => {
  try {
    const removed = await removeMcpServer(uid, c.req.param("id"));
    if (!removed) return c.json({ error: "That MCP server no longer exists." }, 404);
    return c.json({ ok: true });
  } catch (err) { return c.json({ error: plainError(err) }, 409); }
});

mcpRoutes.post("/mcp/servers/:id/test", async (c) => {
  const result = await testMcpServer(uid, c.req.param("id"));
  return c.json(result, result.ok ? 200 : 400);
});
