/**
 * k9o-confluence — public surface. Re-exports only: the webhook ingest, the Confluence client and the operator route handlers.
 * There is no install, OAuth or token code in this package; the platform owns that flow and attaches the credential.
 */
export { ingestDelivery, clientEnricher, ledgerPayload, MAX_STORED_BODY_CHARS, type Enricher, type IngestResult, type IngestTables } from "./ingest.ts";
export { ConfluenceClient, CONFLUENCE_ROLE, classifyCredentialRefusal, type CredentialSender } from "./outbound.ts";
export { makeHandlers, ROUTE_PAGES, ROUTE_PAGE, ROUTE_SEARCH, ROUTE_SPACES, ROUTE_SPACE, ROUTE_SPACE_BY_KEY } from "./bff.ts";
export { ConfluenceError, ConfluenceErrorCode, ConfluenceErrorHttpStatus } from "./errors.ts";
export { INSTALL_CONFIG, resolveSettings, type ConfluenceSettings } from "./settings.ts";
export { normaliseWebhook, type ConfluenceEventType, type NormalisedEvent } from "./webhook.ts";
