# Illustrative: shows the shape of the call. Replace the placeholders for your project.

# Read the page and note version.number (PROJECT_EDITOR), then write the next version (PROJECT_ADMIN).
curl "<runtime-api-url>/pages/<page-id>" \
  -H "Authorization: Bearer $K9O_OPERATOR_TOKEN"

# A page edited in between answers CONFLUENCE_CONFLICT: read again and retry.
curl -X PUT "<runtime-api-url>/pages/<page-id>" \
  -H "Authorization: Bearer $K9O_OPERATOR_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"title": "<title>", "body": "<p>Redacted by the audit team.</p>", "versionNumber": <next-version-number>, "message": "Redaction"}'
