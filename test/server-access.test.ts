// The server access provider bb asks before it enrolls a new machine: src/server-access.ts.
import assert from "node:assert/strict";
import { test } from "node:test";
import { tunnelServerAccess } from "../src/server-access.ts";

const access = tunnelServerAccess("ona", () => 4123);
const acquire = (key: string) => access.acquire({ key, hostId: "host-1", signal: new AbortController().signal });

// Bug: on bb 0.51.0 a create failed with bb's "Set a server URL reachable by machines": no provider told bb how a new
// devbox reaches the server.
test("acquire grants bb's loopback URL to this plugin's machine, keyed by its host (fails if a create gets no grant)", async () => {
  const key = JSON.stringify(["ona", "launch-1"]);
  const grant = { id: "host-1", serverUrl: "http://127.0.0.1:4123" };
  assert.deepEqual(await acquire(key), grant);
});

test("acquire refuses another plugin's machine and a key it can't read (fails if it grants them)", async () => {
  for (const key of [JSON.stringify(["other", "launch-1"]), "host-1", "{}", JSON.stringify({ 0: "ona" })]) {
    const result = await acquire(key);
    assert.ok("status" in result && result.status === "failed", key);
    assert.match(result.message, /set a server URL reachable by machines/i);
  }
});

test("availability is available and names no URL, so bb admits no new origin (fails if it carries a serverUrl)", async () => {
  assert.deepEqual(await access.availability(), { status: "available" });
});

// bb awaits release while it removes a machine, so a rejection would stop the removal.
test("release holds nothing to free (fails if it rejects)", async () => {
  await access.release({ key: JSON.stringify(["ona", "launch-1"]), hostId: "host-1", grantId: "host-1" });
});

// bb 0.51.0 treats a provider with no route kind as "custom"; naming it keeps that rank on a bb that ranks by kind.
test('routeKind is "custom", the kind bb 0.51.0 gives a provider without one (fails on any other kind)', () => {
  assert.equal(access.routeKind, "custom");
});
