#!/usr/bin/env bash
# Says which OpenRouter key a workflow is really using, without printing it.
# Asks OpenRouter's /api/v1/key endpoint, which returns the key's label,
# spend limit and usage for a live key and an error for a dead one. Prints
# only those, plus the key's length and whether it holds whitespace, which is
# the usual sign of a copy-paste slip. Never fails the run.
set -uo pipefail
KEY="${OPENROUTER_API_KEY:-}"
if [ -z "$KEY" ]; then
  echo "Key check: no OPENROUTER_API_KEY reached this run."
  exit 0
fi
case "$KEY" in
  *[[:space:]]*) echo "Key check: WARNING the key contains a space or line break." ;;
esac
echo "Key check: length ${#KEY}"
status=$(curl -sS -o key-check.json -w '%{http_code}' https://openrouter.ai/api/v1/key \
  -H "Authorization: Bearer ${KEY}") || status="000"
echo "Key check: OpenRouter answered HTTP ${status}"
if [ "$status" = "200" ]; then
  jq -c '{label: .data.label, limit: .data.limit, usage: .data.usage, limit_remaining: .data.limit_remaining}' key-check.json
else
  jq -r '.error.message // "no error message"' key-check.json 2>/dev/null | head -c 200 || true
  echo
fi
rm -f key-check.json
