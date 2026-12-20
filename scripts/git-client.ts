#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import net from "node:net";
import type { Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  GIT_DELEGATE_READY,
  GIT_SOCKET_ENV,
  MAX_BUNDLE_BYTES,
  encodePushRequest,
  repositoryFromPushUrls,
  readGitMessages,
} from "./git-protocol.ts";
import type { GitPushResponse } from "./git-protocol.ts";

// VM 内のソケットとホストが開始した sbx exec の標準入出力を接続する。
async function bridge(path: string): Promise<void> {
  let active: Socket | undefined;
  async function forward(socket: Socket): Promise<void> {
    let sent = false;
    const messages = readGitMessages(socket.iterator({ destroyOnReturn: false }));
    try {
      const { value } = await messages.next();
      if (value !== undefined) {
        sent = true;
        socket.pause();
        process.stdout.write(`${value}\n`);
      }
    } catch {
      socket.destroy();
    } finally {
      await messages.return(undefined);
      if (!sent && active === socket) {
        active = undefined;
        socket.destroy();
      }
    }
  }
  const server = net.createServer((socket) => {
    socket.on("error", () => {});
    if (active) {
      socket.end(`${JSON.stringify({ ok: false, message: "Another push is running" })}\n`);
      return;
    }
    active = socket;
    void forward(socket);
  });
  server.listen(path);
  await once(server, "listening");
  process.stdout.write(`${GIT_DELEGATE_READY}\n`);
  try {
    for await (const reply of readGitMessages(process.stdin)) {
      active?.end(`${reply}\n`);
      active = undefined;
    }
  } finally {
    active?.destroy();
    server.close();
  }
}

async function requestPush(socketPath: string, request: string): Promise<GitPushResponse> {
  const socket = net.createConnection(socketPath);
  try {
    await once(socket, "connect");
    socket.write(`${request}\n`);
    for await (const line of readGitMessages(socket)) {
      return JSON.parse(line) as GitPushResponse;
    }
    throw new Error("Git delegation disconnected");
  } finally {
    socket.destroy();
  }
}

async function push(): Promise<void> {
  const socketPath = process.env[GIT_SOCKET_ENV];
  if (!socketPath) {
    throw new Error("Git delegation is not enabled for this session");
  }
  const directory = mkdtempSync(join(tmpdir(), "sandbox-git-"));
  try {
    function originUrls(key: string): string[] {
      try {
        return execFileSync(
          "git",
          ["config", "--local", "--no-includes", "--null", "--get-all", key],
          { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
        )
          .split("\0")
          .slice(0, -1);
      } catch (error) {
        if ((error as { status?: number }).status === 1) {
          return [];
        }
        throw error;
      }
    }
    const pushUrls = originUrls("remote.origin.pushurl");
    const repository = repositoryFromPushUrls(
      pushUrls.length ? pushUrls : originUrls("remote.origin.url"),
    );
    const ref = new TextDecoder("utf-8", { fatal: true })
      .decode(execFileSync("git", ["symbolic-ref", "HEAD"]))
      .replace(/\n$/, "");
    if (!ref.startsWith("refs/heads/")) {
      throw new Error("Check out a local branch before pushing");
    }
    const branch = ref.slice("refs/heads/".length);
    const bundle = join(directory, "request.bundle");
    execFileSync("git", ["bundle", "create", bundle, ref]);
    if (statSync(bundle).size > MAX_BUNDLE_BYTES) {
      throw new Error(`Git bundle exceeds ${MAX_BUNDLE_BYTES / 1024 / 1024} MiB`);
    }
    const response = await requestPush(
      socketPath,
      encodePushRequest(repository, branch, readFileSync(bundle)),
    );
    if (!response.ok) {
      throw new Error(response.message);
    }
    console.log(`Pushed ${branch}`);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

async function main(): Promise<void> {
  if (process.argv[2] === "bridge" && process.argv.length === 4) {
    await bridge(process.argv[3]);
  } else if (process.argv[2] === "push" && process.argv.length === 3) {
    await push();
  } else {
    throw new Error("Usage: sandbox-git push");
  }
}

main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
