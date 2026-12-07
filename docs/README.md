# Confluence

Confluence records what happens to your Confluence Cloud pages, comments and spaces in your project's own tables, and reads, searches and writes pages and spaces with an Atlassian account an operator connects. Pages and spaces stay in Confluence; the tables are the copy your policies, workflows and search read.

## Contents

1. [What it does and does not do](#1-what-it-does-and-does-not-do)
2. [Requirements](#2-requirements)
3. [Placeholders](#3-placeholders)
4. [Install and configure](#4-install-and-configure)
5. [Quick start](#5-quick-start)
6. [Roles and routes](#6-roles-and-routes)
7. [What it stores and where it sends data](#7-what-it-stores-and-where-it-sends-data)
8. [Limits](#8-limits)
9. [Troubleshooting](#9-troubleshooting)
10. [Where to go next](#10-where-to-go-next)

## 1. What it does and does not do

It does:

- Accept a Confluence webhook delivery once the platform gateway has verified its signed `Authorization: JWT` token, and upsert the matching row in `confluence_pages` (with `confluence_page_people`), `confluence_comments` or `confluence_spaces`.
- Keep one `confluence_page_versions` row for every page version a delivery reports, so a page's edit history is a query, attributed to the editor's email when Confluence returns one.
- Optionally fetch the page body (storage format) into `confluence_page_bodies` on each page event, only when Confluence is connected, `cloud_id` is set and the `capture_page_bodies` setting is on (it is off by default).
- Record one `confluence_events` row per applied delivery (ids and the event name only) and ignore a redelivery of the same bytes.
- Serve operator routes: list, read, create, update and trash pages; search content with CQL; list, read, create and rename spaces.

It does not:

- Route a page edit through Maker-Checker, scan pages for personal data, or run a policy sweep. Those are a Coordinator workflow, the Context extension and the Compliance Audit Agent, which read the tables this extension fills.
- Link a page to a Jira issue or a commit. The Jira and Bitbucket extensions record their own side.
- Delete a space, restore a page from the trash, or work with attachments, blog posts, labels or page restrictions.
- Mirror deletes. A trashed or removed page, comment or space is marked in its row; the row and its stored body stay.
- Store an Atlassian account id. A delivery carries account ids and no email; the extension asks Confluence for the email (when connected) and stores the email, or nothing when Atlassian hides it.
- Support Confluence Data Center or Server. Confluence Cloud only.
- Guarantee order. Rows are last-write-wins, so an older delivery arriving late can overwrite newer data until the next event.

## 2. Requirements

- A Confluence Cloud site.
- For events: an Atlassian Connect app that delivers its Confluence webhooks. The Connect app's shared secret is entered as the webhook secret for this extension's webhook path `/confluence`, which the gateway uses to verify each delivery. The extension holds no secret.
- For the operator routes and for page bodies and editor emails: an operator connects Confluence (Atlassian OAuth 2.0 3LO) for the install. The platform holds the access and refresh tokens; the extension never sees them. The connected account must be able to see the spaces and pages you want to read.

## 3. Placeholders

| Placeholder | Meaning |
|---|---|
| `<webhook-url>` | The address your gateway serves for the extension's `/confluence` webhook path. |
| `<runtime-api-url>` | The project-scoped runtime API address, `https://<org>.<api-host>/@<project>/extensions/confluence/v1`. |
| `<account-id>`, `<page-id>`, `<space-key>`, `<app-key>` | Atlassian and Confluence ids for the test delivery. |
| `<search-text>` | Text to find with CQL. |

## 4. Install and configure

Enable the extension, enter the Connect app's shared secret for `/confluence`, and connect Confluence.

Two install settings are declared:

| Setting | Type | Default | Meaning |
|---|---|---|---|
| `cloud_id` | text (a UUID, or empty) | empty | The Confluence site this install talks to. Empty uses the one site the connected account reaches; with more than one, set it or the routes answer `CONFLUENCE_SITE_AMBIGUOUS`. Page bodies are fetched only when it is set. |
| `capture_page_bodies` | on/off | off | Fetch and store page bodies on page events. Off by default. It also needs `cloud_id` set. With it on, every page the connected account can read, restricted spaces included, is copied into project tables. |

An extension has no call that reads install settings, so both settings act at their defaults.

## 5. Quick start

Send a signed test delivery: `snippets/illustrative/send-test-delivery.sh`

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

The gateway verifies the signature, then the extension writes `confluence_pages`, `confluence_page_versions` and `confluence_events`. Run the same bytes again and no row changes.

## 6. Roles and routes

The webhook path `/confluence` takes only deliveries the gateway has verified. The operator routes need an operator token: reads need the project role PROJECT_EDITOR, writes PROJECT_ADMIN. See the [API reference](api-reference.md).

## 7. What it stores and where it sends data

**Stores**, in seven tables of your project: `confluence_events` (ids and event names; no body), `confluence_spaces`, `confluence_pages` (title and metadata), `confluence_page_people` (creator and last editor, by email), `confluence_page_versions`, `confluence_page_bodies` (page text and the author's email) and `confluence_comments` (ids and the author's email; comment text is not stored). The ledger has no retention: rows stay until you remove them.

**Sends** to Confluence Cloud through `api.atlassian.com` only, with the connected account: page reads on each page event, email lookups for the people named in a delivery, and the operator routes. It sends no other data.

## 8. Limits

| Limit | Value |
|---|---|
| Page body stored | 1,000,000 characters; longer is cut and `body_truncated` is true |
| Page body sent to Confluence | 2,000,000 characters |
| Title | 255 characters |
| CQL query | 2,000 characters |
| Search page size | 100 |
| List page size | 250 |
| Request and delivery size caps | none set by the extension otherwise |

## 9. Troubleshooting

| You see | Cause | Fix |
|---|---|---|
| Delivery rejected before the extension | The gateway could not verify the `Authorization: JWT` token: missing, expired, or signed for a different method, path or query (the token does not cover the body). | Deliver from your Atlassian Connect app, and set that app's shared secret for the `/confluence` path. |
| `CONFLUENCE_NOT_CONNECTED` | No Atlassian account is connected, or the grant was revoked. | An operator connects Confluence again. |
| `CONFLUENCE_SITE_AMBIGUOUS` | The account reaches more than one Confluence site. | Set the `cloud_id` setting (the answer lists the candidates). |
| `CONFLUENCE_CONFLICT` on a page update | The page changed since you read it. | Read the page again and send `versionNumber` = current version + 1. |
| `confluence_page_bodies` is empty | Bodies are off by default; or `cloud_id` is not set, Confluence is not connected, or the page is trashed. | Set `cloud_id`, turn on `capture_page_bodies` and connect Confluence; the next page event fetches the body. |
| An editor's email is empty (null) | Atlassian does not return the email for that account. | Expected; no account id is kept in its place. |
| An event has type `page_unknown` | The delivery names no event. | Expected: the page row is written from the delivery; a trashed or removed page is only marked when the delivery says so. |

## 10. Where to go next

- [Usage guide](usage-guide.md): receive a first delivery, read the history, search and edit.
- [API reference](api-reference.md): every route, table, setting and error.
