import {
  existsSync,
  readFileSync,
  readdirSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { REPOSITORY, profileName } from "./project.ts";
import {
  checkOpenAiCredentialsOnly,
  checkSbx,
  createSandbox,
  isEmptyCollection,
  listSandboxNames,
  PRIVATE_NETWORKS,
  readSbx,
  runGuest,
  sbx,
} from "./sbx.ts";
import { localNetworks } from "./network.ts";
import { verifyNetwork } from "./verify-network.ts";

export const PROFILE_DIRECTORY = join(REPOSITORY, ".profiles");
const CODEX_KIT =
  "docker.io/sbx/codex@sha256:b9de8fb8388d7d8bbf13b46274d3e1df3819fe0d1037d9b53a4d7a2f5cf83cab";

// 作成時に確認した sandbox の識別子と通信設定をホスト側に保存する。
export type Profile = {
  id: string;
  project: string;
  networks: string[];
  policy: unknown;
};
type SandboxDetails = {
  id?: string;
  state?: string;
  agent?: string;
  host_mounts?: unknown;
  runtime_mounts?: unknown;
  mcp_mode?: string;
  mcp_servers?: unknown;
  kits?: string[];
  auth_mode?: string;
};

/**
 * sbx が返す sandbox の実際の構成を JSON として取得する。
 */
function inspect(name: string): SandboxDetails {
  return JSON.parse(readSbx(["inspect", name, "--format", "json"]));
}

/**
 * sandbox の共有範囲、エージェント、kit、MCP が専用プロファイルの想定する構成と一致するか検査する。
 */
export function checkSandboxConfiguration(details: SandboxDetails, project: string): void {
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
export function checkHostSettings(): void {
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
 * 保存済みの専用プロファイルを読み、要求された許可プロジェクトに対応していることを確認する。
 */
export function loadRegisteredProfile(name: string, project: string): Profile {
  const record = loadProfile(name);
  if (record.project !== project) {
    throw new Error("Registered project path differs");
  }
  return record;
}

/**
 * 識別子の確認と削除の承認が済んだ sandbox を削除し、対応する登録ファイルを消去する。
 */
export function resetProfile(name: string): void {
  sbx(["rm", "--force", name]);
  unlinkSync(recordPath(name));
}

/**
 * 専用プロファイルの状態を一時ファイル経由で保存する。
 */
function saveProfile(name: string, record: Profile): void {
  // 書き込み途中の JSON が登録済みファイルとして残らないよう、完成後に置き換える。
  const temporary = join(PROFILE_DIRECTORY, `${name}.tmp`);
  writeFileSync(temporary, JSON.stringify(record, null, 2) + "\n", { mode: 0o600 });
  renameSync(temporary, recordPath(name));
}

/**
 * 現在の sandbox が登録時と同一の実体であることを確認して、構成と状態を返す。
 */
export function inspectRegisteredSandbox(name: string, record: Profile): SandboxDetails {
  const details = inspect(name);
  // 同じ名前で外部から作り直された sandbox を管理対象と誤認しない。
  if (!details.id || details.id !== record.id) {
    throw new Error(`Sandbox identity changed: ${name}`);
  }
  return details;
}

/**
 * 他の登録済み専用プロファイルを停止し、管理対象の VM が同時に動作しないようにする。
 */
function stopOtherProfiles(name: string): void {
  const existing = listSandboxNames();
  for (const file of readdirSync(PROFILE_DIRECTORY)) {
    if (!/^agent-[a-f0-9]{32}\.json$/.test(file)) {
      continue;
    }
    const otherName = file.slice(0, -".json".length);
    if (otherName !== name && existing.has(otherName)) {
      const details = inspectRegisteredSandbox(otherName, loadProfile(otherName));
      if (details.state !== "stopped") {
        sbx(["stop", otherName]);
      }
    }
  }
}

function currentPolicy(name: string): unknown {
  return JSON.parse(readSbx(["policy", "ls", name, "--json"]));
}

/**
 * 現在の通信ポリシーを保存済みの内容と比較し、管理外の変更があれば操作を中止する。
 */
export function verifyCurrentPolicy(name: string, record: Profile): void {
  if (!isDeepStrictEqual(currentPolicy(name), record.policy)) {
    throw new Error("Sandbox policy changed; revalidate before starting");
  }
}

/**
 * 許可プロジェクトの専用プロファイルを準備する。登録済みなら再検査し、未登録なら新規作成する。
 */
export function prepareProfile(project: string): { name: string; record: Profile } {
  const name = profileName(project);
  stopOtherProfiles(name);
  if (existsSync(recordPath(name))) {
    return { name, record: prepareExistingProfile(name, project) };
  }
  return { name, record: createProfile(name, project) };
}

/**
 * 既存の sandbox の識別子、共有範囲、通信ポリシー、接続ネットワークを照合し、停止状態にする。
 */
function prepareExistingProfile(name: string, project: string): Profile {
  const record = loadRegisteredProfile(name, project);
  checkSandboxConfiguration(inspectRegisteredSandbox(name, record), project);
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
    const details = inspect(name);
    checkSandboxConfiguration(details, project);
    if (!details.id) {
      throw new Error("Sandbox identity is missing");
    }
    sbx(["policy", "allow", "network", "--sandbox", name, "**"]);
    runGuest(name, readFileSync(join(import.meta.dirname, "install_dev_tools.sh"), "utf8"));
    runGuest(name, 'test -z "${SSH_AUTH_SOCK:-}"; codex --version');
    const record = { id: details.id, project, networks, policy: currentPolicy(name) };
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
export async function refreshNetwork(name: string, record: Profile): Promise<void> {
  sbx(["stop", name]);
  verifyCurrentPolicy(name, record);
  stopOtherProfiles(name);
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
