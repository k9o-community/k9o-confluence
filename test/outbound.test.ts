import { describe, expect, test } from "bun:test";
import { ConfluenceClient, CONFLUENCE_ROLE, type CredentialSender, type SendRequest } from "../src/outbound.ts";
import { ConfluenceError } from "../src/errors.ts";

const CLOUD = "11111111-2222-3333-4444-555555555555";
const BASE = `https://api.atlassian.com/ex/confluence/${CLOUD}`;

type Answer = { status: number; json?: unknown; headers?: Record<string, string> } | Error;
function fake(answers: Answer[]): CredentialSender & { calls: Array<{ role: string; req: SendRequest }> } {
  const calls: Array<{ role: string; req: SendRequest }> = [];
  return {
    calls,
    async send(role, req) {
      calls.push({ role, req });
      const a = answers.shift();
      if (a === undefined) throw new Error("unexpected send");
      if (a instanceof Error) throw a;
      return { status: a.status, headers: a.headers ?? {}, body: new TextEncoder().encode(a.json === undefined ? "" : JSON.stringify(a.json)) };
    },
  };
}
const code = async (p: Promise<unknown>): Promise<string> => {
  try { await p; } catch (e) { return e instanceof ConfluenceError ? e.code : `other:${String(e)}`; }
  return "no error";
};

describe("requests", () => {
  test("every call names the confluence-api role, sets no Authorization header and goes to api.atlassian.com", async () => {
    const s = fake([{ status: 200, json: {} }, { status: 200, json: {} }]);
    const c = new ConfluenceClient(s, CLOUD);
    await c.getPage("123");
    await c.listSpaces();
    for (const { role, req } of s.calls) {
      expect(role).toBe(CONFLUENCE_ROLE);
      expect(req.url.startsWith("https://api.atlassian.com/")).toBe(true);
      expect(Object.keys(req.headers ?? {}).map((h) => h.toLowerCase())).not.toContain("authorization");
    }
  });

  test("get, list pages", async () => {
    const s = fake([{ status: 200, json: { id: "1" } }, { status: 200, json: { results: [] } }]);
    const c = new ConfluenceClient(s, CLOUD);
    await c.getPage("123", { bodyFormat: "atlas_doc_format" });
    await c.listPages({ spaceId: "9", title: "A & B", status: "current", limit: 50, cursor: "abc" });
    expect(s.calls[0]?.req).toMatchObject({ method: "GET", url: `${BASE}/wiki/api/v2/pages/123?body-format=atlas_doc_format` });
    expect(s.calls[1]?.req.url).toBe(`${BASE}/wiki/api/v2/pages?space-id=9&title=A%20%26%20B&status=current&limit=50&cursor=abc`);
  });

  test("create, update and delete a page", async () => {
    const s = fake([{ status: 200, json: { id: "5" } }, { status: 200, json: { id: "5" } }, { status: 204 }]);
    const c = new ConfluenceClient(s, CLOUD);
    await c.createPage({ spaceId: "9", title: "T", body: "<p>x</p>", parentId: "4" });
    await c.updatePage("5", { title: "T2", body: "<p>y</p>", versionNumber: 2, message: "why" });
    expect(await c.deletePage("5")).toEqual({ deleted: true });
    expect(s.calls[0]?.req).toMatchObject({ method: "POST", url: `${BASE}/wiki/api/v2/pages` });
    expect(JSON.parse(s.calls[0]?.req.body ?? "")).toEqual({ spaceId: "9", status: "current", title: "T", parentId: "4", body: { representation: "storage", value: "<p>x</p>" } });
    expect(JSON.parse(s.calls[1]?.req.body ?? "")).toEqual({ id: "5", status: "current", title: "T2", body: { representation: "storage", value: "<p>y</p>" }, version: { number: 2, message: "why" } });
    expect(s.calls[1]?.req).toMatchObject({ method: "PUT", url: `${BASE}/wiki/api/v2/pages/5` });
    expect(s.calls[2]?.req).toMatchObject({ method: "DELETE", url: `${BASE}/wiki/api/v2/pages/5` });
  });

  test("search uses v1 CQL with an encoded query", async () => {
    const s = fake([{ status: 200, json: { results: [] } }]);
    await new ConfluenceClient(s, CLOUD).search('text ~ "secret key" AND space = ENG', { limit: 25, start: 50 });
    expect(s.calls[0]?.req.url).toBe(`${BASE}/wiki/rest/api/search?cql=text%20~%20%22secret%20key%22%20AND%20space%20%3D%20ENG&limit=25&start=50`);
  });

  test("spaces: list by keys, get, create, update", async () => {
    const s = fake([{ status: 200, json: {} }, { status: 200, json: {} }, { status: 200, json: {} }, { status: 200, json: {} }]);
    const c = new ConfluenceClient(s, CLOUD);
    await c.listSpaces({ keys: ["ENG", "~me"], limit: 10 });
    await c.getSpace("9");
    await c.createSpace({ name: "Eng", key: "ENG", description: "d" });
    await c.updateSpace("ENG", { name: "Engineering" });
    expect(s.calls[0]?.req.url).toBe(`${BASE}/wiki/api/v2/spaces?keys=ENG%2C~me&limit=10`);
    expect(s.calls[1]?.req.url).toBe(`${BASE}/wiki/api/v2/spaces/9`);
    expect(JSON.parse(s.calls[2]?.req.body ?? "")).toEqual({ name: "Eng", key: "ENG", description: { value: "d", representation: "plain" } });
    expect(s.calls[3]?.req).toMatchObject({ method: "PUT", url: `${BASE}/wiki/rest/api/space/ENG` });
  });
});

describe("validation: nothing is sent for a bad request", () => {
  const cases: Array<[string, (c: ConfluenceClient) => Promise<unknown>]> = [
    ["page id with a path", (c) => c.getPage("1/../2")],
    ["page id empty", (c) => c.getPage("")],
    ["space id not numeric", (c) => c.getSpace("abc")],
    ["empty title", (c) => c.createPage({ spaceId: "1", title: " ", body: "x" })],
    ["long title", (c) => c.createPage({ spaceId: "1", title: "x".repeat(256), body: "x" })],
    ["bad status", (c) => c.createPage({ spaceId: "1", title: "t", body: "x", status: "archived" as "current" })],
    ["update version 1", (c) => c.updatePage("1", { title: "t", body: "x", versionNumber: 1 })],
    ["update version not an integer", (c) => c.updatePage("1", { title: "t", body: "x", versionNumber: 2.5 })],
    ["bad representation", (c) => c.createPage({ spaceId: "1", title: "t", body: "x", representation: "wiki" as "storage" })],
    ["huge body", (c) => c.createPage({ spaceId: "1", title: "t", body: "x".repeat(2_000_001) })],
    ["empty cql", (c) => c.search("")],
    ["long cql", (c) => c.search("x".repeat(2001))],
    ["search limit 101", (c) => c.search("a", { limit: 101 })],
    ["list limit 0", (c) => c.listPages({ limit: 0 })],
    ["bad space key", (c) => c.createSpace({ name: "n", key: "a b" })],
    ["bad space key on update", (c) => c.updateSpace("../x", { name: "n" })],
    ["empty update", (c) => c.updateSpace("ENG", {})],
    ["bad listing key", (c) => c.listSpaces({ keys: ["ok", "no/pe"] })],
  ];
  for (const [name, run] of cases) {
    test(name, async () => {
      const s = fake([]);
      expect(await code(run(new ConfluenceClient(s, CLOUD)))).toBe("CONFLUENCE_INVALID_REQUEST");
      expect(s.calls.length).toBe(0);
    });
  }
});

describe("answers", () => {
  const status = async (n: number, headers?: Record<string, string>): Promise<ConfluenceError> => {
    try { await new ConfluenceClient(fake([{ status: n, json: { message: "vendor says no\u0007" }, ...(headers ? { headers } : {}) }]), CLOUD).getPage("1"); } catch (e) { return e as ConfluenceError; }
    throw new Error("did not throw");
  };
  test("status to code", async () => {
    expect((await status(400)).code).toBe("CONFLUENCE_INVALID_REQUEST");
    expect((await status(401)).code).toBe("CONFLUENCE_FORBIDDEN");
    expect((await status(403)).code).toBe("CONFLUENCE_FORBIDDEN");
    expect((await status(404)).code).toBe("CONFLUENCE_NOT_FOUND");
    expect((await status(409)).code).toBe("CONFLUENCE_CONFLICT");
    expect((await status(500)).code).toBe("CONFLUENCE_UPSTREAM_ERROR");
  });
  test("429 carries Retry-After; vendor text has control characters stripped", async () => {
    const e = await status(429, { "retry-after": "12" });
    expect(e.code).toBe("CONFLUENCE_RATE_LIMITED");
    expect(e.details["retryAfterSeconds"]).toBe(12);
    expect(e.details["vendorMessage"]).toBe("vendor says no ");
  });
  test("an unreadable answer on a 2xx is null, not a crash", async () => {
    const c = new ConfluenceClient({ async send() { return { status: 200, headers: {}, body: new TextEncoder().encode("<html>") }; } }, CLOUD);
    expect(await c.getPage("1")).toBeNull();
  });
});

describe("credential refusals", () => {
  const refusal = (c: string, reason: string) => Object.assign(new Error("platform"), { code: c, context: { reason } });
  test("unbound reasons are CONFLUENCE_NOT_CONNECTED", async () => {
    for (const r of ["not_connected", "reauthorization_required", "revoked_by_vendor"]) {
      expect(await code(new ConfluenceClient(fake([refusal("K9O_CREDENTIAL_ROLE_UNBOUND", r)]), CLOUD).getPage("1"))).toBe("CONFLUENCE_NOT_CONNECTED");
    }
  });
  test("unavailable reasons are CONFLUENCE_CREDENTIAL_UNAVAILABLE", async () => {
    for (const r of ["install_oauth_unavailable", "reveal_failed", "key_rotation_in_progress"]) {
      expect(await code(new ConfluenceClient(fake([refusal("K9O_UPSTREAM_UNAVAILABLE", r)]), CLOUD).getPage("1"))).toBe("CONFLUENCE_CREDENTIAL_UNAVAILABLE");
    }
  });
  test("any other platform error passes through unchanged", async () => {
    const other = refusal("K9O_RATE_LIMITED", "x");
    try { await new ConfluenceClient(fake([other]), CLOUD).getPage("1"); throw new Error("no"); } catch (e) { expect(e).toBe(other); }
  });
});

describe("site discovery", () => {
  const site = (id: string, scopes: string[], name = "s") => ({ id, name, scopes, url: "https://example.invalid" });
  const A = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa";
  const B = "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb";

  test("one Confluence site is used, once", async () => {
    const s = fake([{ status: 200, json: [site(A, ["read:page:confluence"]), site(B, ["read:jira-work"])] }, { status: 200, json: {} }, { status: 200, json: {} }]);
    const c = new ConfluenceClient(s);
    await c.getPage("1");
    await c.getPage("2");
    expect(s.calls[0]?.req.url).toBe("https://api.atlassian.com/oauth/token/accessible-resources");
    expect(s.calls[1]?.req.url.startsWith(`https://api.atlassian.com/ex/confluence/${A}/`)).toBe(true);
    expect(s.calls.length).toBe(3);
  });
  test("the ambiguous list is capped at 20 entries, ids and names only", async () => {
    const many = Array.from({ length: 30 }, (_, i) => ({ id: `${String(i).padStart(8, "0")}-aaaa-aaaa-aaaa-aaaaaaaaaaaa`, name: `site-${i}`, url: "https://x.invalid", avatarUrl: "x", scopes: ["read:page:confluence"] }));
    try { await new ConfluenceClient(fake([{ status: 200, json: many }])).getPage("1"); throw new Error("no"); } catch (e) {
      const sites = (e as ConfluenceError).details["sites"] as Array<Record<string, unknown>>;
      expect((e as ConfluenceError).code).toBe("CONFLUENCE_SITE_AMBIGUOUS");
      expect(sites.length).toBe(20);
      for (const x of sites) expect(Object.keys(x).sort()).toEqual(["id", "name"]);
      expect(JSON.stringify(sites)).not.toContain("x.invalid");
    }
  });
  test("two sites with no setting is ambiguous and names them", async () => {
    const s = fake([{ status: 200, json: [site(A, ["read:page:confluence"], "one"), site(B, ["write:page:confluence"], "two")] }]);
    try { await new ConfluenceClient(s).getPage("1"); throw new Error("no"); } catch (e) {
      expect((e as ConfluenceError).code).toBe("CONFLUENCE_SITE_AMBIGUOUS");
      expect(JSON.stringify((e as ConfluenceError).details)).toContain("two");
    }
  });
  test("a configured cloud id skips discovery", async () => {
    const s = fake([{ status: 200, json: {} }]);
    await new ConfluenceClient(s, B).getPage("1");
    expect(s.calls.length).toBe(1);
    expect(s.calls[0]?.req.url).toContain(`/ex/confluence/${B}/`);
  });
  test("no Confluence site is CONFLUENCE_SITE_NOT_FOUND; a malformed id is ignored", async () => {
    expect(await code(new ConfluenceClient(fake([{ status: 200, json: [site(A, ["read:jira-work"])] }])).getPage("1"))).toBe("CONFLUENCE_SITE_NOT_FOUND");
    expect(await code(new ConfluenceClient(fake([{ status: 200, json: [site("x/../y", ["read:page:confluence"])] }])).getPage("1"))).toBe("CONFLUENCE_SITE_NOT_FOUND");
  });
});
