import { SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { SESSION_COOKIE, signSession, makeSession } from "../src/auth/session";

// #398: an /api/ path no route handles is a JSON 404, not the SPA's
// index.html with a 200. SPA routes still fall through to the assets.
const SECRET = "e2e-signing-secret";

async function cookie() {
  const s = makeSession({ user_id: "U_API404", team_id: "T_E2E", name: "Api404" });
  return `${SESSION_COOKIE}=${await signSession(s, SECRET)}`;
}

function req(path: string, c: string | null, method = "GET") {
  return SELF.fetch(`https://example.com${path}`, { method, headers: c ? { Cookie: c } : {} });
}

describe("unknown /api/ paths", () => {
  for (const path of ["/api/nonexistent", "/api/oncall/bogus", "/api/incidents", "/api/", "/api"]) {
    for (const signedIn of [false, true]) {
      it(`GET ${path} (${signedIn ? "signed in" : "signed out"}) is a JSON 404`, async () => {
        const res = await req(path, signedIn ? await cookie() : null);
        expect(res.status).toBe(404);
        expect(res.headers.get("content-type") ?? "").toContain("application/json");
        expect(await res.json()).toEqual({ error: "not_found" });
      });
    }
  }

  it("POST to an unknown /api/ path is a JSON 404 too", async () => {
    const res = await req("/api/nonexistent", await cookie(), "POST");
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: "not_found" });
  });

  it("a known route still answers (signed-out /api/status is 401, not 404)", async () => {
    expect((await req("/api/status", null)).status).toBe(401);
  });

  it("a path that only looks like /api (e.g. /apidocs) is not caught", async () => {
    const res = await req("/apidocs", null);
    expect(res.status).not.toBe(404);
  });
});
