// Setup shared by the offline end-to-end files (e2e*.test.ts): the real
// server.ts in the SDK's fake bb host with the fake `ona` and fake `ssh`, a
// loopback `/health` server for the tunnel probe, and the temp dir the fakes
// write their state and call log to.
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  createFakePluginHost,
  type CreateFakePluginHostOptions,
  type FakePluginHost,
} from "@get-bb/plugin-sdk/testing";
import plugin from "../server.ts";

type Env = { id: string; metadata: { name?: string }; status: { phase: string; content?: unknown } };
export type E2eHost = Awaited<ReturnType<typeof startHost>>;

// The agent sandbox blocks localhost; the e2e files run in CI and outside the sandbox.
export const local = { skip: process.env.NONO_CAP_FILE ? "needs local ports, blocked in the agent sandbox" : false };
export const asRoot = process.getuid?.() === 0 && "root ignores folder permissions";
/** Provider call context; a test that asserts on checkpoints overrides `checkpoint`. */
export const ctx = {
  report: { step() {}, log() {} },
  signal: new AbortController().signal,
  checkpoint: async (_resource: unknown) => {},
};

/** Whether this pid still runs a fake tunnel (test/fake-ssh.sh execs `sleep 100000`): a process that reuses the pid counts only if it runs that too. */
export const alive = (pid: number) => {
  try {
    return execFileSync("ps", ["-o", "command=", "-p", String(pid)], { encoding: "utf8" }).trim() === "sleep 100000";
  } catch (error) {
    // ps exits 1 for a pid that is gone; any other failure must not read a live tunnel as dead.
    if ((error as { status?: number }).status === 1) return false;
    throw error;
  }
};

const here = (name: string) => fileURLToPath(new URL(name, import.meta.url));
export const FAKE_ENV = ["FAKE_ONA_ENVIRONMENTS", "FAKE_ONA_LOG", "FAKE_ONA_PROJECTS", "FAKE_SSH_HOME", "FAKE_SSH_LOG"];

export async function startHost(
  options: Pick<CreateFakePluginHostOptions, "sdk" | "machineBootstrap" | "machineResource">,
  // A test that needs a plugin failing at start passes its own (test/e2e-host.test.ts).
  start: typeof plugin = plugin,
) {
  const dir = mkdtempSync(join(tmpdir(), "bb-ona-e2e-"));
  const state = join(dir, "environments.json");
  const log = join(dir, "ona.log");
  const sshLog = join(dir, "ssh.log");
  const health = http.createServer((req, res) => res.writeHead(req.url === "/health" ? 200 : 404).end());
  let host: FakePluginHost | undefined;
  // A throwing disposal must not skip the release below; its error comes out unless the release throws as well.
  const close = async () => {
    try {
      await host?.harness.lifecycle.dispose();
    } finally {
      health.close();
      for (const key of FAKE_ENV) delete process.env[key];
      rmSync(dir, { recursive: true, force: true });
    }
  };
  try {
    writeFileSync(state, "[]");
    writeFileSync(log, "");
    process.env.FAKE_ONA_ENVIRONMENTS = state;
    process.env.FAKE_ONA_LOG = log;
    process.env.FAKE_ONA_PROJECTS = here("./fixtures/ona/projects.json");
    writeFileSync(sshLog, "");
    process.env.FAKE_SSH_LOG = sshLog;
    process.env.FAKE_SSH_HOME = dir;
    await new Promise<void>((resolve) => health.listen(0, "127.0.0.1", resolve));
    host = createFakePluginHost({
      ...options,
      pluginId: "ona",
      loopbackBaseUrl: `http://127.0.0.1:${(health.address() as AddressInfo).port}`,
      settings: {
        onaPath: here("./fake-ona.mjs"),
        sshPath: here("./fake-ssh.sh"),
        machineDataDir: "",
        codexSqliteHome: "",
      },
    });
    await start(host.bb);
  } catch (error) {
    // The plugin's error is the one to report: a failing close must not replace it.
    await close().catch(() => {});
    throw error;
  }
  const provider = host.harness.registrations.machineProviders.get("ona")!;
  const envs = (): Env[] => JSON.parse(readFileSync(state, "utf8")) as Env[];
  const patchBox = (envId: string, patch: Partial<Env["status"]>) =>
    writeFileSync(
      state,
      JSON.stringify(envs().map((e) => (e.id === envId ? { ...e, status: { ...e.status, ...patch } } : e))),
    );
  /**
   * `ona` calls since the last read, without the `--timeout` and `-o json` every
   * call carries. `environment list` calls are dropped (a `get` is kept): the
   * tunnel loop runs one in the background at a time of its own choosing. A
   * scenario that counts them reads the log itself (test/e2e-tunnel.test.ts).
   */
  const onaCalls = () => {
    const lines = readFileSync(log, "utf8").split("\n");
    writeFileSync(log, "");
    return lines
      .map((line) => line.replace(/ -o json| --timeout \d+s/g, ""))
      .filter((line) => line !== "environment list" && line !== "");
  };
  /**
   * `ssh` calls since the last read. A tunnel's `ssh -N` is left out: the tunnel
   * loop opens one whenever a box is connected, at its own pace.
   */
  const sshCalls = () => {
    const lines = readFileSync(sshLog, "utf8").split("\n");
    writeFileSync(sshLog, "");
    return lines.filter((line) => line !== "" && !line.split(" ").includes("-N"));
  };
  /** The `-R` argument of every tunnel's `ssh -N` so far; reads without clearing the log. */
  const tunnelForwards = () =>
    readFileSync(sshLog, "utf8")
      .split("\n")
      .map((line) => line.split(" "))
      .filter((args) => args.includes("-N"))
      .map((args) => args[args.indexOf("-R") + 1]!);
  /** Pids of every tunnel the fake started so far, running or not (test/fake-ssh.sh writes them). */
  const tunnelPids = (): number[] => {
    const file = join(dir, "tunnel-pids");
    return existsSync(file) ? readFileSync(file, "utf8").split("\n").filter(Boolean).map(Number) : [];
  };
  const bbPort = (health.address() as AddressInfo).port;
  return {
    host,
    provider,
    dir,
    bbPort,
    tunnelForwards,
    state,
    log,
    envs,
    patchBox,
    onaCalls,
    sshCalls,
    tunnelPids,
    close,
  };
}
