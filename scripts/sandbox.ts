import { execFileSync } from "node:child_process";
import { closeSync, mkdirSync, openSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { profileName, resolvePath, validateProject } from "./project.ts";
import { runGuest, sbx } from "./sbx.ts";
import { startSession } from "./session.ts";
import {
  PROFILE_DIRECTORY,
  checkHostSettings,
  checkSandboxConfiguration,
  inspectRegisteredSandbox,
  loadRegisteredProfile,
  prepareProfile,
  refreshNetwork,
  resetProfile,
  verifyCurrentPolicy,
} from "./profile.ts";

const COMMANDS = [
  "prepare",
  "run",
  "resume",
  "status",
  "stop",
  "reset",
  "refresh-network",
  "cache-clear",
] as const;
type Command = (typeof COMMANDS)[number];

function isCommand(value: string | undefined): value is Command {
  return COMMANDS.some((command) => command === value);
}

/**
 * 指定コマンドで利用できる引数を含め、CLI の使用方法を表示する。
 */
function usage(command?: Command): void {
  if (!command) {
    console.log(`Usage: sandbox.sh <command> PATH [options]\nCommands: ${COMMANDS.join(", ")}`);
    return;
  }
  let options = "";
  if (command === "reset") {
    options = " --yes";
  } else if (command === "run" || command === "resume") {
    options = " [--port PORT]...";
  }
  console.log(`Usage: sandbox.sh ${command} PATH${options}`);
}

/**
 * CLI 引数を解釈し、各操作に固有のオプション、プロジェクトパス、公開ポートを検証する。
 * ヘルプ表示時は管理操作を実行しないよう undefined を返す。
 */
function parseCommand(
  args: string[],
): { command: Command; path: string; ports: number[] } | undefined {
  const [command, ...rest] = args;
  if (command === "--help" || command === "-h") {
    usage();
    return;
  }
  if (!isCommand(command)) {
    throw new Error(`Specify a command: ${COMMANDS.join(", ")}`);
  }
  const isSessionCommand = command === "run" || command === "resume";
  const { values, positionals } = parseArgs({
    args: rest,
    allowPositionals: true,
    options: {
      help: { type: "boolean", short: "h" },
      ...(isSessionCommand ? { port: { type: "string", multiple: true } as const } : {}),
      ...(command === "reset" ? { yes: { type: "boolean" } as const } : {}),
    },
  });
  if (values.help) {
    usage(command);
    return;
  }
  if (positionals.length !== 1) {
    throw new Error("Specify exactly one project path");
  }
  if (command === "reset" && !values.yes) {
    throw new Error("Reset requires --yes");
  }
  const ports = ((values.port ?? []) as string[]).map((value) => {
    const port = Number(value);
    if (!/^\+?\d+$/.test(value) || port < 1 || port > 65535) {
      throw new Error("Port must be between 1 and 65535");
    }
    return port;
  });
  return { command, path: positionals[0], ports: [...new Set(ports)] };
}

/**
 * CLI の入口。操作対象の専用プロファイルを特定し、必要に応じて管理ロックを取得する。
 */
async function main(): Promise<void> {
  const args = parseCommand(process.argv.slice(2));
  if (!args) {
    return;
  }
  mkdirSync(PROFILE_DIRECTORY, { recursive: true, mode: 0o700 });
  const project = resolvePath(args.path);
  const name = profileName(project);
  const command = args.command;
  if (command === "status" || command === "stop") {
    // 起動中のセッションを外部から確認・停止できるよう、この2操作はロック不要とする。
    const record = loadRegisteredProfile(name, project);
    inspectRegisteredSandbox(name, record);
    sbx([command === "status" ? "inspect" : "stop", name]);
    return;
  }
  // macOS の lockf はファイル記述をロックする。fd 3 として渡し、
  // Codex セッション終了まで親プロセスで開いたままにして管理操作を直列化する。
  const lock = openSync(join(PROFILE_DIRECTORY, "lock"), "a", 0o600);
  try {
    execFileSync("/usr/bin/lockf", ["3"], { stdio: ["inherit", "inherit", "inherit", lock] });
    await manage(command, project, name, args.ports);
  } finally {
    closeSync(lock);
  }
}

/**
 * 管理ロックを保持した状態で、指定された操作に必要な検査と処理を実行する。
 */
async function manage(
  command: Exclude<Command, "status" | "stop">,
  project: string,
  name: string,
  ports: number[],
): Promise<void> {
  if (command === "reset" || command === "refresh-network") {
    const record = loadRegisteredProfile(name, project);
    const details = inspectRegisteredSandbox(name, record);
    if (command === "reset") {
      resetProfile(name);
    } else {
      checkHostSettings();
      validateProject(project);
      checkSandboxConfiguration(details, project);
      await refreshNetwork(name, record);
    }
    return;
  }

  checkHostSettings();
  const { name: preparedName, record } = prepareProfile(validateProject(project));
  verifyCurrentPolicy(preparedName, record);
  switch (command) {
    case "prepare":
      sbx(["inspect", preparedName]);
      console.log(`Prepared ${preparedName}; the sandbox is stopped.`);
      break;
    case "cache-clear":
      try {
        runGuest(preparedName, 'npm cache clean --force; rm -rf -- "$HOME/.cache/pip"');
      } finally {
        sbx(["stop", preparedName]);
      }
      break;
    case "run":
    case "resume":
      await startSession(preparedName, record, command, ports);
      break;
  }
}

main().catch((error) => {
  console.error(`Sandbox operation failed: ${error instanceof Error ? error.message : error}`);
  process.exitCode = 1;
});
