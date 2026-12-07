/**
 * ingestDelivery — the webhook ingest the packaged function runs.
 *
 * Reached only for a delivery the platform gateway already verified (`webhook_ingress[signature_scheme=atlassian-jwt]`);
 * no signature is checked and no secret is read here. The function holds no module state.
 *
 * Idempotency (delivery is at-least-once, a throw is retried):
 *   - the key is `sha256:<hex>` of the raw body. The token does not cover the body, so no header and no gateway
 *     `deliveryId` is an identity;
 *   - the `confluence_events` row is written LAST: a retry after a partial failure finds no ledger row and re-applies the
 *     entity upserts, which are idempotent on their primary keys; a retry after full success finds it and returns `duplicate`.
 *
 * Enrichment. A Confluence delivery carries account ids and no body text or email. With an `Enricher` the ingest asks
 * Confluence (through the platform credential) for the page body and for the emails of the people named. Every enrichment
 * failure, including "Confluence is not connected", leaves the field empty and never fails the delivery. An account id
 * is used for that one lookup and is never stored.
 *
 * cloud_id: a delivery does not carry the site's cloud id, so rows use "".
 *
 * Not guaranteed: ordering. Upserts are last-write-wins, so an older event arriving late can overwrite a newer page row until the next event.
 */
import {
  extractCommentRow,
  extractPageRow,
  extractSpaceRow,
  isObject,
  normaliseWebhook,
  sha256Hex,
  type NormalisedEvent,
} from "./webhook.ts";
import type { ConfluenceClient } from "./outbound.ts";

export type IngestTables = {
  upsert(tableName: string, row: Record<string, unknown>, opts: { conflictTarget: string[] }): Promise<{ rowCount: number }>;
  query(tableName: string, filter?: Record<string, unknown>, opts?: { limit?: number }): Promise<{ rows: Array<Record<string, unknown>> }>;
};

export type FetchedBody = { id: string; body: string; version: number; format: string; authorAccountId: string };

/** What the ingest may ask Confluence for. Both calls return null on any failure. */
export type Enricher = {
  captureBodies: boolean;
  pageBody(pageId: string): Promise<FetchedBody | null>;
  userEmail(accountId: string): Promise<string | null>;
};

export const MAX_STORED_BODY_CHARS = 1_000_000;

export type IngestDelivery = { deliveryId: string; body: string; json?: unknown };
export type IngestResult =
  | { status: "applied"; eventId: string; eventType: string; tablesWritten: string[] }
  | { status: "duplicate"; eventId: string }
  | { status: "ignored"; reason: string };

export function rowWithKey(rows: ReadonlyArray<Record<string, unknown>>, filter: Record<string, unknown>): Record<string, unknown> | undefined {
  const entries = Object.entries(filter);
  if (entries.length === 0) return undefined;
  return rows.find((r) => entries.every(([k, v]) => r[k] === v));
}

/** The production enricher: a ConfluenceClient whose every failure becomes null. */
export function clientEnricher(client: ConfluenceClient, captureBodies: boolean, cloudId: string): Enricher {
  return {
    // No body is fetched unless a site is set: with `cloud_id` empty the credential could reach any site it was connected to.
    captureBodies: captureBodies && cloudId !== "",
    async pageBody(pageId) {
      try {
        const j = await client.getPage(pageId, { bodyFormat: "storage" });
        if (!isObject(j)) return null;
        const body = isObject(j["body"]) && isObject(j["body"]["storage"]) ? j["body"]["storage"]["value"] : undefined;
        if (typeof body !== "string") return null;
        const v = isObject(j["version"]) ? j["version"] : {};
        return {
          id: typeof j["id"] === "string" ? j["id"] : "",
          body,
          version: typeof v["number"] === "number" && Number.isInteger(v["number"]) ? v["number"] : 0,
          format: "storage",
          authorAccountId: typeof v["authorId"] === "string" ? v["authorId"] : "",
        };
      } catch {
        return null;
      }
    },
    async userEmail(accountId) {
      try { return await client.userEmail(accountId); } catch { return null; }
    },
  };
}

/**
 * The event ledger keeps ids and event names only: no title, body, actor or account id. It is plain operational storage
 * with no retention.
 */
export function ledgerPayload(body: Record<string, unknown>): Record<string, unknown> {
  const obj = (v: unknown): Record<string, unknown> => (isObject(v) ? v : {});
  const scalar = (v: unknown): string | number | null =>
    typeof v === "string" || (typeof v === "number" && Number.isFinite(v)) ? v : null;
  const page = obj(body["page"]);
  const comment = obj(body["comment"]);
  const space = obj(body["space"]);
  return {
    kind: isObject(body["comment"]) ? "comment" : isObject(body["page"]) ? "page" : isObject(body["space"]) ? "space" : null,
    page_id: scalar(page["id"]) ?? scalar(obj(comment["parent"])["id"]),
    comment_id: scalar(comment["id"]),
    space_key: scalar(page["spaceKey"]) ?? scalar(comment["spaceKey"]) ?? scalar(space["key"]),
    version: scalar(obj(page["version"])["number"]) ?? scalar(page["version"]),
    timestamp: scalar(body["timestamp"]),
  };
}

function parseBody(delivery: IngestDelivery): Record<string, unknown> | null {
  if (isObject(delivery.json)) return delivery.json;
  try {
    const parsed: unknown = JSON.parse(delivery.body);
    if (isObject(parsed)) return parsed;
  } catch {
    // a signed body that is not a JSON object is acknowledged and ignored
  }
  return null;
}

export async function ingestDelivery(
  delivery: IngestDelivery,
  tables: IngestTables,
  enricher?: Enricher,
  nowMs: number = Date.now(),
): Promise<IngestResult> {
  const body = parseBody(delivery);
  if (body === null) return { status: "ignored", reason: "body is not a JSON object" };

  const eventId = `sha256:${await sha256Hex(delivery.body)}`;
  const event: NormalisedEvent = { ...normaliseWebhook(eventId, body), receivedAtMs: nowMs };

  const seenFilter = { event_id: eventId };
  const seen = await tables.query("confluence_events", seenFilter, { limit: 1 });
  if (rowWithKey(seen.rows, seenFilter) !== undefined) return { status: "duplicate", eventId };

  const cloudId = "";
  const written: string[] = [];
  const stamp = new Date(nowMs).toISOString();

  const emailCache = new Map<string, string | null>();
  const emailOf = async (accountId: string, known: string | null): Promise<string | null> => {
    if (known !== null) return known;
    if (accountId === "" || enricher === undefined) return null;
    if (!emailCache.has(accountId)) {
      const raw = await enricher.userEmail(accountId);
      const email = typeof raw === "string" ? raw.trim().toLowerCase() : "";
      emailCache.set(accountId, email === "" ? null : email);
    }
    return emailCache.get(accountId) ?? null;
  };

  const space = extractSpaceRow(event);
  if (space !== null) {
    await tables.upsert(
      "confluence_spaces",
      {
        cloud_id: cloudId,
        space_key: space.spaceKey,
        ...(space.spaceId !== "" ? { space_id: space.spaceId } : {}),
        ...(space.name !== "" ? { name: space.name } : {}),
        ...(space.status !== null ? { status: space.status } : {}),
        last_event_at: stamp,
      },
      { conflictTarget: ["cloud_id", "space_key"] },
    );
    written.push("confluence_spaces");
  }

  const page = extractPageRow(event);
  if (page !== null) {
    await tables.upsert(
      "confluence_pages",
      {
        cloud_id: cloudId,
        page_id: page.pageId,
        space_key: page.spaceKey,
        title: page.title,
        content_type: page.contentType,
        ...(page.status !== null ? { status: page.status } : {}),
        ...(page.version > 0 ? { version: page.version } : {}),
        created_at_seconds: page.createdAtSeconds,
        updated_at_seconds: page.updatedAtSeconds,
        last_event_at: stamp,
      },
      { conflictTarget: ["cloud_id", "page_id"] },
    );
    written.push("confluence_pages");

    const creator = await emailOf(page.creatorAccountId, page.creatorEmail);
    const editor = await emailOf(page.modifierAccountId, page.modifierEmail);
    // The creator never changes, so an unreadable email must not overwrite a known one. The last editor does change, so a row is
    // written even with null: the previous editor's address must not stand for the new editor.
    if (creator !== null) {
      await tables.upsert("confluence_page_people", { cloud_id: cloudId, page_id: page.pageId, role: "creator", email: creator }, { conflictTarget: ["cloud_id", "page_id", "role"] });
    }
    await tables.upsert("confluence_page_people", { cloud_id: cloudId, page_id: page.pageId, role: "last_editor", email: editor }, { conflictTarget: ["cloud_id", "page_id", "role"] });
    written.push("confluence_page_people");

    if (page.version > 0) {
      await tables.upsert(
        "confluence_page_versions",
        {
          cloud_id: cloudId,
          page_id: page.pageId,
          version: page.version,
          editor_email: editor,
          modified_at_seconds: page.updatedAtSeconds,
          update_trigger: page.updateTrigger,
          event_id: eventId,
          recorded_at: stamp,
        },
        { conflictTarget: ["cloud_id", "page_id", "version"] },
      );
      written.push("confluence_page_versions");
    }

    if (enricher !== undefined && enricher.captureBodies && page.status !== "trashed" && page.status !== "removed") {
      const fetched = await enricher.pageBody(page.pageId);
      // Stored only if it is this page's body and no older than the version the delivery reported.
      if (fetched !== null && fetched.id === page.pageId && fetched.version >= page.version) {
        const truncated = fetched.body.length > MAX_STORED_BODY_CHARS;
        const author = fetched.authorAccountId !== "" ? await emailOf(fetched.authorAccountId, null) : editor;
        await tables.upsert(
          "confluence_page_bodies",
          {
            cloud_id: cloudId,
            page_id: page.pageId,
            version: fetched.version,
            author_email: author,
            body: truncated ? fetched.body.slice(0, MAX_STORED_BODY_CHARS) : fetched.body,
            body_format: fetched.format,
            body_truncated: truncated,
            fetched_at: stamp,
          },
          { conflictTarget: ["cloud_id", "page_id"] },
        );
        written.push("confluence_page_bodies");
      }
    }
  }

  const comment = extractCommentRow(event);
  if (comment !== null) {
    const author = await emailOf(comment.authorAccountId, comment.authorEmail);
    await tables.upsert(
      "confluence_comments",
      {
        cloud_id: cloudId,
        comment_id: comment.commentId,
        page_id: comment.pageId,
        parent_type: comment.parentType,
        space_key: comment.spaceKey,
        author_email: author,
        ...(comment.status !== null ? { status: comment.status } : {}),
        created_at_seconds: comment.createdAtSeconds,
        updated_at_seconds: comment.updatedAtSeconds,
        last_event_at: stamp,
      },
      { conflictTarget: ["cloud_id", "comment_id"] },
    );
    written.push("confluence_comments");
  }

  // The ledger row is the dedupe marker and goes last.
  await tables.upsert(
    "confluence_events",
    {
      event_id: eventId,
      event_type: event.eventType,
      entity_kind: event.kind === "none" ? "" : event.kind,
      page_id: event.pageId,
      comment_id: event.commentId,
      space_key: event.spaceKey,
      cloud_id: cloudId,
      payload: ledgerPayload(event.payload),
      received_at: stamp,
    },
    { conflictTarget: ["event_id"] },
  );
  written.push("confluence_events");

  return { status: "applied", eventId, eventType: event.eventType, tablesWritten: written };
}
