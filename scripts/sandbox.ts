import { once } from "node:events";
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
import { isDeepStrictEqual, parseArgs } from "node:util";
import { REPOSITORY, profileName, resolvePath, validateProject } from "./project.ts";
import { checkSbx, guest, names, PRIVATE_NETWORKS, sbx, spawnSbx } from "./sbx.ts";
import { localNetworks } from "./network.ts";
import { verifyNetwork } from "./verify-network.ts";

const STATE = join(REPOSITORY, ".profiles");
const CODEX_KIT =
  "docker.io/sbx/codex@sha256:b9de8fb8388d7d8bbf13b46274d3e1df3819fe0d1037d9b53a4d7a2f5cf83cab";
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

type Profile = {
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

function inspect(name: string): SandboxDetails {
  return JSON.parse(sbx(["inspect", name, "--format", "json"], true));
}

function emptyCollection(value: unknown): boolean {
  return value === undefined || value === null || (Array.isArray(value) && value.length === 0);
}

function checkMounts(details: SandboxDetails, project: string): void {
  const expected = [{ host_path: project, container_target: project, read_only: false }];
  if (
    details.agent !== "codex" ||
    !isDeepStrictEqual(details.host_mounts, expected) ||
    !emptyCollection(details.runtime_mounts) ||
    details.mcp_mode !== "static" ||
    !emptyCollection(details.mcp_servers) ||
    !isDeepStrictEqual(details.kits, [CODEX_KIT])
  ) {
    throw new Error(
      "Sandbox mounts, agent, kit or MCP configuration differs from the managed profile",
    );
  }
}

function checkHostSettings(): void {
  checkSbx();
  if (sbx(["settings", "get", "proxy.sandbox"], true) !== "direct") {
    throw new Error("Sandbox upstream proxy must be configured as direct");
  }
  if (sbx(["settings", "get", "secret.allowPlaintextHTTP"], true) !== "none") {
    throw new Error("Plaintext credential injection must be disabled");
  }
  checkSecrets(
    ["secret", "ls", "--global", "-q"],
    "Shared credentials other than OpenAI require separate review",
  );
}

function checkSecrets(args: string[], message: string): void {
  const secrets = sbx(args, true).split(/\r?\n/).filter(Boolean);
  if (secrets.some((secret) => secret !== "openai")) {
    throw new Error(message);
  }
}

function recordPath(name: string): string {
  return join(STATE, `${name}.json`);
}

function loadProfile(name: string): Profile {
  return JSON.parse(readFileSync(recordPath(name), "utf8"));
}

function saveProfile(name: string, record: Profile): void {
  const temporary = join(STATE, `${name}.tmp`);
  writeFileSync(temporary, JSON.stringify(record, null, 2) + "\n", { mode: 0o600 });
  renameSync(temporary, recordPath(name));
}

function checkProfile(name: string, record: Profile): SandboxDetails {
  const details = inspect(name);
  if (!details.id || details.id !== record.id) {
    throw new Error(`Sandbox identity changed: ${name}`);
  }
  return details;
}

function stopOtherProfiles(name: string): void {
  const existing = names();
  for (const file of readdirSync(STATE)) {
    if (!/^agent-[a-f0-9]{32}\.json$/.test(file)) {
      continue;
    }
    const other = file.slice(0, -5);
    if (other !== name && existing.has(other)) {
      const details = checkProfile(other, loadProfile(other));
      if (details.state !== "stopped") {
        sbx(["stop", other]);
      }
    }
  }
}

function currentPolicy(name: string): unknown {
  return JSON.parse(sbx(["policy", "ls", name, "--json"], true));
}

function verifyCurrentPolicy(name: string, record: Profile): void {
  if (!isDeepStrictEqual(currentPolicy(name), record.policy)) {
    throw new Error("Sandbox policy changed; revalidate before starting");
  }
}

function prepare(project: string): { name: string; record: Profile } {
  const name = profileName(project);
  stopOtherProfiles(name);
  if (existsSync(recordPath(name))) {
    const record = loadProfile(name);
    if (record.project !== project) {
      throw new Error("Registered project path differs");
    }
    checkMounts(checkProfile(name, record), project);
    sbx(["stop", name]);
    verifyCurrentPolicy(name, record);
    if (!isDeepStrictEqual(localNetworks(), record.networks)) {
      throw new Error(
        "Host networks changed; revalidate this profile’s network policy before starting it",
      );
    }
    return { name, record };
  }
  if (names().has(name)) {
    throw new Error(`Unregistered sandbox already exists: ${name}`);
  }
  const networks = localNetworks();
  const denyArgs = [...new Set([...PRIVATE_NETWORKS, ...networks])]
    .sort()
    .flatMap((network) => ["--deny-network", network]);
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
    ...denyArgs,
    CODEX_KIT,
    project,
  ]);
  try {
    const details = inspect(name);
    checkMounts(details, project);
    if (!details.id) {
      throw new Error("Sandbox identity is missing");
    }
    sbx(["policy", "allow", "network", "--sandbox", name, "**"]);
    guest(name, readFileSync(join(import.meta.dirname, "install_dev_tools.sh"), "utf8"));
    guest(name, 'test -z "${SSH_AUTH_SOCK:-}"; codex --version');
    const record = { id: details.id, project, networks, policy: currentPolicy(name) };
    saveProfile(name, record);
    return { name, record };
  } finally {
    sbx(existsSync(recordPath(name)) ? ["stop", name] : ["rm", "--force", name]);
  }
}

async function refreshNetwork(name: string, record: Profile): Promise<void> {
  sbx(["stop", name]);
  verifyCurrentPolicy(name, record);
  stopOtherProfiles(name);
  const networks = localNetworks();
  await verifyNetwork();
  if (!isDeepStrictEqual(networks, localNetworks())) {
    throw new Error("Host networks changed during verification; retry refresh-network");
  }
  const existing = new Set([...record.networks, ...PRIVATE_NETWORKS]);
  const additions = networks.filter((network) => !existing.has(network));
  if (additions.length) {
    sbx(["policy", "deny", "network", "--sandbox", name, additions.join(",")]);
  }
  record.networks = networks;
  record.policy = currentPolicy(name);
  saveProfile(name, record);
}

async function startSession(
  name: string,
  record: Profile,
  command: "run" | "resume",
  ports: number[],
): Promise<void> {
  const details = checkProfile(name, record);
  if (!details.auth_mode?.toLowerCase().startsWith("oauth")) {
    throw new Error("OpenAI OAuth is required: sbx secret set openai --oauth");
  }
  checkSecrets(
    ["secret", "ls", "--sandbox", name, "-q"],
    "Additional credentials require separately verified controls",
  );
  if (!emptyCollection(JSON.parse(sbx(["port", "ls", name, "--json"], true)))) {
    throw new Error("Existing port mappings must be reviewed and removed before launch");
  }
  const mappings: string[] = [];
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
      const mapping = `127.0.0.1:${port}:${port}/tcp4`;
      sbx(["port", "publish", name, mapping]);
      mappings.push(mapping);
    }
    const args = ["run", "--name", name];
    if (command === "resume") {
      args.push("--", "resume");
    }
    child = spawnSbx(args);
    const completion = once(child, "exit");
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
    const [status, signal] = await Promise.race([completion, networkChanged]);
    if (interrupted) {
      throw new Error("Codex session interrupted");
    }
    if (status !== 0) {
      throw new Error(`Codex session exited with status ${signal ?? status}`);
    }
  } finally {
    clearInterval(monitor);
    try {
      if (child && child.exitCode === null && child.signalCode === null) {
        child.kill();
      }
      for (const mapping of mappings) {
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

function usage(command?: string): void {
  if (command) {
    const options =
      command === "reset"
        ? " --yes"
        : ["run", "resume"].includes(command)
          ? " [--port PORT]..."
          : "";
    console.log(`Usage: sandbox.sh ${command} PATH${options}`);
  } else {
    console.log(`Usage: sandbox.sh <command> PATH [options]\nCommands: ${COMMANDS.join(", ")}`);
  }
}

function parseCommand(
  args: string[],
): { command: Command; path: string; ports: number[] } | undefined {
  const [command, ...rest] = args;
  if (command === "--help" || command === "-h") {
    usage();
    return;
  }
  if (!COMMANDS.includes(command as Command)) {
    throw new Error(`Specify a command: ${COMMANDS.join(", ")}`);
  }
  const session = command === "run" || command === "resume";
  const { values, positionals } = parseArgs({
    args: rest,
    allowPositionals: true,
    options: {
      help: { type: "boolean", short: "h" },
      ...(session ? { port: { type: "string", multiple: true } as const } : {}),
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
    if (!/^\+?\d+$/.test(value) || Number(value) < 1 || Number(value) > 65535) {
      throw new Error("Port must be between 1 and 65535");
    }
    return Number(value);
  });
  return { command: command as Command, path: positionals[0], ports: [...new Set(ports)] };
}

async function main(): Promise<void> {
  const args = parseCommand(process.argv.slice(2));
  if (!args) {
    return;
  }
  mkdirSync(STATE, { recursive: true, mode: 0o700 });
  const project = resolvePath(args.path);
  const name = profileName(project);
  const command = args.command;
  if (command === "status" || command === "stop") {
    const record = loadProfile(name);
    if (record.project !== project) {
      throw new Error("Registered project path differs");
    }
    checkProfile(name, record);
    sbx([command === "status" ? "inspect" : "stop", name]);
    return;
  }
  // macOS lockf locks the open file description, which this process retains.
  const lock = openSync(join(STATE, "lock"), "a", 0o600);
  try {
    execFileSync("/usr/bin/lockf", ["3"], { stdio: ["inherit", "inherit", "inherit", lock] });
    await manage(command, project, name, args.ports);
  } finally {
    closeSync(lock);
  }
}

async function manage(
  command: Exclude<Command, "status" | "stop">,
  project: string,
  name: string,
  ports: number[],
): Promise<void> {
  if (
    command === "prepare" ||
    command === "run" ||
    command === "resume" ||
    command === "cache-clear"
  ) {
    checkHostSettings();
    const prepared = prepare(validateProject(project));
    verifyCurrentPolicy(prepared.name, prepared.record);
    if (command === "prepare") {
      sbx(["inspect", name]);
      console.log(`Prepared ${name}; the sandbox is stopped.`);
    } else if (command === "cache-clear") {
      try {
        guest(name, 'npm cache clean --force; rm -rf -- "$HOME/.cache/pip"');
      } finally {
        sbx(["stop", name]);
      }
    } else {
      await startSession(name, prepared.record, command, ports);
    }
    return;
  }
  const record = loadProfile(name);
  if (record.project !== project) {
    throw new Error("Registered project path differs");
  }
  const details = checkProfile(name, record);
  if (command === "reset") {
    sbx(["rm", "--force", name]);
    unlinkSync(recordPath(name));
  } else {
    checkHostSettings();
    validateProject(project);
    checkMounts(details, project);
    await refreshNetwork(name, record);
  }
}

main().catch((error) => {
  console.error(`Sandbox operation failed: ${error instanceof Error ? error.message : error}`);
  process.exitCode = 1;
});
