import { inspectSandboxWithIdentity, readSbx } from "../sandbox/sbx.ts";
import { SANDBOX_NAME } from "../sandbox/workspace.ts";

type PortMapping = {
  sandbox_port: number;
  host_ip?: string | null;
  host_port?: number | null;
  protocol: string;
};

function isPort(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= 65535;
}

export function parsePreviewPort(input: unknown): number {
  if (
    typeof input !== "object" ||
    input === null ||
    !Object.hasOwn(input, "port") ||
    Object.keys(input).length !== 1 ||
    !("port" in input) ||
    !isPort(input.port)
  ) {
    throw new Error("Preview requires one integer port between 1 and 65535");
  }
  return input.port;
}

function readMappings(output: string): PortMapping[] {
  const value: unknown = JSON.parse(output);
  if (
    !Array.isArray(value) ||
    value.some(
      (mapping) =>
        typeof mapping !== "object" ||
        mapping === null ||
        !isPort(mapping.sandbox_port) ||
        typeof mapping.protocol !== "string",
    )
  ) {
    throw new Error("Invalid sandbox port mappings");
  }
  return value;
}

function previewUrl(mapping: PortMapping, port: number, fixedHostPort?: number): string {
  if (
    mapping.sandbox_port !== port ||
    mapping.host_ip !== "127.0.0.1" ||
    !isPort(mapping.host_port) ||
    mapping.protocol !== "tcp4" ||
    (fixedHostPort !== undefined && mapping.host_port !== fixedHostPort)
  ) {
    throw new Error("Invalid preview port mapping");
  }
  return `http://127.0.0.1:${mapping.host_port}/`;
}

/** セッションの固定公開と動的公開を同じ管理対象として追跡する。 */
export class PreviewPorts {
  private readonly expectedId: string;
  private readonly read: typeof readSbx;
  private readonly owned = new Map<number, string>();

  constructor(expectedId: string, read = readSbx) {
    this.expectedId = expectedId;
    this.read = read;
  }

  private list(): PortMapping[] {
    return readMappings(this.read(["port", "ls", SANDBOX_NAME, "--json"]));
  }

  private publish(port: number, fixedHostPort?: number): string {
    const existing = this.list().filter((mapping) => mapping.sandbox_port === port);
    if (existing.length) {
      if (existing.length !== 1 || !this.owned.has(port)) {
        throw new Error("Preview port is not uniquely managed by this session");
      }
      return previewUrl(existing[0], port, fixedHostPort);
    }
    const spec =
      fixedHostPort === undefined ? `${port}/tcp4` : `127.0.0.1:${fixedHostPort}:${port}/tcp4`;
    // コマンド成功後の出力解析失敗でも解除できるように、先に要求した公開を記録する。
    this.owned.set(port, spec);
    const result = readMappings(this.read(["port", "publish", SANDBOX_NAME, spec, "--json"]));
    if (result.length !== 1) {
      throw new Error("Invalid preview port mapping count");
    }
    return previewUrl(result[0], port, fixedHostPort);
  }

  publishFixed(port: number): string {
    parsePreviewPort({ port });
    inspectSandboxWithIdentity(SANDBOX_NAME, this.expectedId, this.read);
    return this.publish(port, port);
  }

  publishDynamic(port: number): string {
    parsePreviewPort({ port });
    const details = inspectSandboxWithIdentity(SANDBOX_NAME, this.expectedId, this.read);
    if (details.state !== "running") {
      throw new Error("Sandbox must be running to publish a preview");
    }
    return this.publish(port);
  }

  releaseAll(): void {
    if (this.owned.size === 0) {
      return;
    }
    inspectSandboxWithIdentity(SANDBOX_NAME, this.expectedId, this.read);
    const errors: unknown[] = [];
    let existing: PortMapping[] | undefined;
    try {
      existing = this.list();
    } catch (error) {
      // 一覧を取得できなくても、要求済みの公開の解除を試みる。
      errors.push(error);
    }
    for (const [port, spec] of this.owned) {
      try {
        if (
          existing === undefined ||
          existing.some((mapping) => mapping.sandbox_port === port && mapping.protocol === "tcp4")
        ) {
          inspectSandboxWithIdentity(SANDBOX_NAME, this.expectedId, this.read);
          this.read(["port", "unpublish", SANDBOX_NAME, spec]);
        }
        this.owned.delete(port);
      } catch (error) {
        errors.push(error);
      }
    }
    if (errors.length) {
      throw new AggregateError(errors, "Failed to release preview ports");
    }
  }
}
