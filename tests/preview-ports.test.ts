import assert from "node:assert/strict";
import { test } from "node:test";
import { parsePreviewPort, PreviewPorts } from "../scripts/mcp-tools/preview-ports.ts";

function fixture() {
  const calls: string[][] = [];
  const mappings: { host_ip: string; host_port: number; sandbox_port: number; protocol: string }[] =
    [];
  const options = {
    id: "expected",
    state: "running",
    replaceOnList: false,
    publishError: false,
    output: undefined as string | undefined,
    unpublishFailure: 0,
  };
  let nextPort = 49153;
  const read = (args: string[]): string => {
    calls.push(args);
    if (args[0] === "inspect") {
      return JSON.stringify({ id: options.id, state: options.state });
    }
    if (args[1] === "ls") {
      if (options.replaceOnList) {
        options.id = "other";
      }
      return JSON.stringify(mappings);
    }
    const parts = args[3].split("/")[0].split(":");
    const sandboxPort = Number(parts.at(-1));
    if (args[1] === "publish") {
      const mapping = {
        host_ip: "127.0.0.1",
        host_port: parts.length === 3 ? Number(parts[1]) : nextPort++,
        sandbox_port: sandboxPort,
        protocol: "tcp4",
      };
      mappings.push(mapping);
      if (options.publishError) {
        throw new Error("publish failed after change");
      }
      return options.output ?? JSON.stringify([{ action: "published", ...mapping }]);
    }
    if (args[1] === "unpublish") {
      if (options.unpublishFailure === sandboxPort) {
        throw new Error("unpublish failed");
      }
      const index = mappings.findIndex((mapping) => mapping.sandbox_port === sandboxPort);
      if (index >= 0) {
        mappings.splice(index, 1);
      }
      return "";
    }
    throw new Error(`unexpected command ${args.join(" ")}`);
  };
  return { publisher: new PreviewPorts("expected", read), calls, mappings, options };
}

test("MCPのポート入力は厳密な整数とportのみを受理する", async () => {
  for (const port of [1, 65535, 5173]) {
    assert.equal(parsePreviewPort({ port }), port);
  }
  for (const invalid of [
    null,
    [],
    {},
    { port: 0 },
    { port: 65536 },
    { port: 2.5 },
    { port: "5173" },
    { port: 5173, host: "0.0.0.0" },
    { port: 5173, sandbox: "other" },
    { port: 5173, command: "other" },
  ]) {
    assert.throws(() => parsePreviewPort(invalid), /port/i);
  }
  const { publisher, calls } = fixture();
  await assert.rejects(publisher.publishDynamic(0), /port/i);
  assert.deepEqual(calls, []);
});

test("固定ポートと動的ポートを公開し同一ポートを再利用する", async () => {
  const { publisher, calls, mappings } = fixture();
  assert.equal(await publisher.publishFixed(3000), "http://127.0.0.1:3000/");
  assert.equal(await publisher.publishDynamic(3000), "http://127.0.0.1:3000/");
  assert.equal(await publisher.publishDynamic(5173), "http://127.0.0.1:49153/");
  assert.equal(await publisher.publishDynamic(5173), "http://127.0.0.1:49153/");
  assert.equal(await publisher.publishDynamic(8080), "http://127.0.0.1:49154/");
  assert.deepEqual(
    calls.filter((call) => call[1] === "publish"),
    [
      ["port", "publish", "agent-workspace", "127.0.0.1:3000:3000/tcp4", "--json"],
      ["port", "publish", "agent-workspace", "5173/tcp4", "--json"],
      ["port", "publish", "agent-workspace", "8080/tcp4", "--json"],
    ],
  );
  await publisher.releaseAll();
  assert.deepEqual(mappings, []);
  assert.deepEqual(
    calls.filter((call) => call[1] === "unpublish"),
    [
      ["port", "unpublish", "agent-workspace", "127.0.0.1:3000:3000/tcp4"],
      ["port", "unpublish", "agent-workspace", "5173/tcp4"],
      ["port", "unpublish", "agent-workspace", "8080/tcp4"],
    ],
  );
});

test("別VMや停止VMへの動的操作、管理外の公開を拒否する", async () => {
  const { publisher, calls, options, mappings } = fixture();
  options.id = "other";
  await assert.rejects(publisher.publishDynamic(5173), /identity changed/);
  options.id = "expected";
  options.state = "stopped";
  await assert.rejects(publisher.publishDynamic(5173), /running/);
  options.state = "running";
  mappings.push({ host_ip: "127.0.0.1", host_port: 5555, sandbox_port: 5173, protocol: "tcp4" });
  await assert.rejects(publisher.publishDynamic(5173), /managed/);
  await publisher.releaseAll();
  assert.ok(!calls.some((call) => call[1] === "publish" || call[1] === "unpublish"));
  mappings.length = 0;
  options.replaceOnList = true;
  await assert.rejects(publisher.publishDynamic(5173), /identity changed/);
  assert.ok(!calls.some((call) => call[1] === "publish"));
});

test("公開出力が不正または公開後のコマンドが失敗しても後始末する", async () => {
  const mapping = { host_ip: "127.0.0.1", host_port: 49153, sandbox_port: 5173, protocol: "tcp4" };
  for (const output of [
    "invalid",
    "[]",
    JSON.stringify([{ ...mapping, host_ip: "0.0.0.0" }]),
    JSON.stringify([{ ...mapping, protocol: "udp4" }]),
    JSON.stringify([{ ...mapping, sandbox_port: 3000 }]),
    JSON.stringify([{ ...mapping, host_port: 65536 }]),
  ]) {
    const { publisher, mappings, options } = fixture();
    options.output = output;
    await assert.rejects(publisher.publishDynamic(5173));
    await publisher.releaseAll();
    assert.deepEqual(mappings, []);
  }
  const { publisher, mappings, options } = fixture();
  options.publishError = true;
  await assert.rejects(publisher.publishDynamic(5173), /publish failed/);
  await publisher.releaseAll();
  assert.deepEqual(mappings, []);
});

test("解除に失敗しても残りのポートを解除し別VMへの操作は拒否する", async () => {
  const { publisher, mappings, options, calls } = fixture();
  await publisher.publishDynamic(5173);
  await publisher.publishDynamic(8080);
  options.unpublishFailure = 5173;
  await assert.rejects(publisher.releaseAll(), /preview port/);
  assert.deepEqual(
    mappings.map((mapping) => mapping.sandbox_port),
    [5173],
  );
  options.id = "other";
  const before = calls.length;
  await assert.rejects(publisher.releaseAll(), /identity changed/);
  assert.ok(!calls.slice(before).some((call) => call[1] === "unpublish"));
});
