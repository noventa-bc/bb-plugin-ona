// The connect path, driven through `create` (adopt mode), `resume` and `reconnect` in the fake host of
// ./provider-fake.ts: the waits for a box Ona is starting or stopping, and the tunnel a failed connect closes.
// setTimeout and Date are mocked, so each tick is one poll interval and the tests are instant.
import assert from "node:assert/strict";
import { test } from "node:test";
import { settle, tick, useFakeClock } from "./fake-clock.ts";
import { adoptedResource, box, connectCalls, gated, lifecycle, register, resume, start } from "./provider-fake.ts";
import type { OnaEnvironment } from "../src/ona.ts";

useFakeClock();

const waitLines = (logs: { message: string }[]) =>
  logs.map((entry) => entry.message).filter((message) => message.includes("waiting for Ona"));

test("a STARTING box that settles to STOPPING waits for the stop, logs each wait, then starts (fails if it starts a stopping box, or a wait writes no log line or writes it only after the wait ends, or a wait with no failed read writes a 'Waiting for Ona: ' step)", async () => {
  const { created, calls, tunnels, logs, steps } = start({
    found: box("STARTING"),
    phases: ["STARTING", "STOPPING", "STOPPING", "STOPPED", "RUNNING"],
  });
  await settle();
  assert.deepEqual(waitLines(logs), ["create: waiting for Ona to finish starting box"]);
  await tick(5_000, 3);
  assert.equal((await created).status, "created");
  assert.deepEqual(calls, [
    "get STARTING",
    "get STOPPING",
    "get STOPPING",
    "get STOPPED",
    "start",
    "get RUNNING",
    ...connectCalls,
  ]);
  assert.deepEqual(tunnels, ["ensure env-1"]);
  assert.deepEqual(waitLines(logs), [
    "create: waiting for Ona to finish starting box",
    "create: waiting for Ona to finish stopping box",
  ]);
  assert.ok(!steps.some((step) => step.startsWith("Waiting for Ona: ")));
});

test("bb's resume of a STOPPING box names resume in its wait line (fails if the line names a fixed caller)", async () => {
  const { resumed, logs } = resume({ found: box("STOPPING"), phases: ["STOPPING", "STOPPED", "RUNNING"] });
  await tick(5_000, 2);
  await resumed;
  assert.deepEqual(waitLines(logs), ["resume: waiting for Ona to finish stopping box"]);
});

test("a box that disappears while starting throws (fails if a missing box counts as settled)", async () => {
  const { created, calls } = start({ found: box("STARTING"), phases: ["STARTING", null] });
  // Past the 15-minute start wait, so a loop that keeps polling fails rather than hangs.
  await tick(5_000, 180);
  await assert.rejects(created, /disappeared while starting/);
  assert.deepEqual(calls, ["get STARTING", "get null"]);
});

test(
  "an abort during a wait rejects without another probe (fails if the wait sleeps out its interval)",
  { timeout: 1_000 },
  async () => {
    const { created, calls, controller } = start({ found: box("STARTING"), phases: ["STARTING"] });
    await tick(1_000);
    controller.abort(new Error("cancelled"));
    await assert.rejects(created, /cancelled/);
    assert.deepEqual(calls, ["get STARTING"]);
  },
);

// Bug: a caller that aborted as the wait's settling read returned still had Ona's start called.
test(
  "a create whose caller aborts as the wait's settling read returns STOPPED rejects and starts nothing (fails if ensureRunning skips the abort check before the start, checks it after the start step, or marks the trace started before it)",
  { timeout: 1_000 },
  async () => {
    const settling = () => (controller.abort(new Error("cancelled")), "STOPPED");
    const { created, calls, logs, steps, controller } = start({
      found: box("STARTING"),
      phases: ["STARTING", settling],
    });
    await tick(5_000);
    await assert.rejects(created, /cancelled/);
    assert.deepEqual(calls, ["get STARTING", "get STOPPED"]);
    assert.ok(!logs.some((entry) => entry.message.startsWith("metric start")));
    assert.ok(!steps.some((step) => step.startsWith("Starting Ona environment")));
    assert.ok(logs.some((entry) => /^metric connected via=create box=running secs=\d+ ok=0$/.test(entry.message)));
  },
);

test(
  "a create whose caller aborts before the start, on a stopped box, rejects and starts nothing (fails if the abort check runs only while a wait runs)",
  { timeout: 1_000 },
  async () => {
    const { created, calls, controller } = start({ found: box("STOPPED") });
    controller.abort(new Error("cancelled"));
    await assert.rejects(created, /cancelled/);
    assert.deepEqual(calls, []);
  },
);

// Bug: a failed read during the wait for Ona to finish starting a box failed the whole create.
test("a failed read while Ona starts the box is asked again, and the create connects without a start (fails if one failed read ends the wait)", async () => {
  const { created, calls } = start({
    found: box("STARTING"),
    phases: ["STARTING", new Error("ona get failed"), "RUNNING"],
  });
  await tick(5_000, 3);
  assert.equal((await created).status, "created");
  assert.deepEqual(calls.slice(0, 3), ["get STARTING", "get failed", "get RUNNING"]);
  assert.ok(!calls.includes("start"));
});

test("reads that fail until the start wait's deadline reject with the read's error (fails if the stale read is judged)", async () => {
  const { created, calls } = start({ found: box("STARTING"), phases: ["STARTING", new Error("ona get failed")] });
  await tick(5_000, 200);
  await assert.rejects(created, /ona get failed/);
  assert.ok(!calls.includes("start"));
});

test(
  "an abort while reads fail rejects with the abort (fails if the wait runs on to its deadline)",
  { timeout: 1_000 },
  async () => {
    const { created, calls, controller } = start({
      found: box("STARTING"),
      phases: ["STARTING", new Error("ona get failed")],
    });
    await tick(5_000, 1);
    await settle();
    controller.abort(new Error("cancelled"));
    await assert.rejects(created, /cancelled/);
    assert.deepEqual(calls, ["get STARTING", "get failed"]);
  },
);

test("reads that fail until the stop wait's deadline reject with the read's error and start nothing (fails if only the start wait fails on them)", async () => {
  const { resumed, calls } = resume({ found: box("STOPPING"), phases: ["STOPPING", new Error("ona get failed")] });
  await tick(5_000, 150);
  await assert.rejects(resumed, /ona get failed/);
  assert.ok(!calls.includes("start"));
});

test("a failed read while Ona stops the box is asked again, and the resume starts it once it reads stopped (fails if the stop wait rethrows a failed read)", async () => {
  const { resumed, calls } = resume({
    found: box("STOPPING"),
    phases: ["STOPPING", new Error("ona get failed"), "STOPPED", "RUNNING"],
  });
  await tick(5_000, 3);
  await resumed;
  assert.equal(calls.filter((call) => call === "start").length, 1);
});

test("a good read after failed reads is judged when the start wait runs out (fails if a good read leaves the earlier failure, or a second failure in a row ends the wait)", async () => {
  const { created, calls } = start({
    found: box("STARTING"),
    phases: ["STARTING", new Error("ona get failed"), new Error("ona get failed"), "STARTING"],
  });
  await tick(5_000, 200);
  await assert.rejects(created, /not started/);
  assert.ok(!calls.includes("start"));
});

const waitSteps = (steps: string[]) => steps.filter((step) => step.startsWith("Waiting for Ona"));

test("failed reads with one reason write one step, and a later STARTING read puts the wait line back (fails if a failed read keeps the wait line or repeats its step)", async () => {
  const { created, steps } = start({
    found: box("STARTING"),
    phases: ["STARTING", new Error("ona get failed"), new Error("ona get failed"), "STARTING", "RUNNING"],
  });
  await tick(5_000, 5);
  await created;
  assert.deepEqual(waitSteps(steps), [
    "Waiting for Ona to finish starting box",
    "Waiting for Ona: ona get failed",
    "Waiting for Ona to finish starting box",
  ]);
});

test("failed reads with two reasons write a step for each (fails if only the first reason shows)", async () => {
  const { created, steps } = start({
    found: box("STARTING"),
    phases: ["STARTING", new Error("ona get failed"), new Error("ona timed out"), "RUNNING"],
  });
  await tick(5_000, 4);
  await created;
  assert.deepEqual(waitSteps(steps), [
    "Waiting for Ona to finish starting box",
    "Waiting for Ona: ona get failed",
    "Waiting for Ona: ona timed out",
  ]);
});

test("failed reads in a start wait and then a stop wait each write their step and put their own wait line back (fails if a stop wait writes no failed-read step or does not put its wait line back, or a step text is carried from one wait into the next)", async () => {
  const { resumed, steps } = resume({
    found: box("STARTING"),
    phases: [
      "STARTING",
      new Error("ona get failed"),
      "STOPPING",
      new Error("ona get failed"),
      "STOPPING",
      "STOPPED",
      "RUNNING",
    ],
  });
  await tick(5_000, 7);
  await resumed;
  assert.deepEqual(waitSteps(steps), [
    "Waiting for Ona to finish starting box",
    "Waiting for Ona: ona get failed",
    "Waiting for Ona to finish stopping box",
    "Waiting for Ona: ona get failed",
    "Waiting for Ona to finish stopping box",
  ]);
});

test("a failed read's step shows only the first line of its error (fails if Ona's stderr reaches the progress line, rule 7)", async () => {
  const { created, steps } = start({
    found: box("STARTING"),
    phases: ["STARTING", new Error("ona get failed\nsecret detail"), "RUNNING"],
  });
  await tick(5_000, 3);
  await created;
  assert.ok(steps.includes("Waiting for Ona: ona get failed"));
  assert.ok(!steps.some((step) => step.includes("secret detail")));
});

test('a read that fails as the caller aborts rejects with the abort and writes no step for it (fails if an aborted read writes a "Waiting for Ona: " step)', async () => {
  const abortThenFail = () => {
    controller.abort(new Error("cancelled"));
    throw new Error("ona get failed");
  };
  const { created, controller, steps } = start({ found: box("STARTING"), phases: ["STARTING", abortThenFail] });
  await tick(5_000, 1);
  await assert.rejects(created, /cancelled/);
  assert.ok(!steps.some((step) => step.startsWith("Waiting for Ona: ")));
});

// Bug: connect() opens the tunnel before the tunnel wait, preflight and bootstrap, so a resume or
// create that failed after it left the tunnel open, keeping awake a box bb doesn't show active (decision 0003).
test("a resume that fails at preflight closes the tunnel it opened and rethrows (fails if the tunnel stays open)", async () => {
  const { resumed, tunnels } = resume({ found: box("RUNNING"), phases: ["RUNNING"], preflightExit: 3 });
  await assert.rejects(resumed, /^Error: Devbox is missing bb prerequisites: missing: node$/);
  assert.deepEqual(tunnels, ["ensure env-1", "stop env-1"]);
});

test("a create that fails at preflight closes the tunnel it opened and rethrows (fails if the tunnel stays open)", async () => {
  const { created, tunnels } = start({ found: box("RUNNING"), preflightExit: 3 });
  await assert.rejects(created, /^Error: Devbox is missing bb prerequisites: missing: node$/);
  assert.deepEqual(tunnels, ["ensure env-1", "stop env-1"]);
});

// Bug: a failed adopt left an already-open tunnel up; bb's cleanup remove() closes it later anyway, so nothing
// keeps it for another machine on the box.
test("a failed adopt on a box with a tunnel up closes it", async () => {
  const { created, tunnels } = start({ found: box("RUNNING"), preflightExit: 3, tunnel: "up" });
  await assert.rejects(created, /^Error: Devbox is missing bb prerequisites: missing: node$/);
  assert.deepEqual(tunnels, ["ensure env-1", "stop env-1"]);
});

// Bug: the close keyed on "this call opened the tunnel", so a resume re-run after a stuck one found it
// open and left it open on failure, keeping awake a box bb doesn't show active (decision 0003).
test("a resume that fails with the box's tunnel already open, connecting or up, closes it", async () => {
  for (const tunnel of ["connecting", "up"] as const) {
    const { resumed, tunnels } = resume({ found: box("RUNNING"), phases: ["RUNNING"], preflightExit: 3, tunnel });
    await assert.rejects(resumed, /^Error: Devbox is missing bb prerequisites: missing: node$/);
    assert.deepEqual(tunnels, ["ensure env-1", "stop env-1"], tunnel);
  }
});

// Bug: a reconnect or wake that read the machine active reopened its box's tunnel after bb's suspend or remove
// closed it, keeping awake a box bb no longer shows active (R25, R31, decision 0003).
test("a reconnect whose box was closed after its mark throws and opens no tunnel", async () => {
  const { reconnect, mark, stop, open, calls } = register({ found: box("RUNNING") });
  const since = mark();
  stop("env-1");
  await assert.rejects(
    reconnect(adoptedResource, lifecycle().report, new AbortController().signal, since),
    /^Error: bb suspended or removed the machine on box while it connected, so its tunnel stays closed\.$/,
  );
  assert.equal(open.has("env-1"), false);
  assert.deepEqual(calls, ["get RUNNING", ...gated("ssh")]);
});

test("a wake whose box was closed after its mark throws and opens no tunnel", async () => {
  for (const phase of ["RUNNING", "STOPPED"]) {
    const { wake, mark, stop, open } = register({ found: box(phase), phases: [phase, "RUNNING"] });
    const since = mark();
    stop("env-1");
    await assert.rejects(
      wake(adoptedResource, lifecycle().report, new AbortController().signal, "wake-thread", since),
      /while it connected, so its tunnel stays closed/,
      phase,
    );
    assert.equal(open.has("env-1"), false, phase);
  }
});

test("a reconnect with a mark taken after the box's last close opens the tunnel and connects", async () => {
  const { reconnect, mark, stop, open, calls } = register({ found: box("RUNNING") });
  stop("env-1");
  await reconnect(adoptedResource, lifecycle().report, new AbortController().signal, mark());
  assert.equal(open.get("env-1"), "connecting");
  assert.deepEqual(calls, ["get RUNNING", ...connectCalls]);
});

test("a refused stale wake leaves the tunnel a newer flow opened, and that flow's mark still opens (fails if the refusal closes the box's tunnel)", async () => {
  const { wake, mark, ensure, stop, open, tunnels } = register({
    found: box("STOPPED"),
    phases: ["STOPPED", "RUNNING"],
  });
  const stale = mark();
  stop("env-1"); // bb suspends the machine
  const newer = mark();
  ensure("env-1", newer); // bb's resume opens the tunnel again
  await assert.rejects(
    wake(adoptedResource, lifecycle().report, new AbortController().signal, "wake-thread", stale),
    /while it connected, so its tunnel stays closed/,
  );
  assert.equal(open.get("env-1"), "connecting");
  assert.equal(ensure("env-1", newer), true);
  assert.equal(tunnels.filter((call) => call.startsWith("stop")).length, 1, "only bb's suspend closed it");
});

// The close lands while the call waits for Ona to finish starting the box: a mark taken after that wait would miss it.
test("bb's create and resume refuse the tunnel when the box is closed during the call (fails if either takes its mark late or passes none)", async () => {
  const starting = () => ({ found: box("STARTING"), phases: ["STARTING", "STARTING", "RUNNING"] });
  const created = start(starting());
  const resumed = resume(starting());
  await settle();
  created.stop("env-1");
  resumed.stop("env-1");
  await tick(5_000, 2);
  await assert.rejects(created.created, /while it connected, so its tunnel stays closed/);
  await assert.rejects(resumed.resumed, /while it connected, so its tunnel stays closed/);
  assert.deepEqual([created.open.has("env-1"), resumed.open.has("env-1")], [false, false]);
});

test("bb's create refuses the tunnel when the box is closed as the call starts (fails if create takes its mark after its first await)", async () => {
  const created = start({ found: box("RUNNING"), phases: ["RUNNING"] });
  created.stop("env-1");
  await assert.rejects(created.created, /while it connected, so its tunnel stays closed/);
  assert.equal(created.open.has("env-1"), false);
});

test("bb's create on a box whose tunnel was closed before the call opens the tunnel (fails if create's mark is a constant)", async () => {
  const { created, open } = start({ found: box("RUNNING"), closed: true });
  assert.equal((await created).status, "created");
  assert.equal(open.get("env-1"), "connecting");
});

test("bb's resume of a box whose tunnel was closed before the call opens the tunnel (fails if resume's mark is a constant)", async () => {
  const { resumed, open } = resume({ found: box("RUNNING"), phases: ["RUNNING"], closed: true });
  await resumed;
  assert.equal(open.get("env-1"), "connecting");
});

// Bug: connect stamped the idle clock, so each daemon heal (a reconnect from the sync pass), failed or not, restarted it
// and a box whose daemon kept dropping was never let go.
test("a reconnect, ok or failed, leaves the idle clock alone (fails if connect stamps it)", async () => {
  const ok = register({ found: box("RUNNING") });
  await ok.reconnect(adoptedResource, lifecycle().report, new AbortController().signal);
  const failed = register({ found: box("RUNNING"), preflightExit: 3 });
  await assert.rejects(failed.reconnect(adoptedResource, lifecycle().report, new AbortController().signal));
  assert.deepEqual([ok.connected, failed.connected], [[], []]);
});

test("bb's create and resume stamp the idle clock even when the connect throws (fails if either leaves it to connect)", async () => {
  const created = start({ found: box("RUNNING"), preflightExit: 3 });
  const resumed = resume({ found: box("RUNNING"), phases: ["RUNNING"], preflightExit: 3 });
  await assert.rejects(created.created, /missing bb prerequisites/);
  await assert.rejects(resumed.resumed, /missing bb prerequisites/);
  assert.deepEqual([created.connected, resumed.connected], [["env-1"], ["env-1"]]);
});

test("a wake the user asked for stamps the idle clock, a waiting thread's does not (fails if bb ona resume leaves the old clock)", async () => {
  for (const [cause, stamped] of [
    ["wake-cmd", ["env-1"]],
    ["wake-thread", []],
  ] as const) {
    const { wake, connected } = register({ found: box("RUNNING") });
    await wake(adoptedResource, lifecycle().report, new AbortController().signal, cause);
    assert.deepEqual(connected, stamped, cause);
  }
});

test("a rejected stamp in bb ona resume's wake or bb's resume still drops the no-stop flag, so the next suspend stops the box (fails if the stamp runs before the drop)", async () => {
  const signal = new AbortController().signal;
  for (const via of ["wake", "resume"] as const) {
    const { provider, wake, releasing, calls } = register({ found: box("RUNNING"), markFails: true });
    releasing.add("host-1");
    const call =
      via === "wake"
        ? wake(adoptedResource, lifecycle().report, signal, "wake-cmd")
        : provider.resume!({ ...lifecycle(), hostId: "host-1", resource: adoptedResource, signal });
    await assert.rejects(call, /bb storage is unreachable/, via);
    assert.equal(releasing.has("host-1"), false, via);
    await provider.suspend!({ ...lifecycle(), hostId: "host-1", resource: adoptedResource, signal });
    assert.ok(calls.includes("stop env-1"), via);
  }
});

const archived: OnaEnvironment = { ...box("STOPPED"), metadata: { name: "box", archivedAt: "2026-12-01T00:00:00Z" } };
const deleting: OnaEnvironment = { ...box("STOPPED"), spec: { desiredPhase: "ENVIRONMENT_PHASE_DELETED" } };
const gone: [OnaEnvironment, RegExp][] = [
  [archived, /^Error: Ona shows box archived, so it was not started\. Unarchive it in Ona, then try again\.$/],
  [deleting, /^Error: Ona shows box deleting, so it was not started\.$/],
];
const startLines = (logs: { message: string }[]) => logs.filter((entry) => entry.message.startsWith("metric start"));

// Bug: on main the provider's resume and the wake called Ona's start on an archived box and on a box Ona was deleting.
// A timeout: on a box it starts, the connect polls a clock that only ticks when the test says.
test(
  "bb's resume refuses a STOPPED box Ona archived or is deleting, and starts nothing (fails if ensureRunning starts it or a box that needs no wait writes a wait line)",
  { timeout: 1_000 },
  async () => {
    for (const [found, refusal] of gone) {
      const { resumed, calls, logs } = resume({ found });
      await assert.rejects(resumed, refusal);
      assert.deepEqual(calls, ["get STOPPED"]);
      assert.deepEqual(startLines(logs), []);
      assert.deepEqual(waitLines(logs), []);
    }
  },
);

test(
  "wake refuses a STOPPED box Ona archived or is deleting, and starts nothing (fails if ensureRunning starts it)",
  { timeout: 1_000 },
  async () => {
    for (const [found, refusal] of gone) {
      const { wake, calls, logs } = register({ found });
      await assert.rejects(wake(adoptedResource, lifecycle().report, new AbortController().signal), refusal);
      assert.deepEqual(calls, ["get STOPPED"]);
      assert.deepEqual(startLines(logs), []);
    }
  },
);

// Adopt finds a box through the listing, so this case uses a box the listing shows.
test(
  "adopting a STOPPED box Ona is deleting refuses, and starts nothing (fails if ensureRunning starts it)",
  { timeout: 1_000 },
  async () => {
    const { created, calls, logs } = start({ found: deleting });
    await assert.rejects(created, gone[1]![1]);
    assert.deepEqual(calls, []);
    assert.deepEqual(startLines(logs), []);
  },
);

test(
  "wake refuses a box whose phase is the bare prefix, and starts nothing (fails if a blank short phase reads as no refusal)",
  { timeout: 1_000 },
  async () => {
    const { wake, calls } = register({ found: box("") });
    await assert.rejects(
      wake(adoptedResource, lifecycle().report, new AbortController().signal),
      // Bug: the bare prefix printed an empty word: "Ona shows box , so it was not started."
      /^Error: Ona shows box unknown, so it was not started\.$/,
    );
    assert.ok(!calls.includes("start"), calls.join(", "));
  },
);
