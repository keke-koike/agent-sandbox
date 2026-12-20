import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { PROFILE_DIRECTORY, SANDBOX_NAME } from "./workspace.ts";
import { guestCommandArgs, spawnSbx, spawnSbxPipe } from "./sbx.ts";
import { githubRemote, pushGitBundle } from "./git-repository.ts";
import type { GitPushTarget } from "./git-repository.ts";
import {
  GIT_SOCKET_ENV,
  GIT_DELEGATE_READY,
  readGitMessages,
  validateRepository,
} from "./git-protocol.ts";
import type { GitPushResponse } from "./git-protocol.ts";

/** VM の接続を通じて一件ずつ push を受け付け、認証情報を含まない結果を返す。 */
export async function serveGitRequests(
  targets: ReadonlyMap<string, GitPushTarget>,
  child: ChildProcessWithoutNullStreams,
  signal: AbortSignal,
): Promise<{ done: Promise<void> }> {
  child.stderr.resume();
  child.on("error", (error) => child.stdout.destroy(error));
  child.stdin.on("error", () => {});
  const cancelRead = () => child.stdout.destroy();
  signal.addEventListener("abort", cancelRead, { once: true });
  if (signal.aborted) {
    cancelRead();
  }
  const lines = readGitMessages(child.stdout);
  try {
    const { value } = await lines.next();
    if (value !== GIT_DELEGATE_READY) {
      throw new Error("Git delegation failed to start");
    }
  } catch (error) {
    signal.removeEventListener("abort", cancelRead);
    throw error;
  }
  const done = (async () => {
    try {
      for await (const line of lines) {
        if (signal.aborted) {
          break;
        }
        let response: GitPushResponse;
        try {
          const request = JSON.parse(line);
          const target = targets.get(validateRepository(request.repository));
          if (!target) {
            throw new Error("Git repository is not allowed");
          }
          await pushGitBundle(target, request, signal);
          response = { ok: true };
        } catch {
          response = { ok: false, message: "Git push rejected or failed" };
        }
        if (!signal.aborted && !child.stdin.write(`${JSON.stringify(response)}\n`)) {
          await once(child.stdin, "drain", { signal });
        }
      }
      if (!signal.aborted) {
        throw new Error("Git delegation disconnected");
      }
    } catch (error) {
      if (!signal.aborted) {
        throw error;
      }
    } finally {
      signal.removeEventListener("abort", cancelRead);
    }
  })();
  return { done };
}

/** 共通 VMのセッションに紐づく Git 代行役を開始する。 */
export async function startGitDelegate(
  repositories: readonly string[],
  sessionSignal: AbortSignal,
) {
  const name = SANDBOX_NAME;
  const targets = new Map(
    repositories.map((repository) => [
      validateRepository(repository),
      { remote: githubRemote(repository), storage: PROFILE_DIRECTORY },
    ]),
  );
  const socket = `/tmp/sandbox-git-${randomUUID()}.sock`;
  sessionSignal.throwIfAborted();
  const installSignal = AbortSignal.any([sessionSignal, AbortSignal.timeout(60_000)]);
  const install = spawnSbx(
    guestCommandArgs(
      name,
      `
      sudo -n mkdir -p /usr/local/lib/sandbox-git
      printf "%s" "$1" | sudo -n tee /usr/local/lib/sandbox-git/git-client.ts >/dev/null
      printf "%s" "$2" | sudo -n tee /usr/local/lib/sandbox-git/git-protocol.ts >/dev/null
      sudo -n chmod 755 /usr/local/lib/sandbox-git/git-client.ts
      sudo -n ln -sfn /usr/local/lib/sandbox-git/git-client.ts /usr/local/bin/sandbox-git
    `,
      readFileSync(join(import.meta.dirname, "git-client.ts"), "utf8"),
      readFileSync(join(import.meta.dirname, "git-protocol.ts"), "utf8"),
    ),
    installSignal,
  );
  try {
    const [status] = await once(install, "exit");
    if (status !== 0) {
      throw new Error("Git client installation failed");
    }
  } finally {
    if (install.exitCode === null && install.signalCode === null) {
      install.kill("SIGKILL");
    }
  }
  sessionSignal.throwIfAborted();
  const bridge = spawnSbxPipe([
    "exec",
    "--no-progress",
    "-i",
    name,
    "/usr/local/bin/sandbox-git",
    "bridge",
    socket,
  ]);
  const controller = new AbortController();
  const signal = AbortSignal.any([sessionSignal, controller.signal]);
  bridge.once("exit", () => controller.abort());
  const cleanup = () => {
    bridge.kill("SIGKILL");
    bridge.stdin.destroy();
    bridge.stderr.destroy();
  };
  signal.addEventListener("abort", cleanup, { once: true });
  const startupTimeout = setTimeout(() => controller.abort(), 15_000);
  try {
    const { done } = await serveGitRequests(targets, bridge, signal);
    const failure = done.then(() => {
      throw new Error("Git delegation ended");
    });
    // 呼び出し元がセッション監視を開始する前に切断された場合も扱う。
    failure.catch(() => {});
    return {
      runArgs: ["--env", `${GIT_SOCKET_ENV}=${socket}`],
      failure,
      async close() {
        controller.abort();
        await done.catch(() => {});
      },
    };
  } catch (error) {
    controller.abort();
    throw error;
  } finally {
    clearTimeout(startupTimeout);
  }
}
