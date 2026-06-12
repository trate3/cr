#!/usr/bin/env python3
"""Per-member resource sampler for the committee resource benchmark.

Runs alongside the load for a fixed span and records, per member: memory (mean
and peak RSS from /proc/<pid>/status), disk I/O (read/write byte deltas from
/proc/<pid>/io), inter-node network (inbound/outbound byte deltas from the node's
delay proxy), and on-disk footprint (sum of file sizes under the node dir). All
rate-style figures are deltas over the measured span so boot/DKG traffic before
the window is excluded.

Targets are described by a JSON file:
    {"members": [{"idx": 1, "pid": 1234,
                  "proxy_bytes": "/path/proxy-0.bytes",
                  "node_dir": "/path/node-1"}, ...]}
"""
from __future__ import annotations

import argparse
import json
import os
import time


def read_rss_kb(pid: int) -> int:
    with open(f"/proc/{pid}/status") as fh:
        for line in fh:
            if line.startswith("VmRSS:"):
                return int(line.split()[1])
    return 0


def read_io(pid: int) -> tuple[int, int]:
    read_bytes = write_bytes = 0
    try:
        with open(f"/proc/{pid}/io") as fh:
            for line in fh:
                if line.startswith("read_bytes:"):
                    read_bytes = int(line.split()[1])
                elif line.startswith("write_bytes:"):
                    write_bytes = int(line.split()[1])
    except FileNotFoundError:
        pass
    return read_bytes, write_bytes


def read_proxy_bytes(path: str) -> tuple[int, int]:
    try:
        with open(path) as fh:
            inbound, outbound = fh.read().split()
            return int(inbound), int(outbound)
    except (FileNotFoundError, ValueError):
        return 0, 0


def dir_size(path: str) -> int:
    total = 0
    for root, _dirs, files in os.walk(path):
        for name in files:
            try:
                total += os.path.getsize(os.path.join(root, name))
            except OSError:
                pass
    return total


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--targets", required=True)
    ap.add_argument("--duration", type=float, required=True, help="measured span seconds")
    ap.add_argument("--interval", type=float, default=0.5)
    ap.add_argument("--out", required=True)
    args = ap.parse_args()

    with open(args.targets) as fh:
        members = json.load(fh)["members"]

    base_io = {m["idx"]: read_io(m["pid"]) for m in members}
    base_net = {m["idx"]: read_proxy_bytes(m["proxy_bytes"]) for m in members}
    rss_sum = {m["idx"]: 0 for m in members}
    rss_peak = {m["idx"]: 0 for m in members}
    samples = {m["idx"]: 0 for m in members}

    start = time.monotonic()
    while time.monotonic() - start < args.duration:
        for m in members:
            rss = read_rss_kb(m["pid"])
            rss_sum[m["idx"]] += rss
            rss_peak[m["idx"]] = max(rss_peak[m["idx"]], rss)
            samples[m["idx"]] += 1
        time.sleep(args.interval)
    span = time.monotonic() - start

    out_members = []
    for m in members:
        idx = m["idx"]
        n = max(1, samples[idx])
        ir, iw = read_io(m["pid"])
        nin, nout = read_proxy_bytes(m["proxy_bytes"])
        d_read = max(0, ir - base_io[idx][0])
        d_write = max(0, iw - base_io[idx][1])
        d_in = max(0, nin - base_net[idx][0])
        d_out = max(0, nout - base_net[idx][1])
        out_members.append(
            {
                "member": idx,
                "rss_mean_mb": rss_sum[idx] / n / 1024.0,
                "rss_peak_mb": rss_peak[idx] / 1024.0,
                "disk_io_read_bytes": d_read,
                "disk_io_write_bytes": d_write,
                "disk_footprint_bytes": dir_size(m["node_dir"]),
                "net_in_bytes": d_in,
                "net_out_bytes": d_out,
                "net_in_bps": d_in * 8 / span,
                "net_out_bps": d_out * 8 / span,
            }
        )

    with open(args.out, "w") as fh:
        json.dump({"span_s": span, "members": out_members}, fh, indent=2)


if __name__ == "__main__":
    main()
