#!/usr/bin/env bash
# Reproducible signing-latency benchmark for one committee size, optionally
# sweeping simulated inter-node latencies.
#
# Boots the committee via bench_setup.sh, then times TRIALS signing requests per
# scheme at each LATENCY. Inter-node latency is simulated by the per-node delay
# proxy (RTT_MS/2 each direction); client requests bypass it by hitting the
# coordinator's real port, so only inter-node RTT is measured. A sign exceeding
# SIGN_TIMEOUT aborts that (size, rtt) cell and drops a .skipped marker. Per-trial
# latencies (seconds) land in
# $RESULTS_DIR/size-$COMMITTEE_SIZE-rtt<MS>-{ecdsa,ed25519}.csv.
#
# Environment variables (plus the shared bench_setup.sh config):
#   COMMITTEE_SIZE     odd integer >= 3 (default 3)
#   TRIALS             timed signs per scheme per RTT (default 10)
#   LATENCIES          space-separated round-trip latencies in ms
#                      (default "0 10 50 100 250 500 750 1000")
#   SIGN_TIMEOUT       per-sign-request wall-clock cap in seconds (default 22)
#   SCHEMES            schemes to benchmark (default "ecdsa ed25519")
#   RESULTS_DIR        output dir for CSVs (default tmp/bench-sign-latency/results)

set -euo pipefail

source "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/bench_setup.sh"

TRIALS="${TRIALS:-10}"
LATENCIES="${LATENCIES:-0 10 50 100 250 500 750 1000}"
SIGN_TIMEOUT="${SIGN_TIMEOUT:-22}"
SCHEMES="${SCHEMES:-ecdsa ed25519}"
WORKDIR="$ROOT_DIR/tmp/bench-sign-latency/size-$COMMITTEE_SIZE"
RESULTS_DIR="${RESULTS_DIR:-$ROOT_DIR/tmp/bench-sign-latency/results}"

trap bench_cleanup EXIT
mkdir -p "$RESULTS_DIR"
bench_boot

run_trials() {
  # $1 scheme tag (ecdsa|ed25519); $2 payload; $3 csv path; $4 rtt_ms
  local scheme="$1" payload="$2" csv="$3" rtt="$4" t elapsed
  for t in $(seq 1 "$TRIALS"); do
    if elapsed="$(timed_post "$CLIENT_URL" "$payload" \
        "$WORKDIR/sign-${scheme}-${rtt}-$t.json" "$SIGN_TIMEOUT")"; then
      printf '%s\n' "$elapsed" >>"$csv"
    else
      echo "[size=$COMMITTEE_SIZE,rtt=${rtt}ms] $scheme trial $t exceeded ${SIGN_TIMEOUT}s; skipping rest of this cell" >&2
      return 1
    fi
  done
}

for rtt_ms in $LATENCIES; do
  per_dir_ms="$(awk -v r="$rtt_ms" 'BEGIN { printf "%g", r/2 }')"
  echo "[size=$COMMITTEE_SIZE,rtt=${rtt_ms}ms] restarting proxies (per-direction ${per_dir_ms}ms)"
  kill_proxies
  start_proxies "$per_dir_ms"

  SKIP_MARKER="$RESULTS_DIR/size-${COMMITTEE_SIZE}-rtt${rtt_ms}.skipped"
  rm -f "$SKIP_MARKER"

  declare -A SCHEME_PAYLOAD=(
    [ecdsa]="$ECDSA_PAYLOAD"
    [ed25519]="$ED25519_PAYLOAD"
  )

  skipped=0
  csvs=()
  for scheme in $SCHEMES; do
    csv="$RESULTS_DIR/size-${COMMITTEE_SIZE}-rtt${rtt_ms}-${scheme}.csv"
    rm -f "$csv"; : >"$csv"
    csvs+=("$csv")
  done

  # Warm-up at this delay per scheme (also subject to SIGN_TIMEOUT).
  if (( skipped == 0 )); then
    for scheme in $SCHEMES; do
      if ! timed_post "$CLIENT_URL" "${SCHEME_PAYLOAD[$scheme]}" \
          "$WORKDIR/warmup-${scheme}-${rtt_ms}.json" "$SIGN_TIMEOUT" >/dev/null; then
        echo "[size=$COMMITTEE_SIZE,rtt=${rtt_ms}ms] $scheme warm-up exceeded ${SIGN_TIMEOUT}s; skipping cell" >&2
        skipped=1; break
      fi
    done
  fi

  if (( skipped == 0 )); then
    idx=0
    for scheme in $SCHEMES; do
      echo "[size=$COMMITTEE_SIZE,rtt=${rtt_ms}ms] timing $TRIALS $scheme sign requests"
      run_trials "$scheme" "${SCHEME_PAYLOAD[$scheme]}" "${csvs[$idx]}" "$rtt_ms" \
        || { skipped=1; break; }
      idx=$((idx + 1))
    done
  fi

  if (( skipped == 1 )); then
    for csv in "${csvs[@]}"; do rm -f "$csv"; done
    touch "$SKIP_MARKER"
  fi
done

echo "[size=$COMMITTEE_SIZE] done; CSVs in $RESULTS_DIR"
