import { once } from "node:events";
import { PreviewPorts } from "../mcp-tools/preview-ports.ts";
import { openPreviewSession } from "../mcp-tools/preview-session.ts";
import { isDeepStrictEqual } from "node:util";
import { localNetworks } from "./network.ts";
import { withPreviewLock } from "./preview-lock.ts";
import { SANDBOX_NAME, WORKSPACE_DIRECTORY } from "./workspace.ts";
import {
  checkAllowedCredentials,
  guestCommandArgs,
  inspectSandboxWithIdentity,
  isEmptyCollection,
  readSbx,
  sbx,
  spawnSbx,
} from "./sbx.ts";

/**
 * 共通 VMの識別子・認証・ポートの状態を確認し、Codex セッションを開始する。
 * 接続ネットワークを監視し、セッション終了・中断時にはポートを解除して VM を停止する。
 */
export async function startSession(
  record: { id: string; networks: readonly string[] },
  command: "run" | "resume",
  ports: number[],
): Promise<void> {
  const name = SANDBOX_NAME;
  const details = inspectSandboxWithIdentity(name, record.id);
  if (!details.auth_mode?.toLowerCase().startsWith("oauth")) {
    throw new Error("OpenAI OAuth is required: sbx secret set openai --oauth");
  }
  const secrets = checkAllowedCredentials(
    ["secret", "ls", "--sandbox", name, "-q"],
    ["openai", "github"],
    "Additional credentials require separately verified controls",
  );
  if (!isEmptyCollection(JSON.parse(readSbx(["port", "ls", name, "--json"])))) {
    throw new Error("Existing port mappings must be reviewed and removed before launch");
  }
  const publisher = new PreviewPorts(record.id);
  let previewSession: Awaited<ReturnType<typeof openPreviewSession>> | undefined;
  const failures: unknown[] = [];
  let child: ReturnType<typeof spawnSbx> | undefined;
  const sessionAbort = new AbortController();
  let monitor: ReturnType<typeof setInterval> | undefined;
  let interrupted = false;
  const interrupt = () => {
    interrupted = true;
    child?.kill();
    sessionAbort.abort(new Error("Codex session interrupted"));
  };
  process.on("SIGINT", interrupt);
  process.on("SIGTERM", interrupt);
  try {
    function checkNetwork() {
      if (!isDeepStrictEqual(localNetworks(), record.networks)) {
        throw new Error("Host network changed; stopping the sandbox");
      }
    }
    // GitHub CLI の準備で先に VM を起動する場合も、通信ポリシーの前提を監視する。
    const networkChanged = new Promise<never>((_resolve, reject) => {
      monitor = setInterval(() => {
        try {
          checkNetwork();
        } catch (error) {
          reject(error);
          sessionAbort.abort(error);
        }
      }, 1000);
    });
    // セッション開始前の非同期処理中にも、ネットワーク変更の拒否を保持する。
    void networkChanged.catch(() => {});
    for (const port of ports) {
      await publisher.publishFixed(port, sessionAbort.signal);
    }
    const args = ["run", "--name", name, "--workdir", WORKSPACE_DIRECTORY];
    if (secrets.includes("github")) {
      // 認証値は sbx の管理下に置き、Git の接続方式は VM 内の設定で HTTPS に統一する。
      const setup = spawnSbx(
        guestCommandArgs(
          name,
          `
          gh auth setup-git --hostname github.com
          git config --global --replace-all --fixed-value url.https://github.com/.insteadOf git@github.com: git@github.com:
          git config --global --replace-all --fixed-value url.https://github.com/.insteadOf ssh://git@github.com/ ssh://git@github.com/
          `,
        ),
        AbortSignal.any([sessionAbort.signal, AbortSignal.timeout(60_000)]),
      );
      try {
        const [status] = await Promise.race([once(setup, "exit"), networkChanged]);
        if (status !== 0) {
          throw new Error("GitHub CLI setup failed");
        }
      } finally {
        if (setup.exitCode === null && setup.signalCode === null) {
          setup.kill("SIGKILL");
        }
      }
    }
    sessionAbort.signal.throwIfAborted();
    checkNetwork();
    previewSession = await openPreviewSession(
      record.id,
      (port) =>
        withPreviewLock(async () => {
          sessionAbort.signal.throwIfAborted();
          checkNetwork();
          const url = await publisher.publishDynamic(port, sessionAbort.signal);
          checkNetwork();
          return url;
        }, sessionAbort.signal),
      sessionAbort.signal,
    );
    sessionAbort.signal.throwIfAborted();
    checkNetwork();
    if (command === "resume") {
      args.push("--", "resume");
    }
    child = spawnSbx(args);
    const sessionExited = once(child, "exit");
    // 起動後に接続ネットワークが変わると検証済みの拒否ルールでは保証できなくなる。
    // Codex の終了とネットワーク監視のどちらかが先に完了した時点で後始末に移る。
    const [status, signal] = await Promise.race([sessionExited, networkChanged]);
    if (interrupted) {
      throw new Error("Codex session interrupted");
    }
    if (status !== 0) {
      throw new Error(`Codex session exited with status ${signal ?? status}`);
    }
  } catch (error) {
    failures.push(
      sessionAbort.signal.aborted && error instanceof Error && error.name === "AbortError"
        ? sessionAbort.signal.reason
        : error,
    );
  } finally {
    // 受付を終了してから公開を解除する。個別の失敗でも残りの後始末を試みる。
    clearInterval(monitor);
    sessionAbort.abort();
    if (child && child.exitCode === null && child.signalCode === null) {
      child.kill();
    }
    const actions = [
      () => previewSession?.close(),
      () => publisher.releaseAll(),
      () => {
        inspectSandboxWithIdentity(name, record.id);
        sbx(["stop", name]);
      },
    ];
    for (const action of actions) {
      try {
        await action();
      } catch (error) {
        failures.push(error);
      }
    }
    process.off("SIGINT", interrupt);
    process.off("SIGTERM", interrupt);
  }
  if (failures.length === 1) {
    throw failures[0];
  }
  if (failures.length > 1) {
    throw new AggregateError(
      failures,
      `Sandbox session cleanup failed: ${failures.map(String).join("; ")}`,
    );
  }
}
