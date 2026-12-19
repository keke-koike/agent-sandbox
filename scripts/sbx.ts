import { execFileSync, spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";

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
  // sbx v0.57.0 normalizes ::ffff:0:0/96 to 0.0.0.0/0.
  "::/128",
  "::1/128",
  "fc00::/7",
  "fe80::/10",
];

const env = { ...process.env };
delete env.SSH_AUTH_SOCK;

export function sbx(args: string[], capture = false): string {
  return (
    execFileSync("sbx", ["--no-input", ...args], {
      env,
      encoding: "utf8",
      stdio: ["inherit", capture ? "pipe" : "inherit", "inherit"],
    })?.trim() ?? ""
  );
}

export function spawnSbx(args: string[], signal?: AbortSignal): ChildProcess {
  return spawn("sbx", ["--no-input", ...args], { env, stdio: "inherit", signal });
}

export function guestArgs(name: string, script: string, ...args: string[]): string[] {
  return ["exec", "--no-progress", name, "sh", "-eu", "-c", script, "probe", ...args];
}

export function guest(name: string, script: string, ...args: string[]): void {
  sbx(guestArgs(name, script, ...args));
}

export function checkSbx(): void {
  sbx(["ls", "-q"], true);
  const forwarding = sbx(["settings", "get", "ssh.agentForwardingEnabled"], true);
  if (forwarding !== "false") {
    const socketPath = sbx(["settings", "get", "ssh.agentSocketPath"], true);
    if (socketPath !== "" && socketPath !== '""') {
      throw new Error("A fixed SSH agent is configured; cannot safely test forwarding");
    }
  }
}

export function names(): Set<string> {
  return new Set(sbx(["ls", "-q"], true).split(/\r?\n/).filter(Boolean));
}
