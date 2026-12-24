// Tests never reach the real Slack or OpenAI APIs (#596).
//
// Code paths a test doesn't fake used the real clients with no credentials, so
// a full run made ~650 calls to slack.com and ~20 to api.openai.com. Each
// failed with an auth error, but only after a network round trip, and on CI
// one of those occasionally took past the 5 s test timeout (drillMode,
// mcpLiveTools). These hosts are now answered here, offline, exactly as the
// real APIs answer a request without valid credentials, so behaviour is
// unchanged and tests are fast and deterministic.
//
// A test that stubs fetch itself (vi.stubGlobal) still wins, and is restored
// to this guard afterwards. Any other host passes through untouched.

const OFFLINE_HOSTS: Record<string, () => Response> = {
  // Slack answers a bad or missing token with HTTP 200 and ok:false.
  "slack.com": () => Response.json({ ok: false, error: "invalid_auth" }),
  "api.openai.com": () =>
    Response.json(
      { error: { message: "Incorrect API key provided (offline test guard).", type: "invalid_request_error", code: "invalid_api_key" } },
      { status: 401 },
    ),
};

const realFetch = globalThis.fetch;
if (!(realFetch as { __offlineGuard?: boolean }).__offlineGuard) {
  const guarded = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    let host = "";
    try {
      host = new URL(url).host;
    } catch {
      /* not a URL: let the real fetch report it */
    }
    const offline = OFFLINE_HOSTS[host];
    if (offline) {
      // Still validate the request the way the runtime does (e.g. its redirect mode).
      new Request(input, init);
      return offline();
    }
    return realFetch(input, init);
  };
  (guarded as { __offlineGuard?: boolean }).__offlineGuard = true;
  globalThis.fetch = guarded as typeof fetch;
}
