import { spawn } from "node:child_process";
import { once } from "node:events";
import { closeSync, openSync } from "node:fs";
import { join } from "node:path";
import { PROFILE_DIRECTORY } from "./workspace.ts";

/** 動的公開と、別ターミナルからの stop の間で VM 状態の変更を直列化する。 */
export async function withPreviewLock<T>(
  operation: () => T | Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  signal?.throwIfAborted();
  const fd = openSync(join(PROFILE_DIRECTORY, "preview.lock"), "a", 0o600);
  try {
    const lock = spawn("/usr/bin/lockf", ["3"], {
      stdio: ["ignore", "ignore", "inherit", fd],
      signal,
    });
    const [status] = await once(lock, "exit");
    if (status !== 0) {
      throw new Error("Failed to acquire preview lock");
    }
    signal?.throwIfAborted();
    return await operation();
  } finally {
    closeSync(fd);
  }
}
