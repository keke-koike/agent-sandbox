import { execFile, execFileSync, spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { promisify } from "node:util";

// ホストへの合成ホスト名、プライベート IP、ループバックなどを拒否する。
export const PRIVATE_NETWORKS = [
  "host.docker.internal",
  "gateway.docker.internal",
  "localhost",
  "0.0.0.0/8",
  "10.0.0.0/8",
  "100.64.0.0/10",
  "127.0.0.0/8",
  "169.254.0.0/16",
  "172.16.0.0/12",
  "192.168.0.0/16",
  // sbx v0.57.0 は ::ffff:0:0/96 を 0.0.0.0/0 に変換するため、拒否リストに含めない。
  "::/128",
  "::1/128",
  "fc00::/7",
  "fe80::/10",
];

// ホストの SSH エージェントソケットが sbx 経由で共有されるのを防ぐ。
const sbxEnvironment = { ...process.env };
delete sbxEnvironment.SSH_AUTH_SOCK;

/**
 * SSH エージェントを転送しない環境で、対話入力を無効にした sbx コマンドを同期実行する。
 */
function executeSbx(args: string[], output: "inherit" | "pipe"): string {
  return (
    execFileSync("sbx", ["--no-input", ...args], {
      env: sbxEnvironment,
      encoding: "utf8",
      stdio: ["inherit", output, "inherit"],
    })?.trim() ?? ""
  );
}

export function sbx(args: string[]): void {
  executeSbx(args, "inherit");
}

export function readSbx(args: string[]): string {
  return executeSbx(args, "pipe");
}

/** VMから要求された公開処理の間もネットワーク監視と中断を処理できるようにする。 */
export async function readSbxAsync(args: string[], signal?: AbortSignal): Promise<string> {
  signal?.throwIfAborted();
  const { stdout } = await promisify(execFile)("sbx", ["--no-input", ...args], {
    env: sbxEnvironment,
    encoding: "utf8",
    timeout: 15_000,
    killSignal: "SIGKILL",
    signal,
  });
  return stdout.trim();
}

export type SandboxDetails = {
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
export function inspectSandbox(name: string, read = readSbx): SandboxDetails {
  return JSON.parse(read(["inspect", name, "--format", "json"]));
}

/**
 * 現在の sandbox が期待する識別子を持つことを確認して構成と状態を返す。
 */
export function inspectSandboxWithIdentity(
  name: string,
  expectedId: string,
  read = readSbx,
): SandboxDetails {
  return requireSandboxIdentity(inspectSandbox(name, read), name, expectedId);
}

function requireSandboxIdentity(
  details: SandboxDetails,
  name: string,
  expectedId: string,
): SandboxDetails {
  // 同じ名前で外部から作り直された sandbox を管理対象と誤認しない。
  if (!details.id || details.id !== expectedId) {
    throw new Error(`Sandbox identity changed: ${name}`);
  }
  return details;
}

export async function inspectSandboxWithIdentityAsync(
  name: string,
  expectedId: string,
  read: (args: string[], signal?: AbortSignal) => string | Promise<string> = readSbxAsync,
  signal?: AbortSignal,
): Promise<SandboxDetails> {
  return requireSandboxIdentity(
    JSON.parse(await read(["inspect", name, "--format", "json"], signal)),
    name,
    expectedId,
  );
}

/**
 * sbx の JSON 出力で用いられる空の表現（省略・null・空配列）を判定する。
 */
export function isEmptyCollection(value: unknown): boolean {
  // sbx の JSON 出力では、空の項目は省略・null・空配列のいずれかで表現される。
  return value === undefined || value === null || (Array.isArray(value) && value.length === 0);
}

/**
 * 長時間動作する sbx コマンドを起動し、呼び出し元で終了や中断を監視できるようにする。
 */
export function spawnSbx(args: string[], signal?: AbortSignal): ChildProcess {
  return spawn("sbx", ["--no-input", ...args], {
    env: sbxEnvironment,
    stdio: "inherit",
    signal,
  });
}

/**
 * VM 内でシェルスクリプトを実行するための sbx 引数を組み立てる。
 */
export function guestCommandArgs(name: string, script: string, ...args: string[]): string[] {
  // sh -c の直後の引数は $0 になる。probe を置いて args を $1 から渡す。
  return ["exec", "--no-progress", name, "sh", "-eu", "-c", script, "probe", ...args];
}

export function runGuest(name: string, script: string, ...args: string[]): void {
  sbx(guestCommandArgs(name, script, ...args));
}

/**
 * sbx の利用可否と、固定 SSH エージェントソケットによる転送の有無を確認する。
 */
export function checkSbx(): void {
  readSbx(["ls", "-q"]);
  const forwarding = readSbx(["settings", "get", "ssh.agentForwardingEnabled"]);
  if (forwarding !== "false") {
    // SSH_AUTH_SOCK を除いても、sbx に固定ソケットが設定されていれば転送され得る。
    const socketPath = readSbx(["settings", "get", "ssh.agentSocketPath"]);
    if (socketPath !== "" && socketPath !== '""') {
      throw new Error("A fixed SSH agent is configured; cannot safely test forwarding");
    }
  }
}

/**
 * 現在 sbx に登録されている sandbox 名を取得する。
 */
export function listSandboxNames(): Set<string> {
  return new Set(readSbx(["ls", "-q"]).split(/\r?\n/).filter(Boolean));
}

/**
 * 共通のリソース・skills・MCP 設定と、指定された通信拒否ルールで sandbox を作成する。
 */
export function createSandbox(
  name: string,
  kit: string,
  workspace: string,
  deniedNetworks: string[] = [],
): void {
  const denyNetworkArgs = deniedNetworks.flatMap((network) => ["--deny-network", network]);
  // 通常の共通 VMと検証用 VM には同じリソース・MCP・skills の制限を適用する。
  sbx([
    "create",
    "--name",
    name,
    "--cpus",
    "2",
    "--memory",
    "4g",
    "--skills",
    "off",
    "--static-mcp",
    "none",
    ...denyNetworkArgs,
    kit,
    workspace,
  ]);
}

/**
 * 指定範囲の認証情報の名前を確認し、許可されていないものがあれば拒否する。
 */
export function checkAllowedCredentials(
  args: string[],
  allowed: readonly string[],
  message: string,
): string[] {
  const secrets = readSbx(args).split(/\r?\n/).filter(Boolean);
  if (secrets.some((secret) => !allowed.includes(secret))) {
    throw new Error(message);
  }
  return secrets;
}
