#!/usr/bin/env python3
"""Open-loop signing load generator for the resource benchmark.

Replays a pool of pre-signed /v1/sign payloads (one JSON per line) at a fixed
target rate for a steady-state window, with a bounded number of in-flight
requests. Requests are paced on a fixed schedule (open loop) so a slow committee
shows up as dropped/failed requests and a lower achieved rate, not as a slowed
send rate. Writes a JSON summary (achieved rate, success counts, latency
percentiles) and is otherwise silent.

Usage:
    bench_load.py --url URL --pool FILE --rate N --duration S
                  [--warmup S] [--concurrency N] [--timeout S] [--out FILE]
"""
from __future__ import annotations

import argparse
import itertools
import json
import threading
import time
import urllib.request
from concurrent.futures import ThreadPoolExecutor


def post(url: str, body: bytes, timeout: float) -> bool:
    req = urllib.request.Request(
        url, data=body, headers={"content-type": "application/json"}, method="POST"
    )
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            resp.read()
            return resp.status == 200
    except Exception:
        return False


def percentile(values: list[float], pct: float) -> float:
    if not values:
        return 0.0
    ordered = sorted(values)
    idx = min(len(ordered) - 1, int(round((pct / 100.0) * (len(ordered) - 1))))
    return ordered[idx]


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--url", required=True)
    ap.add_argument("--pool", required=True, help="file with one JSON payload per line")
    ap.add_argument("--rate", type=float, required=True, help="target requests/sec")
    ap.add_argument("--duration", type=float, required=True, help="measured window seconds")
    ap.add_argument("--warmup", type=float, default=5.0)
    ap.add_argument("--concurrency", type=int, default=64, help="max in-flight requests")
    ap.add_argument("--timeout", type=float, default=60.0)
    ap.add_argument("--out", default=None)
    args = ap.parse_args()

    with open(args.pool) as fh:
        pool = [line.strip().encode() for line in fh if line.strip()]
    if not pool:
        raise SystemExit("empty payload pool")
    payloads = itertools.cycle(pool)

    inflight = threading.Semaphore(args.concurrency)
    lock = threading.Lock()
    lat: list[float] = []
    ok = failed = dropped = sent = 0
    measuring = False  # only counts/latencies inside the steady-state window matter

    def fire(body: bytes) -> None:
        nonlocal ok, failed
        t0 = time.monotonic()
        success = post(args.url, body, args.timeout)
        dt = time.monotonic() - t0
        inflight.release()
        if measuring:
            with lock:
                if success:
                    ok += 1
                    lat.append(dt)
                else:
                    failed += 1

    interval = 1.0 / args.rate
    total = args.warmup + args.duration
    start = time.monotonic()
    measure_start = start + args.warmup
    with ThreadPoolExecutor(max_workers=args.concurrency) as pool_exec:
        i = 0
        while True:
            now = time.monotonic()
            if now - start >= total:
                break
            if not measuring and now >= measure_start:
                measuring = True
            target = start + i * interval
            if target > now:
                time.sleep(target - now)
            i += 1
            counting = time.monotonic() >= measure_start
            if counting:
                with lock:
                    sent += 1
            if inflight.acquire(blocking=False):
                pool_exec.submit(fire, next(payloads))
            elif counting:
                with lock:
                    dropped += 1

    achieved = ok / args.duration if args.duration else 0.0
    summary = {
        "offered_rate": args.rate,
        "duration_s": args.duration,
        "sent": sent,
        "ok": ok,
        "failed": failed,
        "dropped": dropped,
        "achieved_rate": achieved,
        "latency_ms": {
            "mean": (sum(lat) / len(lat) * 1000) if lat else 0.0,
            "p50": percentile(lat, 50) * 1000,
            "p90": percentile(lat, 90) * 1000,
            "p99": percentile(lat, 99) * 1000,
        },
    }
    text = json.dumps(summary, indent=2)
    if args.out:
        with open(args.out, "w") as fh:
            fh.write(text + "\n")
    print(text)


if __name__ == "__main__":
    main()
