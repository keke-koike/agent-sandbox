#!/usr/bin/env node
const fs = require("node:fs");
const args = process.argv.slice(3);
const [command, action, key] = args;
fs.appendFileSync(process.env.TEST_LOG, JSON.stringify(args) + "\n");
if (command === "ls") {
  if (process.env.TEST_LEGACY) {
    console.log("agent-" + "a".repeat(32));
  }
  if (!process.env.TEST_UNREGISTERED) {
    console.log(process.env.TEST_NAME);
  }
} else if (command === "settings") {
  console.log(
    {
      "ssh.agentForwardingEnabled": "false",
      "proxy.sandbox": process.env.TEST_HOST_PROXY ?? "direct",
      "secret.allowPlaintextHTTP": "none",
    }[key],
  );
} else if (command === "inspect") {
  console.log(
    JSON.stringify({
      id: "fixture-id",
      agent: "codex",
      host_mounts: [
        {
          host_path: process.env.TEST_PROJECT,
          container_target: process.env.TEST_PROJECT,
          read_only: Boolean(process.env.TEST_CHANGED_MOUNTS),
        },
      ],
      runtime_mounts: [],
      mcp_mode: "static",
      mcp_servers: [],
      kits: [
        "docker.io/sbx/codex@sha256:b9de8fb8388d7d8bbf13b46274d3e1df3819fe0d1037d9b53a4d7a2f5cf83cab",
      ],
      auth_mode: process.env.TEST_AUTH,
      state: process.env.TEST_RUNNING ? "running" : "stopped",
    }),
  );
} else if (command === "policy") {
  console.log(process.env.TEST_CHANGED_POLICY ? '{"rules":["changed"]}' : '{"rules":[]}');
} else if (command === "secret" && action === "ls") {
  console.log(
    args.includes("--global") ? process.env.TEST_GLOBAL_SECRETS : process.env.TEST_SANDBOX_SECRETS,
  );
} else if (command === "port") {
  const statePath = process.env.TEST_PORT_STATE;
  let ports = JSON.parse(fs.readFileSync(statePath, "utf8"));
  if (action === "ls") {
    console.log(JSON.stringify(ports));
  } else {
    const port = Number(args[3].split(":")[2].split("/")[0]);
    ports = ports.filter((mapping) => mapping.sandbox_port !== port);
    if (action === "publish") {
      ports.push({ sandbox_port: port, host_ip: "127.0.0.1", host_port: port, protocol: "tcp4" });
    }
    fs.writeFileSync(statePath, JSON.stringify(ports));
  }
} else if (command === "exec" && process.env.TEST_FAIL_GUEST) {
  process.exitCode = 1;
} else if (command === "exec" && process.env.TEST_NETWORK_CHANGE_DURING_SETUP) {
  process.on("SIGTERM", () => {});
  fs.writeFileSync(process.env.TEST_NETWORK_CHANGE_DURING_SETUP, "changed");
  setTimeout(() => {}, 8000);
} else if (command === "run") {
  if (process.env.TEST_RUNTIME_PORT) {
    const statePath = process.env.TEST_PORT_STATE;
    const port = Number(process.env.TEST_RUNTIME_PORT);
    const ports = JSON.parse(fs.readFileSync(statePath, "utf8"));
    ports.push({ sandbox_port: port, host_ip: "127.0.0.1", host_port: port, protocol: "tcp4" });
    fs.writeFileSync(statePath, JSON.stringify(ports));
  }
  if (process.env.TEST_NETWORK_CHANGE) {
    fs.writeFileSync(process.env.TEST_NETWORK_CHANGE, "changed");
    setInterval(() => {}, 1000);
  }
}
