import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { DAEMON_PROBE } from "../src/daemon-probe.ts";
import { brokenTools, partialPs, standIn } from "./sandbox.ts";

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

// --- daemon probe (rule 3), run locally ---

test("daemon probe finds a process running from the data folder, and only that", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "bb-ona-probe-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const dir = join(home, "data", ".bb-machines");
  await standIn(t, `${dir}/daemon`);
  const probe = (arg: string) =>
    spawnSync("bash", ["-c", DAEMON_PROBE, "probe", arg], { env: { ...process.env, HOME: home } }).status;
  assert.equal(probe(dir), 0);
  assert.equal(probe(join(home, "elsewhere")), 1, "the probe must not match its own command line");
});

// A box whose process listing can't be trusted answers unknown (exit 2).
test("a daemon probe that can't list processes answers unknown", () => {
  for (const [name, body] of brokenTools) {
    const bin = mkdtempSync(join(tmpdir(), "bb-ona-probe-"));
    try {
      writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
      const env = { ...process.env, HOME: bin, PATH: `${bin}:${process.env.PATH}` };
      assert.equal(spawnSync("bash", ["-c", DAEMON_PROBE, "probe", bin], { env }).status, 2, `${name}: ${body}`);
    } finally {
      rmSync(bin, { recursive: true, force: true });
    }
  }
  // bash also exits 2 on a syntax error, so the whole script must parse.
  assert.equal(spawnSync("bash", ["-n", "-c", DAEMON_PROBE]).status, 0);
});

// A ps that exits 1 is untrusted even when its listing still shows this shell: unknown (exit 2).
test("a daemon probe whose ps exits 1 after a listing without the daemon answers unknown", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "bb-ona-probe-"));
  const bin = mkdtempSync(join(tmpdir(), "bb-ona-probe-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  t.after(() => rmSync(bin, { recursive: true, force: true }));
  const dir = join(home, "data", ".bb-machines");
  const child = await standIn(t, `${dir}/daemon`);
  writeFileSync(join(bin, "ps"), `#!/bin/sh\n${partialPs(child.pid!)}\n`, { mode: 0o755 });
  const env = { ...process.env, HOME: home, PATH: `${bin}:${process.env.PATH}` };
  assert.equal(spawnSync("bash", ["-c", DAEMON_PROBE, "probe", dir], { env }).status, 2);
});

// A machine folder given through a symlink is matched through its resolved folder, with no ~/.bb-machines link.
test("a machine folder given through a symlink finds its daemon when ~/.bb-machines is absent", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "bb-ona-probe-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const machineFolder = join(home, "disk", "server-a");
  mkdirSync(join(machineFolder, "npm", "bin"), { recursive: true });
  symlinkSync(machineFolder, join(home, "alias"));
  await standIn(t, `${realpathSync(machineFolder)}/npm/bin/bb-app`);
  const env = { ...process.env, HOME: home };
  assert.equal(spawnSync("bash", ["-c", DAEMON_PROBE, "probe", join(home, "alias")], { env }).status, 0);
});

// A folder path with a newline can't be matched within one listing line, so the answer is unknown (exit 2).
test("a daemon probe whose folder path has a newline answers unknown", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "bb-ona-probe-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const data = join(home, "a\nb");
  mkdirSync(data, { recursive: true });
  symlinkSync(data, join(home, ".bb-machines"));
  await standIn(t, `${realpathSync(data)}/npm/bin/bb-app`);
  const env = { ...process.env, HOME: home };
  assert.equal(spawnSync("bash", ["-c", DAEMON_PROBE, "probe", ""], { env }).status, 2);
});

// The probe's own $(ps) subshell carries the folder in its command line; with no daemon running, it is not a match.
test("a probe with no daemon answers no daemon, though its own ps subshell names the folders", () => {
  const home = mkdtempSync(join(tmpdir(), "bb-ona-probe-"));
  try {
    const x = join(home, "X");
    mkdirSync(x, { recursive: true });
    const env = { ...process.env, HOME: home };
    assert.equal(spawnSync("bash", ["-c", DAEMON_PROBE, "probe", `${realpathSync(x)}/`], { env }).status, 1);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
