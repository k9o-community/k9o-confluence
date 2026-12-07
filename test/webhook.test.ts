import { describe, expect, test } from "bun:test";
import { extractCommentRow, extractPageRow, extractSpaceRow, normaliseWebhook, personEmail, statusFor, toSeconds } from "../src/webhook.ts";

const page = {
  userAccountId: "acc-1",
  timestamp: 1_700_000_000_000,
  updateTrigger: "edit_page",
  page: { id: "123", spaceKey: "ENG", title: "ADR 7", contentType: "page", version: 3, creatorAccountId: "acc-9", lastModifierAccountId: "acc-2", creationDate: 1_699_000_000_000, modificationDate: 1_700_000_000_000 },
};

describe("normaliseWebhook", () => {
  test("reads a known event name from webhookEvent, eventType or event", () => {
    for (const key of ["webhookEvent", "eventType", "event"]) {
      expect(normaliseWebhook("sha256:a", { [key]: "page_updated", ...page }).eventType).toBe("page_updated");
    }
  });
  test("an unknown or absent name is recorded as <kind>_unknown, never guessed", () => {
    expect(normaliseWebhook("x", { ...page }).eventType).toBe("page_unknown");
    expect(normaliseWebhook("x", { webhookEvent: "page_exploded", ...page }).eventType).toBe("page_unknown");
    expect(normaliseWebhook("x", { comment: { id: "1", parent: { id: "5" } } }).eventType).toBe("comment_unknown");
    expect(normaliseWebhook("x", { space: { key: "K" } }).eventType).toBe("space_unknown");
    expect(normaliseWebhook("x", { hello: 1 }).eventType).toBe("unknown");
  });
  test("a comment event takes the page id from the comment's parent", () => {
    const e = normaliseWebhook("x", { webhookEvent: "comment_created", comment: { id: "77", spaceKey: "ENG", parent: { id: "123", contentType: "page" } } });
    expect([e.pageId, e.commentId, e.spaceKey, e.kind]).toEqual(["123", "77", "ENG", "comment"]);
  });
});

describe("extractors", () => {
  test("page row: ids, version, seconds, and the account ids only as transient fields", () => {
    const r = extractPageRow(normaliseWebhook("x", { webhookEvent: "page_updated", ...page }));
    expect(r).toMatchObject({ pageId: "123", spaceKey: "ENG", title: "ADR 7", version: 3, status: "current", createdAtSeconds: 1_699_000_000, updatedAtSeconds: 1_700_000_000, updateTrigger: "edit_page", creatorAccountId: "acc-9", modifierAccountId: "acc-2", creatorEmail: null });
  });
  test("version may be an object with a number", () => {
    const r = extractPageRow(normaliseWebhook("x", { page: { id: "1", version: { number: 4 } } }));
    expect(r?.version).toBe(4);
  });
  test("a page without an id is not a row", () => {
    expect(extractPageRow(normaliseWebhook("x", { page: { title: "t" } }))).toBeNull();
  });
  test("space and comment rows", () => {
    expect(extractSpaceRow(normaliseWebhook("x", { webhookEvent: "space_created", space: { key: "ENG", id: "9", name: "Engineering" } }))).toEqual({ spaceKey: "ENG", spaceId: "9", name: "Engineering", status: "current" });
    const c = extractCommentRow(normaliseWebhook("x", { webhookEvent: "comment_removed", userAccountId: "u", comment: { id: "7", parent: { id: "123", contentType: "page" }, creatorAccountId: "acc-3" } }));
    expect(c).toMatchObject({ commentId: "7", pageId: "123", parentType: "page", status: "removed", authorAccountId: "acc-3" });
  });
  test("status comes from the event name, else from the object's own status, else is left alone", () => {
    expect(statusFor("page_trashed", {})).toBe("trashed");
    expect(statusFor("page_unknown", { status: "trashed" })).toBe("trashed");
    expect(statusFor("page_unknown", { status: "deleted" })).toBe("removed");
    expect(statusFor("page_unknown", {})).toBeNull();
  });
  test("toSeconds takes epoch ms, epoch s, numeric strings and ISO", () => {
    expect(toSeconds(1_700_000_000_000)).toBe(1_700_000_000);
    expect(toSeconds(1_700_000_000)).toBe(1_700_000_000);
    expect(toSeconds("1700000000000")).toBe(1_700_000_000);
    expect(toSeconds("2023-11-14T22:13:20.000Z")).toBe(1_700_000_000);
    expect(toSeconds("nope")).toBe(0);
    expect(toSeconds(undefined)).toBe(0);
  });
  test("personEmail trims and lower-cases, and returns null for nothing", () => {
    expect(personEmail({ email: "  A@B.Com " })).toBe("a@b.com");
    expect(personEmail({ emailAddress: "" })).toBeNull();
    expect(personEmail(undefined)).toBeNull();
  });
});
