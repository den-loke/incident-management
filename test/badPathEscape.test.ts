import { SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { SESSION_COOKIE, signSession, makeSession } from "../src/auth/session";
import { pathParam } from "../src/http/validate";

// #507: a malformed percent-escape in a path id (a bare `%`) made
// decodeURIComponent throw, and the Worker answered with an HTML 500.
async function cookie() {
  const s = makeSession({ user_id: "U_BADPATH", team_id: "T_E2E", name: "BadPath" });
  return `${SESSION_COOKIE}=${await signSession(s, "e2e-signing-secret")}`;
}

describe("malformed percent-escapes in API paths", () => {
  const cases: [string, string][] = [
    ["GET", "/api/incidents/%"],
    ["GET", "/api/incidents/%zz/postmortem"],
    ["POST", "/api/oncall/alerts/%/ack"],
    ["GET", "/api/feature-requests/%"],
  ];
  for (const [method, path] of cases) {
    it(`${method} ${path} is a JSON 400 bad_path, not a 500`, async () => {
      const res = await SELF.fetch(`https://example.com${path}`, { method, headers: { Cookie: await cookie() } });
      expect(res.status).toBe(400);
      expect(res.headers.get("content-type") ?? "").toContain("application/json");
      expect((await res.json()) as any).toMatchObject({ error: "bad_path" });
    });
  }

  it("the practice API answers a bare % with a JSON 400 too", async () => {
    const res = await SELF.fetch("https://example.com/api/practice/incidents/%", {
      headers: { authorization: "Bearer e2e-practice-token" },
    });
    expect(res.status).toBe(400);
    expect((await res.json()) as any).toMatchObject({ error: "bad_path" });
  });

  it("a valid escape still decodes (and an unknown id is still a 404)", async () => {
    expect(pathParam("INC%2D1")).toBe("INC-1");
    const res = await SELF.fetch("https://example.com/api/incidents/%25", { headers: { Cookie: await cookie() } });
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: "not_found" });
  });

  it("no route decodes a path segment with a bare decodeURIComponent", async () => {
    const sources = import.meta.glob("../src/**/*.ts", { query: "?raw", import: "default", eager: true }) as Record<string, string>;
    const offenders = Object.entries(sources)
      .filter(([p]) => p !== "../src/http/validate.ts" && p !== "../src/auth/oidc.ts")
      .filter(([, t]) => /\bdecodeURIComponent\(/.test(t))
      .map(([p]) => p);
    expect(offenders).toEqual([]);
  });
});
