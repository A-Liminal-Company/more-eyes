#!/usr/bin/env bash
# Daily budget check for the OpenRouter key. Asks /api/v1/key (never prints the
# key) and decides whether someone should hear about it:
#   - the key is dead or OpenRouter refused it (any answer but HTTP 200),
#   - the answer can't be read, or
#   - the key has a spending limit and less than WARN_REMAINING_FRACTION of it
#     is left (default 0.2, i.e. 80% used).
# Writes the message to the file named by $1 and exits 2 when an alert is due,
# exits 0 when all is well. Fails toward alerting: anything it can't make sense
# of is an alert. A key with no limit is reported but never alerts.
set -uo pipefail
OUT="${1:-key-budget.txt}"
KEY="${OPENROUTER_API_KEY:-}"
WARN="${WARN_REMAINING_FRACTION:-0.2}"
NUM='^[0-9]+([.][0-9]+)?([eE][-+]?[0-9]+)?$'
: > "$OUT"

alert() {
  printf '%s\n' "$@" | tee "$OUT"
  exit 2
}

[ -n "$KEY" ] || alert "More Eyes key check: no OPENROUTER_API_KEY reached this run, so reviews cannot run."
command -v jq >/dev/null || alert "More Eyes key check: jq is not installed, so the key could not be checked."

body=$(curl -sS --max-time 30 -w '\n%{http_code}' https://openrouter.ai/api/v1/key \
  -H "Authorization: Bearer ${KEY}") || body=$'\n000'
status="${body##*$'\n'}"
body="${body%$'\n'*}"

if [ "$status" != "200" ]; then
  reason=$(printf '%s' "$body" | jq -r '.error.message // "no error message"' 2>/dev/null | head -c 200)
  alert "More Eyes key check: OpenRouter answered HTTP ${status} (${reason:-no error message}). Reviews will fail until the key works."
fi

# One field per call: a label with spaces must not shift the numbers.
label=$(printf '%s' "$body" | jq -r '.data.label // "unlabeled"' 2>/dev/null) || label="unlabeled"
limit=$(printf '%s' "$body" | jq -r 'if .data.limit == null then "none" else .data.limit end' 2>/dev/null) || limit=""
remaining=$(printf '%s' "$body" | jq -r 'if .data.limit_remaining == null then "none" else .data.limit_remaining end' 2>/dev/null) || remaining=""
echo "Key ${label}: limit ${limit}, remaining ${remaining}"

if [ "$limit" = "none" ]; then
  echo "No spending limit on this key; nothing to warn about."
  exit 0
fi
[[ "$limit" =~ $NUM && "$remaining" =~ $NUM ]] ||
  alert "More Eyes key check: OpenRouter's answer had no readable limit (limit '${limit}', remaining '${remaining}')."

if awk -v r="$remaining" -v l="$limit" -v w="$WARN" 'BEGIN { exit !(l > 0 && r < l * w) }'; then
  used=$(awk -v r="$remaining" -v l="$limit" 'BEGIN { printf "%.0f", (1 - r / l) * 100 }')
  alert \
    "$(printf 'The More Eyes OpenRouter key has $%.2f left of its $%.2f limit (%s%% used).' "$remaining" "$limit" "$used")" \
    "When it reaches \$0, every review shows \"Not reviewed\" until the limit resets or is raised." \
    "Key label: ${label}"
fi
echo "Budget fine."
exit 0
