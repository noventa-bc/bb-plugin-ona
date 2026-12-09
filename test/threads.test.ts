import assert from "node:assert/strict";
import { test } from "node:test";
import {
  hostIsBusy,
  liveThreads,
  STUCK_THREAD_MS,
  stuckThreads,
  threadStatuses,
  type LiveThreadsArgs,
} from "../src/threads.ts";

test("a host with an agent turn in flight is busy", () => {
  assert.equal(hostIsBusy(["idle", "error"]), false);
  assert.equal(hostIsBusy(["idle", "active"]), true);
  assert.equal(hostIsBusy(threadStatuses([{ status: "idle", queuedWork: "waiting" }, { status: "idle" }])), true);
});

// Bug: the owner couldn't see why a box was never released.
test("stuckThreads flags busy threads with no update for over 6h", () => {
  const now = 100 * STUCK_THREAD_MS;
  const old = now - STUCK_THREAD_MS - 1;
  const threads = [
    { id: "stuck", status: "active", updatedAt: old },
    { id: "queued", status: "idle", queuedWork: "waiting", updatedAt: old },
    { id: "recent", status: "active", updatedAt: now - 1 },
    { id: "idle", status: "idle", updatedAt: old },
  ];
  assert.deepEqual(
    stuckThreads(threads, now).map((thread) => `${thread.id} ${thread.status}`),
    ["stuck active", "queued pending"],
  );
});

test("liveThreads reads every page of bb's thread list (fails if it stops after the first page, or only on an empty page)", async () => {
  for (const length of [1001, 1000]) {
    const all = Array.from({ length }, (_, i) => ({ status: "idle", id: `t${i}` }));
    const sent: LiveThreadsArgs[] = [];
    const list = async (args: LiveThreadsArgs) => (sent.push(args), all.slice(args.offset, args.offset + args.limit));
    assert.deepEqual(await liveThreads({ list }, "host-1"), all);
    // 1000 rows: two full pages, then the empty page that says the list has ended.
    assert.deepEqual(
      sent.map(({ offset }) => offset),
      [0, 500, 1000],
      `${length} rows`,
    );
  }
});

// docs/sync.md: hidden threads (workflow workers, side chats) hold a box; archived ones never do.
test("liveThreads asks bb for this host's hidden threads and leaves out archived ones (fails if it drops either flag)", async () => {
  const sent: LiveThreadsArgs[] = [];
  await liveThreads({ list: async (args: LiveThreadsArgs) => (sent.push(args), []) }, "host-1");
  assert.deepEqual(sent, [{ hostId: "host-1", includeHidden: true, archived: false, limit: 500, offset: 0 }]);
});
