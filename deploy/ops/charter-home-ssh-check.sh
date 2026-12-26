#!/bin/bash
# charter-home-ssh-check: does each live home answer SSH from outside, at its public host:port?
#
#   charter-home-ssh-check.sh [--alert]
#
# Reads the door's ledger ($CHARTER_DOOR_DATA/door-ledger.json) for leases that are still paid and not
# stopped: paid time = createdAt + ticksPaidToHost x offer.intervalSeconds x 1000 (epoch ms). A lease that has
# slept (`slept`) can last up to 12 times as long: it stays on the list until then, or until the door says it
# closed. The ledger
# does not record an image, so each lease gets ONE free GET $CHARTER_DOOR_URL/v1/leases/<id> (every GET
# costs the door a paid host status read) and the answer is cached in
# $CHARTER_OPS_STATE/home-ssh-<leaseId>.cache, "not a home" included. A home's address never changes.
# Onion-only access (*.anyone) is skipped.
# A home that does not answer is looked up at the door before it counts as a miss: asleep is not a miss (unless
# its host failed to wake it), and a lease that is over is cached as "over" and left alone from then on.
# Probe: timeout 30 nc -N -w 20 host port; the banner must start SSH-.
# Without --alert: one line per home (ok / miss / skip). With --alert: charter-alert.sh under the key
# home-ssh-<homeId>, fail after 3 misses in a row, one recovered when it answers again. State of leases
# that are no longer live is dropped, with no recovered.
set -uo pipefail
export PATH="/usr/local/bin:/usr/bin:/bin:$PATH"
ENV_FILE="${CHARTER_OPS_ENV:-/etc/charter-ops/env}"
# The env file fills in what the environment did not set, so a variable given on the
# command line (CHARTER_DOOR_URL=... for a test) wins over the file.
if [ -r "$ENV_FILE" ]; then
  while IFS= read -r line || [ -n "$line" ]; do
    case "$line" in ''|'#'*) continue ;; esac
    k="${line%%=*}"; v="${line#*=}"
    [ -z "${!k+x}" ] && export "$k=$v"
  done < "$ENV_FILE"
fi
DATA="${CHARTER_DOOR_DATA:-/root/charter-door/data}"
DOOR="${CHARTER_DOOR_URL:-}"
STATE="${CHARTER_OPS_STATE:-/var/lib/charter-ops}"
MISSES_MAX="${HOME_SSH_MISSES:-3}"
alert=0; [ "${1:-}" = "--alert" ] && alert=1
here="$(cd "$(dirname "$0")" && pwd)"
LEDGER="$DATA/door-ledger.json"
mkdir -p "$STATE"

if [ ! -r "$LEDGER" ]; then echo "skip: no ledger at $LEDGER"; exit 0; fi
if [ -z "$DOOR" ]; then echo "skip: CHARTER_DOOR_URL is not set"; exit 0; fi

now_ms=$(( $(date +%s) * 1000 ))
live=$(jq -r --argjson now "$now_ms" '
  .[] | select((.stopped // false) == false)
      | select((.createdAt + (.ticksPaidToHost * .offer.intervalSeconds * 1000 * (if .slept then 12 else 1 end))) > $now)
      | .leaseId' "$LEDGER" 2>/dev/null)
if [ $? -ne 0 ]; then echo "skip: $LEDGER does not parse"; exit 0; fi

# The ledger's leaseId and the door's homeId and ssh address end up in cache fields, state filenames,
# a door URL path and nc arguments, so each
# must be a plain token before it is cached and again before it is used: a homeId with a slash or ..,
# a host with spaces or a leading - (an nc option spelling), or a port outside 1..65535 is no address.
valid_hid() { case "$1" in ''|.*|-*|*.|*..*|*[!A-Za-z0-9._-]*) return 1 ;; *) return 0 ;; esac; }
valid_host() {
  case "$1" in
    ''|-*|*[!A-Za-z0-9.:-]*) return 1 ;;
    *:* ) case "$1" in *[!0-9A-Fa-f:.]*) return 1 ;; *) return 0 ;; esac ;; # an IPv6 literal
    .*|*..*|*.) return 1 ;;
    *) return 0 ;;
  esac
}
valid_port() { case "$1" in ''|*[!0-9]*|0?*|??????*) return 1 ;; esac; [ "$1" -ge 1 ] && [ "$1" -le 65535 ]; }
# valid_line <kind> <homeId> <host> <port> <extra>: the fields a cache line of that kind carries check
# out, with no surplus field the format does not define.
valid_line() {
  case "$1" in
    nothome) [ -z "${2:-}" ] ;;
    onion|over) valid_hid "$2" && [ -z "${3:-}" ] ;;
    home) valid_hid "$2" && valid_host "$3" && valid_port "$4" && [ -z "${5:-}" ] ;;
    *) return 1 ;;
  esac
}

# cache line: "home <homeId> <host> <port>" | "onion <homeId>" | "nothome" | "over <homeId>". A retry caches nothing.
# learn <leaseId> returns 0 and writes the cache file; 1 (nothing cached, asked again next run) when the GET
# failed or the answer cannot be classified; 2 when the lease is a home with no address yet (nothing cached,
# NOHOME_ID set: it counts as a miss for that home).
learn() {
  local id="$1" body line
  body=$(curl -fsS -m 20 "$DOOR/v1/leases/$id" 2>/dev/null) || return 1
  # "retry" (nothing cached, asked again next run): a null lease, or no homeId and no job. A home with no
  # host yet (a lease can open before its host has booted) is "noaddr": not cached either, but a miss. Onion is cached only for a *.anyone host.
  line=$(printf '%s' "$body" | jq -r '
    .lease as $l
    | if $l == null or (($l.homeId // "") == "" and $l.job == null) then "retry"
      else
        (($l.homeId // "") != "" or (($l.job.image // "") | test("charter-home|charter-hermes|charter-rattle-home"))) as $home
        | if ($home | not) then "nothome"
          else ($l.homeId // $l.id // "") as $h
            | ($l.access.ssh.host // "") as $host
            | if $host == "" then "noaddr \($h)"
              elif ($host | endswith(".anyone")) then "onion \($h)"
              else "home \($h) \($host) \($l.access.ssh.port // 22)" end
          end
      end' 2>/dev/null) || return 1
  [ "$line" = retry ] && return 1
  [ -n "$line" ] || return 1
  local kind hid host port extra
  read -r kind hid host port extra <<<"$line"
  # A homeId that is not a plain token cannot name state files or an alert key: retry, cache nothing.
  # A good homeId with an unusable address is no address yet: a miss, nothing cached.
  case "$kind" in
    nothome) [ -z "${hid:-}" ] || return 1 ;;
    noaddr|onion|over|home)
      valid_hid "$hid" || return 1
      if [ "$kind" = noaddr ]; then NOADDR_ID="$hid"; return 2; fi
      if ! valid_line "$kind" "$hid" "$host" "$port" "$extra"; then NOADDR_ID="$hid"; return 2; fi ;;
    *) return 1 ;;
  esac
  echo "$line" > "$STATE/home-ssh-$id.cache"
}

# why <leaseId>: what the door says of a home that gave no answer: "over", "asleep", "wakefailed <code>", or
# nothing when it should be up or the door could not say.
why() {
  curl -fsS -m 20 "$DOOR/v1/leases/$1" 2>/dev/null | jq -r '
    .lease | if . == null then empty
      elif .state == "closed" or .state == "done" then "over"
      elif .sleep == null or .sleep.phase == "awake" then empty
      elif .sleep.wakeError != null then "wakefailed \(.sleep.wakeError)"
      else "asleep" end' 2>/dev/null
}

probe() { # probe <host> <port>
  local banner
  banner=$(timeout 30 nc -N -w 20 "$1" "$2" </dev/null 2>/dev/null | head -c 64)
  case "$banner" in SSH-*) return 0 ;; *) return 1 ;; esac
}

declare -A seen=()
NOADDR_ID=""
miss() { # miss <leaseId> <homeId> <label for the line> <what is wrong, for the alert>
  local id="$1" hid="$2" label="$3" what="$4" missf="$STATE/home-ssh-$1.miss" n
  n=$(( $(cat "$missf" 2>/dev/null || echo 0) + 1 )); echo "$n" > "$missf"
  echo "miss $hid $label ($n in a row)"
  if [ "$n" -ge "$MISSES_MAX" ] && [ "$alert" = 1 ]; then
    "$here/charter-alert.sh" "home-ssh-$hid" fail "Charter home $hid SSH" "$what, $n checks in a row (lease $id)"
  fi
}
for id in $live; do
  # A leaseId that is not a plain token names no state file and no door URL: left alone, unquoted.
  if ! valid_hid "$id"; then echo "skip: a leaseId in the ledger is not a plain token, left alone"; continue; fi
  seen[$id]=1
  cache="$STATE/home-ssh-$id.cache"
  if [ ! -r "$cache" ]; then
    learn "$id"; rc=$?
    if [ "$rc" = 2 ]; then
      seen_hid="$NOADDR_ID"; echo "$seen_hid" > "$STATE/home-ssh-$id.hid"
      miss "$id" "$seen_hid" "no address" "no address has been published for this home yet"; continue
    elif [ "$rc" != 0 ]; then
      echo "skip $id: could not read or classify the lease from the door"; continue
    fi
  fi
  read -r kind hid host port extra < "$cache"
  # A cache line an older run (or a poisoned answer) wrote is trusted only if its fields still check
  # out; one that fails is dropped unprobed, and the lease is learned again next run.
  if ! valid_line "$kind" "${hid:-}" "${host:-}" "${port:-}" "${extra:-}"; then
    echo "skip $id: cached address does not check out, dropped"
    rm -f "$cache"; continue
  fi
  case "$kind" in
    nothome|over) continue ;;
    onion) echo "skip $hid: onion-only access"; continue ;;
    home) ;;
    *) continue ;;
  esac
  key="home-ssh-$hid"; title="Charter home $hid SSH"
  if probe "$host" "$port"; then
    echo "ok $hid $host:$port"
    rm -f "$STATE/home-ssh-$id.miss"
    [ "$alert" = 1 ] && "$here/charter-alert.sh" "$key" ok "$title" "answers SSH at $host:$port"
  else
    said=$(why "$id")
    case "$said" in
      asleep)
        echo "skip $hid: asleep"; rm -f "$STATE/home-ssh-$id.miss" ;;
      over)
        # No recovered alert: nothing came back. A later lease of the same home starts afresh.
        echo "skip $hid: lease $id is over"; echo "over $hid" > "$cache"
        rm -f "$STATE/home-ssh-$id.miss" "$STATE/$key.state" "$STATE/$key.state.since" "$STATE/$key.state.alerted" ;;
      wakefailed*)
        miss "$id" "$hid" "$host:$port asleep, wake failed" "the host could not wake it (${said#wakefailed })" ;;
      *) miss "$id" "$hid" "$host:$port" "no SSH banner from $host:$port" ;;
    esac
  fi
done

# Drop state of leases no longer live (no recovered alert). A lease leaves .cache, or .hid when it was
# a home with no address yet.
for c in "$STATE"/home-ssh-*.cache "$STATE"/home-ssh-*.hid; do
  [ -e "$c" ] || continue
  id="${c##*/home-ssh-}"; id="${id%.*}"
  [ -n "${seen[$id]:-}" ] && continue
  case "$c" in *.hid) read -r hid < "$c" ;; *) read -r _ hid _ < "$c" ;; esac
  valid_hid "${hid:-}" && rm -f "$STATE/home-ssh-$hid.state" "$STATE/home-ssh-$hid.state.since" "$STATE/home-ssh-$hid.state.alerted"
  rm -f "$STATE/home-ssh-$id.cache" "$STATE/home-ssh-$id.hid" "$STATE/home-ssh-$id.miss"
done
exit 0
