# Illustrative: shows the shape of the call. Replace the placeholders for your project.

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
