import assert from "node:assert/strict";
import { it } from "node:test";
import {
  createStreamDiagnosticsCollector,
  isRetryableProviderStreamError,
  toSafeStreamDiagnostics,
  type SafeStreamDiagnostics,
} from "../server/models/stream-errors.ts";
import { startTestBroker } from "./helpers/broker-harness.ts";

it("distinguishes credential rejections from model errors that mention keys or status numbers", () => {
  for (const [raw, expected] of [
    ["Invalid API key", "auth"],
    ["HTTP 400 API key not valid. Please pass a valid API key.", "auth"],
    ["HTTP 400 API_KEY_INVALID", "auth"],
    ["HTTP 401 Unauthorized", "auth"],
    ["HTTP 400 invalid_grant", "auth"],
    ["HTTP 403 insufficient permissions for this API key", "permission"],
    ["HTTP 403 content_policy_violation", "content_filter"],
    ["HTTP 403 No endpoints found matching your data policy", "zdr"],
    ["HTTP 429 Rate limit exceeded for API key", "billing"],
    ["HTTP 502 Upstream authentication failed with 401", "upstream_error"],
    ["HTTP 400 Invalid request: unknown key", "invalid_request"],
    ["Provider finish_reason: error (ref: gen-401-fixture)", "upstream_error"],
    ["The provider sign-in changed.", "context_changed"],
  ] as const) {
    assert.equal(toSafeStreamDiagnostics({}, raw).reasonCategory, expected, raw);
  }
});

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

it("uses the observed HTTP status for gateway overloads and timeouts while retaining specific causes", () => {
  for (const [status, raw, reasonCategory] of [
    [502, "Connection error.: connect ECONNRESET private-fixture", "upstream_error"],
    [503, "Model overloaded", "upstream_error"],
    [504, "Network timeout", "upstream_error"],
    [598, "An unexpected server error", "upstream_error"],
    [503, "No endpoints found matching your data policy", "zdr"],
    [503, "Maximum context length exceeded", "context_length"],
    [408, "Request timeout", "network"],
  ] as const) {
    const { diagnostics, onResponse } = createStreamDiagnosticsCollector();
    onResponse({ status });
    const parsed = toSafeStreamDiagnostics(diagnostics, raw);
    assert.deepEqual(parsed, { errorCode: String(status), reasonCategory });
    assert.equal(isRetryableProviderStreamError(raw, parsed), false);
  }
  assert.deepEqual(toSafeStreamDiagnostics({}, "HTTP 598 network timeout"), { errorCode: "598", reasonCategory: "upstream_error" });
  assert.deepEqual(toSafeStreamDiagnostics({}, "Request failed (code: 598)"), { errorCode: "598", reasonCategory: "upstream_error" });
  for (const raw of ["512 tokens", "500 tokens", "Network error at 192.0.2.8:503", "Network error at 192.0.2.8:598"]) {
    assert.equal(toSafeStreamDiagnostics({}, raw).errorCode, undefined);
  }
});

it("recognizes bare and SDK-wrapped transport causes without exposing host names, addresses, or worker exits", () => {
  for (const [cause, errorType] of [
    ["HTTP worker did not finish (64).", "http_worker_interrupted"],
    ["HTTP worker did not finish (SIGTERM).", "http_worker_interrupted"],
    ["The isolated HTTP transfer did not complete.", "http_worker_interrupted"],
    ["The isolated HTTP worker stopped before sending headers (signal).", "http_worker_before_headers"],
    ["The isolated HTTP worker stopped before sending headers (500).", "http_worker_before_headers"],
    ["The upstream server closed the connection before sending headers (34).", "peer_closed_before_headers"],
    ['Could not resolve host "private-fixture.example".', "dns_lookup_failed"],
    ["getaddrinfo ENOTFOUND private-fixture.example", "dns_lookup_failed"],
    ["getaddrinfo EAI_AGAIN private-fixture.example", "dns_lookup_failed"],
    ["connect ECONNREFUSED 192.0.2.10:503", "connection_refused"],
    ["read ECONNRESET", "connection_reset"],
    ["socket hang up", "connection_reset"],
    ["connect ETIMEDOUT 192.0.2.10:443", "connection_timeout"],
    ["connect EHOSTUNREACH 192.0.2.10:443", "host_unreachable"],
    ["The HTTP connection timed out.", "connection_timeout"],
    ["The HTTP transfer timed out.", "connection_timeout"],
    ["The HTTP response timed out.", "response_timeout"],
  ] as const) {
    for (const raw of [cause, `Connection error.: ${cause}`]) {
      assert.deepEqual(toSafeStreamDiagnostics({}, raw), { errorType, reasonCategory: "network" }, raw);
      assert.equal(isRetryableProviderStreamError(raw), false);
    }
  }
  assert.deepEqual(toSafeStreamDiagnostics({ errorCode: "ENOTFOUND" }), {
    errorCode: "ENOTFOUND", errorType: "dns_lookup_failed", reasonCategory: "network",
  });
  assert.equal(toSafeStreamDiagnostics({}, "404 Model not found").reasonCategory, "not_found");
  assert.equal(toSafeStreamDiagnostics({}, "Other error: HTTP worker did not finish (64).").errorType, undefined);
});

it("reports HTTP, transport and malformed SSE errors through Pi and both broker RPCs without raw data", async (t) => {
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
  let outcome: Response | Error;
  t.mock.method(globalThis, "fetch", async () => {
    if (outcome instanceof Error) throw outcome;
    return outcome;
  });
  for (const method of ["llm.completeSimple", "llm.streamSimple"]) {
    let started = false;
    const interrupted = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (started) return controller.error(new Error("The HTTP response timed out."));
        started = true;
        const chunk = { id: "gen-fixture", provider: "Google", choices: [{ index: 0, delta: { content: "Partial" } }] };
        controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(chunk)}\n\n`));
      },
    });
    const failures: [Response | Error, SafeStreamDiagnostics][] = [
      [
        Response.json({ error: { code: 401, message: "Invalid credentials" } }, { status: 401 }),
        { errorCode: "401", reasonCategory: "auth" },
      ],
      [
        new Response('data: {"error":{"code":401,"message":"Invalid credentials"}}\n\n', {
          headers: { "content-type": "text/event-stream" },
        }),
        { reasonCategory: "upstream_error" },
      ],
      [
        new Response('data: {"provider":"Google","choices":[{"index":0,"delta":{},"finish_reason":"error","error":{"code":401,"message":"Invalid credentials"}}]}\n\ndata: [DONE]\n\n', {
          headers: { "content-type": "text/event-stream" },
        }),
        { upstreamProvider: "Google", finishReason: "error", errorCode: "401", reasonCategory: "upstream_error" },
      ],
      // 451 is deliberately outside the legacy error-text recognizer, so a missing response hook fails the test.
      [
        Response.json({ error: { message: "private-fixture" } }, { status: 451, headers: { "x-private": "private-header" } }),
        { errorCode: "451" },
      ],
      [
        Response.json({ error: { message: "Gateway timeout private-fixture" } }, { status: 504 }),
        { errorCode: "504", reasonCategory: "upstream_error" },
      ],
      [
        new Response("data: private-fixture\n\n", { headers: { "content-type": "text/event-stream" } }),
        { errorType: "malformed_stream", reasonCategory: "upstream_error" },
      ],
      [
        new Error("The upstream server closed the connection before sending headers (34)."),
        { errorType: "peer_closed_before_headers", reasonCategory: "network" },
      ],
      [
        new Error('Could not resolve host "private-fixture.example".'),
        { errorType: "dns_lookup_failed", reasonCategory: "network" },
      ],
      [new Error("The HTTP response timed out."), { errorType: "response_timeout", reasonCategory: "network" }],
      [
        new Response(interrupted, { headers: { "content-type": "text/event-stream" } }),
        { errorType: "response_timeout", reasonCategory: "network", upstreamProvider: "Google", responseId: "gen-fixture" },
      ],
      [new Error("connect ECONNRESET 192.0.2.8:443"), { errorType: "connection_reset", reasonCategory: "network" }],
      [new Error("Provider request exceeds its size limit."), { errorType: "request_too_large", reasonCategory: "context_length" }],
      [new Error("The HTTP gateway is busy. Try again shortly."), { errorType: "http_gateway_busy", reasonCategory: "network" }],
      [new Error("The TLS connection could not be established."), { errorType: "tls_setup_failed", reasonCategory: "network" }],
    ];
    for (const [failure, expected] of failures) {
      outcome = failure;
      const events: unknown[] = [];
      const result = await harness.client.call<{ streamDiagnostics?: SafeStreamDiagnostics; errorMessage?: string }>(
        method, params, { onEvent: (event) => events.push(event) },
      );
      assert.deepEqual(result.streamDiagnostics, expected);
      assert.equal(isRetryableProviderStreamError(result.errorMessage, result.streamDiagnostics), false);
      const tag = expected.errorType ?? expected.errorCode ?? expected.reasonCategory;
      assert.ok(tag);
      if (method === "llm.streamSimple") assert.ok(JSON.stringify(events).includes(tag));
      assert.ok(warnings.at(-1)?.includes(tag));
      assert.doesNotMatch(JSON.stringify({ result, events, warnings, errors }), /private-fixture|private-header|192\.0\.2\.8/);
    }
  }
});
