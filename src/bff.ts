/**
 * The operator routes: page, search and space calls to Confluence Cloud.
 *
 * One handler per declared path (the runtime registers by path), each switching on the method. A handler takes a
 * ConfluenceClient built per dispatch from the request's own client, so no token and no client lives at module scope.
 * Every failure becomes a K9oErrorEnvelope-shaped body `{ code, message, details }`; a platform error that is not a
 * known credential refusal is not interpreted and becomes CONFLUENCE_UPSTREAM_ERROR with the platform's `code` only.
 */
import { ConfluenceError, ConfluenceErrorCode, ConfluenceErrorHttpStatus } from "./errors.ts";
import type { ConfluenceClient } from "./outbound.ts";
import { isObject } from "./webhook.ts";

export type BffReq = {
  path: string;
  params: Record<string, string>;
  method: string;
  query: Record<string, string | string[]>;
  body: unknown;
};
export type BffRes = { status?: number; body: unknown };
export type ClientFor<C> = (ctx: C) => ConfluenceClient | Promise<ConfluenceClient>;

export const ROUTE_PAGES = "/pages";
export const ROUTE_PAGE = "/pages/:pageId";
export const ROUTE_SEARCH = "/search";
export const ROUTE_SPACES = "/spaces";
export const ROUTE_SPACE = "/spaces/:spaceId";
export const ROUTE_SPACE_BY_KEY = "/space-keys/:spaceKey";

const bad = (m: string): ConfluenceError => new ConfluenceError(ConfluenceErrorCode.CONFLUENCE_INVALID_REQUEST, m);

function q(req: BffReq, name: string): string | undefined {
  const v = req.query[name];
  if (Array.isArray(v)) throw bad(`${name} may be given once.`);
  return v === undefined || v === "" ? undefined : v;
}

function qInt(req: BffReq, name: string): number | undefined {
  const v = q(req, name);
  if (v === undefined) return undefined;
  if (!/^\d{1,9}$/.test(v)) throw bad(`${name} must be an integer.`);
  return Number(v);
}

function jsonBody(req: BffReq): Record<string, unknown> {
  if (!isObject(req.body)) throw bad("A JSON object body is required.");
  return req.body;
}

function s(b: Record<string, unknown>, k: string): string | undefined {
  const v = b[k];
  if (v === undefined) return undefined;
  if (typeof v !== "string") throw bad(`${k} must be a string.`);
  return v;
}

function required(b: Record<string, unknown>, k: string): string {
  const v = s(b, k);
  if (v === undefined) throw bad(`${k} is required.`);
  return v;
}

/** Never throws: any failure is the response. */
function toResponse(e: unknown): BffRes {
  if (e instanceof ConfluenceError) {
    return { status: ConfluenceErrorHttpStatus[e.code], body: { code: e.code, message: e.message, details: e.details } };
  }
  const code = isObject(e) && typeof e["code"] === "string" && /^K9O_[A-Z_]{1,60}$/.test(e["code"]) ? e["code"] : undefined;
  const err = new ConfluenceError(ConfluenceErrorCode.CONFLUENCE_UPSTREAM_ERROR, "The call could not be completed.", code !== undefined ? { platformCode: code } : {});
  return { status: ConfluenceErrorHttpStatus[err.code], body: { code: err.code, message: err.message, details: err.details } };
}

function methodNotAllowed(method: string): BffRes {
  return { status: 405, body: { code: ConfluenceErrorCode.CONFLUENCE_INVALID_REQUEST, message: `Method ${method} is not served on this path.`, details: {} } };
}

export function makeHandlers<C>(clientFor: ClientFor<C>): Record<string, (req: BffReq, ctx: C) => Promise<BffRes>> {
  const wrap = (fn: (c: ConfluenceClient, req: BffReq) => Promise<BffRes>) => async (req: BffReq, ctx: C): Promise<BffRes> => {
    try {
      return await fn(await clientFor(ctx), req);
    } catch (e) {
      return toResponse(e);
    }
  };

  return {
    [ROUTE_PAGES]: wrap(async (c, req) => {
      if (req.method === "GET") {
        const spaceId = q(req, "spaceId"), title = q(req, "title"), status = q(req, "status"), cursor = q(req, "cursor"), limit = qInt(req, "limit");
        return { body: await c.listPages({ ...(spaceId !== undefined ? { spaceId } : {}), ...(title !== undefined ? { title } : {}), ...(status !== undefined ? { status } : {}), ...(cursor !== undefined ? { cursor } : {}), ...(limit !== undefined ? { limit } : {}) }) };
      }
      if (req.method === "POST") {
        const b = jsonBody(req);
        const parentId = s(b, "parentId"), representation = s(b, "representation"), status = s(b, "status");
        const page = await c.createPage({
          spaceId: required(b, "spaceId"), title: required(b, "title"), body: required(b, "body"),
          ...(parentId !== undefined ? { parentId } : {}),
          ...(representation !== undefined ? { representation: representation as "storage" } : {}),
          ...(status !== undefined ? { status: status as "current" } : {}),
        });
        return { status: 201, body: page };
      }
      return methodNotAllowed(req.method);
    }),

    [ROUTE_PAGE]: wrap(async (c, req) => {
      const pageId = req.params["pageId"] ?? "";
      if (req.method === "GET") {
        const bodyFormat = q(req, "bodyFormat");
        return { body: await c.getPage(pageId, bodyFormat !== undefined ? { bodyFormat: bodyFormat as "storage" } : {}) };
      }
      if (req.method === "PUT") {
        const b = jsonBody(req);
        const versionNumber = b["versionNumber"];
        if (typeof versionNumber !== "number") throw bad("versionNumber is required: the page's current version plus one.");
        const representation = s(b, "representation"), status = s(b, "status"), message = s(b, "message");
        return {
          body: await c.updatePage(pageId, {
            title: required(b, "title"), body: required(b, "body"), versionNumber,
            ...(representation !== undefined ? { representation: representation as "storage" } : {}),
            ...(status !== undefined ? { status: status as "current" } : {}),
            ...(message !== undefined ? { message } : {}),
          }),
        };
      }
      if (req.method === "DELETE") {
        // Trash only: a purge or a draft delete is refused whatever its value, and nothing is sent.
        for (const k of ["purge", "draft"]) if (req.query[k] !== undefined) throw bad(`${k} is not supported: a page can only be moved to the trash.`);
        return { body: await c.deletePage(pageId) };
      }
      return methodNotAllowed(req.method);
    }),

    [ROUTE_SEARCH]: wrap(async (c, req) => {
      if (req.method !== "GET") return methodNotAllowed(req.method);
      const cql = q(req, "cql");
      if (cql === undefined) throw bad("cql is required.");
      const limit = qInt(req, "limit"), start = qInt(req, "start");
      return { body: await c.search(cql, { ...(limit !== undefined ? { limit } : {}), ...(start !== undefined ? { start } : {}) }) };
    }),

    [ROUTE_SPACES]: wrap(async (c, req) => {
      if (req.method === "GET") {
        const keys = q(req, "keys"), cursor = q(req, "cursor"), limit = qInt(req, "limit");
        return { body: await c.listSpaces({ ...(keys !== undefined ? { keys: keys.split(",") } : {}), ...(cursor !== undefined ? { cursor } : {}), ...(limit !== undefined ? { limit } : {}) }) };
      }
      if (req.method === "POST") {
        const b = jsonBody(req);
        const description = s(b, "description");
        return { status: 201, body: await c.createSpace({ name: required(b, "name"), key: required(b, "key"), ...(description !== undefined ? { description } : {}) }) };
      }
      return methodNotAllowed(req.method);
    }),

    [ROUTE_SPACE]: wrap(async (c, req) => {
      if (req.method !== "GET") return methodNotAllowed(req.method);
      return { body: await c.getSpace(req.params["spaceId"] ?? "") };
    }),

    [ROUTE_SPACE_BY_KEY]: wrap(async (c, req) => {
      if (req.method !== "PUT") return methodNotAllowed(req.method);
      const b = jsonBody(req);
      const name = s(b, "name"), description = s(b, "description");
      return { body: await c.updateSpace(req.params["spaceKey"] ?? "", { ...(name !== undefined ? { name } : {}), ...(description !== undefined ? { description } : {}) }) };
    }),
  };
}
