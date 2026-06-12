#!/usr/bin/env bash
# Resource benchmark for one committee size: drive a steady signing load and
# record per-member memory, disk, and inter-node network use.
#
# Boots the committee via bench_setup.sh with the per-node proxies in
# byte-metering mode, generates a pool of distinct-message sign payloads (so each
# request is its own MPC session), then runs RATE req/s for DURATION while
# sampling /proc and the proxy counters. Writes results-size-<N>.json.
#
# Environment variables (plus the shared bench_setup.sh config):
#   COMMITTEE_SIZE   odd integer >= 3 (default 3)
#   RATE             target signing requests/sec (default 20)
#   DURATION         measured window seconds (default 30)
#   WARMUP           warmup seconds before the window (default 5)
#   POOL_SIZE        distinct pre-signed payloads to cycle (default 200)
#   CONCURRENCY      max in-flight requests (default 64)
#   SAMPLE_INTERVAL  RSS sampling interval seconds (default 0.5)
#   RESULTS_DIR      output dir (default tmp/bench-resources/results)

set -euo pipefail

source "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/bench_setup.sh"

RATE="${RATE:-20}"
DURATION="${DURATION:-30}"
WARMUP="${WARMUP:-5}"
POOL_SIZE="${POOL_SIZE:-200}"
CONCURRENCY="${CONCURRENCY:-64}"
SAMPLE_INTERVAL="${SAMPLE_INTERVAL:-0.5}"
WORKDIR="$ROOT_DIR/tmp/bench-resources/size-$COMMITTEE_SIZE"
RESULTS_DIR="${RESULTS_DIR:-$ROOT_DIR/tmp/bench-resources/results}"
PROXY_STATS_DIR="$WORKDIR/proxy-bytes"

trap bench_cleanup EXIT
mkdir -p "$RESULTS_DIR"
bench_boot

echo "[size=$COMMITTEE_SIZE] generating $POOL_SIZE-payload pool (distinct messages)"
POOL="$WORKDIR/pool.jsonl"
: >"$POOL"
for i in $(seq 1 "$POOL_SIZE"); do
  msg="$(hex32 "$i")"
  if (( i % 2 == 1 )); then
    build_payload "$ECDSA_ASSET" "$ENC_A" "$msg" "$ECDSA_ACCOUNT" >>"$POOL"
  else
    build_payload "$ED25519_ASSET" "$ENC_B" "$msg" "$ED25519_ACCOUNT" >>"$POOL"
  fi
done

# Map each member to its pid, proxy byte counter, and node dir for the sampler.
TARGETS="$WORKDIR/targets.json"
{
  echo '{ "members": ['
  for i in $(seq 0 $((COMMITTEE_SIZE - 1))); do
    sep=","; [[ $i -eq $((COMMITTEE_SIZE - 1)) ]] && sep=""
    printf '  {"idx": %d, "pid": %d, "proxy_bytes": "%s", "node_dir": "%s"}%s\n' \
      "$((i + 1))" "${NODE_PIDS[$i]}" \
      "$PROXY_STATS_DIR/proxy-$i.bytes" "$WORKDIR/nodes/node-$((i + 1))" "$sep"
  done
  echo '] }'
} >"$TARGETS"

SAMPLER_OUT="$WORKDIR/resources.json"
LOAD_OUT="$WORKDIR/load.json"
SPAN="$(awk -v w="$WARMUP" -v d="$DURATION" 'BEGIN { print w + d }')"

echo "[size=$COMMITTEE_SIZE] sampling + driving ${RATE} req/s for ${DURATION}s (after ${WARMUP}s warmup)"
python3 "$ROOT_DIR/scripts/bench_sampler.py" \
  --targets "$TARGETS" --duration "$SPAN" --interval "$SAMPLE_INTERVAL" --out "$SAMPLER_OUT" &
SAMPLER_PID="$!"

python3 "$ROOT_DIR/scripts/bench_load.py" \
  --url "$CLIENT_URL" --pool "$POOL" --rate "$RATE" --duration "$DURATION" \
  --warmup "$WARMUP" --concurrency "$CONCURRENCY" --out "$LOAD_OUT" >/dev/null

wait "$SAMPLER_PID"

RESULT="$RESULTS_DIR/results-size-$COMMITTEE_SIZE.json"
jq -n \
  --argjson size "$COMMITTEE_SIZE" --argjson threshold "$THRESHOLD" \
  --slurpfile load "$LOAD_OUT" --slurpfile res "$SAMPLER_OUT" \
  '{committee_size: $size, threshold: $threshold,
    load: $load[0], span_s: $res[0].span_s, members: $res[0].members}' >"$RESULT"

echo "[size=$COMMITTEE_SIZE] done -> $RESULT"
jq -r '"  achieved \(.load.achieved_rate|.*100|round/100) req/s, ok=\(.load.ok) failed=\(.load.failed) dropped=\(.load.dropped)"' "$RESULT"
