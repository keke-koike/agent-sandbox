import { randomUUID } from "node:crypto";
import { inspectSandboxWithIdentity, readSbx, sbx } from "../sandbox/sbx.ts";
import { REPOSITORY, SANDBOX_NAME } from "../sandbox/workspace.ts";
import { openPreviewBridge } from "./preview-bridge.ts";

/** セッション限定でホスト上の専用 MCP サーバーを登録・読み込みする。 */
export async function openPreviewSession(
  expectedId: string,
  publish: (port: number) => string | Promise<string>,
): Promise<{ close(): Promise<void> }> {
  const bridge = await openPreviewBridge(publish);
  const name = `agent-preview-${randomUUID()}`;
  let registered = false;
  let loadAttempted = false;
  let closePromise: Promise<void> | undefined;

  async function cleanup(): Promise<void> {
    const errors: unknown[] = [];
    try {
      await bridge.close();
    } catch (error) {
      errors.push(error);
    }
    if (loadAttempted) {
      try {
        const details = inspectSandboxWithIdentity(SANDBOX_NAME, expectedId);
        if (Array.isArray(details.mcp_servers) && details.mcp_servers.includes(name)) {
          sbx(["mcp", "unload", name, "--sandbox", SANDBOX_NAME]);
        }
      } catch (error) {
        errors.push(error);
      }
    }
    try {
      // 登録コマンドが途中で失敗した場合にも、その固有名だけを確認して削除する。
      if (registered || readSbx(["mcp", "ls", "--quiet"]).split(/\r?\n/).includes(name)) {
        sbx(["mcp", "rm", "--force", name]);
      }
    } catch (error) {
      errors.push(error);
    }
    if (errors.length) {
      throw new AggregateError(
        errors,
        `Preview MCP cleanup failed: ${errors.map(String).join("; ")}`,
      );
    }
  }
  function close(): Promise<void> {
    closePromise ??= cleanup();
    return closePromise;
  }

  try {
    inspectSandboxWithIdentity(SANDBOX_NAME, expectedId);
    sbx([
      "mcp",
      "add",
      name,
      "--command",
      process.execPath,
      "--dir",
      REPOSITORY,
      "--args",
      `scripts/mcp-tools/preview-mcp.ts,${bridge.socketPath}`,
    ]);
    registered = true;
    inspectSandboxWithIdentity(SANDBOX_NAME, expectedId);
    loadAttempted = true;
    sbx(["mcp", "load", name, "--sandbox", SANDBOX_NAME]);
    return { close };
  } catch (error) {
    try {
      await close();
    } catch (cleanupError) {
      throw new AggregateError(
        [error, cleanupError],
        `Preview MCP setup failed: ${String(error)}; ${String(cleanupError)}`,
      );
    }
    throw error;
  }
}
