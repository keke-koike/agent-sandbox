import { once } from "node:events";
import { isDeepStrictEqual } from "node:util";
import type { Profile } from "./profile.ts";
import { inspectRegisteredSandbox } from "./profile.ts";
import { localNetworks } from "./network.ts";
import { checkOpenAiCredentialsOnly, isEmptyCollection, readSbx, sbx, spawnSbx } from "./sbx.ts";

/**
 * 認証とポートの状態を確認して Codex セッションを開始する。
 * 接続ネットワークを監視し、セッション終了・中断時にはポートを解除して VM を停止する。
 */
export async function startSession(
  name: string,
  record: Profile,
  command: "run" | "resume",
  ports: number[],
): Promise<void> {
  const details = inspectRegisteredSandbox(name, record);
  if (!details.auth_mode?.toLowerCase().startsWith("oauth")) {
    throw new Error("OpenAI OAuth is required: sbx secret set openai --oauth");
  }
  checkOpenAiCredentialsOnly(
    ["secret", "ls", "--sandbox", name, "-q"],
    "Additional credentials require separately verified controls",
  );
  if (!isEmptyCollection(JSON.parse(readSbx(["port", "ls", name, "--json"])))) {
    throw new Error("Existing port mappings must be reviewed and removed before launch");
  }
  const publishedMappings: string[] = [];
  let child: ReturnType<typeof spawnSbx> | undefined;
  let monitor: ReturnType<typeof setInterval> | undefined;
  let interrupted = false;
  const interrupt = () => {
    interrupted = true;
    child?.kill();
  };
  process.on("SIGINT", interrupt);
  process.on("SIGTERM", interrupt);
  try {
    for (const port of ports) {
      // プレビュー先を Mac のループバックに限定し、作成に成功したものだけ解除対象にする。
      const mapping = `127.0.0.1:${port}:${port}/tcp4`;
      sbx(["port", "publish", name, mapping]);
      publishedMappings.push(mapping);
    }
    const args = ["run", "--name", name];
    if (command === "resume") {
      args.push("--", "resume");
    }
    child = spawnSbx(args);
    const sessionExited = once(child, "exit");
    // 起動後に接続ネットワークが変わると検証済みの拒否ルールでは保証できなくなる。
    // Codex の終了とネットワーク監視のどちらかが先に完了した時点で後始末に移る。
    const networkChanged = new Promise<never>((_resolve, reject) => {
      monitor = setInterval(() => {
        try {
          if (!isDeepStrictEqual(localNetworks(), record.networks)) {
            reject(new Error("Host network changed; stopping the sandbox"));
          }
        } catch (error) {
          reject(error);
        }
      }, 1000);
    });
    const [status, signal] = await Promise.race([sessionExited, networkChanged]);
    if (interrupted) {
      throw new Error("Codex session interrupted");
    }
    if (status !== 0) {
      throw new Error(`Codex session exited with status ${signal ?? status}`);
    }
  } finally {
    // ポートの解除に失敗した場合にも VM を停止し、シグナルハンドラを必ず元に戻す。
    clearInterval(monitor);
    try {
      if (child && child.exitCode === null && child.signalCode === null) {
        child.kill();
      }
      for (const mapping of publishedMappings) {
        sbx(["port", "unpublish", name, mapping]);
      }
    } finally {
      try {
        sbx(["stop", name]);
      } finally {
        process.off("SIGINT", interrupt);
        process.off("SIGTERM", interrupt);
      }
    }
  }
}
