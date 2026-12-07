# Confluence usage guide

Tasks, in the order you do them. The calls are in the [API reference](api-reference.md); the placeholders are in the [README](README.md#3-placeholders).

## Contents

1. [Receive a first delivery](#1-receive-a-first-delivery)
2. [Read a page's edit history](#2-read-a-pages-edit-history)
3. [Find pages that mention something](#3-find-pages-that-mention-something)
4. [Change a page](#4-change-a-page)
5. [Know what a redelivery, a delete and a late event do](#5-know-what-a-redelivery-a-delete-and-a-late-event-do)

## 1. Receive a first delivery

**Goal**: have a Confluence event written to your project's tables.

**Before you start**: the extension is enabled, the shared secret of your Atlassian Connect app is set as the webhook secret for the `/confluence` path, and the app delivers Confluence page, comment and space webhooks to `<webhook-url>`, each with a signed `Authorization: JWT` token.

1. Edit a page in Confluence, or send a signed test delivery: `snippets/illustrative/send-test-delivery.sh`.
2. Read `confluence_pages`, `confluence_page_versions` and `confluence_events` in the project's tables.

Illustrative: shows the shape of the call. Replace the placeholders for your project.

```bash
# Send a signed test delivery the way an Atlassian Connect app does: an HS256 token in `Authorization: JWT <token>`.
# Set CONFLUENCE_SHARED_SECRET to your Connect app's shared secret; never write it into the file.
b64() { openssl base64 -A | tr '+/' '-_' | tr -d '='; }
now=$(date +%s)
qsh=$(printf '%s' 'POST&/confluence&' | openssl dgst -sha256 -r | cut -d' ' -f1)
unsigned="$(printf '%s' '{"alg":"HS256","typ":"JWT"}' | b64).$(printf '{"iss":"<app-key>","iat":%s,"exp":%s,"qsh":"%s"}' "$now" "$((now + 180))" "$qsh" | b64)"
token="$unsigned.$(printf '%s' "$unsigned" | openssl dgst -sha256 -hmac "$CONFLUENCE_SHARED_SECRET" -binary | b64)"

curl -X POST "<webhook-url>" \
  -H "Authorization: JWT $token" \
  -H "Content-Type: application/json" \
  -d "{\"webhookEvent\": \"page_updated\", \"timestamp\": ${now}000, \"userAccountId\": \"<account-id>\", \"updateTrigger\": \"edit_page\", \"page\": {\"id\": \"<page-id>\", \"spaceKey\": \"<space-key>\", \"title\": \"Test page\", \"contentType\": \"page\", \"version\": 2, \"creatorAccountId\": \"<account-id>\", \"lastModifierAccountId\": \"<account-id>\", \"creationDate\": ${now}000, \"modificationDate\": ${now}000}}"
```

With Confluence connected, the editor's email appears as well. `confluence_page_bodies` is filled only when `cloud_id` is set and `capture_page_bodies` is on.

## 2. Read a page's edit history

**Goal**: see who changed a page and when.

1. Query `confluence_page_versions` for the page id, ordered by `version`. Each row has `editor_email`, `modified_at_seconds` and `update_trigger`.
2. `editor_email` is null when Atlassian hides the address or Confluence was not connected when the delivery arrived. A version that no delivery reported has no row.

## 3. Find pages that mention something

**Goal**: find pages by text.

- In Confluence itself: call `GET /search?cql=...` (`snippets/illustrative/search-pages.sh`). CQL such as `type = page AND text ~ "tenant name"` searches the live wiki.
- In your project: read `confluence_page_bodies.body` (storage format, the page's HTML-like markup) with the project's own tools. Bodies are off by default; only pages whose events arrived with `cloud_id` set, `capture_page_bodies` on and Confluence connected have a body.

Illustrative: shows the shape of the call. Replace the placeholders for your project.

```bash
# Search Confluence with a CQL query (PROJECT_EDITOR or above). Set K9O_OPERATOR_TOKEN first.
curl -G "<runtime-api-url>/search" \
  -H "Authorization: Bearer $K9O_OPERATOR_TOKEN" \
  --data-urlencode 'cql=type = page AND space = "<space-key>" AND text ~ "<search-text>"' \
  --data-urlencode "limit=25"
```

## 4. Change a page

**Goal**: edit a page's text, for example to redact a name.

1. `GET /pages/<page-id>?bodyFormat=storage` and note `version.number`.
2. `PUT /pages/<page-id>` with `title`, `body` and `versionNumber` = that number plus one (`snippets/illustrative/update-page.sh`). It needs PROJECT_ADMIN.
3. A `CONFLUENCE_CONFLICT` answer means the page changed meanwhile: read again and retry.
4. Confluence then sends a `page_updated` delivery, which adds a `confluence_page_versions` row.

Illustrative: shows the shape of the call. Replace the placeholders for your project.

```bash
# Read the page and note version.number (PROJECT_EDITOR), then write the next version (PROJECT_ADMIN).
curl "<runtime-api-url>/pages/<page-id>" \
  -H "Authorization: Bearer $K9O_OPERATOR_TOKEN"

# A page edited in between answers CONFLUENCE_CONFLICT: read again and retry.
curl -X PUT "<runtime-api-url>/pages/<page-id>" \
  -H "Authorization: Bearer $K9O_OPERATOR_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"title": "<title>", "body": "<p>Redacted by the audit team.</p>", "versionNumber": <next-version-number>, "message": "Redaction"}'
```

`DELETE /pages/<page-id>` moves the page to the trash. There is no purge and no draft delete: a request with `purge` or `draft` answers 400.

## 5. Know what a redelivery, a delete and a late event do

- A redelivery of the same bytes is recognised by the SHA-256 of the body and changes nothing, even though its token verifies again.
- A trashed or removed page, comment or space keeps its rows and is marked `trashed` or `removed`. Its stored body stays until you remove it.
- Rows are last-write-wins: an older event arriving late can overwrite newer page data until the next event.
