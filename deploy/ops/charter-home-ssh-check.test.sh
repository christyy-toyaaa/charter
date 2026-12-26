#!/bin/bash
# Test for charter-home-ssh-check.sh against a temp ledger, a canned local door and a banner responder.
#   bash deploy/ops/charter-home-ssh-check.test.sh      (needs bash 4+, python3, jq, nc with -N: run on Linux)
set -uo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
T="$(mktemp -d)"; trap 'kill $(jobs -p) 2>/dev/null; rm -rf "$T"' EXIT
mkdir -p "$T/data" "$T/state" "$T/www/v1/leases"
OKP=22871; DEADP=22872; WEBP=22873
now=$(( $(date +%s) * 1000 ))
off='{"intervalSeconds":30,"firstTickGraceSeconds":10}'
cat > "$T/data/door-ledger.json" <<J
[
 {"leaseId":"L-ok","createdAt":$now,"offer":$off,"offerId":"o","stopped":false,"ticksPaidToHost":5},
 {"leaseId":"L-dead","createdAt":$now,"offer":$off,"offerId":"o","stopped":false,"ticksPaidToHost":5},
 {"leaseId":"L-job","createdAt":$now,"offer":$off,"offerId":"o","stopped":false,"ticksPaidToHost":5},
 {"leaseId":"L-stopped","createdAt":$now,"offer":$off,"offerId":"o","stopped":true,"ticksPaidToHost":5},
 {"leaseId":"L-late","createdAt":$now,"offer":$off,"offerId":"o","stopped":false,"ticksPaidToHost":5},
 {"leaseId":"L-null","createdAt":$now,"offer":$off,"offerId":"o","stopped":false,"ticksPaidToHost":5},
 {"leaseId":"L-nojob","createdAt":$now,"offer":$off,"offerId":"o","stopped":false,"ticksPaidToHost":5},
 {"leaseId":"L-any","createdAt":$now,"offer":$off,"offerId":"o","stopped":false,"ticksPaidToHost":5},
 {"leaseId":"L-badhost","createdAt":$now,"offer":$off,"offerId":"o","stopped":false,"ticksPaidToHost":5},
 {"leaseId":"L-badport","createdAt":$now,"offer":$off,"offerId":"o","stopped":false,"ticksPaidToHost":5},
 {"leaseId":"L-badhid","createdAt":$now,"offer":$off,"offerId":"o","stopped":false,"ticksPaidToHost":5},
 {"leaseId":"L-poison","createdAt":$now,"offer":$off,"offerId":"o","stopped":false,"ticksPaidToHost":5},
 {"leaseId":"L-dashhid","createdAt":$now,"offer":$off,"offerId":"o","stopped":false,"ticksPaidToHost":5},
 {"leaseId":"L-zeroport","createdAt":$now,"offer":$off,"offerId":"o","stopped":false,"ticksPaidToHost":5},
 {"leaseId":"L-extra","createdAt":$now,"offer":$off,"offerId":"o","stopped":false,"ticksPaidToHost":5},
 {"leaseId":"../../escape-lease","createdAt":$now,"offer":$off,"offerId":"o","stopped":false,"ticksPaidToHost":5},
 {"leaseId":"L-old","createdAt":1000,"offer":$off,"offerId":"o","stopped":false,"ticksPaidToHost":5}
]
J
echo "{\"lease\":{\"id\":\"L-ok\",\"homeId\":\"h-ok\",\"job\":{\"image\":\"charter-home\"},\"access\":{\"ssh\":{\"host\":\"127.0.0.1\",\"port\":$OKP,\"user\":\"u\"}}}}" > "$T/www/v1/leases/L-ok"
echo "{\"lease\":{\"id\":\"L-dead\",\"homeId\":\"h-dead\",\"job\":{\"image\":\"charter-hermes\"},\"access\":{\"ssh\":{\"host\":\"127.0.0.1\",\"port\":$DEADP,\"user\":\"u\"}}}}" > "$T/www/v1/leases/L-dead"
echo '{"lease":{"id":"L-job","job":{"image":"alpine"}}}' > "$T/www/v1/leases/L-job"
echo '{"lease":{"id":"L-late","homeId":"h-late","job":{"image":"charter-home"}}}' > "$T/www/v1/leases/L-late"
echo '{"lease":null}' > "$T/www/v1/leases/L-null"
echo '{"lease":{"id":"L-nojob"}}' > "$T/www/v1/leases/L-nojob"
echo '{"lease":{"id":"L-any","homeId":"h-any","job":{"image":"charter-home"},"access":{"ssh":{"host":"abcdef.anyone","port":22}}}}' > "$T/www/v1/leases/L-any"
echo "{\"lease\":{\"id\":\"L-badhost\",\"homeId\":\"h-badhost\",\"job\":{\"image\":\"charter-home\"},\"access\":{\"ssh\":{\"host\":\"-oProxyCommand=touch\",\"port\":$OKP}}}}" > "$T/www/v1/leases/L-badhost"
echo '{"lease":{"id":"L-badport","homeId":"h-badport","job":{"image":"charter-home"},"access":{"ssh":{"host":"127.0.0.1","port":99999}}}}' > "$T/www/v1/leases/L-badport"
echo "{\"lease\":{\"id\":\"L-badhid\",\"homeId\":\"../escape\",\"job\":{\"image\":\"charter-home\"},\"access\":{\"ssh\":{\"host\":\"127.0.0.1\",\"port\":$OKP}}}}" > "$T/www/v1/leases/L-badhid"
echo 'home ../poison 127.0.0.1 22' > "$T/state/home-ssh-L-poison.cache"
echo "{\"lease\":{\"id\":\"L-dashhid\",\"homeId\":\"-h-dash\",\"job\":{\"image\":\"charter-home\"},\"access\":{\"ssh\":{\"host\":\"127.0.0.1\",\"port\":$OKP}}}}" > "$T/www/v1/leases/L-dashhid"
echo '{"lease":{"id":"L-zeroport","homeId":"h-zeroport","job":{"image":"charter-home"},"access":{"ssh":{"host":"127.0.0.1","port":"00022"}}}}' > "$T/www/v1/leases/L-zeroport"
echo "home h-extra 127.0.0.1 $OKP extra" > "$T/state/home-ssh-L-extra.cache"
(cd "$T/www" && exec python3 -m http.server $WEBP --bind 127.0.0.1 >/dev/null 2>&1) &
python3 - $OKP <<'PY' &
import socket,sys
s=socket.socket(); s.setsockopt(socket.SOL_SOCKET,socket.SO_REUSEADDR,1); s.bind(("127.0.0.1",int(sys.argv[1]))); s.listen(5)
while True:
    c,_=s.accept(); c.sendall(b"SSH-2.0-test\r\n"); c.close()
PY
sleep 1
run() { CHARTER_OPS_ENV=/nonexistent CHARTER_DOOR_DATA="${DATA_DIR:-$T/data}" CHARTER_DOOR_URL="http://127.0.0.1:$WEBP" CHARTER_OPS_STATE="${STATE_DIR:-$T/state}" "$here/charter-home-ssh-check.sh" "$@"; }
fail=0; expect() { if grep -q "$1" <<<"$2"; then echo "PASS $1"; else echo "FAIL missing: $1"; echo "$2"; fail=1; fi; }
out=$(run); echo "$out"
expect '^ok h-ok 127.0.0.1:'"$OKP" "$out"
expect '^miss h-dead 127.0.0.1:'"$DEADP"' (1 in a row)' "$out"
if grep -q 'L-stopped\|L-old\|h-job' <<<"$out"; then echo "FAIL stopped/expired/non-home listed"; fail=1; else echo "PASS only live homes listed"; fi
[ "$(cat "$T/state/home-ssh-L-job.cache")" = nothome ] && echo "PASS non-home cached" || { echo "FAIL non-home not cached"; fail=1; }
[ -e "$T/state/home-ssh-L-nojob.cache" ] && { echo "FAIL no-homeId-no-job lease cached"; fail=1; } || echo "PASS no homeId and no job: not cached"
expect '^skip L-nojob' "$out"
[ "$(cat "$T/state/home-ssh-L-any.cache")" = "onion h-any" ] && echo "PASS .anyone host cached as onion" || { echo "FAIL onion cache"; fail=1; }
expect '^skip h-any: onion-only' "$out"
# a door answer whose homeId, host or port is not a plain token is never cached as a home line or probed:
# a bad address with a good homeId counts as no address, a bad homeId is skipped outright
expect '^miss h-badhost no address' "$out"
expect '^miss h-badport no address' "$out"
expect '^skip L-badhid' "$out"
for bad in L-badhost L-badport L-badhid; do
  [ -e "$T/state/home-ssh-$bad.cache" ] && { echo "FAIL $bad cached"; fail=1; } || echo "PASS $bad not cached"
done
if grep -q '\.\./escape\|\.\./poison\|oProxyCommand' <<<"$out"; then echo "FAIL an unvalidated field was used: $out"; fail=1; else echo "PASS no unvalidated field probed or named"; fi
[ -e "$T/state/home-ssh-L-poison.cache" ] && { echo "FAIL poisoned cache kept"; fail=1; } || echo "PASS poisoned cache dropped, not probed"
# the ledger's own leaseId is checked before it names a state file or a door URL, a leading-dash
# homeId and a leading-zero port are no address, and a cache line with a surplus field is dropped
expect '^skip: a leaseId in the ledger is not a plain token' "$out"
expect '^skip L-dashhid' "$out"
expect '^miss h-zeroport no address' "$out"
for bad in L-dashhid L-zeroport L-extra; do
  [ -e "$T/state/home-ssh-$bad.cache" ] && { echo "FAIL $bad cached"; fail=1; } || echo "PASS $bad not cached"
done
[ -e "$T/escape-lease.cache" ] && { echo "FAIL hostile leaseId wrote outside the state dir"; fail=1; } || echo "PASS hostile leaseId wrote nothing"
# an address-less home answer and a null lease are not cached; the home is probed once it has an address
[ -e "$T/state/home-ssh-L-late.cache" ] && { echo "FAIL address-less home cached"; fail=1; } || echo "PASS address-less home not cached, not probed"
[ -e "$T/state/home-ssh-L-null.cache" ] && { echo "FAIL null lease cached"; fail=1; } || echo "PASS null lease not cached"
echo "{\"lease\":{\"id\":\"L-late\",\"homeId\":\"h-late\",\"job\":{\"image\":\"charter-home\"},\"access\":{\"ssh\":{\"host\":\"127.0.0.1\",\"port\":$OKP,\"user\":\"u\"}}}}" > "$T/www/v1/leases/L-late"
out=$(run); expect '^ok h-late 127.0.0.1:'"$OKP" "$out"
[ -e "$T/state/home-ssh-L-late.cache" ] && [ ! -e "$T/state/home-ssh-L-null.cache" ] && echo "PASS late address cached, null still not" || { echo "FAIL late/null cache"; fail=1; }
# R8: an address-less home misses, 3 in a row alerts with the no-address detail, then it gains an address and recovers
mkdir -p "$T/d2" "$T/s2"
echo "[{\"leaseId\":\"L-na\",\"createdAt\":$now,\"offer\":$off,\"offerId\":\"o\",\"stopped\":false,\"ticksPaidToHost\":5}]" > "$T/d2/door-ledger.json"
echo '{"lease":{"id":"L-na","homeId":"h-na","job":{"image":"charter-home"}}}' > "$T/www/v1/leases/L-na"
for i in 1 2 3; do out=$(DATA_DIR="$T/d2" STATE_DIR="$T/s2" run --alert); done
expect '^miss h-na no address (3 in a row)' "$out"
[ "$(cat "$T/s2/home-ssh-h-na.state" 2>/dev/null)" = fail ] && grep -q 'no address has been published' "$T/s2/alerts.log" && echo "PASS address-less home alerts after 3 misses" || { echo "FAIL address-less alert"; fail=1; }
[ -e "$T/s2/home-ssh-L-na.cache" ] && { echo "FAIL address-less home cached"; fail=1; }
echo "{\"lease\":{\"id\":\"L-na\",\"homeId\":\"h-na\",\"job\":{\"image\":\"charter-home\"},\"access\":{\"ssh\":{\"host\":\"127.0.0.1\",\"port\":$OKP,\"user\":\"u\"}}}}" > "$T/www/v1/leases/L-na"
DATA_DIR="$T/d2" STATE_DIR="$T/s2" run --alert >/dev/null
[ "$(cat "$T/s2/home-ssh-h-na.state")" = ok ] && grep -q RECOVERED "$T/s2/alerts.log" && echo "PASS recovered once it has an address" || { echo "FAIL no recovery"; fail=1; }
# sleep: a home asleep is no miss however long, one whose wake failed is, one that slept outlives its awake hours, and
# a lease that closed drops its alert at once and is not asked about again
mkdir -p "$T/d3" "$T/s3"
lease() { echo "{\"lease\":{\"id\":\"$1\",\"homeId\":\"h-$1\",\"state\":\"$2\",\"job\":{\"image\":\"charter-home\"},$3\"access\":{\"ssh\":{\"host\":\"127.0.0.1\",\"port\":$4,\"user\":\"u\"}}}}" > "$T/www/v1/leases/$1"; }
row() { echo "{\"leaseId\":\"$1\",\"createdAt\":$2,\"offer\":$off,\"offerId\":\"o\",\"stopped\":false,\"slept\":true,\"ticksPaidToHost\":$3}"; }
lease S-asleep running '"sleep":{"phase":"asleep","wakeAt":1},' $DEADP
lease S-stuck running '"sleep":{"phase":"asleep","wakeError":"boot_failed","failures":2},' $DEADP
lease S-late running '' $DEADP
lease S-shut running '' $DEADP
echo "[$(row S-asleep $now 5),$(row S-stuck $now 5),$(row S-late $((now - 600000)) 5),$(row S-shut $now 5),$(row S-gone $((now - 3600000)) 5)]" > "$T/d3/door-ledger.json"
for i in 1 2 3 4; do out=$(DATA_DIR="$T/d3" STATE_DIR="$T/s3" run --alert); done
expect '^skip h-S-asleep: asleep' "$out"
[ -e "$T/s3/home-ssh-h-S-asleep.state" ] && { echo "FAIL a sleeping home alerted"; fail=1; } || echo "PASS a sleeping home never alerts"
[ "$(cat "$T/s3/home-ssh-h-S-stuck.state" 2>/dev/null)" = fail ] && grep -q 'could not wake it (boot_failed)' "$T/s3/alerts.log" && echo "PASS a wake that fails alerts" || { echo "FAIL wake failure not alerted"; fail=1; }
expect '^miss h-S-late .*(4 in a row)' "$out"
if grep -q S-gone <<<"$out"; then echo "FAIL a lease past 12 times its hours listed"; fail=1; else echo "PASS a lease past 12 times its hours is not listed"; fi
[ "$(cat "$T/s3/home-ssh-h-S-shut.state")" = fail ] || { echo "FAIL S-shut did not alert first"; fail=1; }
lease S-shut closed '' $DEADP
out=$(DATA_DIR="$T/d3" STATE_DIR="$T/s3" run --alert); expect '^skip h-S-shut: lease S-shut is over' "$out"
[ ! -e "$T/s3/home-ssh-h-S-shut.state" ] && ! grep -q 'RECOVERED.*S-shut\|S-shut.*RECOVERED' "$T/s3/alerts.log" && echo "PASS a closed lease clears its alert quietly" || { echo "FAIL closed lease"; fail=1; }
out=$(DATA_DIR="$T/d3" STATE_DIR="$T/s3" run --alert); if grep -q S-shut <<<"$out"; then echo "FAIL a lease that is over was looked at again"; fail=1; else echo "PASS a lease that is over is left alone"; fi
# second run must not GET again: kill the door; cached answers still work
kill %1 2>/dev/null; sleep 0.5
out=$(run); expect '(3 in a row)' "$out"; expect '^ok h-ok' "$out"
# alerts: third miss alerts, a recovery after is one ok
run --alert >/dev/null
[ "$(cat "$T/state/home-ssh-h-dead.state" 2>/dev/null)" = fail ] && echo "PASS fail alert state after 3 misses" || { echo "FAIL no fail state"; fail=1; }
[ -e "$T/state/home-ssh-h-ok.state" ] && [ "$(cat "$T/state/home-ssh-h-ok.state")" = ok ] && echo "PASS ok state" || { echo "FAIL ok state"; fail=1; }
# the dead lease ends: its state is dropped
jq 'map(select(.leaseId != "L-dead"))' "$T/data/door-ledger.json" > "$T/l" && mv "$T/l" "$T/data/door-ledger.json"
run >/dev/null
ls "$T"/state/home-ssh-h-dead.state "$T"/state/home-ssh-L-dead.* >/dev/null 2>&1 && { echo "FAIL state of a finished lease kept"; fail=1; } || echo "PASS state dropped"
exit $fail
