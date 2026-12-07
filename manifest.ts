/**
 * k9o-confluence — Atlassian Confluence Cloud connector.
 *
 * Inbound: Confluence webhook deliveries from an Atlassian Connect app (`atlassian-jwt`, verified by the platform gateway
 * before dispatch) are recorded in the project's own tables: pages with their version history, page bodies, comments and spaces.
 * Outbound: page, content-search (CQL) and space calls to Confluence Cloud, through the platform credential service
 * (Atlassian OAuth 2.0 3LO, role `confluence-api`, destination api.atlassian.com only). The extension holds no token and no secret.
 *
 * Credential model (copied from k9o-linear, the connector that already declares an OAuth `requires` entry): `requires[]` names a
 * role and the generic `oauth2_authorization_code` shape; the vendor specifics are the platform-owned issuer descriptor `atlassian`
 * (hosts auth.atlassian.com and api.atlassian.com), not a vendor-named scheme. `egress authenticated_send` grants the role.
 *
 * Not in this extension, by design (the platform or other extensions do them): routing a page edit through Maker-Checker
 * (a Coordinator workflow, over the tables this extension writes), semantic search (Context), page-to-issue links (Jira),
 * and the periodic policy sweep (Compliance Audit Agent).
 *
 * Surfaces: webhook ingress `/confluence`; operator routes (external_endpoints) served by the sandbox function `host`; no Console UI.
 *
 * Schema (k9o_<proj_id>_ext_confluence):
 *   - confluence_events: event ledger, ids and event names only
 *   - confluence_spaces, confluence_pages, confluence_page_people (creator, last editor by email),
 *     confluence_page_versions (edit history), confluence_page_bodies, confluence_comments
 */

import type { ExternalEndpointDeclaration, Manifest, WebhookIngressDeclaration } from "@k9o/extension-manifest";
import { MANIFEST_VERSION_V2_LAUNCH } from "@k9o/extension-manifest";
import { INSTALL_CONFIG } from "./src/settings.ts";

type ListingExtension = {
  listing: {
    documentation_url?: string;
    tagline: string;
    summary: string;
    description: string;
    categories_secondary: readonly string[];
    keywords: readonly string[];
  };
};

export const manifest: Manifest & ListingExtension = {
  manifest_version: MANIFEST_VERSION_V2_LAUNCH,
  slug: "confluence",
  // The Connect app's webhooks carry `Authorization: JWT <token>`, HS256, signed with the app's shared secret. The GATEWAY
  // verifies it before dispatch (`atlassian-jwt`): the signature, the `qsh` claim bound to method, path and sorted query, `iss`
  // and `exp`. The extension holds no signing secret. No replay window is declared: the verifier reads `exp`. A byte-identical
  // redelivery inside `exp` still verifies, so the handler is idempotent on the body hash.
  webhook_ingress: [
    {
      path: "/confluence",
      signature_scheme: "atlassian-jwt",
      signature_header: "Authorization",
      signing_secret_ref: "kibo://webhook-secrets/confluence",
      enabled: true,
    },
  ] satisfies readonly WebhookIngressDeclaration[],
  name: "Confluence",
  version: "1.0.2",
  publisher: {
    name: "Kilimanjaro",
    url: "https://kilimanjaro.dev",
  },
  description:
    "Records Confluence page, comment and space events in the project's own tables, and reads, searches and writes pages and spaces with the connected Atlassian account.",
  permissions: [
    {
      domain: "webhooks",
      action: "subscribe",
      qualifier: [
        "confluence.page.created",
        "confluence.page.updated",
        "confluence.page.removed",
        "confluence.page.trashed",
        "confluence.page.restored",
        "confluence.page.moved",
        "confluence.comment.created",
        "confluence.comment.updated",
        "confluence.comment.removed",
        "confluence.space.created",
        "confluence.space.updated",
        "confluence.space.removed",
      ],
    },
    { domain: "tables", action: "read", qualifier: "_self" },
    { domain: "tables", action: "write", qualifier: "_self" },
    { domain: "tables", action: "schema", qualifier: "_self" },
    { domain: "egress", action: "authenticated_send", qualifier: ["confluence-api"] },
  ],
  // The connected Atlassian account (OAuth 2.0 3LO). The platform holds the credential and signs the send; the extension never sees it.
  // The only destination is api.atlassian.com. The scopes are what the calls need: pages and spaces (granular v2 scopes),
  // user lookup (the email of a page's editor), content search, and offline_access for the refresh token.
  requires: [
    {
      role: "confluence-api",
      shape: "oauth2_authorization_code",
      credential_source: "install",
      issuer: "atlassian",
      destination_hosts: ["api.atlassian.com"],
      oauth: {
        provider: "atlassian",
        scopes: [
          "offline_access",
          "read:page:confluence",
          "write:page:confluence",
          "delete:page:confluence",
          "read:space:confluence",
          "write:space:confluence",
          "read:user:confluence",
          "search:confluence",
        ],
      },
    },
  ],
  install_config: INSTALL_CONFIG as unknown as NonNullable<Manifest["install_config"]>,
  // Reads need an editor, writes an admin: the page text and the search results can hold what the project's policies restrict.
  external_endpoints: [
    { method: "GET", path: "/pages", auth: "operator-jwt", min_role: "PROJECT_EDITOR", description: "List pages, filtered by space id, title or status, with a cursor." },
    { method: "GET", path: "/pages/:pageId", auth: "operator-jwt", min_role: "PROJECT_EDITOR", description: "Read one page; bodyFormat=storage|atlas_doc_format returns its body." },
    { method: "POST", path: "/pages", auth: "operator-jwt", min_role: "PROJECT_ADMIN", description: "Create a page in a space, optionally under a parent page." },
    { method: "PUT", path: "/pages/:pageId", auth: "operator-jwt", min_role: "PROJECT_ADMIN", description: "Update a page's title and body; versionNumber is the current version plus one." },
    { method: "DELETE", path: "/pages/:pageId", auth: "operator-jwt", min_role: "PROJECT_ADMIN", description: "Move a page to the trash. No purge and no draft delete." },
    { method: "GET", path: "/search", auth: "operator-jwt", min_role: "PROJECT_EDITOR", description: "Search Confluence content with a CQL query (cql, limit, start)." },
    { method: "GET", path: "/spaces", auth: "operator-jwt", min_role: "PROJECT_EDITOR", description: "List spaces, optionally by key, with a cursor." },
    { method: "GET", path: "/spaces/:spaceId", auth: "operator-jwt", min_role: "PROJECT_EDITOR", description: "Read one space by id." },
    { method: "POST", path: "/spaces", auth: "operator-jwt", min_role: "PROJECT_ADMIN", description: "Create a space with a name, a key and an optional description." },
    { method: "PUT", path: "/space-keys/:spaceKey", auth: "operator-jwt", min_role: "PROJECT_ADMIN", description: "Change a space's name or description." },
  ] satisfies readonly ExternalEndpointDeclaration[],
  surfaces: {
    console: null,
    // `function` names the sandbox function that hosts the verified webhook frame and the operator routes.
    runtime_api: { spec: "./openapi.yaml", function: "host" },
    background_logic: {
      runtime_tier: "wasm",
      functions: [
        {
          name: "host",
          runtime: "bun",
          tier: "sandbox",
          entry_point: "function/main.ts",
          description: "Hosts the verified Confluence webhook frame and the page, search and space routes; stateless, writes confluence_* tables.",
        },
      ],
    },
  },
  schema: {
    tables: [
      "confluence_events",
      "confluence_spaces",
      "confluence_pages",
      "confluence_page_people",
      "confluence_page_versions",
      "confluence_page_bodies",
      "confluence_comments",
    ],
    migrations: "./migrations/",
  },
  // Personal data, one entry per table. An Atlassian account id is never a subject or a stored value: a person is
  // stored as the email Confluence returned (trimmed and lower-cased), or as null when none came back.
  personal_data: [
    {
      table: "confluence_events",
      no_personal_data: true,
      reviewed_columns: [{ name: "payload", reason: "ledgerPayload keeps the entity kind, page id, comment id, space key, version and timestamp only; no person, title or text" }],
    },
    { table: "confluence_spaces", no_personal_data: true },
    { table: "confluence_pages", no_personal_data: true },
    {
      table: "confluence_page_people",
      subject_kind: "contact",
      subject_column: "email",
      columns: [{ name: "email", class: "contact" }],
    },
    {
      table: "confluence_page_versions",
      subject_kind: "contact",
      subject_column: "editor_email",
      columns: [{ name: "editor_email", class: "contact" }],
    },
    {
      table: "confluence_page_bodies",
      subject_kind: "contact",
      subject_column: "author_email",
      columns: [
        { name: "author_email", class: "contact" },
        { name: "body", class: "content" },
      ],
    },
    {
      table: "confluence_comments",
      subject_kind: "contact",
      subject_column: "author_email",
      columns: [{ name: "author_email", class: "contact" }],
    },
  ],
  // No pricing block: this connector is free. A flat_rate must be greater than zero, so no $0 entry is declared.
  attribution: {
    built_by: "kilimanjaro",
  },
  listing: {
    documentation_url: "https://github.com/k9o-community/k9o-confluence/docs/",
    tagline: "Confluence pages and comments in your tables.",
    summary: "Confluence page, comment and space events recorded in your project tables, with page, search and space calls.",
    description: `**Confluence for K9O.** Pages and spaces stay in Confluence. This extension records what happens to them in the project's own tables and lets a project read, search and write Confluence through one connected Atlassian account.

**Inbound.** An Atlassian Connect app delivers page, comment and space events. The platform gateway verifies each delivery's signed token (\`Authorization: JWT\`: signature, \`qsh\` over method, path and query, \`iss\` and expiry) against the app's shared secret, which you enter for the \`/confluence\` path, before the extension sees it. The extension never touches the token. It records the event in \`confluence_events\` (ids and event names only) and upserts \`confluence_pages\`, \`confluence_comments\` or \`confluence_spaces\`. Each page version a delivery reports is kept in \`confluence_page_versions\`, attributed to the editor's email when Confluence returns one.

**Page bodies.** Off by default. With the \`capture_page_bodies\` setting on, a Confluence site set and Confluence connected, each page event also fetches the page body (storage format) into \`confluence_page_bodies\`. A body is stored only if it is that page's and no older than the delivered version.

**Outbound.** Operator routes list, read, create, update and trash pages, search content with CQL, and list, read, create and rename spaces. Reads need the editor role and writes the admin role. Calls use Atlassian OAuth 2.0 (3LO); the platform holds the access and refresh tokens and sends to api.atlassian.com only.

**Access.** Editors and admins act with the connected account's access. With bodies on, every page the connected account can read, restricted spaces included, is copied into project tables.

**Limits.** Confluence Cloud only. A delivery carries Atlassian account ids and no email: the extension looks the email up with the connected account and stores no account id; where Atlassian hides an address, the person is stored as empty. Deletes are not removed from the tables: a trashed or removed page is marked and its rows stay.`,
    categories_secondary: ["knowledge-base", "documentation", "atlassian"],
    keywords: ["confluence", "atlassian", "wiki", "pages", "knowledge-base", "audit"],
  },
};
