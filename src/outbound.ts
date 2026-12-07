/**
 * Confluence Cloud REST calls through the platform credential.
 *
 * Every call goes through `credentials.send(CONFLUENCE_ROLE, ...)`: the platform attaches the install's connected
 * Atlassian OAuth 2.0 (3LO) credential inside its own boundary and sends to api.atlassian.com only. This file holds no
 * token, no client secret and no refresh code, and sets no Authorization header.
 *
 * Site. Atlassian addresses a site by cloud id: `https://api.atlassian.com/ex/confluence/<cloudId>/wiki/...`. The cloud id
 * is the `cloud_id` install setting when set; otherwise it is the one site `GET /oauth/token/accessible-resources` returns
 * with Confluence scopes. More than one such site, with no setting, is CONFLUENCE_SITE_AMBIGUOUS; none is CONFLUENCE_SITE_NOT_FOUND.
 *
 * Page and space calls use the v2 API (`/wiki/api/v2`); content search (CQL) and updating a space use v1
 * (`/wiki/rest/api`), which has no v2 equivalent.
 */
import { ConfluenceError, ConfluenceErrorCode } from "./errors.ts";

/** The credential role the manifest `requires` entry and the `egress authenticated_send` grant name. */
export const CONFLUENCE_ROLE = "confluence-api";
/** The most sites CONFLUENCE_SITE_AMBIGUOUS lists (ids and names only). */
export const MAX_LISTED_SITES = 20;
export const ATLASSIAN_API = "https://api.atlassian.com";

export type SendRequest = { method: string; url: string; headers?: Record<string, string>; body?: string };
export type SendResult = { status: number; headers: Record<string, string>; body: Uint8Array };
/** The slice of the runtime's `k9o.credentials` this file uses (structural). */
export type CredentialSender = { send(role: string, request: SendRequest): Promise<SendResult> };

const UNBOUND_REASONS = new Set(["not_connected", "reauthorization_required", "revoked_by_vendor"]);
const UNAVAILABLE_REASONS = new Set(["install_oauth_unavailable", "reveal_failed", "key_rotation_in_progress"]);

function isObj(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

/** The two refusal shapes of an authenticated send that mean "no usable Confluence credential", read from `code` and `context.reason`. */
export function classifyCredentialRefusal(e: unknown): ConfluenceError | null {
  if (!isObj(e)) return null;
  const ctx = isObj(e["context"]) ? e["context"] : {};
  const reason = ctx["reason"];
  if (typeof reason !== "string") return null;
  if (e["code"] === "K9O_CREDENTIAL_ROLE_UNBOUND" && UNBOUND_REASONS.has(reason)) {
    return new ConfluenceError(ConfluenceErrorCode.CONFLUENCE_NOT_CONNECTED, "Confluence is not connected for this install. An operator must connect it.", { reason });
  }
  if (e["code"] === "K9O_UPSTREAM_UNAVAILABLE" && UNAVAILABLE_REASONS.has(reason)) {
    return new ConfluenceError(ConfluenceErrorCode.CONFLUENCE_CREDENTIAL_UNAVAILABLE, "The platform could not use the Confluence credential for this call. Try again later.", { reason });
  }
  return null;
}

export type Answer = { status: number; headers: Record<string, string>; json: unknown };

const CLOUD_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export class ConfluenceClient {
  private cloudIdCache: string | undefined;

  constructor(
    private readonly sender: CredentialSender,
    /** The `cloud_id` install setting; "" when unset. */
    private readonly configuredCloudId: string = "",
  ) {
    if (configuredCloudId !== "" && CLOUD_ID.test(configuredCloudId)) this.cloudIdCache = configuredCloudId;
  }

  private async raw(method: string, url: string, body?: unknown): Promise<Answer> {
    let res: SendResult;
    try {
      res = await this.sender.send(CONFLUENCE_ROLE, {
        method,
        url,
        headers: { Accept: "application/json", ...(body !== undefined ? { "Content-Type": "application/json" } : {}) },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });
    } catch (e) {
      throw classifyCredentialRefusal(e) ?? e;
    }
    const text = new TextDecoder().decode(res.body);
    let json: unknown = undefined;
    if (text !== "") {
      try { json = JSON.parse(text); } catch { json = undefined; }
    }
    return { status: res.status, headers: res.headers, json };
  }

  /** Turns a non-2xx Atlassian answer into a ConfluenceError. The vendor's message is kept, control characters stripped and cut to 300. */
  private fail(a: Answer): ConfluenceError {
    const clean = (s: unknown): string => (typeof s === "string" ? s.replace(/[\u0000-\u001f\u007f]/g, " ").slice(0, 300) : "");
    const j = isObj(a.json) ? a.json : {};
    const first = Array.isArray(j["errors"]) && isObj(j["errors"][0]) ? j["errors"][0] : {};
    const vendor = clean(j["message"]) || clean(first["title"]) || clean(first["detail"]);
    const details = { status: a.status, ...(vendor !== "" ? { vendorMessage: vendor } : {}) };
    switch (a.status) {
      case 400: return new ConfluenceError(ConfluenceErrorCode.CONFLUENCE_INVALID_REQUEST, "Confluence refused the request as malformed.", details);
      case 401: case 403: return new ConfluenceError(ConfluenceErrorCode.CONFLUENCE_FORBIDDEN, "The connected Atlassian account or its granted scopes do not allow this call.", details);
      case 404: return new ConfluenceError(ConfluenceErrorCode.CONFLUENCE_NOT_FOUND, "Confluence has no such page, space or site.", details);
      case 409: return new ConfluenceError(ConfluenceErrorCode.CONFLUENCE_CONFLICT, "Confluence reports a conflict: a stale page version or a duplicate title or space key.", details);
      case 429: {
        const ra = Number(a.headers["retry-after"] ?? a.headers["Retry-After"]);
        return new ConfluenceError(ConfluenceErrorCode.CONFLUENCE_RATE_LIMITED, "Atlassian rate limit reached.", { ...details, ...(Number.isFinite(ra) && ra >= 0 ? { retryAfterSeconds: ra } : {}) });
      }
      default: return new ConfluenceError(ConfluenceErrorCode.CONFLUENCE_UPSTREAM_ERROR, "Confluence answered with an error.", details);
    }
  }

  private async ok(method: string, url: string, body?: unknown): Promise<unknown> {
    const a = await this.raw(method, url, body);
    if (a.status < 200 || a.status >= 300) throw this.fail(a);
    return a.json ?? null;
  }

  async cloudId(): Promise<string> {
    if (this.cloudIdCache !== undefined) return this.cloudIdCache;
    const sites = await this.ok("GET", `${ATLASSIAN_API}/oauth/token/accessible-resources`);
    const usable = (Array.isArray(sites) ? sites : []).filter((s): s is Record<string, unknown> => {
      if (!isObj(s) || typeof s["id"] !== "string" || !CLOUD_ID.test(s["id"])) return false;
      const scopes = Array.isArray(s["scopes"]) ? s["scopes"] : [];
      return scopes.some((x) => typeof x === "string" && x.endsWith(":confluence"));
    });
    if (usable.length === 0) throw new ConfluenceError(ConfluenceErrorCode.CONFLUENCE_SITE_NOT_FOUND, "The connected account reaches no site with Confluence access.");
    if (usable.length > 1) {
      throw new ConfluenceError(ConfluenceErrorCode.CONFLUENCE_SITE_AMBIGUOUS, "The connected account reaches more than one Confluence site. Set the cloud_id install setting.", {
        sites: usable.slice(0, MAX_LISTED_SITES).map((s) => ({ id: s["id"], name: typeof s["name"] === "string" ? s["name"].slice(0, 100) : "" })),
      });
    }
    this.cloudIdCache = String((usable[0] as Record<string, unknown>)["id"]);
    return this.cloudIdCache;
  }

  private async base(): Promise<string> {
    return `${ATLASSIAN_API}/ex/confluence/${await this.cloudId()}`;
  }

  // ---- pages (v2) ----------------------------------------------------------------------------------------------

  async getPage(pageId: string, opts: { bodyFormat?: BodyFormat } = {}): Promise<unknown> {
    id(pageId, "pageId");
    const q = qs({ "body-format": opts.bodyFormat === undefined ? undefined : bodyFormat(opts.bodyFormat) });
    return this.ok("GET", `${await this.base()}/wiki/api/v2/pages/${pageId}${q}`);
  }

  async listPages(opts: { spaceId?: string; title?: string; status?: string; limit?: number; cursor?: string } = {}): Promise<unknown> {
    if (opts.spaceId !== undefined) id(opts.spaceId, "spaceId");
    const q = qs({
      "space-id": opts.spaceId,
      title: opts.title === undefined ? undefined : text(opts.title, "title", 255),
      status: opts.status === undefined ? undefined : oneOf(opts.status, ["current", "archived", "deleted", "trashed"], "status"),
      limit: limit(opts.limit, 250),
      cursor: opts.cursor === undefined ? undefined : text(opts.cursor, "cursor", 2000),
    });
    return this.ok("GET", `${await this.base()}/wiki/api/v2/pages${q}`);
  }

  async createPage(p: { spaceId: string; title: string; body: string; representation?: BodyFormat; parentId?: string; status?: "current" | "draft" }): Promise<unknown> {
    id(p.spaceId, "spaceId");
    if (p.parentId !== undefined) id(p.parentId, "parentId");
    const payload = {
      spaceId: p.spaceId,
      status: p.status === undefined ? "current" : oneOf(p.status, ["current", "draft"], "status"),
      title: text(p.title, "title", 255),
      ...(p.parentId !== undefined ? { parentId: p.parentId } : {}),
      body: { representation: writeFormat(p.representation), value: bodyText(p.body) },
    };
    return this.ok("POST", `${await this.base()}/wiki/api/v2/pages`, payload);
  }

  /** `versionNumber` is the number the page will have after the update: the current version plus one. A stale number is CONFLUENCE_CONFLICT. */
  async updatePage(pageId: string, p: { title: string; body: string; versionNumber: number; representation?: BodyFormat; status?: "current" | "draft"; message?: string }): Promise<unknown> {
    id(pageId, "pageId");
    if (!Number.isInteger(p.versionNumber) || p.versionNumber < 2) throw invalid("versionNumber must be the current version plus one (an integer of 2 or more).");
    const payload = {
      id: pageId,
      status: p.status === undefined ? "current" : oneOf(p.status, ["current", "draft"], "status"),
      title: text(p.title, "title", 255),
      body: { representation: writeFormat(p.representation), value: bodyText(p.body) },
      version: { number: p.versionNumber, ...(p.message !== undefined ? { message: text(p.message, "message", 500) } : {}) },
    };
    return this.ok("PUT", `${await this.base()}/wiki/api/v2/pages/${pageId}`, payload);
  }

  /** Moves a current page to the trash. There is no purge and no draft delete: the call takes no option. */
  async deletePage(pageId: string): Promise<{ deleted: true }> {
    id(pageId, "pageId");
    await this.ok("DELETE", `${await this.base()}/wiki/api/v2/pages/${pageId}`);
    return { deleted: true };
  }

  // ---- search (v1 CQL) -----------------------------------------------------------------------------------------

  async search(cql: string, opts: { limit?: number; start?: number } = {}): Promise<unknown> {
    const start = opts.start;
    if (start !== undefined && (!Number.isInteger(start) || start < 0 || start > 100000)) throw invalid("start must be an integer from 0 to 100000.");
    const q = qs({ cql: text(cql, "cql", 2000), limit: limit(opts.limit, 100), start: start === undefined ? undefined : String(start) });
    return this.ok("GET", `${await this.base()}/wiki/rest/api/search${q}`);
  }

  // ---- spaces --------------------------------------------------------------------------------------------------

  async listSpaces(opts: { keys?: string[]; limit?: number; cursor?: string } = {}): Promise<unknown> {
    const keys = opts.keys === undefined ? undefined : opts.keys.map((k) => spaceKey(k)).join(",");
    const q = qs({ keys, limit: limit(opts.limit, 250), cursor: opts.cursor === undefined ? undefined : text(opts.cursor, "cursor", 2000) });
    return this.ok("GET", `${await this.base()}/wiki/api/v2/spaces${q}`);
  }

  async getSpace(spaceId: string): Promise<unknown> {
    id(spaceId, "spaceId");
    return this.ok("GET", `${await this.base()}/wiki/api/v2/spaces/${spaceId}`);
  }

  async createSpace(p: { name: string; key: string; description?: string }): Promise<unknown> {
    const payload = {
      name: text(p.name, "name", 200),
      key: spaceKey(p.key),
      ...(p.description !== undefined ? { description: { value: text(p.description, "description", 2000, true), representation: "plain" } } : {}),
    };
    return this.ok("POST", `${await this.base()}/wiki/api/v2/spaces`, payload);
  }

  /** v1 `PUT /space/{key}`: change a space's name and description. */
  async updateSpace(key: string, p: { name?: string; description?: string }): Promise<unknown> {
    if (p.name === undefined && p.description === undefined) throw invalid("Give a name, a description or both.");
    const payload = {
      ...(p.name !== undefined ? { name: text(p.name, "name", 200) } : {}),
      ...(p.description !== undefined ? { description: { plain: { value: text(p.description, "description", 2000, true), representation: "plain" } } } : {}),
    };
    return this.ok("PUT", `${await this.base()}/wiki/rest/api/space/${encodeURIComponent(spaceKey(key))}`, payload);
  }

  // ---- people (used by the ingest) -----------------------------------------------------------------------------

  /** The email Confluence returns for an account, trimmed and lower-cased, or null (Atlassian hides it for many accounts). */
  async userEmail(accountId: string): Promise<string | null> {
    if (!/^[A-Za-z0-9:_-]{1,128}$/.test(accountId)) return null;
    const j = await this.ok("GET", `${await this.base()}/wiki/rest/api/user${qs({ accountId })}`);
    const raw = isObj(j) ? j["email"] : undefined;
    if (typeof raw !== "string") return null;
    const email = raw.trim().toLowerCase();
    return email === "" ? null : email;
  }
}

// ---- validation helpers ------------------------------------------------------------------------------------------

export type BodyFormat = "storage" | "atlas_doc_format";

const invalid = (m: string): ConfluenceError => new ConfluenceError(ConfluenceErrorCode.CONFLUENCE_INVALID_REQUEST, m);

function id(v: unknown, name: string): void {
  if (typeof v !== "string" || !/^[0-9]{1,19}$/.test(v)) throw invalid(`${name} must be a numeric id.`);
}

function spaceKey(v: unknown): string {
  if (typeof v !== "string" || !/^~?[A-Za-z0-9][A-Za-z0-9_-]{0,254}$/.test(v)) throw invalid("A space key is letters, digits, '-' and '_' (a personal space key starts with '~').");
  return v;
}

function text(v: unknown, name: string, max: number, allowEmpty = false): string {
  if (typeof v !== "string" || (!allowEmpty && v.trim() === "") || v.length > max) throw invalid(`${name} must be a${allowEmpty ? "" : " non-empty"} string of at most ${max} characters.`);
  return v;
}

/** A page body: any string, up to 2,000,000 characters. Confluence is the authority on whether the markup is valid. */
function bodyText(v: unknown): string {
  if (typeof v !== "string" || v.length > 2_000_000) throw invalid("body must be a string of at most 2000000 characters.");
  return v;
}

function oneOf<T extends string>(v: unknown, allowed: readonly T[], name: string): T {
  if (typeof v !== "string" || !(allowed as readonly string[]).includes(v)) throw invalid(`${name} must be one of ${allowed.join(", ")}.`);
  return v as T;
}

function bodyFormat(v: unknown): BodyFormat { return oneOf(v, ["storage", "atlas_doc_format"], "bodyFormat"); }
function writeFormat(v: unknown): BodyFormat { return v === undefined ? "storage" : bodyFormat(v); }

function limit(v: unknown, max: number): string | undefined {
  if (v === undefined) return undefined;
  if (typeof v !== "number" || !Number.isInteger(v) || v < 1 || v > max) throw invalid(`limit must be an integer from 1 to ${max}.`);
  return String(v);
}

function qs(params: Record<string, string | undefined>): string {
  const parts = Object.entries(params).filter((e): e is [string, string] => e[1] !== undefined).map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`);
  return parts.length === 0 ? "" : `?${parts.join("&")}`;
}
