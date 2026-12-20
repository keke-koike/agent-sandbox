#!/usr/bin/env node
const fs = require("node:fs");
const { spawn } = require("node:child_process");
const { dirname, join } = require("node:path");
const state = JSON.parse(fs.readFileSync(process.env.TEST_STATE, "utf8"));
const save = () => fs.writeFileSync(process.env.TEST_STATE, JSON.stringify(state));
const args = process.argv.slice(3);
const [command, action, key] = args;
fs.appendFileSync(process.env.TEST_LOG, JSON.stringify(args) + "\n");

async function withMcpClient(registration, identity, callback) {
  const sdk = join(
    dirname(process.env.TEST_PROJECT),
    "node_modules/@modelcontextprotocol/sdk/dist/esm/client",
  );
  const { Client } = await import(join(sdk, "index.js"));
  const { StreamableHTTPClientTransport } = await import(join(sdk, "streamableHttp.js"));
  const headers = { ...registration.headers };
  if (identity) {
    headers["x-sbx-sandbox-id"] = state.id;
    headers["x-sbx-sandbox-name"] = process.env.TEST_NAME;
  }
  const client = new Client({ name: "fixture-gateway", version: "1.0.0" });
  try {
    await client.connect(
      new StreamableHTTPClientTransport(new URL(registration.url), { requestInit: { headers } }),
    );
    return await callback(client);
  } finally {
    await client.close();
  }
}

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
      id: state.id,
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
      mcp_servers: state.loaded,
      kits: [
        "docker.io/sbx/codex@sha256:b9de8fb8388d7d8bbf13b46274d3e1df3819fe0d1037d9b53a4d7a2f5cf83cab",
      ],
      auth_mode: process.env.TEST_AUTH,
      state: state.status,
    }),
  );
} else if (command === "policy") {
  console.log(process.env.TEST_CHANGED_POLICY ? '{"rules":["changed"]}' : '{"rules":[]}');
} else if (command === "secret" && action === "ls") {
  console.log(
    args.includes("--global") ? process.env.TEST_GLOBAL_SECRETS : process.env.TEST_SANDBOX_SECRETS,
  );
} else if (command === "mcp") {
  if (action === "add") {
    const [header, value] = args[args.indexOf("--header") + 1].split(": ");
    const registration = {
      url: args[args.indexOf("--url") + 1],
      headers: { [header]: value },
    };
    state.registry[key] = registration;
    save();
    if (process.env.TEST_FAIL_MCP === "add") {
      process.exitCode = 1;
    } else if (process.env.TEST_NETWORK_CHANGE_DURING_MCP_ADD) {
      fs.writeFileSync(process.env.TEST_NETWORK_CHANGE_DURING_MCP_ADD, "changed");
      setTimeout(() => {}, 8000);
    } else {
      // 実際の sbx と同様、登録時点で MCP サーバーに接続してツールを発見する。
      withMcpClient(registration, false, async (client) => {
        const { tools } = await client.listTools();
        if (!tools.some((tool) => tool.name === "publish_preview")) {
          throw new Error("Preview tool was not discovered during registration");
        }
      }).catch((error) => {
        console.error(error);
        process.exitCode = 1;
      });
    }
  } else if (action === "ls") {
    console.log(Object.keys(state.registry).join("\n"));
  } else if (action === "load") {
    state.loaded.push(key);
    save();
    if (process.env.TEST_FAIL_MCP === "load") {
      process.exitCode = 1;
    }
  } else if (action === "unload") {
    if (process.env.TEST_FAIL_MCP === "unload") {
      process.exitCode = 1;
    } else {
      state.loaded = state.loaded.filter((name) => name !== key);
      save();
    }
  } else if (action === "rm") {
    delete state.registry[args.at(-1)];
    save();
  }
} else if (command === "port") {
  if (action === "ls") {
    console.log(JSON.stringify(state.ports));
  } else {
    const pieces = args[3].split("/")[0].split(":");
    const port = Number(pieces.at(-1));
    if (action === "publish") {
      const mapping = {
        host_ip: "127.0.0.1",
        host_port: pieces.length === 3 ? Number(pieces[1]) : state.nextPort++,
        sandbox_port: port,
        protocol: "tcp4",
      };
      function finishPublish() {
        state.ports.push(mapping);
        state.status = "running";
        save();
        console.log(JSON.stringify([{ action: "published", ...mapping }]));
      }
      if (pieces.length === 1 && process.env.TEST_CHANGE_DURING_PUBLISH) {
        fs.writeFileSync(process.env.TEST_NETWORK_CHANGE, "changed");
        setTimeout(finishPublish, 8000);
      } else if (pieces.length === 1 && process.env.TEST_STOP_DURING_PUBLISH) {
        const stop = spawn(join(dirname(process.env.TEST_PROJECT), "sandbox.sh"), ["stop"], {
          stdio: "ignore",
        });
        stop.unref();
        setTimeout(finishPublish, 800);
      } else {
        finishPublish();
      }
    } else if (action === "unpublish") {
      if (Number(process.env.TEST_FAIL_UNPUBLISH) === port) {
        process.exitCode = 1;
      } else {
        state.ports = state.ports.filter((mapping) => mapping.sandbox_port !== port);
        save();
      }
    }
  }
} else if (command === "stop") {
  state.status = "stopped";
  save();
} else if (command === "exec" && process.env.TEST_FAIL_GUEST) {
  process.exitCode = 1;
} else if (command === "exec" && process.env.TEST_NETWORK_CHANGE_DURING_SETUP) {
  process.on("SIGTERM", () => {});
  fs.writeFileSync(process.env.TEST_NETWORK_CHANGE_DURING_SETUP, "changed");
  setTimeout(() => {}, 8000);
} else if (command === "run") {
  state.status = "running";
  save();
  async function run() {
    const ports = JSON.parse(process.env.TEST_PREVIEW_PORTS || "[]");
    if (ports.length) {
      await withMcpClient(state.registry[state.loaded[0]], true, async (client) => {
        for (const port of ports) {
          const result = await client.callTool({ name: "publish_preview", arguments: { port } });
          if (result.isError) {
            throw new Error("Preview publication failed");
          }
          console.log(result.content[0].text);
        }
      });
    }
    if (process.env.TEST_STOP_DURING_PUBLISH) {
      const deadline = Date.now() + 3000;
      while (JSON.parse(fs.readFileSync(process.env.TEST_STATE, "utf8")).status !== "stopped") {
        if (Date.now() > deadline) {
          throw new Error("External stop did not complete after publication");
        }
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
    }
    if (process.env.TEST_REPLACE_VM) {
      const current = JSON.parse(fs.readFileSync(process.env.TEST_STATE, "utf8"));
      current.id = "replacement";
      fs.writeFileSync(process.env.TEST_STATE, JSON.stringify(current));
    }
    if (process.env.TEST_NETWORK_CHANGE) {
      fs.writeFileSync(process.env.TEST_NETWORK_CHANGE, "changed");
      setInterval(() => {}, 1000);
    }
    if (process.env.TEST_FAIL_RUN) {
      process.exitCode = 1;
    }
  }
  run().catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
}
