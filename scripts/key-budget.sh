#!/usr/bin/env bash
# Daily budget check for the OpenRouter key. Asks /api/v1/key (never prints the
# key) and decides whether someone should hear about it:
#   - the key is dead or OpenRouter refused it (any answer but HTTP 200), or
#   - the key has a spending limit and less than WARN_REMAINING_FRACTION of it
#     is left (default 0.2, i.e. 80% used).
# Writes the message to the file named by $1 and exits 2 when an alert is due,
# exits 0 when all is well. A key with no limit is reported but never alerts.
set -uo pipefail
OUT="${1:-key-budget.txt}"
KEY="${OPENROUTER_API_KEY:-}"
WARN="${WARN_REMAINING_FRACTION:-0.2}"
: > "$OUT"

if [ -z "$KEY" ]; then
  echo "More Eyes key check: no OPENROUTER_API_KEY reached this run, so reviews cannot run." | tee "$OUT"
  exit 2
fi

status=$(curl -sS -o key-budget.json -w '%{http_code}' https://openrouter.ai/api/v1/key \
  -H "Authorization: Bearer ${KEY}") || status="000"
if [ "$status" != "200" ]; then
  reason=$(jq -r '.error.message // "no error message"' key-budget.json 2>/dev/null | head -c 200)
  rm -f key-budget.json
  echo "More Eyes key check: OpenRouter answered HTTP ${status} (${reason:-no error message}). Reviews will fail until the key works." | tee "$OUT"
  exit 2
fi

read -r label limit remaining < <(jq -r '[.data.label // "unlabeled", (.data.limit // "none"), (.data.limit_remaining // "none")] | @tsv' key-budget.json)
rm -f key-budget.json
echo "Key ${label}: limit ${limit}, remaining ${remaining}"

if [ "$limit" = "none" ] || [ "$remaining" = "none" ]; then
  echo "No spending limit on this key; nothing to warn about."
  exit 0
fi

if awk -v r="$remaining" -v l="$limit" -v w="$WARN" 'BEGIN { exit !(l > 0 && r < l * w) }'; then
  used=$(awk -v r="$remaining" -v l="$limit" 'BEGIN { printf "%.0f", (1 - r / l) * 100 }')
  {
    printf 'The More Eyes OpenRouter key has $%.2f left of its $%.2f limit (%s%% used).\n' "$remaining" "$limit" "$used"
    echo "When it reaches \$0, every review shows \"Not reviewed\" until the limit resets or is raised."
    echo "Key label: ${label}"
  } | tee "$OUT"
  exit 2
fi
echo "Budget fine."
exit 0
