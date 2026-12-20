import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { requestPreview } from "./preview-bridge.ts";
import { parsePreviewPort } from "./preview-ports.ts";

const socketPath = process.argv[2];
if (!socketPath || process.argv.length !== 3) {
  throw new Error("A preview session socket is required");
}

const server = new Server(
  { name: "sandbox-preview", version: "1.0.0" },
  { capabilities: { tools: {} } },
);
server.setRequestHandler(ListToolsRequestSchema, () => ({
  tools: [
    {
      name: "publish_preview",
      description:
        "Publish a running HTTP development server inside this VM to Mac localhost and return a browser URL. Bind the development server to 0.0.0.0 inside the VM when required.",
      inputSchema: {
        type: "object",
        properties: { port: { type: "integer", minimum: 1, maximum: 65535 } },
        required: ["port"],
        additionalProperties: false,
      },
    },
  ],
}));
server.setRequestHandler(CallToolRequestSchema, async ({ params }) => {
  if (params.name !== "publish_preview") {
    return { isError: true, content: [{ type: "text", text: "Unknown preview tool" }] };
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
  try {
    const url = await requestPreview(socketPath, port);
    return { content: [{ type: "text", text: url }] };
  } catch {
    return {
      isError: true,
      content: [{ type: "text", text: "Preview publication failed or the session is closed" }],
    };
  }
});
await server.connect(new StdioServerTransport());
