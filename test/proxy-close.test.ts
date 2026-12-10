import assert from "node:assert/strict";
import net from "node:net";
import { test } from "node:test";
import { startDaemonProxy } from "../src/proxy.ts";
import { noop, openUpgrade } from "./proxy-fakes.ts";

const ACCEPT = "HTTP/1.1 101 Switching\r\nupgrade: websocket\r\nconnection: Upgrade\r\n\r\n";

/** A fake bb that answers each connection's first bytes with `reply` (or nothing) and keeps it open. */
async function fakeBb(reply: string | null) {
  const sockets: net.Socket[] = [];
  let gotBytes!: () => void;
  let gotEnd!: () => void;
  const firstBytes = new Promise<void>((r) => (gotBytes = r));
  const firstEnded = new Promise<void>((r) => (gotEnd = r));
  const server = net.createServer({ allowHalfOpen: true }, (s) => {
    sockets.push(s);
    s.on("end", gotEnd);
    s.once("data", () => {
      if (reply !== null) s.write(reply);
      gotBytes();
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const url = new URL(`http://127.0.0.1:${(server.address() as net.AddressInfo).port}`);
  const stop = () => {
    for (const s of sockets) s.destroy();
    server.close();
  };
  return { url, firstBytes, firstEnded, stop };
}

/** Rejects after `ms` so a hang is a named failure. */
function within<T>(promise: Promise<T>, ms: number, what: string): Promise<T> {
  const hang = new Promise<never>((_, reject) =>
    setTimeout(() => reject(new Error(`${what} within ${ms} ms`)), ms).unref(),
  );
  return Promise.race([promise, hang]);
}

const tcpSockets = () => process.getActiveResourcesInfo().filter((name) => name === "TCPSocketWrap").length;

/** The socket count once it has stopped changing (at most 2 s). */
async function settledSockets() {
  let last = -1;
  for (let i = 0; i < 40 && tcpSockets() !== last; i++) {
    last = tcpSockets();
    await new Promise((r) => setTimeout(r, 50));
  }
  return last;
}

async function socketsBackTo(count: number) {
  for (let i = 0; i < 100 && tcpSockets() !== count; i++) await new Promise((r) => setTimeout(r, 20));
  assert.equal(tcpSockets(), count, "the proxy released its socket");
}

/** Opens an upgrade through a proxy in front of a fake bb, runs `body`, and always cleans up. */
async function withUpgrade(
  path: string,
  reply: string | null,
  body: (ctx: {
    client: net.Socket;
    bb: Awaited<ReturnType<typeof fakeBb>>;
    close: () => Promise<void>;
  }) => Promise<void>,
  extraHeaders = "",
) {
  const bb = await fakeBb(reply);
  const proxy = await startDaemonProxy(() => bb.url, noop);
  let client: net.Socket | undefined;
  try {
    client = await openUpgrade(proxy.port, path, "GET", extraHeaders);
    await body({ client, bb, close: proxy.close });
  } finally {
    client?.destroy();
    bb.stop();
    void proxy.close();
  }
}

/** The client's first reply bytes; a close, an error or 2 s without them is a failure, not a hang. */
const firstData = (client: net.Socket) =>
  within(
    new Promise<string>((resolve, reject) => {
      client.once("data", (d) => resolve(String(d)));
      client.once("error", reject);
      client.once("end", () => reject(new Error("closed before a reply")));
    }),
    2000,
    "a reply arrives",
  );

// Bug: close() never resolved after a refused upgrade whose client kept its side open.
test("close() resolves after a refused upgrade", () =>
  withUpgrade("/api/ws", null, async ({ client, close }) => {
    await firstData(client);
    await within(close(), 2000, "close() resolves");
  }));

// Bug: close() never resolved after bb rejected an upgrade and the client kept its side open.
test("close() resolves after bb rejects an upgrade", () =>
  withUpgrade("/internal/ws", "HTTP/1.1 401 No\r\n\r\n", async ({ client, close }) => {
    await firstData(client);
    await within(close(), 2000, "close() resolves");
  }));

// Bug: close() never resolved while a spliced WebSocket was open.
test("close() resolves with an open WebSocket and drops the connection to bb", () =>
  withUpgrade("/internal/ws", ACCEPT, async ({ client, bb, close }) => {
    await firstData(client);
    await within(close(), 2000, "close() resolves");
    await within(bb.firstEnded, 2000, "bb sees its socket end");
  }));

// Bug: close() never resolved while an upgrade waited for bb's answer.
test("close() resolves while bb has not answered an upgrade", () =>
  withUpgrade("/internal/ws", null, async ({ bb, close }) => {
    await within(bb.firstBytes, 2000, "bb gets the upgrade");
    await within(close(), 2000, "close() resolves");
  }));

test("close() resolves with a forwarded request bb never answers", async () => {
  const bb = await fakeBb(null);
  const proxy = await startDaemonProxy(() => bb.url, noop);
  const client = net.connect({ port: proxy.port, host: "127.0.0.1", allowHalfOpen: true });
  try {
    client.write("GET /health HTTP/1.1\r\nhost: x\r\n\r\n");
    await within(bb.firstBytes, 2000, "bb gets the request");
    await within(proxy.close(), 2000, "close() resolves");
  } finally {
    client.destroy();
    bb.stop();
    void proxy.close();
  }
});

// Bug: a client reset after a refused upgrade raised an unhandled error.
// node:test reports an uncaught error as a failure of the running test.
test("a refused upgrade whose client resets raises no error", async () => {
  const proxy = await startDaemonProxy(() => new URL("http://127.0.0.1:9"), noop);
  let client: net.Socket | undefined;
  try {
    const before = await settledSockets();
    client = await openUpgrade(proxy.port, "/api/ws");
    assert.match(await firstData(client), /^HTTP\/1\.1 403/);
    assert.ok(tcpSockets() > before, "the count sees the open sockets");
    client.resetAndDestroy();
    await socketsBackTo(before);
  } finally {
    client?.destroy();
    void proxy.close();
  }
});

test("a refused upgrade with a declared body that never arrives is answered 403", () =>
  withUpgrade(
    "/api/ws",
    null,
    async ({ client, close }) => {
      assert.match(await firstData(client), /^HTTP\/1\.1 403/);
      await within(close(), 2000, "close() resolves");
    },
    "content-length: 5\r\n",
  ));
