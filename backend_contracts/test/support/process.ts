// Helpers for managing test-scoped child processes and readiness, used from
// Mocha before()/after() hooks. Nothing here asserts behavior.

import { ChildProcess, spawn, SpawnOptions } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, join } from "node:path";

export interface ManagedProcess {
  readonly name: string;
  /** Terminates the process (SIGTERM, then SIGKILL) and resolves once it exits. */
  stop(): Promise<void>;
}

export function start(
  name: string,
  command: string,
  args: string[],
  options: SpawnOptions = {},
): ManagedProcess {
  const child: ChildProcess = spawn(command, args, { stdio: "ignore", ...options });
  return {
    name,
    async stop() {
      if (child.exitCode !== null || child.signalCode !== null) return;
      await terminate(child);
    },
  };
}

function terminate(child: ChildProcess): Promise<void> {
  return new Promise((resolve) => {
    const kill = setTimeout(() => child.kill("SIGKILL"), 5_000);
    child.once("exit", () => {
      clearTimeout(kill);
      resolve();
    });
    child.kill("SIGTERM");
  });
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Polls `check` until it resolves truthy or the timeout elapses. */
export async function waitFor(
  label: string,
  check: () => Promise<boolean>,
  { timeoutMs = 60_000, intervalMs = 250 }: { timeoutMs?: number; intervalMs?: number } = {},
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      if (await check()) return;
    } catch {
      // not ready yet
    }
    await sleep(intervalMs);
  }
  throw new Error(`${label} did not become ready within ${timeoutMs}ms`);
}

export async function waitForHttpOk(url: string, opts?: { timeoutMs?: number }): Promise<void> {
  await waitFor(`HTTP ${url}`, async () => (await fetch(url)).ok, opts);
}

export async function waitForJsonRpc(
  url: string,
  body: unknown,
  opts?: { timeoutMs?: number },
): Promise<void> {
  await waitFor(
    `JSON-RPC ${url}`,
    async () => {
      const resp = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
      return resp.ok;
    },
    opts,
  );
}

/** True if `command` is resolvable on PATH. */
export function commandOnPath(command: string): boolean {
  const dirs = (process.env.PATH ?? "").split(delimiter);
  return dirs.some((dir) => dir && existsSync(join(dir, command)));
}

/** Resolves `command` on PATH, then in `extraDirs`, falling back to the name. */
export function toolPath(command: string, extraDirs: string[] = []): string {
  for (const dir of (process.env.PATH ?? "").split(delimiter)) {
    if (dir && existsSync(join(dir, command))) return join(dir, command);
  }
  for (const dir of extraDirs) {
    if (existsSync(join(dir, command))) return join(dir, command);
  }
  return command;
}

export const foundryBin = (name: string): string =>
  toolPath(name, [join(homedir(), ".foundry/bin")]);

export const cargoBin = (): string => toolPath("cargo", [join(homedir(), ".cargo/bin")]);
