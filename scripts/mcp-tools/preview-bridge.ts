import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { createConnection, createServer } from "node:net";
import type { Socket } from "node:net";
import { join } from "node:path";
import { parsePreviewPort } from "./preview-ports.ts";

const MAX_MESSAGE_BYTES = 1024;
const REQUEST_TIMEOUT = 60_000;

type PreviewReply = { url: string } | { error: string };

/** ホスト側の管理セッションにだけ到達する、公開要求専用のソケットを作る。 */
export async function openPreviewBridge(
  publish: (port: number) => string | Promise<string>,
): Promise<{ socketPath: string; close(): Promise<void> }> {
  const directory = mkdtempSync("/private/tmp/agent-preview-");
  const socketPath = join(directory, "preview.sock");
  const sockets = new Set<Socket>();
  let closing = false;
  let pending = Promise.resolve();
  let closePromise: Promise<void> | undefined;
  const server = createServer((socket) => {
    if (closing) {
      socket.destroy();
      return;
    }
    sockets.add(socket);
    socket.setEncoding("utf8");
    socket.setTimeout(REQUEST_TIMEOUT, () => socket.destroy());
    socket.on("error", () => {});
    socket.once("close", () => sockets.delete(socket));
    let buffer = "";
    let replied = false;
    function reply(result: PreviewReply): void {
      replied = true;
      if (!socket.destroyed) {
        socket.end(JSON.stringify(result) + "\n");
      }
    }
    socket.on("data", (chunk: string) => {
      if (closing || replied) {
        return;
      }
      buffer += chunk;
      if (Buffer.byteLength(buffer) > MAX_MESSAGE_BYTES) {
        reply({ error: "Preview request too large" });
        return;
      }
      if (!buffer.includes("\n")) {
        return;
      }
      let port: number;
      try {
        if (!buffer.endsWith("\n") || buffer.slice(0, -1).includes("\n")) {
          throw new Error("Expected one request");
        }
        port = parsePreviewPort(JSON.parse(buffer));
      } catch {
        reply({ error: "Invalid preview request" });
        return;
      }
      replied = true;
      pending = pending.then(async () => {
        if (closing || socket.destroyed) {
          return;
        }
        try {
          reply({ url: await publish(port) });
        } catch (error) {
          console.error(
            "Preview publication failed:",
            error instanceof Error ? error.message : error,
          );
          reply({ error: "Preview publication failed" });
        }
      });
    });
  });
  try {
    server.listen(socketPath);
    await once(server, "listening");
  } catch (error) {
    rmSync(directory, { recursive: true, force: true });
    throw error;
  }
  return {
    socketPath,
    close(): Promise<void> {
      if (!closePromise) {
        closing = true;
        for (const socket of sockets) {
          socket.destroy();
        }
        const closed = new Promise<void>((resolve, reject) => {
          server.close((error) => (error ? reject(error) : resolve()));
        });
        closePromise = Promise.all([closed, pending])
          .then(() => {})
          .finally(() => rmSync(directory, { recursive: true, force: true }));
      }
      return closePromise;
    },
  };
}

/** MCP プロセスから管理セッションにポート番号だけを渡す。 */
export function requestPreview(socketPath: string, port: number): Promise<string> {
  parsePreviewPort({ port });
  return new Promise((resolve, reject) => {
    const socket = createConnection(socketPath);
    let buffer = "";
    socket.setEncoding("utf8");
    socket.setTimeout(REQUEST_TIMEOUT, () =>
      socket.destroy(new Error("Preview request timed out")),
    );
    socket.once("error", reject);
    socket.once("connect", () => socket.write(JSON.stringify({ port }) + "\n"));
    socket.on("data", (chunk: string) => {
      buffer += chunk;
      if (Buffer.byteLength(buffer) > MAX_MESSAGE_BYTES) {
        socket.destroy(new Error("Preview response too large"));
      }
    });
    socket.once("end", () => {
      try {
        const reply: PreviewReply = JSON.parse(buffer);
        if ("error" in reply) {
          throw new Error(reply.error);
        }
        const url = new URL(reply.url);
        if (
          url.protocol !== "http:" ||
          url.hostname !== "127.0.0.1" ||
          url.username ||
          url.password ||
          url.pathname !== "/" ||
          url.search ||
          url.hash
        ) {
          throw new Error("Invalid preview URL");
        }
        resolve(reply.url);
      } catch (error) {
        reject(error);
      }
    });
    socket.once("close", () => reject(new Error("Preview connection closed")));
  });
}
