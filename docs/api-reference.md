# Confluence API reference

Every route, table, setting and error of Confluence. For orientation, see the [README](README.md).

The extension receives webhook deliveries on the path `/confluence` and serves six operator route paths. The repository declares paths and not the gateway URL that fronts them, so this page gives paths only; `<webhook-url>` stands for the gateway address of the webhook and `<runtime-api-url>` for the project-scoped runtime API.

## Contents

1. [Functions](#1-functions)
2. [Routes and webhooks](#2-routes-and-webhooks)
3. [Tables](#3-tables)
4. [Credential and egress](#4-credential-and-egress)
5. [Settings](#5-settings)
6. [Events the extension writes](#6-events-the-extension-writes)
7. [Errors](#7-errors)

## 1. Functions

One sandbox function, `host` (`function/main.ts`). It receives the webhook frame and the operator route calls and keeps no state between calls.

## 2. Routes and webhooks

### `POST /confluence` (webhook)

Applies one Confluence delivery the gateway has verified.

| | |
|---|---|
| Called by | the platform gateway, for a Confluence webhook from an Atlassian Connect app |
| Needs | a valid `Authorization: JWT <token>` (HS256, the app's shared secret, `exp`, a `qsh` claim over method, path and query); the gateway checks it and the extension checks nothing |
| Idempotent | yes (key: `sha256:` plus the SHA-256 of the raw body, kept in `confluence_events` with no expiry) |

**Input**: a JSON object. The entity is `page`, `comment` or `space`. The event name is read from `webhookEvent`, `eventType` or `event` when it is one of `page_created`, `page_updated`, `page_removed`, `page_trashed`, `page_restored`, `page_moved`, `comment_created`, `comment_updated`, `comment_removed`, `space_created`, `space_updated`, `space_removed`; otherwise the event is recorded as `page_unknown`, `comment_unknown` or `space_unknown`. Fields read: `page` (`id`, `spaceKey`, `title`, `contentType`, `version` (a number or `{ number }`), `creationDate`, `modificationDate`, `creatorAccountId`, `lastModifierAccountId`, `status`), `comment` (`id`, `spaceKey`, `creatorAccountId`, `creationDate`, `modificationDate`, `parent.id`, `parent.contentType`, `status`), `space` (`key`, `id`, `name`, `status`), `userAccountId`, `updateTrigger`, `timestamp`. Dates are epoch milliseconds, epoch seconds or ISO 8601. A missing field is stored as an empty string or `0`.

**Output**: the frame is acknowledged with `{ status: "applied", eventId, eventType, tablesWritten }`, `{ status: "duplicate", eventId }` (the same body was applied before) or `{ status: "ignored", reason }` (the body is not a JSON object). A failure while writing is thrown and the gateway redelivers; the ledger row is written last, so a redelivery re-applies safely.

### Operator routes

All need an operator token. Reads need PROJECT_EDITOR, writes PROJECT_ADMIN. Every route answers with the Confluence Cloud JSON unchanged, or an error envelope (section 7).

| Method and path | Role | Does |
|---|---|---|
| `GET /pages` | PROJECT_EDITOR | List pages. Query: `spaceId`, `title`, `status` (`current`, `archived`, `deleted`, `trashed`), `limit` (1 to 250), `cursor`. |
| `GET /pages/:pageId` | PROJECT_EDITOR | Read a page. Query: `bodyFormat` (`storage` or `atlas_doc_format`) to include the body. |
| `POST /pages` | PROJECT_ADMIN | Create a page. Body: `spaceId`, `title`, `body`; optional `representation` (`storage` default, or `atlas_doc_format`), `parentId`, `status` (`current` default, or `draft`). Answers 201. |
| `PUT /pages/:pageId` | PROJECT_ADMIN | Update a page. Body: `title`, `body`, `versionNumber` (current version plus one, at least 2); optional `representation`, `status`, `message`. |
| `DELETE /pages/:pageId` | PROJECT_ADMIN | Trash a page. No purge and no draft delete: a request with `purge` or `draft` answers 400. Answers `{ deleted: true }`. |
| `GET /search` | PROJECT_EDITOR | CQL content search. Query: `cql` (required, at most 2,000 characters), `limit` (1 to 100), `start` (0 to 100000). |
| `GET /spaces` | PROJECT_EDITOR | List spaces. Query: `keys` (comma-separated), `limit` (1 to 250), `cursor`. |
| `GET /spaces/:spaceId` | PROJECT_EDITOR | Read a space by numeric id. |
| `POST /spaces` | PROJECT_ADMIN | Create a space. Body: `name`, `key`; optional `description`. Answers 201. |
| `PUT /space-keys/:spaceKey` | PROJECT_ADMIN | Change a space's name or description. Body: `name`, `description` (at least one). |

A method a path does not serve answers 405. A malformed request answers 400 and sends nothing to Confluence.

## 3. Tables

All keys include `cloud_id`, which is the empty string: a delivery does not carry the site's cloud id.

| Table | Key | Holds |
|---|---|---|
| `confluence_events` | `event_id` | `event_type`, `entity_kind`, `page_id`, `comment_id`, `space_key`, `payload` (kind, ids, version and timestamp only), `received_at`. No title, text or person. |
| `confluence_spaces` | `space_key` | `space_id`, `name`, `status`, `last_event_at`. |
| `confluence_pages` | `page_id` | `space_key`, `title`, `content_type`, `status` (`current`, `trashed`, `archived`, `draft`, `removed`), `version`, `created_at_seconds`, `updated_at_seconds`, `last_event_at`. |
| `confluence_page_people` | `page_id`, `role` | `role` is `creator` or `last_editor`; `email` or null. |
| `confluence_page_versions` | `page_id`, `version` | `editor_email` or null, `modified_at_seconds`, `update_trigger`, `event_id`, `recorded_at`. |
| `confluence_page_bodies` | `page_id` | `version`, `author_email` or null, `body`, `body_format` (`storage`), `body_truncated`, `fetched_at`. Only the latest fetched body is kept. |
| `confluence_comments` | `comment_id` | `page_id`, `parent_type`, `space_key`, `author_email` or null, `status`, `created_at_seconds`, `updated_at_seconds`, `last_event_at`. The comment text is not stored. |

Emails are trimmed and lower-cased. No Atlassian account id is stored in any table.

## 4. Credential and egress

The manifest requires one credential role, `confluence-api`: the generic `oauth2_authorization_code` shape with the platform's `atlassian` issuer, destination `api.atlassian.com` only, install-wide (not per user). Requested scopes: `offline_access`, `read:page:confluence`, `write:page:confluence`, `delete:page:confluence`, `read:space:confluence`, `write:space:confluence`, `read:user:confluence`, `search:confluence`. The permission `egress authenticated_send` is granted for that role only. Every call goes through the platform's authenticated send; the extension sets no `Authorization` header and holds no token.

Calls: `https://api.atlassian.com/ex/confluence/<cloudId>/wiki/api/v2/...` for pages and spaces, `.../wiki/rest/api/search` for CQL, `.../wiki/rest/api/space/<key>` to change a space, `.../wiki/rest/api/user?accountId=...` for an email, and `https://api.atlassian.com/oauth/token/accessible-resources` to find the site when `cloud_id` is empty.

## 5. Settings

| Key | Type | Default | Bounds |
|---|---|---|---|
| `cloud_id` | text | empty | empty, or a lower-case UUID |
| `capture_page_bodies` | on/off | off | |

An extension has no call that reads install settings, so both resolve to their defaults.

## 6. Events the extension writes

None. A delivery writes rows only. The manifest declares the twelve `confluence.*` webhook subscribe qualifiers for the page, comment and space events; the extension emits no platform event for them.

## 7. Errors

An error answers `{ code, message, details }`.

| Code | Status | Meaning |
|---|---|---|
| `CONFLUENCE_NOT_CONNECTED` | 409 | No usable Atlassian account is connected for the install. |
| `CONFLUENCE_CREDENTIAL_UNAVAILABLE` | 503 | The platform could not use the credential for this call; retry later. |
| `CONFLUENCE_SITE_AMBIGUOUS` | 409 | More than one Confluence site is reachable and `cloud_id` is empty; `details.sites` lists at most 20, id and name only. |
| `CONFLUENCE_SITE_NOT_FOUND` | 409 | No reachable site carries Confluence scopes. |
| `CONFLUENCE_INVALID_REQUEST` | 400 | A field is missing or out of bounds, or Confluence answered 400. |
| `CONFLUENCE_NOT_FOUND` | 404 | Confluence answered 404. |
| `CONFLUENCE_FORBIDDEN` | 403 | Confluence answered 401 or 403: the account or granted scopes do not allow it. |
| `CONFLUENCE_CONFLICT` | 409 | Confluence answered 409: a stale `versionNumber`, or a duplicate title or key. |
| `CONFLUENCE_RATE_LIMITED` | 429 | Atlassian rate limit; `details.retryAfterSeconds` when it sent Retry-After. |
| `CONFLUENCE_UPSTREAM_ERROR` | 502 | Confluence answered 5xx, or the platform refused for another reason (`details.platformCode`). |
