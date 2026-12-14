#!/usr/bin/env bash
# Sends a plain-text alert email through Resend.
#
#   scripts/send-alert.sh "<subject>" <body-file>
#
# The body travels as a file, never on a command line, because it can carry
# text from model or provider error messages. Reads two secrets from the
# environment: RESEND_API_KEY (a sending-only key) and ALERT_EMAIL_TO, plus
# an optional ALERT_EMAIL_FROM. Either secret
# missing is a warning, not a failure: the calling step decides whether the
# run goes red, so a missing mail setup never hides the outage itself.
set -euo pipefail

subject="$1"
body_file="$2"

# The sender is not a secret: the address on the maintainer's verified Resend
# domain is the default, and ALERT_EMAIL_FROM overrides it.
ALERT_EMAIL_FROM="${ALERT_EMAIL_FROM:-More Eyes <alerts@numstack.net>}"

if [ -z "${RESEND_API_KEY:-}" ] || [ -z "${ALERT_EMAIL_TO:-}" ]; then
  echo "::warning::Alert email not sent: set RESEND_API_KEY and ALERT_EMAIL_TO as repository secrets."
  exit 0
fi

payload=$(jq -n \
  --arg from "$ALERT_EMAIL_FROM" \
  --arg to "$ALERT_EMAIL_TO" \
  --arg subject "$subject" \
  --rawfile text "$body_file" \
  '{from: $from, to: [$to], subject: $subject, text: $text}')

status=$(curl -sS -o resend-response.json -w '%{http_code}' \
  -X POST https://api.resend.com/emails \
  -H "Authorization: Bearer ${RESEND_API_KEY}" \
  -H "Content-Type: application/json" \
  --data "$payload") || status="000"

if [ "$status" = "200" ]; then
  echo "Alert email sent."
else
  echo "::warning::Alert email failed with HTTP ${status}. Response saved in resend-response.json."
fi
