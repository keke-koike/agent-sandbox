import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { decodePushRequest } from "./git-protocol.ts";

/** ホストで確定した接続先と共有範囲外の作業領域。 */
export type GitPushTarget = { remote: string; storage: string };

/** ホストが指定した GitHub リポジトリ名を、固定の SSH 接続先に変換する。 */
export function githubRemote(repository: string): string {
  return `git@github.com:${validateRepository(repository)}.git`;
}

function validateRepository(repository: string): string {
  if (
    !/^[A-Za-z0-9][A-Za-z0-9-]*\/[A-Za-z0-9_.-]+$/.test(repository) ||
    /\/\.{1,2}$/.test(repository)
  ) {
    throw new Error("Specify a GitHub repository as OWNER/REPO");
  }
  return repository;
}

function gitEnvironment(): NodeJS.ProcessEnv {
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")),
  );
  return {
    ...env,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_TERMINAL_PROMPT: "0",
  };
}

/** ホストでの登録時に origin の明示的な push URL を一度だけ取得する。 */
export function originGitRepository(project: string): string {
  if (!existsSync(join(project, ".git"))) {
    throw new Error("Project must have its own Git repository");
  }
  function config(key: string): string[] {
    try {
      return execFileSync(
        "/usr/bin/git",
        ["config", "--local", "--no-includes", "--null", "--get-all", key],
        {
          cwd: project,
          env: gitEnvironment(),
          encoding: "utf8",
          stdio: ["ignore", "pipe", "pipe"],
        },
      )
        .split("\0")
        .slice(0, -1);
    } catch (error) {
      if ((error as { status?: number }).status === 1) {
        return [];
      }
      throw new Error("Unable to read the project's origin configuration");
    }
  }
  const pushUrls = config("remote.origin.pushurl");
  const urls = pushUrls.length ? pushUrls : config("remote.origin.url");
  const match =
    urls.length === 1 &&
    /^(?:https:\/\/github\.com\/|ssh:\/\/git@github\.com\/|git@github\.com:)(.+)$/.exec(urls[0]);
  if (!match) {
    throw new Error("Origin must have exactly one GitHub push URL");
  }
  return validateRepository(match[1].replace(/\.git$/, ""));
}

/** ゲストのリクエストからはブランチ名と Git bundle だけを受け取る。 */
export async function pushGitBundle(
  target: GitPushTarget,
  request: unknown,
  signal?: AbortSignal,
): Promise<void> {
  const { branch, bundle } = decodePushRequest(request);
  // 作業領域と送信先はホストの呼び出し元が決定する。
  await mkdir(target.storage, { recursive: true, mode: 0o700 });
  const directory = await mkdtemp(join(target.storage, "git-delegate-"));
  const bare = join(directory, "repository.git");
  const bundlePath = join(directory, "request.bundle");
  // 実行場所と Git 設定をホストの専用領域に限定する。ホストの SSH 認証は利用する。
  const env = gitEnvironment();
  Object.assign(env, {
    GIT_SSH_COMMAND: "/usr/bin/ssh -o BatchMode=yes",
  });
  async function git(...args: string[]): Promise<void> {
    signal?.throwIfAborted();
    // SSH や pack-objects を含む Git の子プロセスも同じプロセスグループで中断する。
    const child = spawn("/usr/bin/git", ["-c", "core.hooksPath=/dev/null", ...args], {
      cwd: directory,
      env,
      detached: true,
      stdio: "ignore",
    });
    const cancel = () => {
      if (child.pid !== undefined) {
        try {
          process.kill(-child.pid, "SIGKILL");
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ESRCH") {
            child.kill("SIGKILL");
          }
        }
      }
    };
    const timeout = setTimeout(cancel, 120_000);
    signal?.addEventListener("abort", cancel, { once: true });
    try {
      const [status] = await once(child, "close");
      signal?.throwIfAborted();
      if (status !== 0) {
        cancel();
        throw new Error(`Git ${args[0]} failed`);
      }
    } finally {
      clearTimeout(timeout);
      signal?.removeEventListener("abort", cancel);
    }
  }
  try {
    const ref = `refs/heads/${branch}`;
    await git("check-ref-format", ref);
    await writeFile(bundlePath, bundle, { mode: 0o600 });
    await git("init", "--bare", "--template=", bare);
    await git(
      `--git-dir=${bare}`,
      "-c",
      "fetch.fsckObjects=true",
      "fetch",
      "--no-tags",
      "--no-recurse-submodules",
      bundlePath,
      `${ref}:refs/heads/incoming`,
    );
    // push 自体の fast-forward 検査が、競合した更新も含めて履歴の上書きを拒否する。
    await git(
      `--git-dir=${bare}`,
      "push",
      "--no-verify",
      "--",
      target.remote,
      `refs/heads/incoming:${ref}`,
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}
