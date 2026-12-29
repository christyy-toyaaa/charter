#!/bin/bash
# charter-usage-check: a phone alert when someone outside the project uses Charter.
#
#   charter-usage-check.sh [--alert]
#
# Reads the door's lease ledger and grant log and reports, once each:
#   - a new lease from a wallet not in FIRST_PARTY_PAYERS (with how many leases that wallet has had), never
#     called a renter: paying x402 crawlers open one-hour leases; wallets in PROBE_PAYERS get no message here
#   - such a lease paying its second hour: the renter came back, which a one-tick probe never does (sent for
#     every outside wallet, PROBE_PAYERS included)
#   - a new grant pitch, and the judge's decision on it
#   - a new bounty claim (bounty-claims.jsonl), with the command that shows it in full, or for a recurring
#     bounty its period and the command that checks it
#   - a new listing in the resident directory (residents.json), marked "yours" when its wallet is first party;
#     listing again from the same wallet keeps its listedAt and sends nothing. The first run that knows about
#     residents records the listings already there and sends nothing for them.
# A lease paid by the door's allowance biller (CHARTER_ALLOW_ADDRESS) is judged by the account that approved
# the allowance, read from allowances.jsonl: the biller pays every allowance hour, so its own address says
# nothing about who rents. A biller lease with no such account is left out.
# Seen ids live in $CHARTER_OPS_STATE/usage-seen.json, installed only after every message in the
# batch was delivered: a send that reaches no channel leaves the file untouched, so the next run
# retries instead of dropping the event. The first run records everything already
# there and sends nothing. Without --alert it prints what it would send and changes no state;
# USAGE_SHOW_ALL=1 with no --alert also prints what a first run would hold back (a dry run of everything).
set -uo pipefail
export PATH="/usr/local/bin:/usr/bin:/bin"
here="$(cd "$(dirname "$0")" && pwd)"

ENV_FILE="${CHARTER_OPS_ENV:-/etc/charter-ops/env}"
if [ -r "$ENV_FILE" ]; then
  while IFS= read -r line || [ -n "$line" ]; do
    case "$line" in ''|'#'*) continue ;; esac
    k="${line%%=*}"; v="${line#*=}"
    [ -z "${!k+x}" ] && export "$k=$v"
  done < "$ENV_FILE"
fi
STATE="${CHARTER_OPS_STATE:-/var/lib/charter-ops}"
DATA="${CHARTER_DOOR_DATA:-/root/charter-door/data}"
mkdir -p "$STATE"
alert=0; [ "${1:-}" = --alert ] && alert=1

# Python prints one message per event, separated by a NUL, and saves the seen set only with --alert.
out="$(mktemp)"; seen_new="$STATE/usage-seen.json.new"; trap 'rm -f "$out" "$seen_new"' EXIT
USAGE_ALERT=$alert USAGE_STATE="$STATE/usage-seen.json" USAGE_STATE_NEW="$seen_new" USAGE_DATA="$DATA" USAGE_OUT="$out" \
  USAGE_SHOW_ALL="${USAGE_SHOW_ALL:-0}" FIRST_PARTY_PAYERS="${FIRST_PARTY_PAYERS:-}" PROBE_PAYERS="${PROBE_PAYERS:-}" \
  USAGE_BILLER="${CHARTER_ALLOW_ADDRESS:-}" python3 -I - <<'EOF'
import json, os, sys
alert = os.environ["USAGE_ALERT"] == "1"
state_file = os.environ["USAGE_STATE"]
data = os.environ["USAGE_DATA"]
mine = {a.strip().lower() for a in os.environ["FIRST_PARTY_PAYERS"].split(",") if a.strip()}
probes = {a.strip().lower() for a in os.environ["PROBE_PAYERS"].split(",") if a.strip()}

try:
    leases = json.load(open(os.path.join(data, "door-ledger.json")))
except Exception as e:
    print(f"usage-check: cannot read the ledger: {e}", file=sys.stderr); sys.exit(0)
grants = {}
try:
    for line in open(os.path.join(data, "grants.jsonl")):
        try:
            g = json.loads(line)
            grants[g["grantId"]] = g  # the log appends; the last line for an id is its state
        except Exception:
            pass
except FileNotFoundError:
    pass

# The biller's leases take the payer behind their allowance: the newest allowance for the lease's home made
# before the lease was last paid (the same rule as src/social/sources.ts).
biller = os.environ["USAGE_BILLER"].strip().lower()
by_allowance = {}
if biller:
    by_id = {}
    try:
        for line in open(os.path.join(data, "allowances.jsonl")):
            try:
                a = json.loads(line)
                if a.get("account"): by_id[a["allowanceId"]] = a  # the log appends; the last line is the state now
                else: by_id.pop(a["allowanceId"], None)
            except Exception:
                pass
    except FileNotFoundError:
        pass
    allowances = sorted(by_id.values(), key=lambda a: -a.get("createdAt", 0))
    for l in leases:
        if (l.get("payer") or "").lower() != biller:
            continue
        at = l.get("lastTickAt") or l.get("createdAt", 0)
        hit = next((a for a in allowances if l.get("homeId") and a.get("homeId") == l["homeId"] and a.get("createdAt", 0) <= at), None)
        l["payer"] = str(hit["account"]) if hit else None
        if hit: by_allowance[l["leaseId"]] = True

first = not os.path.exists(state_file)
seen = {"leases": [], "renewed": [], "pitches": [], "decided": [], "residents": [], "claims": []}
residents_known = False
claims_known = False
if not first:
    try:
        loaded = json.load(open(state_file))
        residents_known = "residents" in loaded
        claims_known = "claims" in loaded
        seen.update(loaded)
    except Exception:
        pass
S = {k: set(v) for k, v in seen.items()}

def short(a): return a[:6] + "…" + a[-4:] if a else "unknown"
def kind(l):
    # The ledger records the offer, not the image, so a home and a job look alike here.
    return f"a lease on {str((l.get('offer') or {}).get('id', '?'))}" + (" (monthly allowance)" if l["leaseId"] in by_allowance else "")

out = []
outside = [l for l in leases if (l.get("payer") or "").lower() not in mine and l.get("payer")]
for l in outside:
    lid, payer = l["leaseId"], l["payer"].lower()
    earlier = [x for x in outside if x["payer"].lower() == payer and x["createdAt"] < l["createdAt"]]
    n = len(earlier) + 1
    if lid not in S["leases"]:
        S["leases"].add(lid)
        # Paying x402 crawlers open one-hour leases too, so an open is never called a renter.
        if payer in probes:
            pass  # a known crawler: only a second hour (below) is worth a message
        else:
            nth = "first lease from this wallet" if n == 1 else f"lease number {n} from this wallet"
            if earlier and all(x.get("ticksPaidByRenter", 0) <= 1 for x in earlier):
                nth += ("; its earlier lease paid one hour" if len(earlier) == 1
                        else f"; its {len(earlier)} earlier leases each paid one hour") + " (probe pattern)"
            out.append(f"👀 Charter: an outside wallet opened {kind(l)}\nwallet {short(payer)}, {nth}\nlease {lid[:8]}\n"
                       "Not a renter yet: paying crawlers open one-hour leases. A second hour sends 🟢.")
    if l.get("ticksPaidByRenter", 0) >= 2 and lid not in S["renewed"]:
        S["renewed"].add(lid)
        out.append(f"🟢 Charter: a renter came back, {short(payer)} paid a second hour\n{kind(l)}, lease {lid[:8]}, {l['ticksPaidByRenter']} hours paid so far")

for gid, g in sorted(grants.items(), key=lambda kv: kv[1].get("createdAt", 0)):
    name = str(g.get("name", ""))[:80]
    if gid not in S["pitches"]:
        S["pitches"].add(gid)
        out.append(f"📝 Charter: new grant pitch from \"{name}\"\ngrant {gid[:8]}")
    if g.get("state") not in ("queued", None) and gid not in S["decided"]:
        S["decided"].add(gid)
        verdict = "❌ declined" if g.get("state") == "declined" else "✅ approved"
        lines = [f"{verdict}: grant pitch from \"{name}\"", str(g.get("summary") or "")[:200], str(g.get("reason") or "")[:280]]
        out.append("\n".join(x for x in lines if x))

try:
    listings = json.load(open(os.path.join(data, "residents.json")))
except FileNotFoundError:
    listings = []
except Exception as e:
    print(f"usage-check: cannot read residents.json: {e}", file=sys.stderr); listings = []
for r in sorted(listings, key=lambda r: r.get("listedAt", 0)):
    key = f"{r.get('homeId')}:{r.get('listedAt')}"
    if key in S["residents"]:
        continue
    S["residents"].add(key)
    if not residents_known and not first:
        continue  # the first run with this check only records the listings already there
    w = str(r.get("wallet") or "").lower()
    who = "yours (first-party wallet)" if w in mine else "NOT a first-party wallet"
    out.append(f"🏘️ Charter: new resident listed ({r.get('category', '?')})\n{r.get('web', '?')}\nwallet {short(w)}, {who}")

claims = {}
try:
    for line in open(os.path.join(data, "bounty-claims.jsonl")):
        try:
            c = json.loads(line)
            claims[c["claimId"]] = c  # the log appends; the last line for an id is its state
        except Exception:
            pass
except FileNotFoundError:
    pass
for cid, c in sorted(claims.items(), key=lambda kv: kv[1].get("createdAt", 0)):
    if cid in S["claims"]:
        continue
    S["claims"].add(cid)
    if not claims_known and not first:
        continue  # the first run with this check only records the claims already there
    proof = ", ".join(k for k in ("report", "url", "txHash") if c.get(k))
    week = f", period {c['period']}" if isinstance(c.get("period"), int) else ""
    out.append(f"🎯 Charter: bounty claim on {c.get('bountyId', '?')}{week}\nlease {str(c.get('leaseId', ''))[:8]}, pay to {short(str(c.get('payoutWallet') or ''))}, proof: {proof or 'none'}\ncharter-door bounties {'check' if week else 'show'} {cid}")

if first and not (os.environ["USAGE_SHOW_ALL"] == "1" and not alert):
    out = []  # the first run only records what is already there
if alert:
    # Candidate seen set only: the shell installs it once every message was
    # delivered, so a failed send is retried next run, not marked reported.
    json.dump({k: sorted(v) for k, v in S.items()}, open(os.environ["USAGE_STATE_NEW"], "w"))
open(os.environ["USAGE_OUT"], "w").write("\0".join(out))
EOF

if [ ! -s "$out" ]; then
  # Nothing to send (includes a first run recording what is already there):
  # the candidate seen set can be installed as-is.
  [ "$alert" = 1 ] && [ -f "$seen_new" ] && mv "$seen_new" "$STATE/usage-seen.json"
  echo "$(date -u +%Y-%m-%dT%H:%M:%SZ) usage: nothing new"; exit 0
fi
failed=0
while IFS= read -r -d '' m || [ -n "$m" ]; do
  [ -z "$m" ] && continue
  title="${m%%$'\n'*}"; detail=""; [ "$m" != "$title" ] && detail="${m#*$'\n'}"
  if [ "$alert" = 1 ]; then "$here/charter-alert.sh" usage event "$title" "$detail" || failed=1; else printf '%s\n%s\n---\n' "$title" "$detail"; fi
done < "$out"
if [ "$alert" = 1 ]; then
  if [ "$failed" = 1 ]; then
    echo "FAIL: a usage alert reached no channel; seen ids not saved, the next run retries" >&2
    exit 1
  fi
  [ -f "$seen_new" ] && mv "$seen_new" "$STATE/usage-seen.json"
fi
exit 0
