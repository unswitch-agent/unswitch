import assert from "node:assert/strict";
import { it } from "node:test";
import {
  createStreamDiagnosticsCollector,
  isRetryableProviderStreamError,
  toSafeStreamDiagnostics,
  type SafeStreamDiagnostics,
} from "../server/models/stream-errors.ts";
import { startTestBroker } from "./helpers/broker-harness.ts";

it("keeps only the latest HTTP failure status and preserves more specific provider reasons", () => {
  const collector = createStreamDiagnosticsCollector();
  collector.onResponse({ status: 404 });
  const denied = toSafeStreamDiagnostics(collector.diagnostics, "No endpoints found matching your data policy");
  assert.deepEqual(denied, { errorCode: "404", reasonCategory: "zdr" });
  collector.onResponse({ status: 429 });
  assert.deepEqual(toSafeStreamDiagnostics(collector.diagnostics, "Request failed"), { errorCode: "429", reasonCategory: "billing" });
  assert.equal(isRetryableProviderStreamError("Provider finish_reason: error", collector.diagnostics), false);
  collector.onResponse({ status: 200 });
  assert.deepEqual(collector.diagnostics, {});
  for (const status of [302, 399, 413.5, 600, NaN]) {
    collector.onResponse({ status });
    assert.deepEqual(collector.diagnostics, {});
  }
});

it("labels interrupted HTTP transfers without treating worker exits as HTTP statuses or retrying", () => {
  for (const raw of [
    "HTTP worker did not finish (64).",
    "HTTP worker did not finish (SIGTERM).",
    "The isolated HTTP transfer did not complete.",
    "The isolated HTTP worker stopped before sending headers (signal).",
    "The upstream server closed the connection before sending headers (34).",
  ]) {
    assert.deepEqual(toSafeStreamDiagnostics({}, raw), { errorType: "http_worker_interrupted", reasonCategory: "network" });
    assert.equal(isRetryableProviderStreamError(raw), false);
  }
});

it("reports HTTP and malformed SSE errors through Pi and both broker RPCs without raw data", async (t) => {
  const harness = startTestBroker();
  t.after(() => harness.close());
  await harness.vault.writeSecret("openrouter", "synthetic-key");
  const params = {
    providerId: "openrouter",
    modelId: "openrouter/auto",
    context: { messages: [{ role: "user", content: "test", timestamp: 1 }] },
    options: { maxRetries: 0 },
  };
  const warnings: string[] = [];
  const errors: string[] = [];
  t.mock.method(console, "warn", (...args: unknown[]) => warnings.push(args.join(" ")));
  t.mock.method(console, "error", (...args: unknown[]) => errors.push(args.join(" ")));
  let response: Response;
  t.mock.method(globalThis, "fetch", async () => response);
  for (const method of ["llm.completeSimple", "llm.streamSimple"]) {
    for (const malformed of [false, true]) {
      // 451 is deliberately outside the legacy error-text recognizer, so a missing response hook fails the test.
      response = malformed
        ? new Response("data: private-fixture\n\n", { headers: { "content-type": "text/event-stream" } })
        : Response.json({ error: { message: "private-fixture" } }, { status: 451, headers: { "x-private": "private-header" } });
      const events: unknown[] = [];
      const result = await harness.client.call<{ streamDiagnostics?: SafeStreamDiagnostics; errorMessage?: string }>(
        method, params, { onEvent: (event) => events.push(event) },
      );
      const expected = malformed ? { errorType: "malformed_stream", reasonCategory: "upstream_error" } : { errorCode: "451" };
      assert.deepEqual(result.streamDiagnostics, expected);
      assert.equal(isRetryableProviderStreamError(result.errorMessage, result.streamDiagnostics), false);
      if (method === "llm.streamSimple") assert.match(JSON.stringify(events), malformed ? /malformed_stream/ : /451/);
      assert.match(warnings.at(-1) ?? "", malformed ? /malformed_stream/ : /451/);
      assert.doesNotMatch(JSON.stringify({ result, events, warnings, errors }), /private-fixture|private-header/);
    }
  }
});
