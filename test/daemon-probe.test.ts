import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { DAEMON_PROBE } from "../src/provider.ts";
import { standIn } from "./sandbox.ts";

/**
 * A home whose ~/.bb-machines holds machine folder server-a, with a stand-in daemon run from the folder's resolved
 * path. With `linked`, ~/.bb-machines is a link to a folder elsewhere. Returns the probe's exit code with no other
 * folder given.
 */
async function probeMachinesHome(t: TestContext, linked: boolean): Promise<number | null> {
  const home = mkdtempSync(join(tmpdir(), "bb-ona-probe-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const root = linked ? join(home, "disk") : join(home, ".bb-machines");
  mkdirSync(join(root, "server-a"), { recursive: true });
  if (linked) symlinkSync(root, join(home, ".bb-machines"));
  await standIn(t, `${realpathSync(root)}/server-a/npm/bin/bb-app`);
  const env = { ...process.env, HOME: home };
  return spawnSync("bash", ["-c", DAEMON_PROBE, "probe", ""], { env }).status;
}

// On a box whose ~/.bb-machines is a link, bb starts the daemon from the resolved folder.
test("a daemon run from ~/.bb-machines, a plain folder or a link's target, is found (fails if the probe ignores the link's target)", async (t) => {
  assert.equal(await probeMachinesHome(t, true), 0, "linked");
  assert.equal(await probeMachinesHome(t, false), 0, "plain");
});

// Folder paths reach awk through the environment, so a backslash in one is matched as written.
test("a machine folder whose path has a backslash still finds its daemon", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "bb-ona-probe-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const disk = join(home, "back\\tdisk");
  mkdirSync(join(disk, "server-a"), { recursive: true });
  symlinkSync(disk, join(home, ".bb-machines"));
  await standIn(t, `${realpathSync(disk)}/server-a/npm/bin/bb-app`);
  const env = { ...process.env, HOME: home };
  assert.equal(spawnSync("bash", ["-c", DAEMON_PROBE, "probe", ""], { env }).status, 0);
});
