import { execFile, spawn, type ChildProcess } from "node:child_process";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";

const run = promisify(execFile);
const tool = {
  name: "google_sheets_sign_in",
  description: "Open Google Sheets sign-in in the Mac browser when a Sheets request needs OAuth.",
  inputSchema: { type: "object", properties: {}, additionalProperties: false },
};

type Authorization = {
  process: ChildProcess;
  exit: Promise<number | null>;
};

type Request = {
  id?: string | number | null;
  method: string;
  params?: {
    protocolVersion?: string;
    name?: string;
    arguments?: Record<string, unknown>;
  };
};

function googleAuthUrl(line: string): string | undefined {
  // Mac のブラウザで開くのは、Google の同意画面から Mac 自身に戻る URL に限定する。
  for (const [candidate] of line.matchAll(/https:\/\/[^\s]+/g)) {
    const target = URL.parse(candidate);
    if (target?.origin !== "https://accounts.google.com" ||
        target.pathname !== "/o/oauth2/v2/auth" || target.username || target.password) {
      continue;
    }
    const redirect = URL.parse(target.searchParams.get("redirect_uri") ?? "");
    if (redirect?.protocol === "http:" && redirect.hostname === "127.0.0.1" && redirect.port) {
      return candidate;
    }
  }
}

class GoogleSheetsSignIn {
  private sbx: string;
  private authorization?: Authorization;

  constructor(sbx: string) {
    this.sbx = sbx;
  }

  async signIn(): Promise<string> {
    let authorization = this.authorization;
    if (!authorization) {
      const { stdout } = await run(this.sbx, ["mcp", "auth", "status", "google-sheets", "--json"], {
        timeout: 10_000,
      });
      const statuses: { status: string }[] = JSON.parse(stdout);
      if (statuses.some((entry) => entry.status === "authorized")) {
        return "Google Sheets authorization is ready.";
      }
      authorization = await this.openConsentPage();
      this.authorization = authorization;
    }

    // MCP の呼び出しは先に返しても、同意待ちの sbx は残して次の呼び出しで待ち直す。
    const exit = await Promise.race([
      authorization.exit,
      delay(25_000, undefined, { ref: false }),
    ]);
    if (exit === undefined) {
      return "The Google consent page is open on the Mac. Approve it, then call this tool again.";
    }

    this.authorization = undefined;
    if (exit !== 0) {
      throw new Error("Google Sheets authorization did not complete.");
    }
    return "Google Sheets authorization is ready.";
  }

  private async openConsentPage(): Promise<Authorization> {
    // sbx にローカルのコールバックとトークン保存を任せ、表示された URL をここで開く。
    const process = spawn(this.sbx, ["mcp", "auth", "google-sheets"], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    const exit = new Promise<number | null>((resolve) => {
      process.once("close", resolve);
      process.once("error", () => resolve(null));
    });
    const consent = Promise.withResolvers<string>();
    for (const input of [process.stdout, process.stderr]) {
      createInterface({ input }).on("line", (line: string) => {
        const url = googleAuthUrl(line);
        if (url) consent.resolve(url);
      });
    }

    try {
      const url = await Promise.race([
        consent.promise,
        exit.then(() => undefined),
        delay(10_000, undefined, { ref: false }),
      ]);
      if (!url) throw new Error("Google sign-in URL was not returned.");
      await run("/usr/bin/open", [url], { timeout: 5_000 });
      return { process, exit };
    } catch (error) {
      process.kill("SIGKILL");
      throw error;
    }
  }

  stop(): void {
    this.authorization?.process.kill("SIGKILL");
    this.authorization = undefined;
  }
}

async function replyTo({ id, method, params }: Request, signIn: GoogleSheetsSignIn) {
  const reply = { jsonrpc: "2.0", id };
  switch (method) {
    case "initialize":
      return {
        ...reply,
        result: {
          protocolVersion: params?.protocolVersion,
          capabilities: { tools: {} },
          serverInfo: { name: "google-sheets-auth", version: "1.0.0" },
        },
      };
    case "tools/list":
      return { ...reply, result: { tools: [tool] } };
    case "ping":
      return { ...reply, result: {} };
    case "tools/call":
      if (params?.name === tool.name && Object.keys(params.arguments ?? {}).length === 0) {
        try {
          const text = await signIn.signIn();
          return { ...reply, result: { content: [{ type: "text", text }], isError: false } };
        } catch {
          const text = "Google Sheets authorization could not be completed on the Mac.";
          return { ...reply, result: { content: [{ type: "text", text }], isError: true } };
        }
      }
  }
  return { ...reply, error: { code: -32601, message: "Unsupported MCP request" } };
}

async function serve(sbx: string): Promise<void> {
  const signIn = new GoogleSheetsSignIn(sbx);
  try {
    for await (const line of createInterface({ input: process.stdin })) {
      const request: Request = JSON.parse(line);
      if (request.id !== undefined) {
        console.log(JSON.stringify(await replyTo(request, signIn)));
      }
    }
  } finally {
    // ゲートウェイとの接続が閉じたら、待機中のローカルコールバックも終了する。
    signIn.stop();
  }
}

void serve(process.argv[2]);
