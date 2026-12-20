import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { SANDBOX_NAME } from "../sandbox/workspace.ts";
import { parsePreviewPort } from "./preview-ports.ts";

export const PREVIEW_TOKEN_HEADER = "x-agent-preview-token";

const previewTool = {
  name: "publish_preview",
  description:
    "Publish a running HTTP development server inside this VM to Mac localhost and return a browser URL. Bind the development server to 0.0.0.0 inside the VM when required.",
  inputSchema: {
    type: "object" as const,
    properties: { port: { type: "integer", minimum: 1, maximum: 65535 } },
    required: ["port"],
    additionalProperties: false,
  },
};

/** セッション管理プロセス内で認証付きの MCP Tool を提供する。 */
export async function openPreviewMcp(
  expectedId: string,
  publish: (port: number) => string | Promise<string>,
): Promise<{ url: URL; token: string; close(): Promise<void> }> {
  const token = randomBytes(32).toString("hex");
  let pending = Promise.resolve();
  let closing: Promise<void> | undefined;
  const listener = createServer(async (req, res) => {
    const host = `127.0.0.1:${req.socket.localPort}`;
    if (
      req.headers[PREVIEW_TOKEN_HEADER] !== token ||
      req.headers.host !== host ||
      (req.headers.origin !== undefined && req.headers.origin !== `http://${host}`)
    ) {
      res.writeHead(403).end();
      return;
    }
    if (req.url !== "/mcp") {
      res.writeHead(404).end();
      return;
    }
    if (closing) {
      res.writeHead(503).end();
      return;
    }

    // sbx の登録時には識別子が付かないため、実際のツール呼び出しで VM を照合する。
    const mcp = new Server(
      { name: "sandbox-preview", version: "1.0.0" },
      { capabilities: { tools: {} } },
    );
    mcp.setRequestHandler(ListToolsRequestSchema, () => ({ tools: [previewTool] }));
    mcp.setRequestHandler(CallToolRequestSchema, async ({ params }) => {
      if (
        params.name !== previewTool.name ||
        req.headers["x-sbx-sandbox-id"] !== expectedId ||
        req.headers["x-sbx-sandbox-name"] !== SANDBOX_NAME
      ) {
        return { isError: true, content: [{ type: "text", text: "Unauthorized preview request" }] };
      }
      let port: number;
      try {
        port = parsePreviewPort(params.arguments);
      } catch {
        return {
          isError: true,
          content: [{ type: "text", text: "Expected an integer port between 1 and 65535" }],
        };
      }
      const publication = pending.then(() => {
        if (closing || res.destroyed) {
          throw new Error("Preview session closed");
        }
        return publish(port);
      });
      pending = publication.then(
        () => {},
        () => {},
      );
      try {
        return { content: [{ type: "text", text: await publication }] };
      } catch (error) {
        console.error(
          "Preview publication failed:",
          error instanceof Error ? error.message : error,
        );
        return {
          isError: true,
          content: [{ type: "text", text: "Preview publication failed or the session is closed" }],
        };
      }
    });

    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });
    res.once("close", () => {
      void mcp.close().catch(() => {});
    });
    try {
      await mcp.connect(transport);
      await transport.handleRequest(req, res);
    } catch {
      if (!res.headersSent) {
        res.writeHead(500).end();
      } else {
        res.destroy();
      }
    }
  });
  listener.setTimeout(60_000);
  listener.listen(0, "127.0.0.1");
  await once(listener, "listening");
  const { port } = listener.address() as AddressInfo;
  return {
    url: new URL(`http://127.0.0.1:${port}/mcp`),
    token,
    close() {
      if (!closing) {
        const closed = new Promise<void>((resolve, reject) => {
          listener.close((error) => (error ? reject(error) : resolve()));
        });
        listener.closeAllConnections();
        closing = Promise.all([closed, pending]).then(() => {});
      }
      return closing;
    },
  };
}
