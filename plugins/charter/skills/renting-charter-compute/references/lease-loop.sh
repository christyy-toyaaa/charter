#!/usr/bin/env bash
# lease-loop.sh: rent one Charter lease through the door with the charter CLI and print one JSON document.
#
#   lease-loop.sh <body.json> <max-intervals> [offerId]
#
#   body.json      the open body: {"python":{"script":"..."}}, {"urls":["https://..."]}, or a home:
#                  {"home":{"sshKeys":["ssh-ed25519 AAAA..."],"image":"charter-hermes"}} (image optional)
#   max-intervals  the most ticks to pay (1 or more); the spend cap of this run
#   offerId        optional: an offerId from `charter offers`; left out, the first offer in the door's
#                  ranking that runs the job
#
# Needs `charter` (from the Charter repository), `jq`, and CHARTER_KEY_FILE (a file holding one hex Base
# private key; its address needs USDC on Base). Pays the door `exact` in USDC on Base, one tick per
# interval, never more than CHARTER_MAX_TICK micro-USDC a tick (default 20000). Opens and reads are free.
# Progress goes to stderr; last, one line of JSON on stdout:
#   {"leaseId","state","paidIntervals","spent","output"?}
# Exit 0 when the lease ended done or ran its ticks, 1 when it closed, 2 on a usage error.
# A home never reaches done: it runs until <max-intervals> ticks are paid and watched out, then exits 0
# and nothing pays for it. `charter status <leaseId>` prints the home's ssh line.
set -euo pipefail

if [[ $# -lt 2 || $# -gt 3 ]]; then
  echo "usage: lease-loop.sh <body.json> <max-intervals> [offerId]" >&2
  exit 2
fi
body=$1 max=$2 offer=${3:-}
[[ $max =~ ^[1-9][0-9]*$ ]] || { echo "max-intervals must be a positive integer" >&2; exit 2; }
command -v charter >/dev/null || { echo "charter not found (npm install -g from the Charter repository)" >&2; exit 2; }
command -v jq >/dev/null || { echo "jq not found" >&2; exit 2; }
[[ -n ${CHARTER_KEY_FILE:-} ]] || { echo "CHARTER_KEY_FILE is not set" >&2; exit 2; }

tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT

args=(rent --max-intervals "$max" --json)
[[ -n $offer ]] && args+=(--offer "$offer")
# The door rejects these bodies for free (400 bad_request); the script must fail the same way
# (exit 2, with a message) instead of paying for a malformed job or dying on jq's raw exit code.
if [[ $(jq -e '[keys[] | select(. == "python" or . == "urls" or . == "home")] | length' "$body" 2>/dev/null || echo 0) -gt 1 ]]; then
  echo "body.json must hold exactly one of python, urls, home" >&2
  exit 2
fi
if jq -e 'has("python")' "$body" >/dev/null; then
  jq -e '.python.script | type == "string"' "$body" >/dev/null || { echo "body.json: python.script must be a string" >&2; exit 2; }
  jq -jer '.python.script' "$body" > "$tmp/job.py"
  args+=(--python "$tmp/job.py")
elif jq -e 'has("urls")' "$body" >/dev/null; then
  jq -e '.urls | type == "array" and length > 0 and length <= 5 and all(type == "string")' "$body" >/dev/null || { echo "body.json: urls must hold 1 to 5 URL strings" >&2; exit 2; }
  # The CLI takes the URLs comma-joined, so none may hold a comma.
  if jq -e '.urls | any(contains(","))' "$body" >/dev/null; then echo "a URL contains a comma" >&2; exit 2; fi
  # Each entry must be an http(s) URL the door would take (src/jobs.ts isUrl parses with
  # new URL: at most 2000 characters, a host, and a port no higher than 65535): a string
  # that is no URL is a malformed body, not a fetch job.
  jq -e '.urls | all(length <= 2000 and test("^https?://[^\\s,/?#]+([/?#][^\\s,]*)?$"; "i") and ((capture("^[Hh][Tt][Tt][Pp][Ss]?://(?<auth>[^/?#]+)").auth | capture(":(?<port>[0-9]+)$")? // {port: "0"} | .port | tonumber) <= 65535))' "$body" >/dev/null || { echo "body.json: urls must hold 1 to 5 URL strings" >&2; exit 2; }
  args+=(--urls "$(jq -er '.urls | join(",")' "$body")")
elif jq -e 'has("home")' "$body" >/dev/null; then
  jq -e '.home.sshKeys | type == "array" and length > 0 and length <= 8 and all(type == "string")' "$body" >/dev/null || { echo "body.json: home.sshKeys must hold 1 to 8 SSH public keys" >&2; exit 2; }
  jq -er '.home.sshKeys[]' "$body" > "$tmp/keys.pub"
  args+=(--home "$tmp/keys.pub")
  image=$(jq -r '.home.image // empty' "$body")
  [[ -n $image ]] && args+=(--image "$image")
else
  echo "body.json must hold one of python, urls, home" >&2
  exit 2
fi

# A referral in the body earns a share of every hour this lease pays for: forward it, or the
# lease pays with no referrer — and a home cannot be given one after its first paid hour.
# The CLI validates the checksum and refuses the zero address; the shape is checked here so a
# malformed one fails like the other body errors (exit 2, before anything is paid).
referral=$(jq -r '.referral // empty' "$body")
if [[ -n $referral ]]; then
  [[ $referral =~ ^0x[0-9a-fA-F]{40}$ ]] || { echo "body.json: referral must be a 0x address" >&2; exit 2; }
  args+=(--referral "$referral")
fi

# Not exec: the EXIT trap removes the script or key file written above. Under set -e a failing
# charter ends this script with its own exit code.
charter "${args[@]}"
