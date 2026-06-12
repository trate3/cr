#!/usr/bin/env python3
"""TCP delay proxy for simulating inter-node network latency.

Usage:
    delay_proxy.py <listen_port> <target_port> <delay_ms> [stats_file]

Listens on 127.0.0.1:<listen_port>, forwards bidirectionally to
127.0.0.1:<target_port>. Each forwarded chunk is sleep-delayed by
<delay_ms> milliseconds in both directions, simulating a per-leg one-way
link latency (round-trip = 2 * delay_ms). <delay_ms> may be fractional.

If <stats_file> is given the proxy meters bytes and writes cumulative
counts to it ("<inbound> <outbound>\\n", in bytes) every 250 ms and on
exit. Inbound is client->target (peer -> the node behind this proxy);
outbound is target->client (the node -> peer). Since every inter-node
byte is dialed at the destination node's endpoint, inbound at a node's
proxy is exactly the MPC payload that node receives.
"""
from __future__ import annotations

import asyncio
import os
import signal
import sys

# Cumulative bytes by direction; indices match the keys written to the file.
COUNTS = {"inbound": 0, "outbound": 0}


async def pipe(
    reader: asyncio.StreamReader,
    writer: asyncio.StreamWriter,
    delay: float,
    direction: str | None,
) -> None:
    try:
        while True:
            chunk = await reader.read(65536)
            if not chunk:
                break
            if direction is not None:
                COUNTS[direction] += len(chunk)
            if delay > 0:
                await asyncio.sleep(delay)
            writer.write(chunk)
            await writer.drain()
    except (ConnectionResetError, BrokenPipeError, asyncio.IncompleteReadError):
        pass
    finally:
        try:
            writer.close()
        except Exception:
            pass


async def handle(
    client_reader: asyncio.StreamReader,
    client_writer: asyncio.StreamWriter,
    target_host: str,
    target_port: int,
    delay: float,
    metered: bool,
) -> None:
    try:
        up_r, up_w = await asyncio.open_connection(target_host, target_port)
    except OSError:
        client_writer.close()
        return
    await asyncio.gather(
        pipe(client_reader, up_w, delay, "inbound" if metered else None),
        pipe(up_r, client_writer, delay, "outbound" if metered else None),
    )


def write_stats(stats_file: str) -> None:
    tmp = f"{stats_file}.tmp"
    with open(tmp, "w") as fh:
        fh.write(f"{COUNTS['inbound']} {COUNTS['outbound']}\n")
    os.replace(tmp, stats_file)


async def flush_stats(stats_file: str) -> None:
    while True:
        write_stats(stats_file)
        await asyncio.sleep(0.25)


async def main(listen_port: int, target_port: int, delay_ms: float, stats_file: str | None) -> None:
    delay = delay_ms / 1000.0
    metered = stats_file is not None
    server = await asyncio.start_server(
        lambda r, w: handle(r, w, "127.0.0.1", target_port, delay, metered),
        "127.0.0.1",
        listen_port,
    )
    flusher = asyncio.create_task(flush_stats(stats_file)) if metered else None
    if metered:
        # Flush a final snapshot on SIGTERM/SIGINT so the last window is captured.
        loop = asyncio.get_running_loop()
        for sig in (signal.SIGTERM, signal.SIGINT):
            loop.add_signal_handler(sig, lambda: (write_stats(stats_file), sys.exit(0)))
    async with server:
        await server.serve_forever()
    if flusher is not None:
        flusher.cancel()


if __name__ == "__main__":
    if len(sys.argv) not in (4, 5):
        print(
            f"usage: {sys.argv[0]} <listen_port> <target_port> <delay_ms> [stats_file]",
            file=sys.stderr,
        )
        sys.exit(2)
    stats = sys.argv[4] if len(sys.argv) == 5 else None
    asyncio.run(main(int(sys.argv[1]), int(sys.argv[2]), float(sys.argv[3]), stats))
