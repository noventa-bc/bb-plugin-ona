import assert from "node:assert/strict";
import { test } from "node:test";
import { isRunningAndStaying, type OnaEnvironment } from "../src/ona.ts";

const box = (phase: string, desiredPhase?: string) =>
  ({
    id: "env-1",
    status: { phase: `ENVIRONMENT_PHASE_${phase}` },
    spec: desiredPhase ? { desiredPhase: `ENVIRONMENT_PHASE_${desiredPhase}` } : {},
  }) as OnaEnvironment;

test("a box is running and staying only while RUNNING with no stop or delete under way", () => {
  assert.equal(isRunningAndStaying(box("RUNNING", "RUNNING")), true);
  assert.equal(isRunningAndStaying(box("RUNNING")), true);
  assert.equal(isRunningAndStaying(box("RUNNING", "STOPPED")), false);
  assert.equal(isRunningAndStaying(box("RUNNING", "DELETED")), false);
  assert.equal(isRunningAndStaying(box("STOPPED")), false);
  assert.equal(isRunningAndStaying(undefined), false);
});
