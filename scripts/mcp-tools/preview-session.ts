import { randomUUID } from "node:crypto";
import { inspectSandboxWithIdentityAsync, readSbxAsync } from "../sandbox/sbx.ts";
import { SANDBOX_NAME } from "../sandbox/workspace.ts";
import { openPreviewMcp, PREVIEW_TOKEN_HEADER } from "./preview-mcp.ts";

/** セッション限定でホスト上の専用 MCP サーバーを登録・読み込みする。 */
export async function openPreviewSession(
  expectedId: string,
  publish: (port: number) => string | Promise<string>,
  signal?: AbortSignal,
): Promise<{ close(): Promise<void> }> {
  signal?.throwIfAborted();
  const mcp = await openPreviewMcp(expectedId, publish);
  const name = `agent-preview-${randomUUID()}`;
  let registered = false;
  let closePromise: Promise<void> | undefined;

  async function cleanup(): Promise<void> {
    const errors: unknown[] = [];
    const actions = [
      () => mcp.close(),
      async () => {
        if (registered) {
          const details = await inspectSandboxWithIdentityAsync(SANDBOX_NAME, expectedId);
          if (Array.isArray(details.mcp_servers) && details.mcp_servers.includes(name)) {
            await readSbxAsync(["mcp", "unload", name, "--sandbox", SANDBOX_NAME]);
          }
        }
      },
      async () => {
        // 登録途中の失敗でも固有名の登録だけを削除する。
        if (
          registered ||
          (await readSbxAsync(["mcp", "ls", "--quiet"])).split(/\r?\n/).includes(name)
        ) {
          await readSbxAsync(["mcp", "rm", "--force", name]);
        }
      },
    ];
    for (const action of actions) {
      try {
        await action();
      } catch (error) {
        errors.push(error);
      }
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
    await inspectSandboxWithIdentityAsync(SANDBOX_NAME, expectedId, readSbxAsync, signal);
    // sbx は登録時に同じプロセスの HTTP サーバーへ接続するため、非同期で実行する。
    await readSbxAsync(
      [
        "mcp",
        "add",
        name,
        "--url",
        mcp.url.href,
        "--header",
        `${PREVIEW_TOKEN_HEADER}: ${mcp.token}`,
        "--sandbox-identity-headers",
        "--skip-auth",
      ],
      signal,
    );
    registered = true;
    await inspectSandboxWithIdentityAsync(SANDBOX_NAME, expectedId, readSbxAsync, signal);
    await readSbxAsync(["mcp", "load", name, "--sandbox", SANDBOX_NAME], signal);
    return { close };
  } catch (error) {
    const failure = signal?.aborted ? signal.reason : error;
    if (failure instanceof Error) {
      // execFile のエラーメッセージには MCP 登録時のヘッダー引数が含まれる。
      failure.message = failure.message.replaceAll(mcp.token, "[redacted]");
    }
    try {
      await close();
    } catch (cleanupError) {
      throw new AggregateError(
        [failure, cleanupError],
        `Preview MCP setup failed: ${String(failure)}; ${String(cleanupError)}`,
      );
    }
    throw failure;
  }
}
