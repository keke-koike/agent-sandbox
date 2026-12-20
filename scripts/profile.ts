import { execFileSync } from "node:child_process";
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import {
  PROFILE_DIRECTORY,
  SANDBOX_NAME,
  WORKSPACE_DIRECTORY,
  validateWorkspace,
  prepareWorkspace,
} from "./workspace.ts";
import {
  checkOpenAiCredentialsOnly,
  checkSbx,
  createSandbox,
  inspectSandbox,
  inspectSandboxWithIdentity,
  isEmptyCollection,
  listSandboxNames,
  PRIVATE_NETWORKS,
  readSbx,
  runGuest,
  sbx,
} from "./sbx.ts";
import type { SandboxDetails } from "./sbx.ts";
import { localNetworks } from "./network.ts";
import { startSession } from "./session.ts";
import { validateRepository } from "./git-protocol.ts";
import { verifyNetwork } from "./verify-network.ts";

const PROFILE_RECORD_PATH = join(PROFILE_DIRECTORY, `${SANDBOX_NAME}.json`);

const CODEX_KIT =
  "docker.io/sbx/codex@sha256:b9de8fb8388d7d8bbf13b46274d3e1df3819fe0d1037d9b53a4d7a2f5cf83cab";

// 作成時に確認した sandbox の識別子と通信設定をホスト側に保存する。
type Profile = {
  id: string;
  workspace: string;
  networks: string[];
  policy: unknown;
};
type LockedOperation =
  | { command: "run" | "resume"; ports: number[] }
  | { command: "prepare" | "refresh-network" | "cache-clear" | "git-list" }
  | { command: "git-allow" | "git-revoke"; repository: string }
  | { command: "reset"; confirmed: boolean };

export type ProfileOperation = LockedOperation | { command: "status" } | { command: "stop" };

/**
 * 共通 VM の管理操作を実行する。
 * 操作に必要な確認とロックを内部で行い、準備に成功した場合は共通 VM 名を返す。
 */
export async function executeProfileOperation(
  operation: ProfileOperation,
): Promise<string | undefined> {
  if (operation.command === "reset" && !operation.confirmed) {
    throw new Error("Reset requires --yes");
  }

  mkdirSync(PROFILE_DIRECTORY, { recursive: true, mode: 0o700 });

  if (operation.command === "status" || operation.command === "stop") {
    // 起動中のセッションを外部から確認・停止できるよう、この2操作はロックを取得しない。
    inspectRegisteredProfile();
    sbx([operation.command === "status" ? "inspect" : "stop", SANDBOX_NAME]);
    return;
  }

  // macOS の lockf は open file description をロックする。fd 3 として渡し、
  // Codex セッションの終了まで親プロセスで開いたままにして管理操作を直列化する。
  const lock = openSync(join(PROFILE_DIRECTORY, "lock"), "a", 0o600);
  try {
    execFileSync("/usr/bin/lockf", ["3"], { stdio: ["inherit", "inherit", "inherit", lock] });
    return await executeLockedOperation(operation);
  } finally {
    closeSync(lock);
  }
}

/**
 * 管理ロックの下で、各操作の保護条件を検査してから共通 VM を操作する。
 */
async function executeLockedOperation(operation: LockedOperation): Promise<string | undefined> {
  if (operation.command === "git-list") {
    printGitRepositories();
    return;
  }
  if (operation.command === "git-allow" || operation.command === "git-revoke") {
    changeGitRepositories(operation.command, operation.repository);
    return;
  }
  if (operation.command === "reset") {
    resetProfile();
    return;
  }
  if (operation.command === "refresh-network") {
    await refreshNetwork();
    return;
  }

  const record = prepareProfile();
  switch (operation.command) {
    case "prepare":
      sbx(["inspect", SANDBOX_NAME]);
      return SANDBOX_NAME;
    case "cache-clear":
      clearCache();
      return;
    case "run":
    case "resume":
      await startSession(
        { ...record, gitRepositories: loadGitRepositories() },
        operation.command,
        operation.ports,
      );
      return;
  }
}

/**
 * sandbox の共有範囲、エージェント、kit、MCP が共通 VM の想定する構成と一致するか検査する。
 */
function checkSandboxConfiguration(details: SandboxDetails): void {
  const expectedMounts = [
    { host_path: WORKSPACE_DIRECTORY, container_target: WORKSPACE_DIRECTORY, read_only: false },
  ];
  // 共有先、追加マウント、実行エージェントと MCP の構成を登録時の条件に限定する。
  if (
    details.agent !== "codex" ||
    !isDeepStrictEqual(details.host_mounts, expectedMounts) ||
    !isEmptyCollection(details.runtime_mounts) ||
    details.mcp_mode !== "static" ||
    !isEmptyCollection(details.mcp_servers) ||
    !isDeepStrictEqual(details.kits, [CODEX_KIT])
  ) {
    throw new Error(
      "Sandbox mounts, agent, kit or MCP configuration differs from the managed profile",
    );
  }
}

/**
 * VM の起動前に、ホスト側の通信・SSH・認証情報の設定が許可条件を満たすことを確認する。
 */
function checkHostSettings(): void {
  checkSbx();
  if (readSbx(["settings", "get", "proxy.sandbox"]) !== "direct") {
    throw new Error("Sandbox upstream proxy must be configured as direct");
  }
  if (readSbx(["settings", "get", "secret.allowPlaintextHTTP"]) !== "none") {
    throw new Error("Plaintext credential injection must be disabled");
  }
  checkOpenAiCredentialsOnly(
    ["secret", "ls", "--global", "-q"],
    "Shared credentials other than OpenAI require separate review",
  );
}

/** 登録情報と固定の共有範囲、sandbox の識別子を照合する。 */
function inspectRegisteredProfile(): { record: Profile; details: SandboxDetails } {
  const record: Profile = JSON.parse(readFileSync(PROFILE_RECORD_PATH, "utf8"));
  if (record.workspace !== WORKSPACE_DIRECTORY) {
    throw new Error("Registered workspace path differs");
  }
  return { record, details: inspectSandboxWithIdentity(SANDBOX_NAME, record.id) };
}

/**
 * 登録済みの識別子を照合し、削除の承認が済んだ sandbox と登録ファイルを削除する。
 */
function resetProfile(): void {
  inspectRegisteredProfile();
  sbx(["rm", "--force", SANDBOX_NAME]);
  unlinkSync(PROFILE_RECORD_PATH);
}

/** 管理情報を一時ファイル経由で原子的に保存する。 */
function saveRecord(path: string, record: unknown): void {
  const temporary = path + ".tmp";
  writeFileSync(temporary, JSON.stringify(record, null, 2) + "\n", { mode: 0o600 });
  renameSync(temporary, path);
}

const GIT_REPOSITORIES_PATH = join(PROFILE_DIRECTORY, "git-repositories.json");

function loadGitRepositories(): string[] {
  if (!existsSync(GIT_REPOSITORIES_PATH)) {
    return [];
  }
  const repositories: unknown = JSON.parse(readFileSync(GIT_REPOSITORIES_PATH, "utf8"));
  if (
    !Array.isArray(repositories) ||
    repositories.some((repository) => typeof repository !== "string")
  ) {
    throw new Error("Invalid Git repository allowlist");
  }
  return [...new Set(repositories.map(validateRepository))].sort();
}

function changeGitRepositories(command: "git-allow" | "git-revoke", input: string): void {
  const repository = validateRepository(input);
  const repositories = new Set(loadGitRepositories());
  if (command === "git-allow") {
    repositories.add(repository);
  } else {
    repositories.delete(repository);
  }
  saveRecord(GIT_REPOSITORIES_PATH, [...repositories].sort());
}

function printGitRepositories(): void {
  for (const repository of loadGitRepositories()) {
    console.log(`Allowed: ${repository}`);
  }
}

function currentPolicy(): unknown {
  return JSON.parse(readSbx(["policy", "ls", SANDBOX_NAME, "--json"]));
}

/**
 * 現在の通信ポリシーを保存済みの内容と比較し、管理外の変更があれば操作を中止する。
 */
function verifyCurrentPolicy(record: Profile): void {
  if (!isDeepStrictEqual(currentPolicy(), record.policy)) {
    throw new Error("Sandbox policy changed; revalidate before starting");
  }
}

/**
 * 共通 VM を準備する。登録済みなら再検査し、未登録なら新規作成する。
 */
function prepareProfile(): Profile {
  checkHostSettings();
  if (existsSync(PROFILE_RECORD_PATH)) {
    const record = prepareExistingProfile();
    prepareWorkspace();
    verifyCurrentPolicy(record);
    return record;
  }
  if (listSandboxNames().has(SANDBOX_NAME)) {
    throw new Error(`Unregistered sandbox already exists: ${SANDBOX_NAME}`);
  }
  prepareWorkspace();
  const record = createProfile();
  verifyCurrentPolicy(record);
  return record;
}

/**
 * 既存の sandbox の識別子、共有範囲、通信ポリシー、接続ネットワークを照合し、停止状態にする。
 */
function prepareExistingProfile(): Profile {
  const { record, details } = inspectRegisteredProfile();
  checkSandboxConfiguration(details);
  sbx(["stop", SANDBOX_NAME]);
  if (!isDeepStrictEqual(localNetworks(), record.networks)) {
    throw new Error(
      "Host networks changed; revalidate this profile’s network policy before starting it",
    );
  }
  return record;
}

/**
 * 新しい sandbox を作成し、共有設定と開発環境を検査してから共通 VM を登録する。
 */
function createProfile(): Profile {
  const networks = localNetworks();
  const deniedNetworks = [...new Set([...PRIVATE_NETWORKS, ...networks])].sort();
  // VM を作成する時点でホスト側のネットワークを拒否しておく。
  createSandbox(SANDBOX_NAME, CODEX_KIT, WORKSPACE_DIRECTORY, deniedNetworks);
  try {
    const details = inspectSandbox(SANDBOX_NAME);
    checkSandboxConfiguration(details);
    if (!details.id) {
      throw new Error("Sandbox identity is missing");
    }
    sbx(["policy", "allow", "network", "--sandbox", SANDBOX_NAME, "**"]);
    runGuest(SANDBOX_NAME, readFileSync(join(import.meta.dirname, "install_dev_tools.sh"), "utf8"));
    runGuest(SANDBOX_NAME, 'test -z "${SSH_AUTH_SOCK:-}"; codex --version');
    const record = {
      id: details.id,
      workspace: WORKSPACE_DIRECTORY,
      networks,
      policy: currentPolicy(),
    };
    saveRecord(PROFILE_RECORD_PATH, record);
    return record;
  } finally {
    // 検査を通過し登録できた VM は停止して保存し、準備に失敗した VM は削除する。
    if (existsSync(PROFILE_RECORD_PATH)) {
      sbx(["stop", SANDBOX_NAME]);
    } else {
      sbx(["rm", "--force", SANDBOX_NAME]);
    }
  }
}

/**
 * ホストの接続ネットワークを再検証し、必要な拒否ルールと共通 VM の記録を更新する。
 */
async function refreshNetwork(): Promise<void> {
  const { record, details } = inspectRegisteredProfile();
  checkHostSettings();
  validateWorkspace();
  checkSandboxConfiguration(details);
  sbx(["stop", SANDBOX_NAME]);
  verifyCurrentPolicy(record);
  const networks = localNetworks();
  // 使い捨て VM の結果が現在のネットワークに対応している場合だけ設定を更新する。
  await verifyNetwork();
  if (!isDeepStrictEqual(networks, localNetworks())) {
    throw new Error("Host networks changed during verification; retry refresh-network");
  }
  const previouslyDeniedNetworks = new Set([...record.networks, ...PRIVATE_NETWORKS]);
  // 過去の拒否ルールを残し、今回新たに接続されたネットワークだけ追加する。
  const additions = networks.filter((network) => !previouslyDeniedNetworks.has(network));
  if (additions.length) {
    sbx(["policy", "deny", "network", "--sandbox", SANDBOX_NAME, additions.join(",")]);
  }
  record.networks = networks;
  record.policy = currentPolicy();
  saveRecord(PROFILE_RECORD_PATH, record);
}

/**
 * 共通 VM のパッケージキャッシュを削除し、処理結果にかかわらず VM を停止する。
 */
function clearCache(): void {
  try {
    runGuest(SANDBOX_NAME, 'npm cache clean --force; rm -rf -- "$HOME/.cache/pip"');
  } finally {
    sbx(["stop", SANDBOX_NAME]);
  }
}
