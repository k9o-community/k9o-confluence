# Illustrative: shows the shape of the call. Replace the placeholders for your project.

# Search Confluence with a CQL query (PROJECT_EDITOR or above). Set K9O_OPERATOR_TOKEN first.
curl -G "<runtime-api-url>/search" \
  -H "Authorization: Bearer $K9O_OPERATOR_TOKEN" \
  --data-urlencode 'cql=type = page AND space = "<space-key>" AND text ~ "<search-text>"' \
  --data-urlencode "limit=25"
