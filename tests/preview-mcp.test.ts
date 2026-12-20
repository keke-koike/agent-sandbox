import assert from "node:assert/strict";
import { request } from "node:http";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { openPreviewMcp, PREVIEW_TOKEN_HEADER } from "../scripts/mcp-tools/preview-mcp.ts";
import { SANDBOX_NAME } from "../scripts/sandbox/workspace.ts";

const sandboxId = "fixture-id";
const identityHeaders = {
  "x-sbx-sandbox-id": sandboxId,
  "x-sbx-sandbox-name": SANDBOX_NAME,
};

async function connect(url: URL, headers: Record<string, string>): Promise<Client> {
  const client = new Client({ name: "preview-test", version: "1.0.0" });
  await client.connect(new StreamableHTTPClientTransport(url, { requestInit: { headers } }));
  return client;
}

function rawRequest(url: URL, headers: Record<string, string>): Promise<number> {
  return new Promise((resolve, reject) => {
    const req = request(url, { method: "POST", headers, agent: false }, (response) => {
      response.resume();
      resolve(response.statusCode!);
    });
    req.on("error", reject);
    req.setTimeout(1000, () => req.destroy(new Error("Preview request timed out")));
    req.end();
  });
}

test("HTTP MCP Clientからpublish_previewを呼び出せる", async (t) => {
  const called: number[] = [];
  const mcp = await openPreviewMcp(sandboxId, (port) => {
    called.push(port);
    if (port === 8080) {
      throw new Error("private host detail");
    }
    return "http://127.0.0.1:49153/";
  });
  t.after(() => mcp.close());
  assert.equal(mcp.url.hostname, "127.0.0.1");
  const client = await connect(mcp.url, { [PREVIEW_TOKEN_HEADER]: mcp.token, ...identityHeaders });
  t.after(() => client.close());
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
  await mcp.close();
  await assert.rejects(client.callTool({ name: "publish_preview", arguments: { port: 5173 } }));
  assert.deepEqual(called, [5173, 8080]);
});

test("セッションの認証と対象VMを照合し、別の呼び出し元による公開を拒否する", async (t) => {
  const called: number[] = [];
  const mcp = await openPreviewMcp(sandboxId, (port) => {
    called.push(port);
    return "http://127.0.0.1:49153/";
  });
  t.after(() => mcp.close());
  const authorized = { [PREVIEW_TOKEN_HEADER]: mcp.token, ...identityHeaders };
  for (const headers of [
    identityHeaders,
    { ...authorized, [PREVIEW_TOKEN_HEADER]: "wrong" },
    { ...authorized, host: "other.example" },
    { ...authorized, origin: "https://other.example" },
  ]) {
    assert.equal(await rawRequest(mcp.url, headers), 403);
  }
  for (const headers of [
    { [PREVIEW_TOKEN_HEADER]: mcp.token },
    { ...authorized, "x-sbx-sandbox-id": "other" },
    { ...authorized, "x-sbx-sandbox-name": "other" },
  ]) {
    const client = await connect(mcp.url, headers);
    try {
      // sbx mcp add のツール発見には VM の識別子が付与されない。
      assert.equal((await client.listTools()).tools[0].name, "publish_preview");
      const result = await client.callTool({ name: "publish_preview", arguments: { port: 5173 } });
      assert.equal(result.isError, true);
    } finally {
      await client.close();
    }
  }
  assert.deepEqual(called, []);
});

test("同時に要求された複数のポートを順番に公開する", async (t) => {
  let active = 0;
  const mcp = await openPreviewMcp(sandboxId, async (port) => {
    assert.equal(active++, 0);
    await delay(50);
    active--;
    return `http://127.0.0.1:${port}/`;
  });
  t.after(() => mcp.close());
  const client = await connect(mcp.url, { [PREVIEW_TOKEN_HEADER]: mcp.token, ...identityHeaders });
  t.after(() => client.close());
  const results = await Promise.all(
    [5173, 8080].map((port) => client.callTool({ name: "publish_preview", arguments: { port } })),
  );
  assert.deepEqual(
    results.map((result) => result.content),
    [
      [{ type: "text", text: "http://127.0.0.1:5173/" }],
      [{ type: "text", text: "http://127.0.0.1:8080/" }],
    ],
  );
});

test("HTTP MCPの公開要求を直列化し、終了時は実行中の公開を待つ", async (t) => {
  let release!: () => void;
  let started!: () => void;
  const startedPromise = new Promise<void>((resolve) => {
    started = resolve;
  });
  const pending = new Promise<void>((resolve) => {
    release = resolve;
  });
  const called: number[] = [];
  const mcp = await openPreviewMcp(sandboxId, async (port) => {
    called.push(port);
    if (port === 5173) {
      started();
      await pending;
    }
    return `http://127.0.0.1:${port}/`;
  });
  const client = await connect(mcp.url, { [PREVIEW_TOKEN_HEADER]: mcp.token, ...identityHeaders });
  t.after(async () => {
    release();
    await client.close();
    await mcp.close();
  });
  const first = client
    .callTool({ name: "publish_preview", arguments: { port: 5173 } })
    .catch(() => undefined);
  await startedPromise;
  const second = client
    .callTool({ name: "publish_preview", arguments: { port: 8080 } })
    .catch(() => undefined);
  await delay(20);
  const closing = mcp.close();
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
