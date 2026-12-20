import { once } from "node:events";
import { isDeepStrictEqual } from "node:util";
import { localNetworks } from "./network.ts";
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
  const publishedMappings: string[] = [];
  const failures: unknown[] = [];
  const sessionAbort = new AbortController();
  const interrupt = () => sessionAbort.abort(new Error("Codex session interrupted"));
  function checkNetwork() {
    try {
      if (!isDeepStrictEqual(localNetworks(), record.networks)) {
        throw new Error("Host network changed; stopping the sandbox");
      }
    } catch (error) {
      sessionAbort.abort(error);
    }
  }
  process.on("SIGINT", interrupt);
  process.on("SIGTERM", interrupt);
  // GitHub CLI の準備から Codex の終了まで、同じ中断シグナルで通信ポリシーの前提を監視する。
  const monitor = setInterval(checkNetwork, 1000);
  try {
    for (const port of ports) {
      // プレビュー先を Mac のループバックに限定し、作成に成功したものだけ解除対象にする。
      const mapping = `127.0.0.1:${port}:${port}/tcp4`;
      sbx(["port", "publish", name, mapping]);
      publishedMappings.push(mapping);
    }
    const args = ["run", "--name", name, "--workdir", WORKSPACE_DIRECTORY];
    if (secrets.includes("github")) {
      // 認証値は sbx の管理下に置き、Git の接続方式は VM 内の設定で HTTPS に統一する。
      const [status] = await runSessionCommand(
        guestCommandArgs(
          name,
          `
          gh auth setup-git --hostname github.com
          git config --global --replace-all --fixed-value url.https://github.com/.insteadOf git@github.com: git@github.com:
          git config --global --replace-all --fixed-value url.https://github.com/.insteadOf ssh://git@github.com/ ssh://git@github.com/
          `,
        ),
        AbortSignal.any([sessionAbort.signal, AbortSignal.timeout(60_000)]),
        "SIGKILL",
      );
      if (status !== 0) {
        throw new Error("GitHub CLI setup failed");
      }
    }
    checkNetwork();
    sessionAbort.signal.throwIfAborted();
    if (command === "resume") {
      args.push("--", "resume");
    }
    const [status, signal] = await runSessionCommand(args, sessionAbort.signal);
    if (status !== 0) {
      throw new Error(`Codex session exited with status ${signal ?? status}`);
    }
  } catch (error) {
    failures.push(error);
  } finally {
    clearInterval(monitor);
    sessionAbort.abort();
    // 個別の後始末に失敗しても、残りの処理を順番に試行する。
    const cleanup = [
      ...publishedMappings.map((mapping) => () => sbx(["port", "unpublish", name, mapping])),
      () => sbx(["stop", name]),
    ];
    try {
      for (const action of cleanup) {
        try {
          action();
        } catch (error) {
          failures.push(error);
        }
      }
    } finally {
      process.off("SIGINT", interrupt);
      process.off("SIGTERM", interrupt);
    }
  }
  if (failures.length === 1) {
    throw failures[0];
  }
  if (failures.length > 1) {
    throw aggregateSessionFailures(failures);
  }
}

/** sbx の終了または中断を待ち、未終了の場合は停止シグナルを送る。 */
async function runSessionCommand(
  args: string[],
  signal: AbortSignal,
  killSignal: NodeJS.Signals = "SIGTERM",
): Promise<[number | null, NodeJS.Signals | null]> {
  signal.throwIfAborted();
  const child = spawnSbx(args);
  try {
    const [status, exitSignal] = await once(child, "exit", { signal });
    return [status, exitSignal];
  } catch (error) {
    const failure: unknown = signal.aborted ? signal.reason : error;
    try {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill(killSignal);
      }
    } catch (stopError) {
      throw aggregateSessionFailures([failure, stopError]);
    }
    throw failure;
  }
}

function aggregateSessionFailures(failures: unknown[]): AggregateError {
  return new AggregateError(failures, `Sandbox session failed: ${failures.map(String).join("; ")}`);
}
