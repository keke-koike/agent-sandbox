import { execFileSync } from "node:child_process";
import { closeSync, openSync } from "node:fs";
import { join } from "node:path";
import { isEmptyCollection, readSbx, sbx } from "./sbx.ts";
import { PROFILE_DIRECTORY, SANDBOX_NAME } from "./workspace.ts";

export function previewMapping(port: number): string {
  return `127.0.0.1:${port}:${port}/tcp4`;
}

/** 公開操作と停止を直列化する。セッション全体の管理ロックとは独立して取得する。 */
export function withPortLock(operation: () => void): void {
  const lock = openSync(join(PROFILE_DIRECTORY, "ports.lock"), "a", 0o600);
  try {
    execFileSync("/usr/bin/lockf", ["3"], { stdio: ["inherit", "inherit", "inherit", lock] });
    operation();
  } finally {
    closeSync(lock);
  }
}

/** 管理 CLI が使う公開形式だけを解除し、解除失敗時も VM を停止する。 */
export function stopWithPreviews(): void {
  try {
    const mappings = JSON.parse(readSbx(["port", "ls", SANDBOX_NAME, "--json"]));
    if (isEmptyCollection(mappings)) {
      return;
    }
    if (!Array.isArray(mappings)) {
      throw new Error("Invalid sandbox port mappings");
    }
    for (const mapping of mappings) {
      const port = mapping.sandbox_port;
      if (
        Number.isInteger(port) &&
        port >= 1 &&
        port <= 65535 &&
        mapping.host_ip === "127.0.0.1" &&
        mapping.host_port === port &&
        mapping.protocol === "tcp4"
      ) {
        sbx(["port", "unpublish", SANDBOX_NAME, previewMapping(port)]);
      }
    }
  } finally {
    sbx(["stop", SANDBOX_NAME]);
  }
}
