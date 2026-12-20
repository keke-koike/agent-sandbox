import assert from "node:assert/strict";
import { existsSync, statSync } from "node:fs";
import { createConnection } from "node:net";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { openPreviewBridge, requestPreview } from "../scripts/mcp-tools/preview-bridge.ts";

function rawRequest(path: string, message: string): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const socket = createConnection(path);
    let response = "";
    socket.setEncoding("utf8");
    socket.on("error", reject);
    socket.on("connect", () => socket.write(message));
    socket.on("data", (chunk) => {
      response += chunk;
    });
    socket.on("end", () => {
      try {
        resolve(JSON.parse(response));
      } catch (error) {
        reject(error);
      }
    });
  });
}

test("ホスト専用ブリッジは複数のポートを扱い閉鎖後は要求を拒否する", async (t) => {
  const called: number[] = [];
  const bridge = await openPreviewBridge((port) => {
    called.push(port);
    return `http://127.0.0.1:${port}/`;
  });
  t.after(() => bridge.close());
  assert.equal(statSync(dirname(bridge.socketPath)).mode & 0o777, 0o700);
  assert.ok(!bridge.socketPath.includes("/workspace/"));
  const results = await Promise.all([
    requestPreview(bridge.socketPath, 5173),
    requestPreview(bridge.socketPath, 8080),
  ]);
  assert.deepEqual(results, ["http://127.0.0.1:5173/", "http://127.0.0.1:8080/"]);
  assert.deepEqual([...called].sort(), [5173, 8080]);
  for (const message of [
    "{invalid}\n",
    '{"port":5173,"host":"0.0.0.0"}\n',
    '{"port":0}\n',
    "x".repeat(1025),
  ]) {
    assert.ok(((await rawRequest(bridge.socketPath, message)) as { error?: string }).error);
  }
  assert.equal(called.length, 2);
  await bridge.close();
  assert.ok(!existsSync(dirname(bridge.socketPath)));
  await assert.rejects(requestPreview(bridge.socketPath, 5173));
});

test("実際のstdio MCP Clientからpublish_previewを呼び出せる", async (t) => {
  const called: number[] = [];
  const bridge = await openPreviewBridge((port) => {
    called.push(port);
    if (port === 8080) {
      throw new Error("private host detail");
    }
    return "http://127.0.0.1:49153/";
  });
  const client = new Client({ name: "preview-test", version: "1.0.0" });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [join(import.meta.dirname, "../scripts/mcp-tools/preview-mcp.ts"), bridge.socketPath],
  });
  t.after(async () => {
    await client.close();
    await bridge.close();
  });
  await client.connect(transport);
  const { tools } = await client.listTools();
  assert.deepEqual(
    tools.map((tool) => tool.name),
    ["publish_preview"],
  );
  assert.deepEqual(tools[0].inputSchema, {
    type: "object",
    properties: { port: { type: "integer", minimum: 1, maximum: 65535 } },
    required: ["port"],
    additionalProperties: false,
  });
  const result = await client.callTool({ name: "publish_preview", arguments: { port: 5173 } });
  assert.deepEqual(result.content, [{ type: "text", text: "http://127.0.0.1:49153/" }]);
  for (const args of [{ port: 0 }, { port: "5173" }, { port: 5173, host: "other" }]) {
    const invalid = await client.callTool({ name: "publish_preview", arguments: args });
    assert.equal(invalid.isError, true);
  }
  assert.deepEqual(called, [5173]);
  const failed = await client.callTool({ name: "publish_preview", arguments: { port: 8080 } });
  assert.equal(failed.isError, true);
  assert.ok(!JSON.stringify(failed).includes("private host detail"));
  await bridge.close();
  const closed = await client.callTool({ name: "publish_preview", arguments: { port: 5173 } });
  assert.equal(closed.isError, true);
  assert.deepEqual(called, [5173, 8080]);
});

test("ブリッジは終了中に処理中の要求を待ち、待機中の要求を公開しない", async () => {
  let release!: () => void;
  let started!: () => void;
  const startedPromise = new Promise<void>((resolve) => {
    started = resolve;
  });
  const pending = new Promise<void>((resolve) => {
    release = resolve;
  });
  const called: number[] = [];
  const bridge = await openPreviewBridge(async (port) => {
    called.push(port);
    started();
    await pending;
    return "http://127.0.0.1:49153/";
  });
  const first = requestPreview(bridge.socketPath, 5173).catch(() => undefined);
  await startedPromise;
  const second = requestPreview(bridge.socketPath, 8080).catch(() => undefined);
  const closing = bridge.close();
  let closed = false;
  void closing.then(() => {
    closed = true;
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(closed, false);
  release();
  await closing;
  await Promise.all([first, second]);
  assert.deepEqual(called, [5173]);
});
