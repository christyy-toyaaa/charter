#!/bin/bash
# Test for charter-usage-check.sh delivery: an event whose alert reaches no
# channel must not be marked seen — the next run retries it. Once delivered
# (log-only mode counts: no channel configured), it is recorded once.
#   bash deploy/ops/charter-usage-check.test.sh      (needs bash 4+, python3, curl)
set -uo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
T="$(mktemp -d)"; trap 'rm -rf "$T"' EXIT
mkdir -p "$T/data" "$T/state"
fails=0
check() { if [ "$2" = "$3" ]; then echo "PASS $1"; else echo "FAIL $1: wanted [$3] got [$2]"; fails=1; fi; }

echo '[{"leaseId":"lease123456","payer":"0x1111111111111111111111111111111111111111","createdAt":1,"offer":{"id":"home1"},"ticksPaidByRenter":1}]' > "$T/data/door-ledger.json"
echo '{"leases":[],"renewed":[],"pitches":[],"decided":[],"residents":[],"claims":[]}' > "$T/state/usage-seen.json"
run() { CHARTER_OPS_ENV=/nonexistent CHARTER_OPS_STATE="$T/state" CHARTER_DOOR_DATA="$T/data" "$@" bash "$here/charter-usage-check.sh" --alert 2>/dev/null; }
events() { grep -c 'usage EVENT' "$T/state/alerts.log" 2>/dev/null || echo 0; }

# 1. Unreachable ntfy: run fails, seen file untouched, next run retries.
run env NTFY_URL=http://127.0.0.1:9/topic; check "exit 1 when no channel delivers" "$?" 1
check "lease not marked seen" "$(grep -c lease123456 "$T/state/usage-seen.json")" 0
run env NTFY_URL=http://127.0.0.1:9/topic; check "retry also exit 1" "$?" 1
check "event attempted twice" "$(events)" 2

# 2. No channel configured (log-only): delivered, recorded once, not repeated.
run env -u NTFY_URL; check "exit 0 in log-only mode" "$?" 0
check "lease marked seen" "$(grep -c lease123456 "$T/state/usage-seen.json")" 1
out=$(run env -u NTFY_URL); check "next run nothing new" "$(grep -c 'nothing new' <<<"$out")" 1
check "event not sent again" "$(events)" 3

echo
if [ "$fails" = 0 ]; then echo "ok"; else echo "FAILED"; exit 1; fi
