#!/usr/bin/env bash
# Run the resource benchmark across committee sizes and print the summary table.
# Each size is a fresh committee (bench_resources.sh); load/sampler settings are
# inherited from the environment (RATE, DURATION, WARMUP, ...).
#
#   SIZES   space-separated odd sizes (default "3 5 7")

set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
SIZES="${SIZES:-3 5 7}"
RESULTS_DIR="${RESULTS_DIR:-$ROOT_DIR/tmp/bench-resources/results}"

for s in $SIZES; do
  COMMITTEE_SIZE="$s" RESULTS_DIR="$RESULTS_DIR" bash "$ROOT_DIR/scripts/bench_resources.sh"
done

echo
python3 "$ROOT_DIR/scripts/bench_resources_summarize.py" "$RESULTS_DIR"
