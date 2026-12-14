import assert from "node:assert/strict";
import { it } from "node:test";
import { batchProblem, batchResults } from "../server/connectors/composio/batch-result.ts";
import { composioSpecs } from "../server/connectors/composio/index.ts";
import { LOCAL_USER, resetUser } from "../server/store/db.ts";

const sheets = "GOOGLESHEETS_GET_SHEET_NAMES";
const gmail = "GMAIL_FETCH_EMAILS";
const batch = "COMPOSIO_MULTI_EXECUTE_TOOL";
const denied = { code: 403, message: "Access denied for private@example.test", status: "PERMISSION_DENIED" };
const failure = { index: 0, tool_slug: sheets, response: { successful: false, error: denied } };
const call = { slug: sheets, account: "ca_sheets_selected" };

it("identifies the reviewed Sheets selector even when another account becomes current while the request runs", async () => {
  for (const selector of ["account", "connected_account_id"]) {
    const conn = resetUser(LOCAL_USER).connections.find(c => c.app === "google-sheets")!;
    conn.live = true;
    conn.state = "ready";
    conn.readPolicy = "allow";
    conn.accounts = [{ id: call.account, composioId: call.account, label: "work@example.test", alias: "Finance", status: "active", connectedAt: 1 }];
    const read = { tool_slug: sheets, arguments: { spreadsheet_id: "fixture-workbook" } };
    const args = { tools: [selector === "account" ? read : { ...read, account: "Finance" }] };
    let requests = 0;
    const specs = composioSpecs(LOCAL_USER, [{ name: batch, inputSchema: { type: "object",
      properties: { tools: { items: { properties: { [selector]: { type: "string" } } } } },
    } }], async (name, payload) => {
      requests++;
      assert.equal(name, batch);
      assert.deepEqual(payload.tools, [{ ...read, [selector]: call.account }]);
      conn.accounts = [{ id: "ca_sheets_new", composioId: "ca_sheets_new", label: "new@example.test", status: "active", connectedAt: 2 }];
      const structured = { successful: false, error: "1 out of 1 tools failed",
        data: { results: [{ ...failure, account: "ca_sheets_spoofed" }] } };
      return { text: JSON.stringify(structured), structured };
    });
    const tool = specs.find(s => s.name === batch)!;
    const ctx = { userId: LOCAL_USER, chatId: "fixture", chatTitle: "", memoryAllowed: false, projectId: null };
    const result = await tool.run(args, { ...ctx, reviewedTarget: await tool.targetIdentity!(args, ctx) });
    assert.equal(requests, 1);
    assert.equal(result.isError, true);
    const diagnostic = result.text.split("The following content came from")[0];
    assert.match(diagnostic, /Google Sheets permission denied, requested account ca_sheets_selected/);
    assert.match(diagnostic, /Do not infer disconnection, switch accounts or drop the selector/);
    assert.doesNotMatch(diagnostic, /ca_sheets_new|ca_sheets_spoofed|@|Finance|fixture-workbook/);
    assert.doesNotMatch(result.summary ?? "", /ca_sheets|@/);
    assert.equal(conn.state, "ready");
    assert.equal(conn.accounts[0].status, "active");
  }
});

it("attributes a denial only to the failed index in an out-of-order batch with repeated Sheets actions", () => {
  const calls = [call, { slug: sheets, account: "googlesheets_fixture_other" }, { slug: gmail, account: "ca_gmail_work" }];
  const data = { values: [["403 PERMISSION_DENIED"]] };
  const envelope = { successful: false, error: "2 out of 3 tools failed", data: {
    success_count: 1, error_count: 2, results: [
      { index: 2, tool_slug: gmail, error: denied },
      { index: 1, tool_slug: sheets, response: { successful: false, data: { error: { error: denied } } } },
      { index: 0, tool_slug: sheets, response: { successful: true, data } },
    ],
  } };
  const steps = batchResults(calls, envelope);
  assert.deepEqual(steps, [{ status: "confirmed", data }, { status: "failed" }, { status: "failed" }]);
  const problem = batchProblem(calls, steps, "en", envelope)!;
  assert.match(problem, /2\. GOOGLESHEETS_GET_SHEET_NAMES — failed \(Google Sheets permission denied, requested account googlesheets_fixture_other\)/);
  assert.doesNotMatch(problem, /@|ca_sheets_selected|ca_gmail_work/);
});

it("recognizes structured and text denial errors without exposing arbitrary selector values", () => {
  for (const error of [{ code: 403 }, { status: "PERMISSION_DENIED" }, "HTTP 403 Forbidden", "403 PERMISSION_DENIED", "API error [403]"]) {
    const envelope = { results: [{ error }] };
    for (const account of [undefined, "private@example.test", "ca_sheets_bad\nextra"]) {
      const calls = [{ slug: sheets, account }];
      const problem = batchProblem(calls, batchResults(calls, envelope), "en", envelope)!;
      assert.match(problem, /Google Sheets permission denied/);
      assert.match(problem, account ? /an explicit account selector was sent/ : /no account selector was sent/);
      assert.doesNotMatch(problem, /@|ca_sheets_bad|extra/);
    }
  }
});

it("ignores unrelated failures, cell content, contradictory results and unmatched or duplicate rows", () => {
  for (const envelope of [
    { results: [{ response: { successful: false, error: "Invalid range A403", data: { values: [["PERMISSION_DENIED"]] } } }] },
    { results: [{ response: { successful: false, error: "Sheet 403 was not found" } }] },
    { results: [{ response: { successful: false, error: { code: 401, message: "Token expired" } } }] },
    { results: [{ response: { successful: false, error: { code: 400, message: "Invalid range PERMISSION_DENIED" } } }] },
    { results: [{ response: { successful: true, data: { error: denied } } }] },
    { error: "HTTP 403 Forbidden", results: [{ response: { successful: false, error: "Invalid fields" } }] },
    { error_count: 0, results: [failure] },
    { results: [failure, failure] },
    { results: [{ ...failure, tool_slug: gmail }] },
    { results: [{ ...failure, index: 1 }] },
  ]) {
    const steps = batchResults([call], envelope);
    assert.doesNotMatch(batchProblem([call], steps, "en", envelope) ?? "", /permission denied|ca_sheets_selected/i);
  }
});
