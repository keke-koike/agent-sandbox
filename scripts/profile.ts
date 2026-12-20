import { execFileSync } from "node:child_process";
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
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
} from "./project.ts";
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
 * 専用プロファイルの管理操作を実行する。
 * 操作に必要な確認とロックを内部で行い、準備に成功した場合は専用プロファイル名を返す。
 */
export async function executeProfileOperation(
  operation: ProfileOperation,
): Promise<string | undefined> {
  if (operation.command === "reset" && !operation.confirmed) {
    throw new Error("Reset requires --yes");
  }

  mkdirSync(PROFILE_DIRECTORY, { recursive: true, mode: 0o700 });
  const project = WORKSPACE_DIRECTORY;
  const name = SANDBOX_NAME;

  if (operation.command === "status" || operation.command === "stop") {
    // 起動中のセッションを外部から確認・停止できるよう、この2操作はロックを取得しない。
    inspectRegisteredProfile(name, project);
    sbx([operation.command === "status" ? "inspect" : "stop", name]);
    return;
  }

  // macOS の lockf は open file description をロックする。fd 3 として渡し、
  // Codex セッションの終了まで親プロセスで開いたままにして管理操作を直列化する。
  const lock = openSync(join(PROFILE_DIRECTORY, "lock"), "a", 0o600);
  try {
    execFileSync("/usr/bin/lockf", ["3"], { stdio: ["inherit", "inherit", "inherit", lock] });
    return await executeLockedOperation(operation, project, name);
  } finally {
    closeSync(lock);
  }
}

/**
 * 管理ロックの下で、各操作の保護条件を検査してから専用プロファイルを操作する。
 */
async function executeLockedOperation(
  operation: LockedOperation,
  project: string,
  name: string,
): Promise<string | undefined> {
  if (operation.command === "git-list") {
    printGitRepositories();
    return;
  }
  if (operation.command === "git-allow" || operation.command === "git-revoke") {
    changeGitRepositories(operation.command, operation.repository);
    return;
  }
  if (operation.command === "reset") {
    resetProfile(name, project);
    return;
  }
  if (operation.command === "refresh-network") {
    await refreshNetwork(name, project);
    return;
  }

  const { name: preparedName, record } = prepareProfile();
  switch (operation.command) {
    case "prepare":
      sbx(["inspect", preparedName]);
      return preparedName;
    case "cache-clear":
      clearCache(preparedName);
      return;
    case "run":
    case "resume":
      await startSession(
        preparedName,
        { ...record, gitRepositories: loadGitRepositories() },
        operation.command,
        operation.ports,
      );
      return;
  }
}

/**
 * sandbox の共有範囲、エージェント、kit、MCP が専用プロファイルの想定する構成と一致するか検査する。
 */
function checkSandboxConfiguration(details: SandboxDetails, project: string): void {
  const expectedMounts = [{ host_path: project, container_target: project, read_only: false }];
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

function recordPath(name: string): string {
  return join(PROFILE_DIRECTORY, `${name}.json`);
}

function loadProfile(name: string): Profile {
  return JSON.parse(readFileSync(recordPath(name), "utf8"));
}

/**
 * 保存された許可プロジェクトのパスと sandbox の識別子を照合し、登録情報と現在の構成を返す。
 */
function inspectRegisteredProfile(
  name: string,
  project: string,
): { record: Profile; details: SandboxDetails } {
  const record = loadProfile(name);
  if (record.workspace !== project) {
    throw new Error("Registered workspace path differs");
  }
  return { record, details: inspectSandboxWithIdentity(name, record.id) };
}

/**
 * 登録済みの識別子を照合し、削除の承認が済んだ sandbox と登録ファイルを削除する。
 */
function resetProfile(name: string, project: string): void {
  inspectRegisteredProfile(name, project);
  sbx(["rm", "--force", name]);
  unlinkSync(recordPath(name));
}

/** 管理情報を一時ファイル経由で原子的に保存する。 */
function saveRecord(path: string, record: unknown): void {
  const temporary = path + ".tmp";
  writeFileSync(temporary, JSON.stringify(record, null, 2) + "\n", { mode: 0o600 });
  renameSync(temporary, path);
}

function saveProfile(name: string, record: Profile): void {
  saveRecord(recordPath(name), record);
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
  for (const file of readdirSync(PROFILE_DIRECTORY)) {
    if (!/^agent-[a-f0-9]{32}\.json$/.test(file)) {
      continue;
    }
    const legacy = JSON.parse(readFileSync(join(PROFILE_DIRECTORY, file), "utf8"));
    if (legacy.gitRepository) {
      console.log(`Legacy (not allowed): ${validateRepository(legacy.gitRepository)}`);
    }
  }
}

function currentPolicy(name: string): unknown {
  return JSON.parse(readSbx(["policy", "ls", name, "--json"]));
}

/**
 * 現在の通信ポリシーを保存済みの内容と比較し、管理外の変更があれば操作を中止する。
 */
function verifyCurrentPolicy(name: string, record: Profile): void {
  if (!isDeepStrictEqual(currentPolicy(name), record.policy)) {
    throw new Error("Sandbox policy changed; revalidate before starting");
  }
}

/**
 * 許可プロジェクトの専用プロファイルを準備する。登録済みなら再検査し、未登録なら新規作成する。
 */
function prepareProfile(): { name: string; record: Profile } {
  checkHostSettings();
  mkdirSync(WORKSPACE_DIRECTORY, { recursive: true, mode: 0o700 });
  const project = validateWorkspace();
  const name = SANDBOX_NAME;
  const record = existsSync(recordPath(name))
    ? prepareExistingProfile(name, project)
    : createProfile(name, project);
  verifyCurrentPolicy(name, record);
  return { name, record };
}

/**
 * 既存の sandbox の識別子、共有範囲、通信ポリシー、接続ネットワークを照合し、停止状態にする。
 */
function prepareExistingProfile(name: string, project: string): Profile {
  const { record, details } = inspectRegisteredProfile(name, project);
  checkSandboxConfiguration(details, project);
  sbx(["stop", name]);
  verifyCurrentPolicy(name, record);
  if (!isDeepStrictEqual(localNetworks(), record.networks)) {
    throw new Error(
      "Host networks changed; revalidate this profile’s network policy before starting it",
    );
  }
  return record;
}

/**
 * 新しい sandbox を作成し、共有設定と開発環境を検査してから専用プロファイルを登録する。
 */
function createProfile(name: string, project: string): Profile {
  if (listSandboxNames().has(name)) {
    throw new Error(`Unregistered sandbox already exists: ${name}`);
  }
  const networks = localNetworks();
  const deniedNetworks = [...new Set([...PRIVATE_NETWORKS, ...networks])].sort();
  // VM を作成する時点でホスト側のネットワークを拒否しておく。
  createSandbox(name, CODEX_KIT, project, deniedNetworks);
  try {
    const details = inspectSandbox(name);
    checkSandboxConfiguration(details, project);
    if (!details.id) {
      throw new Error("Sandbox identity is missing");
    }
    sbx(["policy", "allow", "network", "--sandbox", name, "**"]);
    runGuest(name, readFileSync(join(import.meta.dirname, "install_dev_tools.sh"), "utf8"));
    runGuest(name, 'test -z "${SSH_AUTH_SOCK:-}"; codex --version');
    const record = { id: details.id, workspace: project, networks, policy: currentPolicy(name) };
    saveProfile(name, record);
    return record;
  } finally {
    // 検査を通過し登録できた VM は停止して保存し、準備に失敗した VM は削除する。
    if (existsSync(recordPath(name))) {
      sbx(["stop", name]);
    } else {
      sbx(["rm", "--force", name]);
    }
  }
}

/**
 * ホストの接続ネットワークを再検証し、必要な拒否ルールと専用プロファイルの記録を更新する。
 */
async function refreshNetwork(name: string, project: string): Promise<void> {
  const { record, details } = inspectRegisteredProfile(name, project);
  checkHostSettings();
  validateWorkspace();
  checkSandboxConfiguration(details, project);
  sbx(["stop", name]);
  verifyCurrentPolicy(name, record);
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
    sbx(["policy", "deny", "network", "--sandbox", name, additions.join(",")]);
  }
  record.networks = networks;
  record.policy = currentPolicy(name);
  saveProfile(name, record);
}

/**
 * 専用プロファイルのパッケージキャッシュを削除し、処理結果にかかわらず VM を停止する。
 */
function clearCache(name: string): void {
  try {
    runGuest(name, 'npm cache clean --force; rm -rf -- "$HOME/.cache/pip"');
  } finally {
    sbx(["stop", name]);
  }
}
