import { parseArgs } from "node:util";
import { executeProfileOperation } from "./profile.ts";
import type { ProfileOperation } from "./profile.ts";

type Command = ProfileOperation["command"];
const COMMAND_OPTIONS = {
  prepare: " [--git|--no-git]",
  run: " [--port PORT]... [--git|--no-git]",
  resume: " [--port PORT]... [--git|--no-git]",
  status: "",
  stop: "",
  reset: " --yes",
  "refresh-network": "",
  "cache-clear": "",
} satisfies Record<Command, string>;
const COMMANDS = Object.keys(COMMAND_OPTIONS);

function isCommand(value: string | undefined): value is Command {
  return value !== undefined && Object.hasOwn(COMMAND_OPTIONS, value);
}

/**
 * 指定コマンドで利用できる引数を含め、CLI の使用方法を表示する。
 */
function usage(command?: Command): void {
  if (!command) {
    console.log(`Usage: sandbox.sh <command> PATH [options]\nCommands: ${COMMANDS.join(", ")}`);
    return;
  }
  console.log(`Usage: sandbox.sh ${command} PATH${COMMAND_OPTIONS[command]}`);
}

/**
 * CLI 引数を解釈し、各操作に固有のオプション、プロジェクトパス、公開ポートを検証する。
 * ヘルプ表示時は管理操作を実行しないよう undefined を返す。
 */
function parseCommand(args: string[]): ProfileOperation | undefined {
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
      ...(isSessionCommand || command === "prepare"
        ? { git: { type: "boolean" } as const, "no-git": { type: "boolean" } as const }
        : {}),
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
  const path = positionals[0];
  if (values.git && values["no-git"]) {
    throw new Error("Specify only one of --git or --no-git");
  }
  const gitOption = values.git
    ? { gitEnabled: true }
    : values["no-git"]
      ? { gitEnabled: false }
      : {};
  if (command === "reset") {
    return { command, path, confirmed: values.yes === true };
  }
  if (!isSessionCommand) {
    return { command, path, ...gitOption };
  }
  const ports = ((values.port ?? []) as string[]).map((value) => {
    const port = Number(value);
    if (!/^\+?\d+$/.test(value) || port < 1 || port > 65535) {
      throw new Error("Port must be between 1 and 65535");
    }
    return port;
  });
  return { command, path, ports: [...new Set(ports)], ...gitOption };
}

/**
 * CLI の入口。引数を解析して専用プロファイルの管理操作に渡し、必要な結果を表示する。
 */
async function main(): Promise<void> {
  const operation = parseCommand(process.argv.slice(2));
  if (!operation) {
    return;
  }
  const preparedName = await executeProfileOperation(operation);
  if (preparedName !== undefined) {
    console.log(`Prepared ${preparedName}; the sandbox is stopped.`);
  }
}

main().catch((error) => {
  console.error(`Sandbox operation failed: ${error instanceof Error ? error.message : error}`);
  process.exitCode = 1;
});
