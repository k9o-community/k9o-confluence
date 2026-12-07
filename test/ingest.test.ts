import { describe, expect, test } from "bun:test";
import { clientEnricher, ingestDelivery, ledgerPayload, MAX_STORED_BODY_CHARS, type Enricher } from "../src/ingest.ts";
import { ConfluenceClient, type CredentialSender } from "../src/outbound.ts";
import { FakeTables } from "./fake-tables.ts";

const NOW = Date.parse("2026-11-24T10:00:00Z");
const pageBody = (over: Record<string, unknown> = {}, ev = "page_updated") =>
  JSON.stringify({ webhookEvent: ev, userAccountId: "acc-2", timestamp: 1, updateTrigger: "edit_page", page: { id: "123", spaceKey: "ENG", title: "ADR 7", contentType: "page", version: 3, creatorAccountId: "acc-9", lastModifierAccountId: "acc-2", creationDate: 1_699_000_000_000, modificationDate: 1_700_000_000_000, ...over } });
const d = (body: string) => ({ deliveryId: "gw-1", body });

function enricher(opts: Partial<{ emails: Record<string, string | null>; body: { id?: string; body: string; version: number; authorAccountId: string } | null; capture: boolean }> = {}): Enricher & { asked: string[] } {
  const asked: string[] = [];
  return {
    asked,
    captureBodies: opts.capture ?? true,
    async pageBody() { return opts.body === undefined ? null : opts.body === null ? null : { id: "123", ...opts.body, format: "storage" }; },
    async userEmail(id) { asked.push(id); return opts.emails?.[id] ?? null; },
  };
}

describe("ingestDelivery", () => {
  test("a page event writes the page, its people, its version and the ledger row last", async () => {
    const t = new FakeTables();
    const e = enricher({ emails: { "acc-9": "Creator@Example.com", "acc-2": "editor@example.com" } });
    const r = await ingestDelivery(d(pageBody()), t, e, NOW);
    expect(r.status).toBe("applied");
    expect(t.rows("confluence_pages")[0]).toMatchObject({ page_id: "123", space_key: "ENG", title: "ADR 7", version: 3, status: "current", created_at_seconds: 1_699_000_000 });
    expect(t.rows("confluence_page_people").map((p) => [p["role"], p["email"]]).sort()).toEqual([["creator", "creator@example.com"], ["last_editor", "editor@example.com"]]);
    expect(t.rows("confluence_page_versions")[0]).toMatchObject({ page_id: "123", version: 3, editor_email: "editor@example.com", update_trigger: "edit_page" });
    expect(t.writes.at(-1)?.table).toBe("confluence_events");
  });

  test("no account id is stored in any table", async () => {
    const t = new FakeTables();
    await ingestDelivery(d(pageBody()), t, enricher({ emails: { "acc-9": "c@e.com", "acc-2": "e@e.com" } }), NOW);
    expect(JSON.stringify([...t.data.values()])).not.toMatch(/acc-\d/);
  });

  test("a redelivery of the same bytes is a duplicate and writes nothing", async () => {
    const t = new FakeTables();
    await ingestDelivery(d(pageBody()), t, undefined, NOW);
    const n = t.writes.length;
    const r = await ingestDelivery(d(pageBody()), t, undefined, NOW);
    expect(r.status).toBe("duplicate");
    expect(t.writes.length).toBe(n);
  });

  test("a failure before the ledger write leaves no ledger row, so the retry re-applies", async () => {
    const t = new FakeTables();
    t.failOn = "confluence_page_versions";
    await expect(ingestDelivery(d(pageBody()), t, undefined, NOW)).rejects.toThrow("injected");
    expect(t.rows("confluence_events").length).toBe(0);
    t.failOn = undefined;
    expect((await ingestDelivery(d(pageBody()), t, undefined, NOW)).status).toBe("applied");
  });

  test("with no enricher the people are null and the version row still records the edit", async () => {
    const t = new FakeTables();
    await ingestDelivery(d(pageBody()), t, undefined, NOW);
    expect(t.rows("confluence_page_people").length).toBe(1);
    expect(t.rows("confluence_page_people")[0]).toMatchObject({ role: "last_editor", email: null });
    expect(t.rows("confluence_page_versions")[0]?.["editor_email"]).toBeNull();
    expect(t.rows("confluence_page_bodies").length).toBe(0);
  });

  test("an unreadable creator email never overwrites a known one; an unreadable last editor does overwrite", async () => {
    const t = new FakeTables();
    await ingestDelivery(d(pageBody({ version: 3 })), t, enricher({ emails: { "acc-9": "c@e.com", "acc-2": "one@e.com" } }), NOW);
    await ingestDelivery(d(pageBody({ version: 4 })), t, enricher({ emails: {} }), NOW);
    const people = Object.fromEntries(t.rows("confluence_page_people").map((p) => [p["role"], p["email"]]));
    expect(people).toEqual({ creator: "c@e.com", last_editor: null });
    expect(t.rows("confluence_page_versions").map((v) => [v["version"], v["editor_email"]])).toEqual([[3, "one@e.com"], [4, null]]);
  });

  test("one lookup per account id per delivery", async () => {
    const t = new FakeTables();
    const e = enricher({ emails: { "acc-2": "e@e.com" } });
    await ingestDelivery(d(pageBody({ creatorAccountId: "acc-2" })), t, e, NOW);
    expect(e.asked).toEqual(["acc-2"]);
  });

  test("the body is stored when it can be fetched, truncated past the cap, and skipped for a trashed page or when capture is off", async () => {
    const t = new FakeTables();
    await ingestDelivery(d(pageBody()), t, enricher({ body: { body: "<p>hello</p>", version: 3, authorAccountId: "acc-2" }, emails: { "acc-2": "e@e.com" } }), NOW);
    expect(t.rows("confluence_page_bodies")[0]).toMatchObject({ page_id: "123", version: 3, author_email: "e@e.com", body: "<p>hello</p>", body_truncated: false });

    const big = new FakeTables();
    await ingestDelivery(d(pageBody()), big, enricher({ body: { body: "x".repeat(MAX_STORED_BODY_CHARS + 5), version: 3, authorAccountId: "" } }), NOW);
    expect(big.rows("confluence_page_bodies")[0]).toMatchObject({ body_truncated: true });
    expect(String(big.rows("confluence_page_bodies")[0]?.["body"]).length).toBe(MAX_STORED_BODY_CHARS);

    const trashed = new FakeTables();
    await ingestDelivery(d(pageBody({}, "page_trashed")), trashed, enricher({ body: { body: "b", version: 3, authorAccountId: "" } }), NOW);
    expect(trashed.rows("confluence_page_bodies").length).toBe(0);
    expect(trashed.rows("confluence_pages")[0]?.["status"]).toBe("trashed");

    const off = new FakeTables();
    await ingestDelivery(d(pageBody()), off, enricher({ capture: false, body: { body: "b", version: 3, authorAccountId: "" } }), NOW);
    expect(off.rows("confluence_page_bodies").length).toBe(0);
  });

  test("a body for another page, or an older version than the delivery's, is not stored", async () => {
    const other = new FakeTables();
    await ingestDelivery(d(pageBody()), other, enricher({ body: { id: "999", body: "text of another page", version: 3, authorAccountId: "" } }), NOW);
    expect(other.rows("confluence_page_bodies").length).toBe(0);
    expect(other.rows("confluence_pages").length).toBe(1);
    const older = new FakeTables();
    await ingestDelivery(d(pageBody({ version: 5 })), older, enricher({ body: { body: "stale", version: 4, authorAccountId: "" } }), NOW);
    expect(older.rows("confluence_page_bodies").length).toBe(0);
    const newer = new FakeTables();
    await ingestDelivery(d(pageBody({ version: 5 })), newer, enricher({ body: { body: "fresh", version: 6, authorAccountId: "" } }), NOW);
    expect(newer.rows("confluence_page_bodies")[0]).toMatchObject({ body: "fresh", version: 6 });
  });

  test("a failed body fetch keeps the earlier stored body", async () => {
    const t = new FakeTables();
    await ingestDelivery(d(pageBody({ version: 3 })), t, enricher({ body: { body: "old", version: 3, authorAccountId: "" } }), NOW);
    await ingestDelivery(d(pageBody({ version: 4 })), t, enricher({ body: null }), NOW);
    expect(t.rows("confluence_page_bodies")[0]).toMatchObject({ body: "old", version: 3 });
    expect(t.rows("confluence_pages")[0]?.["version"]).toBe(4);
  });

  test("a removed page keeps its rows and is marked", async () => {
    const t = new FakeTables();
    await ingestDelivery(d(pageBody()), t, undefined, NOW);
    await ingestDelivery(d(pageBody({}, "page_removed")), t, undefined, NOW);
    expect(t.rows("confluence_pages").length).toBe(1);
    expect(t.rows("confluence_pages")[0]?.["status"]).toBe("removed");
  });

  test("an event with no name leaves the status alone", async () => {
    const t = new FakeTables();
    await ingestDelivery(d(pageBody({}, "page_trashed")), t, undefined, NOW);
    const nameless = JSON.stringify({ page: { id: "123", spaceKey: "ENG", title: "ADR 7", version: 5 } });
    await ingestDelivery(d(nameless), t, undefined, NOW);
    expect(t.rows("confluence_pages")[0]).toMatchObject({ status: "trashed", version: 5 });
    expect(t.rows("confluence_events").map((e) => e["event_type"])).toContain("page_unknown");
  });

  test("a comment event and a space event write their own rows", async () => {
    const t = new FakeTables();
    const c = JSON.stringify({ webhookEvent: "comment_created", userAccountId: "acc-3", comment: { id: "77", spaceKey: "ENG", creationDate: 1_700_000_000_000, parent: { id: "123", contentType: "page" } } });
    await ingestDelivery(d(c), t, enricher({ emails: { "acc-3": "a@e.com" } }), NOW);
    expect(t.rows("confluence_comments")[0]).toMatchObject({ comment_id: "77", page_id: "123", parent_type: "page", author_email: "a@e.com", status: "current" });
    const s = JSON.stringify({ webhookEvent: "space_created", space: { key: "ENG", id: "9", name: "Engineering" } });
    await ingestDelivery(d(s), t, undefined, NOW);
    expect(t.rows("confluence_spaces")[0]).toMatchObject({ space_key: "ENG", space_id: "9", name: "Engineering" });
  });

  test("a body that is not a JSON object is ignored; an object with no entity is only ledgered", async () => {
    const t = new FakeTables();
    expect((await ingestDelivery(d("[1]"), t, undefined, NOW)).status).toBe("ignored");
    expect((await ingestDelivery(d("nope"), t, undefined, NOW)).status).toBe("ignored");
    expect((await ingestDelivery(d(JSON.stringify({ hello: 1 })), t, undefined, NOW)).status).toBe("applied");
    expect(t.rows("confluence_events").length).toBe(1);
  });

  test("the ledger payload keeps ids and names only: no title, body or account id", () => {
    const p = ledgerPayload(JSON.parse(pageBody()));
    expect(Object.keys(p).sort()).toEqual(["comment_id", "kind", "page_id", "space_key", "timestamp", "version"]);
    expect(JSON.stringify(p)).not.toMatch(/ADR|acc-/);
  });
});

describe("clientEnricher", () => {
  const sender = (answers: Array<{ status: number; json?: unknown } | Error>): CredentialSender & { urls: string[] } => {
    const urls: string[] = [];
    return {
      urls,
      async send(_role, req) {
        urls.push(req.url);
        const a = answers.shift();
        if (a === undefined || a instanceof Error) throw a ?? new Error("no answer");
        return { status: a.status, headers: {}, body: new TextEncoder().encode(a.json === undefined ? "" : JSON.stringify(a.json)) };
      },
    };
  };
  const CLOUD = "11111111-2222-3333-4444-555555555555";

  test("reads the storage body, version and author id of a page", async () => {
    const s = sender([{ status: 200, json: { id: "123", body: { storage: { value: "<p>x</p>" } }, version: { number: 3, authorId: "acc-2" } } }]);
    const r = await clientEnricher(new ConfluenceClient(s, CLOUD), true, CLOUD).pageBody("123");
    expect(r).toEqual({ id: "123", body: "<p>x</p>", version: 3, format: "storage", authorAccountId: "acc-2" });
    expect(s.urls[0]).toBe(`https://api.atlassian.com/ex/confluence/${CLOUD}/wiki/api/v2/pages/123?body-format=storage`);
  });

  test("no body is fetched when cloud_id is not set", async () => {
    const s = sender([]);
    const en = clientEnricher(new ConfluenceClient(s, ""), true, "");
    expect(en.captureBodies).toBe(false);
    const t = new FakeTables();
    await ingestDelivery(d(pageBody()), t, en, NOW);
    expect(s.urls.filter((u) => u.includes("/pages/"))).toEqual([]);
    expect(t.rows("confluence_page_bodies").length).toBe(0);
    expect(clientEnricher(new ConfluenceClient(s, CLOUD), false, CLOUD).captureBodies).toBe(false);
    expect(clientEnricher(new ConfluenceClient(s, CLOUD), true, CLOUD).captureBodies).toBe(true);
  });

  test("every failure, including not-connected, is null and never throws", async () => {
    const unbound = Object.assign(new Error("x"), { code: "K9O_CREDENTIAL_ROLE_UNBOUND", context: { reason: "not_connected" } });
    const en = clientEnricher(new ConfluenceClient(sender([unbound, { status: 500 }, unbound]), CLOUD), true, CLOUD);
    expect(await en.pageBody("1")).toBeNull();
    expect(await en.pageBody("1")).toBeNull();
    expect(await en.userEmail("acc-1")).toBeNull();
  });

  test("userEmail reads the email and lower-cases it; an empty email is null", async () => {
    const en = clientEnricher(new ConfluenceClient(sender([{ status: 200, json: { email: " Me@X.com " } }, { status: 200, json: { email: "" } }]), CLOUD), true, CLOUD);
    expect(await en.userEmail("acc-1")).toBe("me@x.com");
    expect(await en.userEmail("acc-1")).toBeNull();
  });
});
