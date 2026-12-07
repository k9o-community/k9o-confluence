import { describe, expect, test } from "bun:test";
import { makeHandlers, ROUTE_PAGE, ROUTE_PAGES, ROUTE_SEARCH, ROUTE_SPACE, ROUTE_SPACES, ROUTE_SPACE_BY_KEY, type BffReq } from "../src/bff.ts";
import { ConfluenceClient, type CredentialSender, type SendRequest } from "../src/outbound.ts";
import { manifest } from "../manifest.ts";

const CLOUD = "11111111-2222-3333-4444-555555555555";

function setup(answers: Array<{ status: number; json?: unknown } | Error>) {
  const sent: SendRequest[] = [];
  const sender: CredentialSender = {
    async send(_r, req) {
      sent.push(req);
      const a = answers.shift();
      if (a === undefined) throw new Error("unexpected send");
      if (a instanceof Error) throw a;
      return { status: a.status, headers: {}, body: new TextEncoder().encode(a.json === undefined ? "" : JSON.stringify(a.json)) };
    },
  };
  const handlers = makeHandlers<null>(() => new ConfluenceClient(sender, CLOUD));
  const call = (path: string, over: Partial<BffReq>) => (handlers[path] as NonNullable<(typeof handlers)[string]>)({ path, params: {}, method: "GET", query: {}, body: null, ...over }, null);
  return { sent, call };
}

describe("routes", () => {
  test("every declared endpoint has a handler and every handler has a declared endpoint", () => {
    const { call } = setup([]);
    void call;
    const handlers = makeHandlers<null>(() => new ConfluenceClient({ async send() { throw new Error("x"); } }, CLOUD));
    const declared = new Set((manifest.external_endpoints ?? []).map((e) => e.path));
    expect([...declared].sort()).toEqual([ROUTE_PAGES, ROUTE_PAGE, ROUTE_SEARCH, ROUTE_SPACES, ROUTE_SPACE, ROUTE_SPACE_BY_KEY].sort());
    expect(Object.keys(handlers).sort()).toEqual([...declared].sort());
  });

  test("reads need an editor and writes an admin", () => {
    for (const e of manifest.external_endpoints ?? []) {
      expect([e.method, e.path, e.min_role]).toEqual([e.method, e.path, e.method === "GET" ? "PROJECT_EDITOR" : "PROJECT_ADMIN"]);
      expect(e.auth).toBe("operator-jwt");
    }
  });

  test("GET /pages/:pageId reads a page", async () => {
    const { call, sent } = setup([{ status: 200, json: { id: "5" } }]);
    const r = await call(ROUTE_PAGE, { params: { pageId: "5" }, query: { bodyFormat: "storage" } });
    expect(r).toEqual({ body: { id: "5" } });
    expect(sent[0]?.url).toContain("/pages/5?body-format=storage");
  });

  test("POST /pages creates and answers 201", async () => {
    const { call } = setup([{ status: 200, json: { id: "6" } }]);
    const r = await call(ROUTE_PAGES, { method: "POST", body: { spaceId: "1", title: "T", body: "<p/>" } });
    expect(r).toEqual({ status: 201, body: { id: "6" } });
  });

  test("DELETE with purge or draft, of any value, is 400 and sends nothing", async () => {
    for (const query of [{ purge: "true" }, { purge: "false" }, { draft: "true" }, { purge: "" }]) {
      const s = setup([]);
      const r = await s.call(ROUTE_PAGE, { method: "DELETE", params: { pageId: "5" }, query });
      expect([r.status, (r.body as { code: string }).code]).toEqual([400, "CONFLUENCE_INVALID_REQUEST"]);
      expect(s.sent.length).toBe(0);
    }
  });

  test("PUT /pages/:pageId needs versionNumber; DELETE trashes", async () => {
    const a = setup([]);
    const bad = await a.call(ROUTE_PAGE, { method: "PUT", params: { pageId: "5" }, body: { title: "t", body: "b" } });
    expect(bad.status).toBe(400);
    expect(a.sent.length).toBe(0);
    const b = setup([{ status: 204 }]);
    const del = await b.call(ROUTE_PAGE, { method: "DELETE", params: { pageId: "5" }, });
    expect(del).toEqual({ body: { deleted: true } });
    expect(b.sent[0]).toMatchObject({ method: "DELETE", url: `https://api.atlassian.com/ex/confluence/${CLOUD}/wiki/api/v2/pages/5` });
  });

  test("GET /search needs cql and passes limit and start", async () => {
    const a = setup([]);
    expect((await a.call(ROUTE_SEARCH, {})).status).toBe(400);
    const b = setup([{ status: 200, json: { results: [] } }]);
    await b.call(ROUTE_SEARCH, { query: { cql: "type=page", limit: "5", start: "10" } });
    expect(b.sent[0]?.url).toContain("limit=5&start=10");
    expect((await setup([]).call(ROUTE_SEARCH, { query: { cql: "x", limit: "abc" } })).status).toBe(400);
  });

  test("spaces: list, get, create, rename", async () => {
    const s = setup([{ status: 200, json: {} }, { status: 200, json: {} }, { status: 200, json: {} }, { status: 200, json: {} }]);
    await s.call(ROUTE_SPACES, { query: { keys: "ENG,OPS" } });
    await s.call(ROUTE_SPACE, { params: { spaceId: "9" } });
    expect((await s.call(ROUTE_SPACES, { method: "POST", body: { name: "N", key: "NN" } })).status).toBe(201);
    await s.call(ROUTE_SPACE_BY_KEY, { method: "PUT", params: { spaceKey: "ENG" }, body: { name: "Eng" } });
    expect(s.sent.map((x) => x.method)).toEqual(["GET", "GET", "POST", "PUT"]);
  });

  test("a method the path does not serve is 405 and sends nothing", async () => {
    const s = setup([]);
    expect((await s.call(ROUTE_SEARCH, { method: "POST" })).status).toBe(405);
    expect((await s.call(ROUTE_SPACE, { method: "DELETE", params: { spaceId: "1" } })).status).toBe(405);
    expect(s.sent.length).toBe(0);
  });

  test("errors come back as an envelope with the status of the code", async () => {
    const s = setup([{ status: 409, json: { message: "stale" } }]);
    const r = await s.call(ROUTE_PAGE, { method: "PUT", params: { pageId: "5" }, body: { title: "t", body: "b", versionNumber: 3 } });
    expect(r.status).toBe(409);
    expect(r.body).toMatchObject({ code: "CONFLUENCE_CONFLICT" });
  });

  test("not connected is a 409 CONFLUENCE_NOT_CONNECTED; an unknown failure leaks nothing but the platform code", async () => {
    const unbound = Object.assign(new Error("secret text"), { code: "K9O_CREDENTIAL_ROLE_UNBOUND", context: { reason: "not_connected" } });
    const a = await setup([unbound]).call(ROUTE_PAGE, { params: { pageId: "1" } });
    expect([a.status, (a.body as { code: string }).code]).toEqual([409, "CONFLUENCE_NOT_CONNECTED"]);
    const weird = Object.assign(new Error("token=abc123"), { code: "K9O_SOMETHING" });
    const b = await setup([weird]).call(ROUTE_PAGE, { params: { pageId: "1" } });
    expect(b.status).toBe(502);
    expect(JSON.stringify(b.body)).not.toContain("abc123");
    expect(JSON.stringify(b.body)).toContain("K9O_SOMETHING");
    const plain = await setup([new Error("token=abc123")]).call(ROUTE_PAGE, { params: { pageId: "1" } });
    expect(JSON.stringify(plain.body)).not.toContain("abc123");
  });

  test("a repeated query parameter is refused", async () => {
    const r = await setup([]).call(ROUTE_SEARCH, { query: { cql: ["a", "b"] } });
    expect(r.status).toBe(400);
  });
});
