#!/usr/bin/env python3
"""Summarize committee resource-benchmark results into a per-size table.

Reads results-size-<N>.json produced by bench_resources.sh and prints one row
per committee size with the per-member mean (members are symmetric) of memory,
disk, and inter-node network use, plus the achieved signing rate.

Usage:
    bench_resources_summarize.py [RESULTS_DIR]   (default tmp/bench-resources/results)
"""
from __future__ import annotations

import glob
import json
import os
import sys


def mean(values: list[float]) -> float:
    return sum(values) / len(values) if values else 0.0


def main() -> None:
    results_dir = sys.argv[1] if len(sys.argv) > 1 else "tmp/bench-resources/results"
    files = sorted(
        glob.glob(os.path.join(results_dir, "results-size-*.json")),
        key=lambda p: int(p.split("size-")[1].split(".")[0]),
    )
    if not files:
        raise SystemExit(f"no results-size-*.json in {results_dir}")

    header = (
        f"{'size':>4} {'thresh':>6} {'req/s':>7} {'RSS peak':>9} {'RSS mean':>9} "
        f"{'disk wr':>9} {'on-disk':>8} {'net 1-way':>10} {'net total':>10}"
    )
    units = (
        f"{'':>4} {'(min)':>6} {'(ok)':>7} {'(MB)':>9} {'(MB)':>9} "
        f"{'(KB/s)':>9} {'(KB)':>8} {'(KB/s)':>10} {'(KB/s)':>10}"
    )
    print(header)
    print(units)
    print("-" * len(header))

    for path in files:
        with open(path) as fh:
            r = json.load(fh)
        members = r["members"]
        span = r["span_s"]
        load = r["load"]
        rss_peak = mean([m["rss_peak_mb"] for m in members])
        rss_mean = mean([m["rss_mean_mb"] for m in members])
        disk_wr = mean([m["disk_io_write_bytes"] for m in members]) / span / 1024.0
        footprint = mean([m["disk_footprint_bytes"] for m in members]) / 1024.0
        # Inbound at a node's proxy is the MPC payload it receives; by the symmetric
        # all-to-all broadcast it sends the same, so 1-way is the per-direction rate
        # and total (send+recv) is ~2x. (Proxy outbound is just HTTP acks.)
        one_way = mean([m["net_in_bytes"] for m in members]) / span / 1024.0
        print(
            f"{r['committee_size']:>4} {r['threshold']:>6} {load['achieved_rate']:>7.1f} "
            f"{rss_peak:>9.1f} {rss_mean:>9.1f} {disk_wr:>9.1f} {footprint:>8.1f} "
            f"{one_way:>10.1f} {2 * one_way:>10.1f}"
        )

    print(
        "\nPer-member means across the committee (every sign engages all members; "
        "thresh is the min required to sign). net 1-way = MPC KB/s each member sends "
        "(= receives); net total = both directions (the link bandwidth). Acks excluded."
    )


if __name__ == "__main__":
    main()
