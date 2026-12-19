import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { localNetworks } from "../scripts/network.ts";
import { profileName, REPOSITORY, resolvePath } from "../scripts/project.ts";
import { PRIVATE_NETWORKS } from "../scripts/sbx.ts";

/**
 * 管理リポジトリと sbx のスタブを一時ディレクトリに用意して、実際の CLI を検証できるようにする。
 */
function createCliFixture(t: TestContext) {
  const directory = resolvePath(mkdtempSync(join(tmpdir(), "agent-session-test-")));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const repository = join(directory, "management");
  const project = join(directory, "project");
  const bin = join(directory, "bin");
  const log = join(directory, "log");
  const changedNetwork = join(directory, "network-changed");
  const preload = join(directory, "network-fixture.mjs");
  for (const path of [repository, project, bin, join(repository, ".profiles")]) {
    mkdirSync(path);
  }
  cpSync(join(REPOSITORY, "scripts"), join(repository, "scripts"), { recursive: true });
  cpSync(join(REPOSITORY, "sandbox.sh"), join(repository, "sandbox.sh"));
  symlinkSync(join(REPOSITORY, "node_modules"), join(repository, "node_modules"));
  const name = profileName(project);
  const policy = { rules: [] };
  const recordPath = join(repository, ".profiles", `${name}.json`);
  writeFileSync(
    recordPath,
    JSON.stringify({ id: "fixture-id", project, networks: localNetworks(), policy }),
  );
  writeFileSync(
    preload,
    `
import os from 'node:os';
import { existsSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
const interfaces = os.networkInterfaces;
os.networkInterfaces = () => existsSync(process.env.TEST_NETWORK_CHANGE) ? {} : interfaces();
syncBuiltinESMExports();
`,
  );
  writeFileSync(join(bin, "sbx"), readFileSync(join(import.meta.dirname, "fixtures", "sbx.cjs")), {
    mode: 0o755,
  });

  /**
   * sbx のスタブを使って CLI を起動し、終了結果と sbx に渡されたコマンドを取得する。
   */
  function cli(
    auth: string,
    command: string,
    args: string[] = [],
    options: { changeNetwork?: boolean; unregistered?: boolean; failGuest?: boolean } = {},
  ) {
    writeFileSync(log, "");
    const result = spawnSync(join(repository, "sandbox.sh"), [command, project, ...args], {
      env: {
        ...process.env,
        PATH: `${bin}:${process.env.PATH}`,
        TEST_LOG: log,
        TEST_NAME: name,
        TEST_PROJECT: project,
        TEST_AUTH: auth,
        ...(options.changeNetwork
          ? { NODE_OPTIONS: `--import=${preload}`, TEST_NETWORK_CHANGE: changedNetwork }
          : {}),
        TEST_UNREGISTERED: options.unregistered ? "1" : "",
        TEST_FAIL_GUEST: options.failGuest ? "1" : "",
      },
      encoding: "utf8",
      timeout: 15000,
    });
    const calls: string[][] = readFileSync(log, "utf8")
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line));
    return { result, calls };
  }
  return { cli, name, recordPath, project };
}

test("OAuth 未設定時の起動を拒否し、セッション終了時やネットワーク変更時にポートを解除して VM を停止する", (t) => {
  const { cli, name } = createCliFixture(t);
  const denied = cli("none", "run", ["--port", "3000"]);
  assert.equal(denied.result.status, 1);
  assert.match(denied.result.stderr, /OAuth is required/);
  assert.ok(!denied.calls.some((call) => call[0] === "run" || call[1] === "publish"));

  for (const command of ["run", "resume"]) {
    const { result, calls } = cli("oauth · openai", command, ["--port", "3000", "--port", "3000"]);
    assert.equal(result.status, 0, result.stderr);
    const relevant = calls.filter(
      (call) => call[0] === "run" || (call[0] === "port" && call[1] !== "ls"),
    );
    assert.deepEqual(relevant, [
      ["port", "publish", name, "127.0.0.1:3000:3000/tcp4"],
      ["run", "--name", name, ...(command === "resume" ? ["--", "resume"] : [])],
      ["port", "unpublish", name, "127.0.0.1:3000:3000/tcp4"],
    ]);
    assert.deepEqual(calls.at(-1), ["stop", name]);
  }
  const changed = cli("oauth · openai", "run", ["--port", "3000"], { changeNetwork: true });
  assert.equal(changed.result.status, 1, changed.result.stderr);
  assert.match(changed.result.stderr, /Host network changed/);
  assert.ok(changed.calls.some((call) => call[0] === "port" && call[1] === "unpublish"));
  assert.deepEqual(changed.calls.at(-1), ["stop", name]);
});

test("登録済み専用プロファイルの識別子を照合し、リセットには明示的な確認を要求する", (t) => {
  const { cli, name, recordPath } = createCliFixture(t);
  for (const command of ["status", "stop"]) {
    const { result, calls } = cli("oauth · openai", command);
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(calls, [
      ["inspect", name, "--format", "json"],
      [command === "status" ? "inspect" : "stop", name],
    ]);
  }

  const denied = cli("oauth · openai", "reset");
  assert.equal(denied.result.status, 1);
  assert.match(denied.result.stderr, /Reset requires --yes/);
  assert.deepEqual(denied.calls, []);
  assert.ok(existsSync(recordPath));

  const originalRecord = readFileSync(recordPath, "utf8");
  const record = JSON.parse(originalRecord);
  writeFileSync(recordPath, JSON.stringify({ ...record, id: "different-sandbox-id" }));
  const identityMismatch = cli("oauth · openai", "reset", ["--yes"]);
  assert.equal(identityMismatch.result.status, 1);
  assert.match(identityMismatch.result.stderr, /Sandbox identity changed/);
  assert.ok(!identityMismatch.calls.some((call) => call[0] === "rm"));
  assert.ok(existsSync(recordPath));
  writeFileSync(recordPath, originalRecord);

  const reset = cli("oauth · openai", "reset", ["--yes"]);
  assert.equal(reset.result.status, 0, reset.result.stderr);
  assert.deepEqual(reset.calls.at(-1), ["rm", "--force", name]);
  assert.ok(!existsSync(recordPath));
});

test("新しい専用プロファイルは準備成功時に登録し、失敗時は VM を削除する", (t) => {
  const { cli, name, recordPath, project } = createCliFixture(t);
  rmSync(recordPath);

  const failed = cli("oauth · openai", "prepare", [], { unregistered: true, failGuest: true });
  assert.equal(failed.result.status, 1);
  assert.deepEqual(failed.calls.at(-1), ["rm", "--force", name]);
  assert.ok(!existsSync(recordPath));

  const prepared = cli("oauth · openai", "prepare", [], { unregistered: true });
  assert.equal(prepared.result.status, 0, prepared.result.stderr);
  const createArgs = prepared.calls.find((call) => call[0] === "create");
  assert.deepEqual(createArgs?.slice(0, 11), [
    "create",
    "--name",
    name,
    "--cpus",
    "2",
    "--memory",
    "4g",
    "--skills",
    "off",
    "--static-mcp",
    "none",
  ]);
  const deniedNetworks = [...new Set([...PRIVATE_NETWORKS, ...localNetworks()])].sort();
  assert.deepEqual(
    createArgs?.slice(11, -2),
    deniedNetworks.flatMap((network) => ["--deny-network", network]),
  );
  assert.equal(createArgs?.at(-1), project);
  assert.deepEqual(JSON.parse(readFileSync(recordPath, "utf8")), {
    id: "fixture-id",
    project,
    networks: localNetworks(),
    policy: { rules: [] },
  });
  assert.ok(prepared.calls.some((call) => call[0] === "stop" && call[1] === name));
  assert.ok(!prepared.calls.some((call) => call[0] === "rm"));
});
