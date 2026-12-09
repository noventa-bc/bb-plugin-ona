// The real server.ts in the SDK's fake host: the tunnel gate server.ts passes to the TunnelManager (safety rule 1).
import assert from "node:assert/strict";
import http from "node:http";
import { readFileSync, writeFileSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import { test } from "node:test";
import { ctx, local, startHost } from "./e2e-host.ts";

/** The `ona environment list` calls in the log so far: the gate asks one before each (re)connect. */
const listings = (log: string) =>
  readFileSync(log, "utf8")
    .split("\n")
    .filter((line) => line.startsWith("environment list"));

/** Kills the tunnel, then waits until the gate has asked Ona and a second has passed for any tunnel it opens. */
async function dropTunnel(pid: number, log: string) {
  const asked = listings(log).length;
  process.kill(pid, "SIGTERM");
  // The loop waits 2 s after a short-lived tunnel, then asks the gate.
  for (let waited = 0; listings(log).length === asked; waited += 100) {
    assert.ok(waited < 10_000, "the gate never asked Ona");
    await sleep(100);
  }
  await sleep(1_000);
}

test(
  "a dropped tunnel to a box Ona now shows stopped is not reopened (fails if the gate ignores Ona's answer)",
  local,
  async () => {
    const { provider, log, patchBox, tunnelPids, close } = await startHost({
      machineBootstrap: { bootstrap: async () => ({ hostId: "host-1" }) },
      machineResource: async () => null,
      // The gate schedules a pass for a stopped box; an unstubbed bb call throws, so the stubs keep that pass empty.
      sdk: {
        hosts: { list: async () => [] },
        environments: { list: async () => [] },
        threads: { list: async () => [] },
      },
    });
    try {
      const created = await provider.create({
        ...ctx,
        inputs: { mode: "create", project: "Sample Web" },
        key: "k",
        attempt: 1,
      });
      assert.equal(created.status, "created");
      const [pid] = tunnelPids();
      assert.ok(pid, "the create opened a tunnel");
      patchBox("env-1", { phase: "ENVIRONMENT_PHASE_STOPPED" });
      await dropTunnel(pid, log);
      assert.deepEqual(tunnelPids(), [pid], "no second tunnel");
    } finally {
      await close();
    }
  },
);

test(
  "a dropped tunnel to a box a good Ona listing leaves out is not reopened (fails if a missing box counts as running)",
  local,
  async () => {
    const { provider, log, state, envs, tunnelPids, close } = await startHost({
      machineBootstrap: { bootstrap: async () => ({ hostId: "host-1" }) },
      machineResource: async () => null,
    });
    try {
      const created = await provider.create({
        ...ctx,
        inputs: { mode: "create", project: "Sample Web" },
        key: "k",
        attempt: 1,
      });
      assert.equal(created.status, "created");
      const [pid] = tunnelPids();
      assert.ok(pid, "the create opened a tunnel");
      // The box is listed under another id, so the listing is not empty and leaves env-1 out.
      writeFileSync(state, JSON.stringify(envs().map((env) => ({ ...env, id: "env-2" }))));
      await dropTunnel(pid, log);
      assert.deepEqual(tunnelPids(), [pid], "no second tunnel");
    } finally {
      await close();
    }
  },
);

test(
  "a tunnel forwards bb's loopback port on the box to the proxy (fails if the tunnel ends at bb instead of the proxy)",
  local,
  async () => {
    const { provider, bbPort, tunnelForwards, close } = await startHost({
      machineBootstrap: { bootstrap: async () => ({ hostId: "host-1" }) },
      machineResource: async () => null,
    });
    try {
      const created = await provider.create({
        ...ctx,
        inputs: { mode: "create", project: "Sample Web" },
        key: "k",
        attempt: 1,
      });
      assert.equal(created.status, "created");
      // create does not wait for the tunnel's ssh -N.
      for (let i = 0; i < 100 && tunnelForwards().length === 0; i++) await sleep(50);
      const [forward] = tunnelForwards();
      const [remote, middle, localPort] = forward!.split(":");
      assert.deepEqual([remote, middle], [String(bbPort), "127.0.0.1"], forward);
      assert.notEqual(localPort, String(bbPort), "the local end is not bb's port");
      // Only the proxy answers the user API with 403; bb's stand-in here answers 404.
      const status = await new Promise<number>((resolve, reject) =>
        http
          .get(`http://127.0.0.1:${localPort}/api/v1/projects`, { timeout: 5_000 }, (res) =>
            resolve(res.resume().statusCode!),
          )
          .on("timeout", () => reject(new Error("no answer from the tunnel's local end")))
          .on("error", reject),
      );
      assert.equal(status, 403);
    } finally {
      await close();
    }
  },
);
