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
      id:
        action === "agent-" + "a".repeat(32)
          ? process.env.TEST_LEGACY === "mismatch"
            ? "wrong-id"
            : "legacy-id"
          : "fixture-id",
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
      state:
        action === "agent-" + "a".repeat(32) &&
        (process.env.TEST_LEGACY === "stop-noop" ||
          !fs.readFileSync(process.env.TEST_LOG, "utf8").includes(JSON.stringify(["stop", action])))
          ? "running"
          : "stopped",
    }),
  );
} else if (
  command === "stop" &&
  action === "agent-" + "a".repeat(32) &&
  process.env.TEST_LEGACY === "stop-failure"
) {
  process.exitCode = 1;
} else if (command === "policy") {
  console.log(process.env.TEST_CHANGED_POLICY ? '{"rules":["changed"]}' : '{"rules":[]}');
} else if (command === "port" && action === "ls") {
  console.log("[]");
} else if (command === "exec" && process.env.TEST_FAIL_GUEST) {
  process.exitCode = 1;
} else if (command === "exec" && process.env.TEST_NETWORK_CHANGE_DURING_INSTALL) {
  fs.writeFileSync(process.env.TEST_NETWORK_CHANGE_DURING_INSTALL, "changed");
  setInterval(() => {}, 1000);
} else if (command === "exec" && args.includes("bridge")) {
  if (process.env.TEST_FAIL_BRIDGE) {
    process.exitCode = 1;
  } else if (process.env.TEST_NETWORK_CHANGE_DURING_BRIDGE) {
    fs.writeFileSync(process.env.TEST_NETWORK_CHANGE_DURING_BRIDGE, "changed");
    setInterval(() => {}, 1000);
  } else {
    console.log("ready");
    if (process.env.TEST_DISCONNECT_BRIDGE) {
      setTimeout(() => {}, 500);
    } else {
      setInterval(() => {}, 1000);
    }
  }
} else if (command === "run" && process.env.TEST_NETWORK_CHANGE) {
  fs.writeFileSync(process.env.TEST_NETWORK_CHANGE, "changed");
  setInterval(() => {}, 1000);
} else if (command === "run" && process.env.TEST_DISCONNECT_BRIDGE) {
  setInterval(() => {}, 1000);
}
