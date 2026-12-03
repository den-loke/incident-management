import { env, SELF } from "cloudflare:test";
import { afterEach, describe, expect, it } from "vitest";
import { __setPeopleFetch, listPeople } from "../src/slack/people";
import { SESSION_COOKIE, signSession, makeSession } from "../src/auth/session";
import type { Env } from "../src/env";

const e = env as unknown as Env;

afterEach(() => __setPeopleFetch(null));

describe("people directory", () => {
  it("lists people sorted by name and caches their names", async () => {
    __setPeopleFetch(async () => [
      { id: "U_PPL_B", name: "Zed" },
      { id: "U_PPL_A", name: "Amy" },
    ]);
    const people = await listPeople(e);
    expect(people.map((p) => p.name)).toEqual(["Amy", "Zed"]);
    const row = await env.DB.prepare("SELECT display_name FROM slack_users WHERE slack_user_id = ?")
      .bind("U_PPL_A")
      .first<{ display_name: string }>();
    expect(row?.display_name).toBe("Amy");
  });

  it("falls back to the name cache when Slack fails", async () => {
    await env.DB.prepare(
      "INSERT OR REPLACE INTO slack_users (slack_user_id, display_name, updated_at) VALUES (?, ?, ?)",
    )
      .bind("U_PPL_C", "Cached Carl", new Date().toISOString())
      .run();
    __setPeopleFetch(async () => {
      throw new Error("slack down");
    });
    const people = await listPeople(e);
    expect(people.some((p) => p.id === "U_PPL_C" && p.name === "Cached Carl")).toBe(true);
  });

  it("GET /api/people requires a session", async () => {
    const res = await SELF.fetch("https://example.com/api/people");
    expect(res.status).toBe(401);
  });

  it("GET /api/people returns the directory for a signed-in user", async () => {
    __setPeopleFetch(async () => [{ id: "U_PPL_D", name: "Dana" }]);
    const secret = (env as unknown as Env).SLACK_SIGNING_SECRET;
    const cookie = `${SESSION_COOKIE}=${await signSession(
      makeSession({ user_id: "U_ME", team_id: (env as unknown as Env).SLACK_TEAM_ID, name: "Me" }),
      secret,
    )}`;
    const res = await SELF.fetch("https://example.com/api/people", { headers: { Cookie: cookie } });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { people: { id: string; name: string }[] };
    expect(body.people).toEqual([{ id: "U_PPL_D", name: "Dana" }]);
  });
});
