import net from "node:net";

export const noop = { debug() {}, info() {}, warn() {}, error() {} };

/** Opens a raw connection to `port` and sends an upgrade request; the client keeps its side open until destroyed. */
export async function openUpgrade(port: number, path: string, method = "GET", extraHeaders = ""): Promise<net.Socket> {
  const socket = net.connect({ port, host: "127.0.0.1", allowHalfOpen: true });
  await new Promise((resolve, reject) => socket.once("connect", resolve).once("error", reject));
  socket.write(
    `${method} ${path} HTTP/1.1\r\nhost: x\r\nconnection: Upgrade\r\nupgrade: websocket\r\nx-bb-gate-auth: machine\r\n${extraHeaders}\r\n`,
  );
  return socket;
}
