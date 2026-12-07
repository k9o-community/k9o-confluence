/**
 * k9o-confluence — webhook normaliser and entity extractors.
 *
 * An Atlassian Connect app delivers Confluence webhooks with `Authorization: JWT <token>` (HS256, the app's shared
 * secret). The GATEWAY verifies the token before dispatch (`atlassian-jwt`: signature, `qsh` bound to method, path and
 * sorted query, `exp`); nothing in this file verifies a signature or holds the secret. The token does not cover the
 * body, so dedupe is on the sha256 of the raw body (the caller's `eventId`), never on a header.
 *
 * Event name. A Confluence webhook body names the entity (`page`, `comment` or `space`) and may name the event. The name is read, in
 * order, from `webhookEvent`, `eventType` or `event` when it is one of the known names. When none is present the event is
 * recorded as `<kind>_unknown`: the entity row is still written, from the object in the body, and its `status` is
 * read from the object's own `status` field when it has one (`current`, `trashed`, `archived`, `deleted`) and is otherwise left as it was.
 *
 * People. A Confluence webhook carries Atlassian account ids and no email. An account id is never stored. The ingest
 * resolves the creator and the last editor to an email through the connected credential when it can (src/ingest.ts); the
 * extractors here only report the ids so the ingest can ask, and they are not part of any stored row.
 */

export type ConfluenceEventType =
  | "page_created"
  | "page_updated"
  | "page_removed"
  | "page_trashed"
  | "page_restored"
  | "page_moved"
  | "comment_created"
  | "comment_updated"
  | "comment_removed"
  | "space_created"
  | "space_updated"
  | "space_removed"
  | "page_unknown"
  | "comment_unknown"
  | "space_unknown"
  | "unknown";

export type EntityKind = "page" | "comment" | "space" | "none";

const KNOWN: ReadonlySet<string> = new Set([
  "page_created", "page_updated", "page_removed", "page_trashed", "page_restored", "page_moved",
  "comment_created", "comment_updated", "comment_removed",
  "space_created", "space_updated", "space_removed",
]);

export type NormalisedEvent = {
  eventType: ConfluenceEventType;
  kind: EntityKind;
  /** Dedupe key: `sha256:<hex>` of the raw body. */
  eventId: string;
  /** The gateway delivery id, for tracing only. */
  deliveryId?: string;
  pageId: string;
  spaceKey: string;
  commentId: string;
  /** Raw body, for the entity extractors only. The ledger stores `ledgerPayload(payload)`, never this. */
  payload: Record<string, unknown>;
  receivedAtMs: number;
};

export function isObject(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

const obj = (v: unknown): Record<string, unknown> => (isObject(v) ? v : {});
const str = (v: unknown): string => (typeof v === "string" ? v : typeof v === "number" && Number.isFinite(v) ? String(v) : "");

/** sha256 of a string, lower-case hex. */
export async function sha256Hex(data: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(data));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}

function entityKind(body: Record<string, unknown>): EntityKind {
  if (isObject(body["comment"])) return "comment";
  if (isObject(body["page"])) return "page";
  if (isObject(body["space"])) return "space";
  return "none";
}

export function normaliseWebhook(eventId: string, body: Record<string, unknown>): NormalisedEvent {
  const kind = entityKind(body);
  let name = "";
  for (const key of ["webhookEvent", "eventType", "event"]) {
    const v = body[key];
    if (typeof v === "string" && KNOWN.has(v.trim())) { name = v.trim(); break; }
  }
  const eventType = (name !== "" ? name : kind === "none" ? "unknown" : `${kind}_unknown`) as ConfluenceEventType;

  const page = obj(body["page"]);
  const comment = obj(body["comment"]);
  const space = obj(body["space"]);
  const commentParent = obj(comment["parent"]);
  return {
    eventType,
    kind,
    eventId,
    pageId: kind === "comment" ? str(commentParent["id"]) : str(page["id"]),
    spaceKey: str(page["spaceKey"]) || str(comment["spaceKey"]) || str(space["key"]),
    commentId: str(comment["id"]),
    payload: body,
    receivedAtMs: Date.now(),
  };
}

/** Epoch milliseconds, epoch seconds-as-string, or an ISO timestamp, to whole seconds; 0 when unreadable. */
export function toSeconds(v: unknown): number {
  if (typeof v === "number" && Number.isFinite(v)) return Math.floor(v > 1e11 ? v / 1000 : v);
  if (typeof v === "string" && v !== "") {
    if (/^\d+$/.test(v)) return toSeconds(Number(v));
    const ms = Date.parse(v);
    if (Number.isFinite(ms)) return Math.floor(ms / 1000);
  }
  return 0;
}

/** The email the body itself carries for a person (`emailAddress` or `email`), trimmed and lower-cased, else null. */
export function personEmail(person: unknown): string | null {
  if (!isObject(person)) return null;
  const raw = person["emailAddress"] ?? person["email"];
  if (typeof raw !== "string") return null;
  const email = raw.trim().toLowerCase();
  return email === "" ? null : email;
}

/** Lifecycle status for the entity, from the event name first and then from the object's own `status`. null = leave as it was. */
export function statusFor(eventType: ConfluenceEventType, entity: Record<string, unknown>): string | null {
  switch (eventType) {
    case "page_trashed": return "trashed";
    case "page_removed": case "space_removed": case "comment_removed": return "removed";
    case "page_created": case "page_updated": case "page_restored": case "page_moved":
    case "comment_created": case "comment_updated": case "space_created": case "space_updated":
      return "current";
    default: break;
  }
  const s = str(entity["status"]).toLowerCase();
  return s === "current" || s === "trashed" || s === "archived" || s === "deleted" || s === "draft" ? (s === "deleted" ? "removed" : s) : null;
}

export type PageRow = {
  pageId: string;
  spaceKey: string;
  title: string;
  contentType: string;
  status: string | null;
  version: number;
  createdAtSeconds: number;
  updatedAtSeconds: number;
  updateTrigger: string;
  /** Transient: asked of Atlassian by the ingest, never stored. */
  creatorAccountId: string;
  modifierAccountId: string;
  /** Emails the body itself carried (normally none). */
  creatorEmail: string | null;
  modifierEmail: string | null;
};

function versionNumber(v: unknown): number {
  const n = isObject(v) ? v["number"] : v;
  return typeof n === "number" && Number.isInteger(n) && n >= 0 ? n : typeof n === "string" && /^\d+$/.test(n) ? Number(n) : 0;
}

export function extractPageRow(event: NormalisedEvent): PageRow | null {
  if (event.kind !== "page") return null;
  const page = obj(event.payload["page"]);
  if (str(page["id"]) === "") return null;
  return {
    pageId: str(page["id"]),
    spaceKey: str(page["spaceKey"]),
    title: str(page["title"]),
    contentType: str(page["contentType"]) || "page",
    status: statusFor(event.eventType, page),
    version: versionNumber(page["version"]),
    createdAtSeconds: toSeconds(page["creationDate"]),
    updatedAtSeconds: toSeconds(page["modificationDate"]),
    updateTrigger: str(event.payload["updateTrigger"]),
    creatorAccountId: str(page["creatorAccountId"]),
    modifierAccountId: str(page["lastModifierAccountId"]) || str(page["modifierAccountId"]) || str(event.payload["userAccountId"]),
    creatorEmail: personEmail(obj(page["creator"])),
    modifierEmail: personEmail(obj(page["lastModifier"])) ?? personEmail(obj(page["modifier"])),
  };
}

export type CommentRow = {
  commentId: string;
  pageId: string;
  parentType: string;
  spaceKey: string;
  status: string | null;
  createdAtSeconds: number;
  updatedAtSeconds: number;
  /** Transient: see PageRow. */
  authorAccountId: string;
  authorEmail: string | null;
};

export function extractCommentRow(event: NormalisedEvent): CommentRow | null {
  if (event.kind !== "comment") return null;
  const comment = obj(event.payload["comment"]);
  if (str(comment["id"]) === "") return null;
  const parent = obj(comment["parent"]);
  return {
    commentId: str(comment["id"]),
    pageId: str(parent["id"]),
    parentType: str(parent["contentType"]),
    spaceKey: str(comment["spaceKey"]) || str(parent["spaceKey"]),
    status: statusFor(event.eventType, comment),
    createdAtSeconds: toSeconds(comment["creationDate"]),
    updatedAtSeconds: toSeconds(comment["modificationDate"]),
    authorAccountId: str(comment["creatorAccountId"]) || str(event.payload["userAccountId"]),
    authorEmail: personEmail(obj(comment["creator"])),
  };
}

export type SpaceRow = {
  spaceKey: string;
  spaceId: string;
  name: string;
  status: string | null;
};

export function extractSpaceRow(event: NormalisedEvent): SpaceRow | null {
  if (event.kind !== "space") return null;
  const space = obj(event.payload["space"]);
  if (str(space["key"]) === "") return null;
  return {
    spaceKey: str(space["key"]),
    spaceId: str(space["id"]),
    name: str(space["name"]),
    status: statusFor(event.eventType, space),
  };
}
