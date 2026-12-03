import { describe, expect, it } from "vitest";
import { canonicalAppPath, localAppPath, loginPath } from "../src/ui/appPaths";

const ORIGIN = "https://dash.example.com";

describe("canonical app URLs", () => {
  it.each([
    ["/insights?period=7d", "/insights?period=7d"],
    ["/incidents/INC-42", "/incidents/INC-42"],
    ["/status", "/status"],
    ["/#/insights", "/insights"],
    ["/?source=slack#/incidents/INC-42", "/incidents/INC-42?source=slack"],
    ["/?incident=INC-42&source=slack", "/incidents/INC-42?source=slack"],
    ["/?incident=inc_old_id", "/incidents/inc_old_id"],
    ["/?incident=INC-42&source=slack#/insights", "/insights?source=slack"],
    ["/?source=slack&period=30d#/insights?period=7d", "/insights?source=slack&period=7d"],
    ["/?tag=a&tag=b&incident=INC-42", "/incidents/INC-42?tag=a&tag=b"],
  ])("normalizes %s to %s", (input, expected) => {
    expect(canonicalAppPath(new URL(input, ORIGIN))).toBe(expected);
    const login = new URL(loginPath(new URL(input, ORIGIN)), ORIGIN);
    expect(login.searchParams.get("returnTo")).toBe(expected);
  });

  it.each([
    "https://evil.example/insights", "//evil.example/insights", "/\\evil.example/insights",
    "/auth/logout", "/api/status", "/slack/events", "/mcp", "/health", "/unknown",
    "/incidents/%ZZ", "/incidents/a%2Fb", "/incidents/%5cevil", "/insights\n",
  ])("rejects unsafe/non-app return path %s", (input) => {
    expect(localAppPath(input, ORIGIN)).toBeNull();
  });

  it("does not treat a protocol-relative hash as an app route", () => {
    expect(canonicalAppPath(new URL("/#//evil.example/insights", ORIGIN)))
      .toBe("/#//evil.example/insights");
  });
});
