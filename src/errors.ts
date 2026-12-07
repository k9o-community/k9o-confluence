/**
 * CONFLUENCE_* error codes: extension-domain codes returned by the operator routes. K9O_* platform codes are emitted
 * by the gateway and are passed through unchanged inside the `details` of an upstream failure.
 */
export const ConfluenceErrorCode = {
  /** The install has no usable Confluence credential: nobody has connected Confluence, or the grant was revoked. */
  CONFLUENCE_NOT_CONNECTED: "CONFLUENCE_NOT_CONNECTED",
  /** The platform's credential store could not be used for this send; a later call can succeed. */
  CONFLUENCE_CREDENTIAL_UNAVAILABLE: "CONFLUENCE_CREDENTIAL_UNAVAILABLE",
  /** More than one Atlassian site is reachable with the credential and no `cloud_id` install setting names one. */
  CONFLUENCE_SITE_AMBIGUOUS: "CONFLUENCE_SITE_AMBIGUOUS",
  /** No Atlassian site reachable with the credential carries Confluence scopes. */
  CONFLUENCE_SITE_NOT_FOUND: "CONFLUENCE_SITE_NOT_FOUND",
  /** The request is malformed; nothing was sent. */
  CONFLUENCE_INVALID_REQUEST: "CONFLUENCE_INVALID_REQUEST",
  /** Confluence answered 404. */
  CONFLUENCE_NOT_FOUND: "CONFLUENCE_NOT_FOUND",
  /** Confluence answered 401 or 403: the connected account or the granted scopes do not allow the call. */
  CONFLUENCE_FORBIDDEN: "CONFLUENCE_FORBIDDEN",
  /** Confluence answered 409: a stale page version, or a duplicate title or space key. */
  CONFLUENCE_CONFLICT: "CONFLUENCE_CONFLICT",
  /** Atlassian rate limit reached; `retryAfterSeconds` carries Retry-After when it sent one. */
  CONFLUENCE_RATE_LIMITED: "CONFLUENCE_RATE_LIMITED",
  /** Confluence answered 5xx, or an answer this extension cannot read. */
  CONFLUENCE_UPSTREAM_ERROR: "CONFLUENCE_UPSTREAM_ERROR",
} as const;

export type ConfluenceErrorCode = (typeof ConfluenceErrorCode)[keyof typeof ConfluenceErrorCode];

/** HTTP status each code is returned with by the operator routes. */
export const ConfluenceErrorHttpStatus: Record<ConfluenceErrorCode, number> = {
  CONFLUENCE_NOT_CONNECTED: 409,
  CONFLUENCE_CREDENTIAL_UNAVAILABLE: 503,
  CONFLUENCE_SITE_AMBIGUOUS: 409,
  CONFLUENCE_SITE_NOT_FOUND: 409,
  CONFLUENCE_INVALID_REQUEST: 400,
  CONFLUENCE_NOT_FOUND: 404,
  CONFLUENCE_FORBIDDEN: 403,
  CONFLUENCE_CONFLICT: 409,
  CONFLUENCE_RATE_LIMITED: 429,
  CONFLUENCE_UPSTREAM_ERROR: 502,
};

export class ConfluenceError extends Error {
  constructor(
    readonly code: ConfluenceErrorCode,
    message: string,
    readonly details: Record<string, unknown> = {},
  ) {
    super(message);
    this.name = "ConfluenceError";
  }
}
