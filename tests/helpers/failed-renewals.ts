/** Ways a token renewal can fail while the saved sign-in is still good. What a provider writes is never repeated. */
export const failedRenewals: (() => Response | Promise<Response>)[] = [
  () => { throw new TypeError("fetch failed: fixture-private"); },
  () => { throw new DOMException("The operation was aborted due to timeout", "TimeoutError"); },
  () => new Response("fixture-private", { status: 503 }),
  () => Response.json({ error: "temporarily_unavailable" }, { status: 400 }),
  () => new Response("<html>invalid_grant</html>", { status: 400 }),
  () => Response.json({ error: "invalid_grant" }, { status: 502 }),
  () => Response.json({ error: "slow_down" }, { status: 429 }),
  () => new Response("<html>Sign in to this network</html>"),
];
